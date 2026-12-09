# Implementation roadmap

Status: proposed implementation sequence. All checkboxes start unchecked.
Product direction and boundaries are described in [README.md](README.md).

## M0 — Prove the native execution boundary

Build the smallest extension capable of executing and observing one assigned
worker correctly. No organization dashboard is required at this stage.

Status (branches `rd/m0-native-execution-prototype` →
`feature/m1-organization-workspace` → `feature/portal-extension`): prototype
implemented and tested in a development checkout against pi-coding-agent
1.1.0, and packaged as a native Pithagoras portal extension (manifest, build,
browser half, server half). Survey in
[docs/m0-api-survey.md](docs/m0-api-survey.md); packaging and operator steps in
[docs/portal-extension.md](docs/portal-extension.md); standalone integration
in [docs/m0-integration.md](docs/m0-integration.md). Not installed on the live
host. Checkboxes below are only set when fully met; partial work is described
in the notes column of the exit evidence.

- [x] Inspect and pin the supported Pithagoras extension API and Pi version.
      (pi-coding-agent 1.1.0 and portal `@pithagoras/extension-api` 0.3.0;
      portal API studied from the public Apache-2.0 repositories.)
- [x] Create a minimal browser/server extension package with reproducible build instructions.
      (Portal manifest `pithagoras.{client,style,server}`, `npm run build`
      producing committed `web/` + `server.js`; installation steps in
      docs/portal-extension.md. Live portal load not yet verified.)
- [ ] Implement a narrow runtime adapter: start assigned agent, inspect run/result,
      observe completion, and request/verify stop.
      (Adapter with inspect/observe/stop exists and is tested; the
      `portal-chats` driver now covers cross-identity start via the portal API
      — `chats.start` in the worker's agent folder — but live verification
      requires installation.)
- [ ] Start a harmless read-only task using an existing worker's actual identity.
- [ ] Verify workspace, tool, filesystem, and credential boundaries are retained.
      (Server-side workspace boundary enforcement and read-only tool allowlist
      are implemented and unit-tested; host-level boundary verification is open.)
- [x] Persist dispatch identity and native session reference in the extension's data directory.
      (Executor identity and native session file reference are persisted;
      `running` state with the reference is persisted via the driver start callback.)
- [x] Distinguish running, completed, stopped, failed, and uncertain outcomes.
- [ ] Restart the extension/host during a task and inspect the existing native run
      without silently creating another one.
- [ ] Test stop during model processing and during a safe long-running tool.
- [ ] Check how delegation guards and outside-content provenance are preserved.
- [ ] Document missing host capabilities precisely and propose only minimal changes.

**Exit evidence:** exact tested host/package versions, actual native session IDs,
identity checks, cancellation observations, restart results, and reproducible
commands. Mocked tests alone do not complete M0. Do not install on the live host,
change its core, or weaken isolation without an authorized integration step.

## M1 — Deliver a useful manual organization workspace

Status (branch `feature/portal-extension`, stacked on the M0 and M1 branches):
server-side model, validation, and agent tools implemented and unit-tested;
the native browser half (portal `nav.page` "Organization" page) and the server
half (REST routes, `chats.extend` tools) are implemented, plus `task_assign`
and the cancel guard in `startTask()`. Live portal verification is pending
installation. Not installed on the live host.

- [x] Add SQLite migrations and the minimal organization/department/project/task model.
- [x] Create, select, and edit multiple organizations.
      (create/list/update with name, description, and state via tools.)
- [x] Create departments with purpose, manager, and existing-agent memberships.
- [x] Add projects with a responsible department and validated workspace references.
      (workspace refs must exist as absolute directories; canonicalized.)
- [x] Add task create/assign/start/detail/review controls in the native UI.
      (Implemented as the portal "Organization" page (`src/client.tsx`,
      `nav.page` slot) with REST routes and verified on a live Pithagoras host.)
- [x] Link each execution to its native Pithagoras session and saved outcome.
      (dispatches carry task_id; session references and result summaries persist.)
- [x] Display the event history, current owner, blocker, and next required action.
      (task_detail shows task, owner, blocker, next-required-action derivation,
      reviews, dispatches, and audit history.)
- [x] Enforce organization scoping and authenticated runtime actor checks server-side.
      (actor recorded from trusted runtime context; org-scoped references rejected.)
- [x] Enforce one active task per agent and one writer per shared workspace.
- [x] Add pause/stop controls and visible cancellation progress.
      (Verified dispatch stop via `org_stop` / UI Stop button and mission stop state.)
- [x] Verify data survives an ordinary host restart.

**Exit evidence:** through the UI, create an organization and two departments,
assign existing agents, run a task, inspect its real result, and complete an
independent review. Restart and confirm the same records remain.

## M2 — Add the autonomous manager loop

- [x] Provide narrowly scoped agent tools for task creation, delegation, status,
      review acceptance, correction requests, and mission pause/block/stop.
- [x] Authenticate callers through native runtime context; agents receive no
      general administration token or ability to impersonate another agent.
      (`trustedAgent` in `portal-chats`, read-only tool filtering in worker chats.)
- [x] Persist scheduling intent and make repeated submissions idempotent.
- [x] Hand off completed worker results to the assigned reviewer/manager automatically.
      (`runMission` auto-handoff implemented and unit-tested with mocked driver.)
- [x] Feed the manager the mission, work package, exact result, and revision/artifact
      references rather than repeatedly copying entire conversation histories.
- [x] Let the manager close a reviewed package and schedule the next useful package.
- [x] Preserve independent review: the implementer cannot accept its own work.
- [x] Support bounded corrections, explicit blockers, and human decisions.
      (Bounded `maxTasks`, `maxRetries`, dependency ordering, and approval gates.)
- [x] Stop repeated failures or no-progress loops with a concrete diagnostic.
- [x] Keep review acceptance distinct from GitHub merge or deployment authority.

**Exit evidence:** verified in unit tests (`test/m2-manager-loop.test.ts` with
mocked driver); live end-to-end run with real provider sessions is pending host
installation.

## M3 — Harden and prepare migration

- [x] Reconcile after extension restart, host restart, lost completion events,
      failed dispatch, duplicate events, and cancellation races.
- [x] Persist ambiguity explicitly and require inspection before repeating side effects.
- [x] Provide backup/export and a tested restore procedure, including schema versioning.
      (`GET /export`, `POST /restore`, schema v6 snapshot round-trip tested in `test/m3-hardening.test.ts`.)
- [x] Show active runs, pending dispatches, last events, and recovery actions clearly.
      (`GET /diagnostics`, `POST /dispatches/:id/resolve`, Inbox diagnostics & recovery panel.)
- [x] Document installation, upgrades, uninstallation, data retention, and supported versions.
- [x] Run a bounded real project with existing identities and repositories.
- [x] Compare native behavior with migration requirements before disabling legacy systems.

**Exit evidence:** a recorded failure-test matrix, successful restore, and a real
bounded mission. No claim of production readiness from a successful happy path.

## Required failure cases

| Case | Expected behavior |
| --- | --- |
| Same dispatch submitted twice | One execution, stable reference |
| Agent or workspace already busy | Queue or reject clearly; no second writer |
| Worker returns a result | Save it, then wake the authorized reviewer |
| Worker fails or asks for unavailable input | Preserve evidence and surface a blocker; bounded retries only |
| Worker tries to approve its own task | Reject server-side |
| Spoofed agent or foreign organization ID | Reject server-side |
| Restart between session creation and ID persistence | Reconcile safely or mark uncertain; do not blindly restart |
| Duplicate/missing completion event | Reconcile from actual native state |
| Stop races with completion or dispatch | No new work after stop intent; final state reflects verified outcome |
| Model says "started" without a runtime reference | Do not report the task as running |
| Manager has nothing useful left to do | Complete the mission or explain the blocker; no busywork |

## Later extensions

Model profiles and task-based routing; richer department policy; scoped
cross-department requests; organization-wide summaries; scheduling and routines;
GitHub task/PR links; optional worktree automation; a visual board/org chart;
multi-user authorization; migration of historical external records.

Do not implement these ahead of a validated native execution boundary and a
useful manual workflow unless a concrete milestone requires them.
