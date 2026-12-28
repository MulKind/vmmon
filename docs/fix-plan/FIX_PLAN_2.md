# VMMon fix plan 2 (base: commit 8b5aa69, app v2.2.5, Agent v0.3.9)

Instructions for the implementing agent (Claude or Gemini). Written after a second full review by Claude.
`FIX_PLAN.md` (items A1–A7 and B1–B11) is already implemented; this file does not repeat it.

**State of the base commit:** typecheck, build and all tests pass (31 agent, 58 desktop).

**How sure each item is**

| Mark | Meaning |
|---|---|
| (R) | Reproduced with the project's own code |
| (D) | Confirmed in the vendor's documentation or SDK, not on a real account |
| (C) | Seen by reading the code only. Confirm it before changing anything |

The agent rules in C1, D1 and D2 were tried on a temporary copy. Their results are given below. None of the desktop
solutions have been prototyped.

## How to work

1. Work on a new branch, with one commit per item, in the order below. Within an item, write the failing test first.
2. Keep the existing comment style and the Chinese UI strings.
3. No new dependencies, refactoring or redesign. The agent stays Python 3.7+ standard library only.
4. **Bump versions once, in the last commit:** `AGENT_VERSION` in `agent/vmmon_agent.py` and `EXPECTED_AGENT_VERSION` in
   `app/src/shared/agentVersion.ts` both to `0.3.10`, and the app to `2.2.6` (`package.json` and `package-lock.json`).
   If the two agent versions differ, users are not offered the upgrade correctly.
5. Never put real keys, tokens or account IDs in tests or fixtures.

Checks after every item (use `python` instead of `python3` on Windows):

```bash
python3 -m unittest discover -s agent/tests
cd app && npm run typecheck && npm test
```

Run `npm run build` as well before the last commit.

---

## Part C: fix first

### C1 (R). A container stopped on purpose is reported as 宕机
**Files:** `agent/vmmon_agent.py`, `agent/tests/test_parsers.py`, `docs/agent-api.md`

**Cause.** `classify_health` (line 1829) returns `down` for every non-zero exit code. `docker stop` normally leaves 143
(SIGTERM) or 137 (SIGKILL after the grace period). With service alerts on, this sends a critical notification that
repeats after every cooldown.

**Solution**
1. Add a parameter `oom_killed: bool = False`. When the status is `stopped`, the exit code is 130, 137 or 143, and
   `oom_killed` is false, return `stopped`. Every other non-zero code stays `down`.
2. In `_discover_docker_services`, store `"_oom_killed": bool(state_obj.get("OOMKilled"))` next to `_exit_code`.
3. Pass it at **both** call sites: `discover_services_once` (line 3252) and `run_health_checks_once` (line 3938).
4. Update the `health` rule in `docs/agent-api.md` (line 80).

**Tests.** On the temporary copy exactly two tests failed, because they assert the old rule:
- `test_health_classification_rules`: 137 → `stopped`, 137 with OOM → `down`, 1 → `down`.
- `test_config_creation_and_http_endpoints`, step 5: change `_exit_code` from 137 to 1, so it still tests a crash.

**Known limits**
- A program that exits with 1 on SIGTERM still shows as down. The user can hide it.
- If the kernel kills a container and Docker does not set `OOMKilled`, it now shows as stopped.

**Accept when:** `docker stop` on a `sleep` container shows 已停止 with no notification, and a container that exits with 1
still shows 宕机.

### C2 (D). Tencent vouchers always show 0
**File:** `app/src/main/cloudBilling.ts` (lines 668 and 712–736)

**Cause.** There are three mistakes. Correct values are from `billing/v20180709` in Tencent's official Python SDK:

| Now | Correct |
|---|---|
| `VoucherValue`, `VoucherBalance` | `NominalValue`, `Balance` |
| Divide by 100 (分) | Divide by 100,000,000: 1 微分 = 10⁻⁸ 元, or 10⁻⁸ USD |
| `Offset: 0` | `Offset: 1`. It is a page number that starts at 1 |

`VoucherName` can be sent as a filter but is not in the response.

**Solution**
1. Move the mapping into a pure, exported function so it can be tested without a network call.
2. Name each voucher from `PolicyRemark`, then `ApplicableProducts.GoodsName`, then the existing `腾讯云代金券 #n`.
3. If `TotalCount` is greater than the number of rows, fetch the next pages. Stop after 10 pages and add a warning.

**Trap.** `DescribeAccountBalance` really is in 分. Keep `/ 100` there.

**Accept when:** `NominalValue: 10000000000, Balance: 2500000000` gives a total of 100 and 25 remaining. Compare one real
voucher with the Tencent console before release.

### C3 (R, D). AWS and Azure: wrong remaining credit, and AWS spending may be understated
**Files:** `app/src/main/cloudBilling.ts` (lines 90, 162–279 and 404)

These two problems share one query, so fix them together.

**Cause**
- `computeManualGrants` receives only this month's deduction. In a test, a 100 credit with 40 used in November and 5 in
  December showed 95 left instead of 55. `baselineDate` has no effect either.
- Azure passes 0, so its credit never decreases.
- AWS uses `UnblendedCost` as the gross amount. Credits are separate negative rows in that metric, so the gross, the
  budget percentage and the burn rate are too low when credits apply. This part comes from developer reports, not from
  an official AWS statement.

**Solution: shared.** Change the helper to `computeManualGrants(acc, slices, todayIso)`, where `slices` holds one entry
per day. `allocateCreditsWaterfall` already applies `baselineDate` and expiry. For custom accounts, keep today's
single slice and its existing warning.

**Solution: AWS.** Keep two calls per refresh.
1. Daily call: metric `UnblendedCost`, grouped by `RECORD_TYPE`. For each day:
   - gross = all rows except `Credit` and `Refund`
   - credit = the `Credit` rows, sign reversed
   - net = all rows
2. Service call: monthly, grouped by `SERVICE` and `RECORD_TYPE`. Two groups is the API's maximum. Combine the rows the
   same way.
3. Refunds go into `monthOtherDiscounts`. The daily credit amounts become the slices.
4. If the account has manual grants, start the daily call at the earliest `baselineDate`. If any grant has none, start 13
   months before the current month. AWS keeps 14 months of daily data, including the current month.

**Solution: Azure.** The app has no record of credit use, so estimate it: treat each day's cost since `baselineDate` as
paid by credit. Start the daily query at the earliest `baselineDate`, and add a warning that this is an estimate. If a
grant has no `baselineDate`, do not deduct anything and ask the user to set 校准起始日.

**Traps**
- In a grouped AWS response, `Total` is empty and the amounts are in `Groups`. The current code reads `Total`.
- Do not clamp individual rows to zero. Savings Plans use negative rows that cancel usage rows. Clamp only the daily sum.
- Follow `NextPageToken`, but each page costs $0.01. Limit it to 5 pages. If data is still missing, throw an error
  instead of showing a partial total.
- Limit `dailyTrend` to 30 days even though the query now covers more.
- Before coding the Azure part, check the maximum period for one query. It was not confirmed. Split the query if needed.

**Accept when:** tests with recorded-style responses cover a month fully paid by credit (gross > 0, net 0), the
40 + 5 example (55 left), and a baseline in the middle of a month. Then compare one real AWS account with Cost Explorer,
with charge type "Credit" excluded.

### C4 (R). One bad entry in the config file loses the VM list
**File:** `app/src/main/store.ts` (lines 165–340)

**Cause.** `parseConfigFile` checks only that `vms` is an array. With `vms: [..., null]`, building the data throws, and
`load()` falls back to defaults without trying `.bak`. After the next save and restart, the empty config replaces the good
backup. In the test, the backup went from 1 VM to 0.

**Solution**
1. Move the code that builds `StoreData` from raw JSON into one method. Use it for the main file and, if that throws, for
   the backup. Use defaults only when both fail.
2. Before building, drop entries in `vms` and `cloudBillingAccounts` that are not objects or have no string `id`. If any
   were dropped, call `preserveDamagedConfig()` and show how many. This keeps newer data than the backup would.
3. In `preserveDamagedConfig`, skip the copy if the newest `.corrupt-*` file is identical. Otherwise a new copy is made at
   every start until something is saved.

**Traps**
- Clear `undecrypted` and the failure counters before the second attempt, or secrets from the failed one leak into it.
- Refresh `.bak` only after a complete load in which nothing was dropped. The current check looks for `.corrupt-` in the
  warnings; use an explicit flag, because step 3 can skip the copy.

**Accept when:** new tests in `config file recovery` pass for a `null` VM entry (the other VMs remain and the backup is
unchanged after save and reload), and for a main file whose build throws (the backup is loaded).

---

## Part D: fix next

### D1 (R). Services checked on a port they do not use
**File:** `agent/vmmon_agent.py`

**Cause.** `_discover_systemd_services` uses the fingerprint's default port even when the unit listens on nothing, so
`1panel-agent` is checked on 10086 and `gitea-runner` on 3000. When no port matches, `_resolve_web_for_fingerprint` takes
the first one, which can be UDP or a peer port (qBittorrent 6881).

**Solution**
1. For systemd services, set `web` to `None` unless `unit_ports` contains a TCP port. This matches the Docker rule from A4.
2. In `_resolve_web_for_fingerprint`, ignore UDP entries, and return `None` if no TCP port is left. Keep the rules for the
   default port and 443. If exactly one TCP port remains, use it. If several remain, return `None`; the existing probe then
   finds the web port.

**Trap.** The probe skips the `database` and `cache` categories. For Elasticsearch, ClickHouse and InfluxDB with several
unknown ports, keep using the first TCP port. This exception was not part of the trial on the temporary copy.

**Accept when:** a unit without listeners is not down, and qBittorrent on 6881 and 8090 opens on 8090.

### D2 (R). Services identified as the wrong program
**File:** `agent/vmmon_agent.py`

**Cause.** A token matches when followed by `-` or `/`. So `mongo-express` becomes MongoDB, `redis/redisinsight` becomes Redis,
and `grafana/loki` becomes Grafana. Database types are never probed for a web page, so these tools cannot be opened. A
command line containing `redis://…` also matches Redis.

**Solution**
1. Add these at the **top** of `FINGERPRINTS`:

   | Kind | Tokens | Category | Web port |
   |---|---|---|---|
   | `mongo-express` | `mongo-express` | app | 8081 |
   | `redis-commander` | `redis-commander` | app | 8081 |
   | `redisinsight` | `redisinsight` | app | 5540 |
   | `loki` | `loki` | monitoring | none |
   | `promtail` | `promtail` | monitoring | none |
   | `gitea-runner` | `act_runner`, `act-runner`, `gitea-runner` | app | none |

2. Before the first pass, treat image, unit and process names ending in `-exporter` or `_exporter` as unmatched, with kind
   `exporter`, category `monitoring` and no web address. Leave `node-exporter` as it is.
3. Remove URLs from the command line before matching: `[a-z][a-z0-9+.-]*://\S+`.

**Trap.** Process services take their ID from the kind, so `process:redis` can become `process:redis_exporter`. Saved names
and hidden settings for those entries are lost once. Mention it in the release notes.

**Accept when:** the names above are correct, and `redis:7`, `mongo:7`, `grafana/grafana`, `gitea/gitea` and
`prom/node-exporter` are unchanged. The temporary copy gave these results.

### D3 (R). Two start/stop actions at once block the metrics
**Files:** `app/src/main/agent.ts`, `app/src/main/manager.ts`, `agent/vmmon_agent.py`

**Cause.** `AgentClient` shares 2 connections between metrics, services, logs and actions. Two slow actions take both. The
5 s metrics request then fails; 3 failures show an error and 6 end the SSH session.

**Solution**
1. Give `POST` requests their own `http.Agent` with `keepAlive: false` and `maxSockets: 1`. Move the custom
   `createConnection` into a helper used by both, and destroy both in `destroy()`.
2. In `VmManager.action`, run actions for one VM one after another, so the 60 s limit starts when an action is really sent.
3. In the agent, raise the Docker and systemctl action timeouts from 25 s to 50 s. On timeout, return an error saying
   that the action is still running and the status will update.

**Trap.** In exec-relay mode each connection uses one of 4 slots. Do not raise `maxSockets` above 1 for actions.

**Accept when:** a test with a local server and two 4 s actions still gets metrics within 1.5 s. The same setup fails today.

### D4 (R). A second outage within the cooldown is silent
**Files:** `app/src/main/manager.ts`, `app/src/main/notifier.ts`

**Solution.** When a VM has been connected, or a service not down, for 5 minutes without a break, clear the cooldown for that
exact key (`vm:<id>:offline` or `svc:<vm>:<service>:down`). Track the recovery times in `VmRuntime`.

**Traps**
- Do not clear at the moment of recovery. An unstable link would then notify on every reconnect.
- `clearCooldown` matches by prefix. Add an exact-key method.
- Leave CPU, memory and disk alone; they move around the threshold too often.

**Accept when:** down, 6 minutes healthy, down again gives two notifications, and going up and down every minute gives one.

### D5 (C). Billing accounts cannot be edited offline, and unnecessary paid calls are made
**Files:** `app/src/main/cloudBilling.ts` (lines 1367 and 1445–1530), `CloudBillingDialog.vue`

**Cause.** `saveAccount` always fetches before saving, even for a new name. `init()` refreshes every API account at every
start, even if the data is minutes old or the user chose `0 = 仅手动刷新`. Each AWS refresh costs about $0.02.

**Solution**
1. **Save.** Compare the old and new account without these fields: `name`, `monthlyBudget`, `budgetAlertPct`,
   `creditLowThreshold`, `autoRefreshMinutes`, `customProviderColor`, `customConsoleUrl` and the `has*` flags. If the
   rest is equal and a summary is stored, do not fetch. Reuse the summary with the new name and a recalculated
   `budgetStatus`, then update alerts and the timer as now.
2. **Start.** If a summary exists, belongs to the current month and is younger than the refresh interval, do not fetch. With
   an interval of 0, fetch only if there is no summary at all.
3. **Timer.** Schedule the first refresh after `interval − age`, then repeat at the interval.
4. In the dialog, show `已保存` instead of `已保存…并完成同步` when nothing was fetched.

**Traps**
- List the fields to **ignore**, not the ones to compare. A field added later then triggers a fetch, which is the safe side.
- Changes to credentials, currency or credit grants must still fetch before saving.
- Do step 3 together with step 2. Otherwise someone who restarts the app every 8 hours never gets a 12-hour refresh.

**Accept when:** tests show that a rename with a failing provider succeeds and keeps `fetchedAt`, a changed secret with a
failing provider still fails without saving, and a restart with fresh data makes no request.

---

## Part E: smaller items

| # | Problem | Solution |
|---|---|---|
| E1 (C) | Switching services while logs load can show the previous service's logs | In `ServicePanel.loadLogs`, remember the service ID and a counter, and ignore outdated answers. Skip an automatic refresh while one is running or the log tab is not open. |
| E2 (C) | Clicking outside the VM or billing form discards the input | Pass `dirty` to `BaseModal`, as `SettingsDialog` does. In the billing form, include `fieldMap`. Make the 取消 buttons use `requestClose`. |
| E3 (C) | The 15-minute chart shows about 5 minutes | Raise the default `historyPoints` to 900 for new installs. When points × interval is shorter than a window, disable its button and explain that 历史保留点数 can be raised in settings. |
| E4 (C) | Servers that need a password **and** a second factor cannot log in | For now, detect it (`partialSuccess` is true in `authHandler`), show `该服务器要求二次验证，暂不支持`, and stop retrying. A real code prompt is a separate feature. Keep B5: never send the password twice. |
| E5 (C) | An empty number field in settings is saved as is. An empty cooldown becomes 1 minute; an empty threshold silently turns that alert off | Add one pure `normalizeSettings()` with limits and defaults. Use it in `settings:save`, on import and in `load()`. Return the cleaned settings to the UI. |
| E6 (C) | After an app restart, active budget alerts notify again despite the 24 h cooldown | D5 removes most cases. To finish it, store the last send time per alert key in the config and drop entries older than 24 h. |
| E7 (C) | IDs of processes with the same name depend on discovery order, so hidden or renamed settings can move to another process | Sort groups by lowest port, and remember the name given to each `(name, port)` while the agent runs. Do not change the ID format, or existing settings are lost. |
| E8 (C) | A text value for `check_interval` in the agent config ends two worker threads | Read it through one helper that falls back to the default (lines 2884 and 3760). |
| E9 (C) | A hung network drive can stop all metrics | `parse_proc_mounts` lets CIFS mounts (`//host/share`) through. Skip `cifs`, `smb3`, `smbfs` and `nfs*`. These drives then disappear from the disk list, so mention it in the release notes. |
| E10 (C) | Logs and actions reject systemd units with escaped names such as `a\x2db` | Allow `\` and `:` after the first character in both checks (lines 4008 and 4073). This is safe because no shell is used and `--` ends the options. |
| E11 (C) | SSH on another port, started through `ssh.socket`, may appear as a service called "systemd" | Confirm on a real VM first. If so, skip listeners of PID 1 on the port configured in `ssh.socket`. |
| E12 (C) | Demo billing accounts are added to real totals | In `BillingView` and `Overview`, leave demo accounts out of the totals when at least one real account exists. |
| E13 (C) | The 异常 filter stays active after the last problem is solved, so the list looks empty | In `VmDetail`, reset the filter to `all` when its count reaches 0. |

---

## Decisions for the owner

1. **Old builds.** `app/release` holds 6.8 GB. Delete nothing without the owner's explicit choice of versions to keep.
2. **Old failed containers.** After C1, a one-off job that failed weeks ago still counts as down and keeps notifying. This plan
   leaves that unchanged. Alternative: notify only when a service was seen running before.
3. **Azure credit.** C3 shows an estimate. Alternative: show no remaining amount for Azure.

## Checked, no change needed

- The Huawei coupon filter `status: '2'` means 待使用, which is correct.
- `startMinimized` also hides the window on a manual start. The settings text says so.
- `uncaughtException` is only logged. This is deliberate and explained in the code.

## Manual checklist

Still open from the first plan, because nothing in the repository shows it was done:

- [ ] Open a service tab, choose 重新连接, and use the tab again without closing it.
- [ ] Turn Wi-Fi off for 2 minutes. An error appears within about 25 s, and the VM reconnects afterwards.
- [ ] Change http/https in the side panel. The open tab reloads with the new scheme.
- [ ] Start the app with a damaged **copy** of the config. The hosts are listed and a warning appears.

New:

- [ ] Upgrade one agent to v0.3.10, then stop a container on purpose: 已停止, no notification.
- [ ] Open mongo-express or RedisInsight from the service list.
- [ ] Compare one real Tencent voucher and one AWS account that has credits with the vendor's console.
- [ ] Rename a billing account while offline.

## Sources

- Tencent: [official Python SDK, billing models](https://github.com/TencentCloud/tencentcloud-sdk-python/blob/master/tencentcloud/billing/v20180709/models.py)
- AWS: [GetCostAndUsage](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html),
  [cost metrics](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-advanced.html),
  [price per request](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-what-is.html),
  [14 months of daily data](https://aws.amazon.com/about-aws/whats-new/2023/11/aws-cost-explorer-provides-historical-granular-data),
  [developer report on credits](https://github.com/cytario/dapanoskop/pull/79)
- Huawei: [coupon list](https://support.huaweicloud.com/api-oce/mp_02001.html)
