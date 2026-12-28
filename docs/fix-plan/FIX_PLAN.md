# VMMon fix plan (base: commit 2a9fc18, app v2.2.4, Agent v0.3.8)

Instructions for the implementing agent (Gemini). Written after a full code review by Claude.

`reference.patch`, next to this file, is a working implementation of Part A including tests. It was
applied to a clean checkout of 2a9fc18, where both typechecks and all tests passed (28 agent, 48 desktop).
It was **not** run inside a real Electron window or against real cloud accounts.

## How to work

1. Work on a new branch. Make one commit per item (A1 to A7), then the Part B items.
2. Either apply the patch (`git apply --check docs/fix-plan/reference.patch`, then `git apply ...`) and review
   every hunk against this plan, or implement each item yourself and use the patch as reference. If your version
   differs, it must still meet the acceptance criteria.
3. Keep the existing comment style and the Chinese UI strings.
4. **Bump versions together.** Set `AGENT_VERSION` in `agent/vmmon_agent.py` and `EXPECTED_AGENT_VERSION` in
   `app/src/shared/agentVersion.ts` both to `0.3.9`, and the app to `2.2.5`. The patch does not do this. Without
   it, users are never offered the agent upgrade, and A4 and A5 never reach their servers.
5. Do not add dependencies. The agent must stay Python 3.7+ standard library only.

Checks to run after every item:

```bash
python3 -m unittest discover -s agent/tests -v
cd app && npm run typecheck && npm test
```

---

## Part A: reproduced bugs, solution verified

### A1. A dead SSH link stays "online" for about 60 s
**Files:** `app/src/main/agent.ts`, `app/src/main/ssh.ts`

**Cause.** On timeout, `requestOnce` calls `req.destroy(err)` and waits for the request's `error` event. The socket
is an ssh2 `Channel`, which emits `close` only after the peer confirms. On a silent link that never happens, so the
promise never settles, `busyMetricsToken` stays set and polling stops.

**Solution. Both parts must land in the same commit.**
1. `agent.ts`: after `controller.abort()` and `req.destroy(err)`, start a 250 ms timer that calls
   `finishReject(err)`. Clear it in `finishReject` and `finishResolve`.
2. `ssh.ts`: keep the raw socket in `SshSession.rawSock`. In `end()`, after `client.end()`, destroy that socket if
   it has not closed within 2 s. In `connectWithProxy`, abort if the session was closed while the proxy socket was
   opening.

**Traps**
- Do not reject immediately on timeout. The 250 ms grace lets `RELAY_SLOT_EXHAUSTED` arrive first; otherwise a
  full relay queue counts as a failure and forces a reconnect.
- Part 1 alone makes things worse. `pollMetrics` would then call `session.end()`, which stops ssh2 keepalive. In a
  test, no `close` event had arrived after 95 s, so nothing would schedule a reconnect.
- `client.destroy()` cannot replace the raw socket: it does nothing once `client.end()` was called.

**Accept when:** on a silent link, `error` appears within 25 s and the VM reconnects within 55 s (measured: 18 s and
41 s). Covered by `silent SSH link` in `regression.test.ts`.

### A2. Billing dates depend on the PC's time zone
**Files:** `app/src/main/cloudSigners.ts`, `app/src/main/cloudBilling.ts`

**Cause.** `new Date(y, m, 1)` is local midnight, but `isoDate()` formats it in UTC. In UTC+8 the result is the last
day of the previous month. AWS then returns that single day as `ResultsByTime[0]`, which is the only period read.

**Solution.** Add the pure function `billingCalendar(now, utcOffsetMinutes)`. Shift the time once, then use only UTC
getters. Use it for every date in the provider functions, including `invoiceMonth` and `dayOfMonth`:

| Provider | Offset | Why |
|---|---|---|
| AWS, Azure | `0` | billed in UTC |
| Aliyun, Tencent, Huawei | `480` | billed in Beijing time |
| Custom, demo, GCP | unchanged | local bookkeeping, or dates computed in SQL |

**Check:** confirm in the provider documentation that Huawei's international site also bills in UTC+8.

**Accept when:** with `TZ=Asia/Shanghai` on 2026-12-27, AWS and Azure monthly queries start on `2026-12-01`, and
Tencent's previous month ends on `2026-11-30`. At 06:00 on 1 December in Beijing, Tencent's end is not before its start.

### A3. Damaged config or a locked keychain destroys saved data
**File:** `app/src/main/store.ts`

**Cause.** After a failed read, `load()` keeps the defaults and the next `save()` overwrites the file. A secret that
cannot be decrypted becomes `undefined` and is then saved as missing.

**Solution**
1. Before anything can overwrite a damaged file, copy it to `vmmon-config.json.corrupt-<timestamp>`.
2. After each complete load, refresh `vmmon-config.json.bak`. If the main file is damaged, load the backup.
3. If the damaged file cannot be copied, block all saves for this session and show a warning.
4. Keep undecryptable ciphertext in memory and write it back unchanged.

**Traps**
- Refresh the backup only after the config has loaded **completely**. Valid JSON with a wrong shape, such as
  `"vms": {}`, must not replace a good backup.
- Bind each preserved ciphertext to its endpoint (host, port and user, or the cloud key ID and API origin). If the
  endpoint changes, drop it. This keeps the existing rule that secrets never follow a changed host.
- Known limit: the UI never sends `clear*` flags today. If you add a "clear password" button, it must also remove the
  preserved ciphertext.

**Accept when:** the four `config file recovery` tests pass.

### A4. Healthy services reported as "down"
**File:** `agent/vmmon_agent.py`

**Cause 1.** A container without published ports still gets the fingerprint's default port, which the agent then
probes on the host.
**Solution 1.** In `_discover_docker_services`, set `web` to `None` unless the container has a TCP host port or uses
`NetworkMode: host`.

**Cause 2.** Every probe goes to `127.0.0.1`, even when the service listens on one specific address.
**Solution 2.** Add `probe_host_for_bind()` and `probe_host_for_port()` and use them in all probes. Wildcards map to
`127.0.0.1`; `::1` and specific addresses stay as they are. Put IPv6 addresses in brackets in the `Host` header.

**Accept when:** an unpublished Grafana container is not "down", a host-network one keeps port 3000, and a service on
`10.0.0.5` is probed on `10.0.0.5`.

### A5. Some listening services are never shown
**File:** `agent/vmmon_agent.py`

**Cause.** Listeners are grouped by systemd unit. If that unit is excluded, or is a `systemd --user` unit, its
listeners are dropped.

**Solution.** After systemd discovery, pass listeners to process discovery when their unit is unknown to the system
manager or only launches other programs (`cron`, `atd`, `rc-local`, `cloud-final`, `google-startup-scripts`, `ssh`,
`user@*`).

**Traps**
- Skip this step if `systemctl list-units` failed. Otherwise every service changes ID for one cycle.
- Keep hiding real system services such as `systemd-resolved`.
- Match `comm.startswith("sshd")`, because newer OpenSSH versions use `sshd-session`.

**Accept when:** user-unit, cron and startup-script listeners appear, and `systemd-resolved` does not.

### A6. Service tabs stay broken after a reconnect
**Files:** renderer `store.ts`, `BrowserTab.vue`, `ServicePanel.vue`

**Cause.** The SSH tunnel dies with the session, but the tab never calls `openService` again. "重试" reloads a dead
local port. Changing the scheme or port in the side panel does not affect the open tab either.

**Solution**
1. Add `tunnelSvcId` to `Tab`. Popup tabs keep it, while `svcId` stays `null` for them.
2. Add `reviveTunnelUrl()`: reopen the tunnel, keep the current path, and replace only scheme and host.
3. Use it in `reload()`, and when the VM's state becomes `connected`.
4. `ServicePanel` emits `overrideSaved`; `BrowserTab` then reopens the service from the saved settings.

**Trap.** After a reconnect, reload the page automatically only if it had already failed. Otherwise the user loses
whatever they were typing.

**Accept when:** the main-process part is covered by the `silent SSH link` test (same URL works again). The renderer
part has only been typechecked, so **test it by hand** (see the checklist).

### A7. "Refresh all" reports success when providers fail
**Files:** `cloudBilling.ts`, `shared/types.ts`, `preload/index.ts`, `BillingView.vue`, `CommandPalette.vue`

**Cause.** `Promise.allSettled` results are ignored, and the UI always shows a success toast.

**Solution.** Return `{ summaries, attempted, failures[] }`. Show the failed account names and reasons, and show the
time of the last successful update. Both callers must read `res.summaries`.

**Accept when:** the `refreshAll` test passes, and an account with a wrong key gives an error toast.

---

## Part B: smaller items, not prototyped

Items marked (R) were reproduced. The others come from reading the code, so confirm them first.

| # | Problem | Solution |
|---|---|---|
| B1 (R) | Over-budget notification repeats on every refresh, about 48 times a day | In `updateAccountAlerts`, pass `cooldownMs: 24 * 3600_000`. Saving the account already clears the cooldown. |
| B2 | Hidden services still trigger notifications | In `pollServices`, filter out services whose `serviceOverrides[id].hidden` is true before `evaluateServiceAlerts`. |
| B3 | One 1-second CPU spike triggers an alert | Alert on CPU and memory only after 60 s above the threshold, and on service "down" only after 20 s. Keep the start times in `VmRuntime` and clear them on recovery and on disconnect. |
| B4 (R) | One failed Docker list call removes all containers | Let `_discover_docker_services` signal failure separately from an empty list. Reuse the last Docker services for up to 3 cycles. |
| B5 (R) | A wrong password is tried twice per connection and retried forever, which risks a fail2ban ban | Password auth: stop retrying after an authentication failure and ask the user to edit the credentials. Key or agent auth: retry every 60 s, at most 5 times, because new GCP keys need time to become active. |
| B6 | Agent install fails for root if `sudo` is not installed | Use `if [ "$(id -u)" -eq 0 ]; then sh …; else sudo -n sh …; fi`. |
| B7 | Launch at login registers a temporary path in the portable build | Pass `path: process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath` to `setLoginItemSettings`. |
| B8 | Windows notifications may not appear | Call `app.setAppUserModelId('com.klind.vmmon')` before `whenReady`. Test with the installed build. |
| B9 (R) | `frpc` without a listener gets the frps dashboard port 7500 and shows as "down" | Give `frpc` its own fingerprint without `web`. Check `npc` the same way. |
| B10 | The Azure token cache ignores the secret, so a wrong new secret looks valid | Add a hash of the client secret to the cache key. |
| B11 | `package-lock.json` still says 0.4.5, and CI never builds | Run `npm install --package-lock-only`, and add `npm run build` to CI. |

**Investigate before changing:** AWS credits may never be counted, because `UnblendedCost` can already include
negative credit lines. Compare one real account's Cost Explorer page (with charge type "Credit" excluded) with the app.

---

## Manual checklist (Windows)

- [ ] Open a service tab, choose "重新连接", then use the tab again without closing it.
- [ ] Turn Wi-Fi off for 2 minutes. The error state appears within about 25 s, and the VM reconnects afterwards.
- [ ] In a service tab, change http/https in the side panel. The tab reloads with the new scheme.
- [ ] Close the app, damage a **copy** of the config, put it in place and start the app. The hosts are still listed and
      a warning appears.
- [ ] Upgrade the agent on one server. The app shows v0.3.9, and unpublished containers are no longer "down".

## Out of scope

No refactoring, UI redesign, dependency upgrades or changes to stored field names. Do not delete anything in
`app/release`; that is the owner's decision.
