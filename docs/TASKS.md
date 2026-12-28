# VMMon task board

Base: commit `8b5aa69`, app v2.2.5, Agent v0.3.9. The owner (MulKind) decides on commits to `main`, pushes and releases.

Task details are in two files. Read the entry for a task before starting it:

- **C, D and E items:** [fix-plan/FIX_PLAN_2.md](fix-plan/FIX_PLAN_2.md) (Claude)
- **R items:** [REVIEW.md](REVIEW.md) (independent review). Claude checked its main claims against the code and agrees with them.

Where this file says something different, this file applies.

## Who does what

| Agent | Role | Files only this agent edits |
|---|---|---|
| **Gemini** | Agent, monitoring, billing | `agent/**`, `docs/agent-api.md`, `app/src/main/` except the files listed for GPT, `app/src/preload/**`, `app/src/shared/**`, `app/tests/core.test.ts`, `app/tests/regression.test.ts` |
| **GPT** | Saved data and interface | `app/src/main/store.ts`, `app/src/main/index.ts`, `app/src/main/coreLogic.ts`, `app/src/renderer/**`, `app/package.json`, new file `app/tests/store.test.ts` |
| **Claude** | Review and final checks | `docs/TASKS.md`, `docs/fix-plan/**` |

If a task needs a change in someone else's file, do not make it. Write a request under [Handoffs](#handoffs).

## Rules

1. Each agent works in its own Git worktree and branch: `fix2/gemini` and `fix2/gpt`. Never switch branches in the main folder.
2. One commit per task, with its ID in the message, for example `fix(agent): … (C1)`. Write the failing test first.
3. Before marking a task `review`, run the agent tests, `npm run typecheck`, `npm test` and `npm run build`.
4. No new dependencies, refactoring or redesign. Keep Chinese UI strings. No real keys, tokens or account IDs in tests.
5. Do not push, merge into `main`, bump versions or delete anything in `app/release` unless the owner says so.
6. Do not mark something as tested if it was only read. Say what still needs a real server or cloud account.

Status values: `todo` → `doing` → `review` → `done`. Only Claude sets `done`. While branches are separate, report the status in
your final message or commit; Claude updates this file.

---

## Round 1: can run at the same time

### GPT: saved data

Do these in order. They all change the same code in `store.ts`.

| ID | Task | Status |
|---|---|---|
| R03 | A failed save must not change what is in memory | todo |
| R01 | Keep the encrypted GCP key when an old config is migrated while the keychain is locked | todo |
| R02 + C4 | Recover from damaged lists without losing the good backup | todo |
| E5 | `normalizeSettings()` for save, import and load | todo |
| E3, part 1 | Default `historyPoints` 900 for new installs | todo |

- **R03 trap:** `patchVm` currently changes the shared object. If it returns a new one, callers that keep the old object become
  outdated. List every such caller for Gemini under Handoffs.
- **R02 + C4 together:** a list with the wrong type means the file is damaged, so use the backup. A correct list with a few bad entries
  keeps the good ones. A missing `cloudBillingAccounts` still means an old config that needs migration.
- **Tests:** use the new `store.test.ts` and add it to the `test` script. This avoids conflicts with Gemini's tests.

### Gemini: agent on the server

| ID | Task | Status |
|---|---|---|
| C1 | A container stopped on purpose is not 宕机 | todo |
| D1 | Do not check ports a service does not use | todo |
| D2 | Identify mongo-express, Loki, exporters and others correctly | todo |
| R10 | Unique IDs for manual services with the same name | todo |
| D3, part 3 | Longer action timeout in the agent | todo |
| E7, E8, E9, E10 | Process IDs, `check_interval`, network drives, unit names | todo |
| E11 | SSH shown as "systemd": confirm on a real VM first, otherwise skip | todo |

### Gemini: billing

| ID | Task | Status |
|---|---|---|
| C2 | Tencent voucher fields, unit and page number | todo |
| R06 | Huawei: a real 0 is not a missing value | todo |
| R07 | Fetch all pages for Tencent vouchers and Huawei bills and coupons | todo |
| C3 | AWS and Azure credit, AWS gross spending | todo |
| D5 | Edit accounts offline, no unnecessary paid calls | todo |

- **R07:** Tencent's `Offset` is a page number starting at 1. Check separately whether Huawei's `offset` counts records. If a later page
  fails, do not show the partial total as complete.
- **C3, Azure:** Claude found no documented limit on the query period. Use at most 12 months per query, follow `nextLink`, and show the
  provider's error if it rejects the period.
- **D5 contract:** the save result gets a new field `refreshed: boolean`. Gemini adds it to the types and preload; GPT uses it in round 2.

---

## Round 2: after Claude has reviewed round 1 and the owner has merged it

### Gemini: monitoring

| ID | Task | Status |
|---|---|---|
| D3, parts 1 and 2 | Actions must not block metrics | todo |
| D4 | Notify again after a real recovery | todo |
| R04, main process | Clear old data when a VM points to a different host | todo |
| R05, main process | Do not count the same sample twice for alerts | todo |
| R08 | Use the chosen port when installing the agent for the first time | todo |
| R03, callers | In `deleteVm` and `deleteAccount`, save first, then stop connections and timers. Fix callers listed by GPT | todo |
| E4 | Clear message for servers that need a second factor | todo |
| E6 | Remember alert times across restarts (needs a small addition to `store.ts`, requested from GPT) | todo |

- **R04 contract:** when `host`, `port` or `kind` changes, clear `info` and `services` and send the new event `vm:reset` with the VM ID.
  Expose it in preload as `onVmReset`. A normal reconnect to the same host must not send it.
- **R05:** never compare the server's clock with the PC's clock. Compare `ts` only with the previous `ts` from the same connection.
- **R08:** an existing agent config must keep its port.

### GPT: interface

| ID | Task | Status |
|---|---|---|
| R09 (same as E1) | Logs of the previous service, polling when the log tab is closed | todo |
| R04, interface | On `vm:reset`, clear metrics, services, history and tabs of that VM | todo |
| R05, interface | Do not add a sample with the same `ts` to the chart | todo |
| D5, interface | Show `已保存` when `refreshed` is false | todo |
| E2 | Ask before discarding input in the VM and billing forms | todo |
| E3, part 2 | Disable chart windows that have too little data | todo |
| E12 | Leave demo accounts out of real totals | todo |
| E13 | Reset the 异常 filter when nothing is wrong any more | todo |

---

## Claude

| ID | Task | Status |
|---|---|---|
| V1 | Check `REVIEW.md` against the code and merge both lists | done |
| V2 | Review round 1: read each commit, run all checks, try to break the new code | todo |
| V3 | Check that both round 1 branches work together in a temporary worktree | todo |
| V4 | Review round 2 in the same way | todo |
| V5 | Prepare the version bump (Agent 0.3.10, app 2.2.6) and release notes | todo |

V5 is the one time Claude edits version files. Claude does not fix findings in someone else's files; they go back to the owner of the task.

## Owner

- [ ] Commit `docs/TASKS.md`, `docs/REVIEW.md` and `docs/fix-plan/` first. New worktrees do not contain uncommitted files.
- [ ] After round 1, tell Claude to review, then merge.
- [ ] Before release, go through the manual checklist in `FIX_PLAN_2.md` and test on a real VM and real cloud accounts.
- [ ] Optional: the three decisions at the end of `FIX_PLAN_2.md`. The defaults apply until then.

## Handoffs

Format: `from → to | task | what is needed`. Add new lines at the end.

- Claude → GPT | R03 | List every caller that keeps the object returned by `getVm` or `patchVm`.
- Claude → Gemini | C1, D1, D2 | These rules were tried on a temporary copy. The two tests that must change are named under C1.
