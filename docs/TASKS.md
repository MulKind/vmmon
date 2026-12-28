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
| R03 | A failed save must not change what is in memory | done |
| R01 | Keep the encrypted GCP key when an old config is migrated while the keychain is locked | done |
| R02 + C4 | Recover from damaged lists without losing the good backup | done |
| E5 | `normalizeSettings()` for save, import and load | done |
| E3, part 1 | Default `historyPoints` 900 for new installs | done |

- **R03 trap:** `patchVm` currently changes the shared object. If it returns a new one, callers that keep the old object become
  outdated. List every such caller for Gemini under Handoffs.
- **R02 + C4 together:** a list with the wrong type means the file is damaged, so use the backup. A correct list with a few bad entries
  keeps the good ones. A missing `cloudBillingAccounts` still means an old config that needs migration.
- **Tests:** use the new `store.test.ts` and add it to the `test` script. This avoids conflicts with Gemini's tests.

### Gemini: agent on the server

| ID | Task | Status |
|---|---|---|
| C1 | A container stopped on purpose is not 宕机 | done |
| D1 | Do not check ports a service does not use | done |
| D2 | Identify mongo-express, Loki, exporters and others correctly | done |
| R10 | Unique IDs for manual services with the same name | done |
| D3, part 3 | Longer action timeout in the agent | done |
| E7, E8, E9, E10 | Process IDs, `check_interval`, network drives, unit names | done |
| E11 | SSH shown as "systemd": confirm on a real VM first, otherwise skip | todo |

### Gemini: billing

| ID | Task | Status |
|---|---|---|
| C2 | Tencent voucher fields, unit and page number | done |
| R06 | Huawei: a real 0 is not a missing value | done |
| R07 | Fetch all pages for Tencent vouchers and Huawei bills and coupons | done |
| C3 | AWS and Azure credit, AWS gross spending | done |
| D5 | Edit accounts offline, no unnecessary paid calls | done |

- **R07:** Tencent's `Offset` is a page number starting at 1. Check separately whether Huawei's `offset` counts records. If a later page
  fails, do not show the partial total as complete.
- **C3, Azure:** Claude found no documented limit on the query period. Use at most 12 months per query, follow `nextLink`, and show the
  provider's error if it rejects the period.
- **D5 contract:** the save result gets a new field `refreshed: boolean`. Gemini adds it to the types and preload; GPT uses it in round 2.

---

## Review of round 1 (Claude, 2026-12-28)

Reviewed: `fix2/gpt` at `a1b3f9f` and `fix2/gemini` at `14fd3a8`. Each branch passes typecheck, build and all tests. They also merge
without conflicts and pass together: 41 agent and 74 desktop tests. Nothing was tested on a real server, a real cloud account or in the
app window.

**Result:** Gemini fixed F1–F5 (`1c2613a` to `8c7e29a`). Claude reviewed them, and both branches are merged into local `main` as
`9a522a0`. The merge result passes typecheck, build, 42 agent and 78 desktop tests.

### Fixes for Gemini (all done)

One commit per fix, with a test. All five were reproduced or follow directly from the code.

| ID | Must fix before merge | Problem | Solution |
|---|---|---|---|
| F1 | yes | Azure "last month" is now a partial amount. The daily query starts 30 days ago, so on 28 December it covers only 29 and 30 November. It showed 0 before | Start the daily query at `prevMonthStart` or 30 days ago, whichever is earlier, as AWS does |
| F2 | yes | If a later page is empty although the total says more rows exist, Huawei and Tencent return the partial list with no warning (100 of 101, 100 of 150) | Treat it like a failed page: throw for bills, add a warning for vouchers and coupons |
| F3 | yes | Azure's `nextLink` is followed to any host, and the access token is sent with it | Accept only `https://management.azure.com`; otherwise throw |
| F4 | yes | Renaming an account cancels a refresh that is running, and the next one is a full interval away (12 h for AWS), even if the data is already old | If the data is older than the interval when the account is saved offline, schedule the refresh within a minute |
| F5 | no | A duplicate `manual_services` ID logs an error on every discovery cycle, every 3 to 5 s | Log each conflict once |

Optional, low priority:

- Linux cuts process names to 15 characters, so `postgres_exporter` arrives as `postgres_export` and is still shown as PostgreSQL. Also
  check the program name in the command line.
- `_process_name_map` keeps an entry for every port ever seen. Limit its size.

### Notes for round 2

- **R03, callers:** Claude checked every `patchVm` caller; all use the returned object. One place still changes the shared object directly:
  `ssh.ts:429` sets `vm.hostFingerprint` before it is saved. Gemini: let `SshSession` work on a copy.
- **E11** was not reported as confirmed or skipped. It stays open until someone checks a real VM.
- **Release notes:** AWS grants without 校准起始日 are now reduced by up to 13 months of past credits. Users who entered their *current*
  balance must set that date.
- **Start of round 2:** both agents run `git merge --ff-only main` in their own worktree first, then continue on the same branch.
- **GPT** can do everything except R04 (interface) now. That one needs `onVmReset` from Gemini. Build it against the contract below, or do
  it last.

---

## Round 2: merged

### Gemini: monitoring

| ID | Task | Status |
|---|---|---|
| D3, parts 1 and 2 | Actions must not block metrics | done |
| D4 | Notify again after a real recovery | done |
| R04, main process | Clear old data when a VM points to a different host | done |
| R05, main process | Do not count the same sample twice for alerts | done |
| R08 | Use the chosen port when installing the agent for the first time | done |
| R03, callers | In `deleteVm` and `deleteAccount`, save first, then stop connections and timers. Fix callers listed by GPT | done |
| E4 | Clear message for servers that need a second factor | done |
| E6 | Remember alert times across restarts (needs a small addition to `store.ts`, requested from GPT) | done |

- **R04 contract:** when `host`, `port` or `kind` changes, clear `info` and `services` and send the new event `vm:reset` with the VM ID.
  Expose it in preload as `onVmReset`. A normal reconnect to the same host must not send it.
- **R05:** never compare the server's clock with the PC's clock. Compare `ts` only with the previous `ts` from the same connection.
- **R08:** an existing agent config must keep its port.

### GPT: interface

| ID | Task | Status |
|---|---|---|
| R09 (same as E1) | Logs of the previous service, polling when the log tab is closed | done |
| R04, interface | On `vm:reset`, clear metrics, services, history and tabs of that VM | done |
| R05, interface | Do not add a sample with the same `ts` to the chart | done |
| D5, interface | Show `已保存` when `refreshed` is false | done |
| E2 | Ask before discarding input in the VM and billing forms | done |
| E3, part 2 | Disable chart windows that have too little data | done |
| E12 | Leave demo accounts out of real totals | done |
| E13 | Reset the 异常 filter when nothing is wrong any more | done |

---

## Review of round 2 (Claude, 2026-12-28)

Reviewed: `fix2/gemini` at `b6fb89d` and `fix2/gpt` at `846c53d`. They merge without conflicts. Combined, typecheck, build and all tests
pass: 43 agent and 94 desktop tests. The app window, real servers and real cloud accounts were not tested.

**Result:** Gemini fixed G1–G3 (`2c5490b`, `3140a90`, `c6e640b`) and GPT fixed G4 (`88cca2f`). Claude reviewed them, and both branches are
merged into local `main` as `d6fbf70`. The merge result passes typecheck, build, 43 agent and 99 desktop tests. The G1–G3 tests fail with
the old code. Login with ed25519 and RSA keys was also checked against a local test server.

### Fixes for Gemini, on `fix2/gemini` (all done)

| ID | Problem | Solution |
|---|---|---|
| G1 | **An action can run on the wrong server.** Actions wait in a queue per VM, and the target is looked up only when they start. In a test, a "stop" queued for host A ran on host B after the VM's address was changed | Remember host, port and kind when the user clicks. If they differ when the action starts, or the VM was deleted, reject it with a clear message |
| G2 | **Key and ssh-agent login no longer tries `none` first.** Servers that let users in with `none` worked before and now fail with "All configured authentication methods failed" | Try `none` first, then the key or agent once. Keep the second-factor check |
| G3 | Every failed action also causes an unhandled promise rejection, because nobody handles the stored `tail` promise | Store a version with a `catch`. The caller must still get the error |

### Fix for GPT, on `fix2/gpt` (done)

| ID | Problem | Solution |
|---|---|---|
| G4 | **E6 has no effect yet.** Gemini's `notifier.ts` can save and load alert times, but nothing calls `setCooldownPersistence` or `loadCooldowns`. The request never reached GPT | First run `git merge fix2/gemini`. Add an optional `alertCooldowns` map to the stored data in `store.ts`, tolerate a damaged value, and connect both functions in `index.ts` after `store.load()` and before `manager.init()` and `cloudBillingManager.init()`. It must not appear in exported settings |

One commit per fix, each with a test. For G4, test a real save, reload and suppressed alert.

Optional, low priority: when the agent keeps sending the same sample for more than 15 s, the app shows old values without saying so.

---

## Claude

| ID | Task | Status |
|---|---|---|
| V1 | Check `REVIEW.md` against the code and merge both lists | done |
| V2 | Review round 1: read each commit, run all checks, try to break the new code | done |
| V3 | Check that both round 1 branches work together in a temporary worktree | done |
| V4 | Review round 2 in the same way | done |
| V5 | Prepare the version bump (Agent 0.3.10, app 2.2.6) and [release notes](releases/v2.2.6.md) | done |

V5 is the one time Claude edits version files. Claude does not fix findings in someone else's files; they go back to the owner of the task.

## Owner

- [x] Commit `docs/TASKS.md`, `docs/REVIEW.md` and `docs/fix-plan/` first. New worktrees do not contain uncommitted files.
- [x] After round 1, tell Claude to review, then merge.
- [x] After round 2, tell Claude to review (V4).
- [ ] Before release, go through the manual checklist in `FIX_PLAN_2.md` and test on a real VM and real cloud accounts.
- [ ] Optional: the three decisions at the end of `FIX_PLAN_2.md`. The defaults apply until then.

## Handoffs

Format: `from → to | task | what is needed`. Add new lines at the end.

- Claude → GPT | R03 | List every caller that keeps the object returned by `getVm` or `patchVm`.
- Claude → Gemini | C1, D1, D2 | These rules were tried on a temporary copy. The two tests that must change are named under C1.
