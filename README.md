# pithagoras-organizations

Native organization, department, project, mission, and agent-work management for Pithagoras.

**Status: M0–M3 implemented, unit/mocked test suite passing (59/59), and verified on a live Pithagoras host.**
Detailed portal architecture & REST reference: [docs/portal-extension.md](docs/portal-extension.md).
Standalone pi usage: [docs/m0-integration.md](docs/m0-integration.md).

## Product goal

Manage organizations and agent workflows directly inside Pithagoras. Keep
Pithagoras responsible
for agent identity, model access, sessions, tools, and execution isolation.

The extension provides the missing organization and workflow layer:

- Multiple organizations, each with named departments and a department manager.
- Existing Pithagoras agents assigned to departments and projects.
- A manager who turns a goal into bounded work packages, delegates them, reviews
  results, and schedules useful follow-up work without another human prompt.
- Durable task state, execution history, results, blockers, and recovery.
- A reliable stop that prevents new work and verifies existing work has stopped.
- A native Pithagoras web interface for all of the above.

This is an independent extension, not embedded Paperclip, a generic Pi terminal
plugin, or a new agent runtime. Managed projects remain independent of the
extension itself.

## Organizations and departments

Organizations contain user-defined departments. Each department can have a
manager and agent memberships; no specific department structure is required.
Departments can nest: a department may have an optional parent department of
the same organization (sub-departments). Cycles are rejected server-side (a
department cannot become its own parent or the parent of one of its own
descendants), and deleting a department that still has sub-departments is
refused — they must be rehomed or deleted first.

Agents can be members at two levels: in a department, or directly in the
organization (organization-level membership, e.g. staff / executive / org pool)
without a department. Organization-level agents appear at the organization root
in the org chart, may join projects and tasks of the organization, and can be
assigned to a department at any time (one membership per agent per
organization). Memberships also carry an optional reporting line (`reports
to` another agent; no self-reporting, no cycles).

Projects belong to an organization and have a responsible department. An agent's
organizational membership does not grant filesystem access, credentials, or
infrastructure permissions. Reuse existing agent identities rather than creating
a second unconnected copy of each agent.

## Intended workflow

1. A user gives a manager a goal, constraints, and acceptance criteria.
2. The manager creates a bounded task and selects an authorized worker.
3. The extension records the dispatch and starts a native worker session.
4. The worker's actual result and session reference are saved.
5. A different agent reviews the work and accepts it, requests corrections, or
   identifies a blocker requiring human input.
6. The manager schedules the next useful authorized task. It does not generate
   cosmetic tasks or repeated unchanged status checks to stay busy.

Work-package acceptance is not permission to merge a code PR, release software,
deploy services, select a license, or broaden permissions.

## Architecture direction

| Part | Responsibility |
| --- | --- |
| Browser half | Native Pithagoras pages/panels for organizations, departments, projects, tasks, and active work |
| Server half | Validated workflow operations, local persistence, scheduling, reconciliation, and audit events |
| Pithagoras runtime | Existing agents, native sessions, models, tools, and verified cancellation |

Use TypeScript, the supported Pithagoras extension interfaces, and SQLite in the
extension's private `dataDir()`. Reuse host UI conventions and avoid a second
frontend server. Validate the storage driver and package build against the actual
host before committing to dependencies. Start with one local user through the
existing Pithagoras authentication boundary.

Do not directly modify Pithagoras database tables, create Board credentials,
spawn generic agent CLIs as an execution substitute, or introduce Webhook/SSH
bridges between Pithagoras and a separate task server.

Native child chats can inherit their parent's execution identity. A manager's
child chat is therefore **not automatically the assigned worker**. The first
milestone must prove an execution path that uses the actual worker's agent
identity, workspace constraints, and permissions. If a necessary native capability
is absent, document a minimal upstream proposal; do not silently weaken isolation.

## Delivery sequence

The complete acceptance checklist is in [ROADMAP.md](ROADMAP.md).

| Milestone | Deliverable | Exit condition |
| --- | --- | --- |
| M0 — Native execution proof | Minimal test extension and runtime adapter | Correct worker identity, result/error/stop handling, and restart inspection verified on a real host |
| M1 — Useful manual workspace | Organizations, departments, projects, tasks, execution detail | A task can be assigned, executed, reviewed, and retained across restart through the Pithagoras UI |
| M2 — Manager-led execution | Scoped workflow tools and automatic result handoff | Two work packages and reviews run consecutively without another human prompt, then verified stop |
| M3 — Operational hardening | Recovery, export/backup, diagnostics, installation documentation | Failure/restart tests and a realistic bounded project pass |
| Later | Richer policy, models, integrations, and UI | Added against observed needs, without replacing the runtime layer |

**Build and verify M0 before spending time on a full dashboard.** M1 should use a
simple task list; drag-and-drop boards and elaborate org charts can follow later.

## Minimal domain model

- **Organization:** name, description, lifecycle state.
- **Department:** organization, purpose, manager assignment, optional parent
  department (sub-departments, no cycles).
- **Agent membership:** existing native agent reference, organization (direct
  or via department), optional department, role, optional reporting line.
- **Project:** organization, responsible department, workspace/repository reference.
- **Mission:** goal, manager, scope, acceptance criteria, lifecycle state.
- **Task:** work package, worker, reviewer, dependencies, result, lifecycle state.
- **Execution:** task, native session reference, attempt, timestamps, actual outcome.
- **Approval gate:** pending/approved/rejected gate for gated tasks, missions, or budget overrides.
- **Budget:** per-agent and per-mission token budgets with usage tracking.
- **Routine:** recurring scheduled prompt that creates and runs bounded tasks on an interval.
- **Event:** authenticated actor, action, entity, timestamp, structured details.

Use stable IDs, foreign keys, schema migrations, and organization-scoped queries.
Cross-organization sharing and complex permission administration are later work;
organization labels alone are not a security sandbox.

## State and execution rules

Task lifecycle: `planned -> ready -> running -> review -> done`, with explicit
`blocked`, `cancelled`, and correction transitions. Keep task state separate from
execution outcome. Missions can be active, paused, blocked, completed, or stopped;
include a stopping state while cancellation is being verified.

For the first version:

- One active task per agent and one writer per shared workspace.
- Review by a different agent from the implementer.
- Validate actor identity from trusted runtime context, not a model-supplied name.
- A claim that work started requires a stored native execution reference.
- Persist intent before dispatch and reconcile existing native sessions on restart.
- An ambiguous outcome becomes a visible recovery item, never a blind replay.
- Stop prevents new dispatch first, then aborts and checks linked native work.
- Use events and durable state transitions, not a blocking manager request or an
  endless timer that asks agents to restate unchanged status.
- Bound retries and isolate blocked work. Surface a concrete decision when all
  useful progress requires human input.

## Initial non-goals

No separate orchestration service, billing system, multi-user enterprise tenancy,
automatic production deployment, automatic PR merging, or full Paperclip feature
parity. Department nesting is supported (optional parent department with cycle
protection); deeper hierarchy policy is out of scope. Calendar/email
integrations and automatic model routing are not prerequisites for the first
useful version.

## Key capabilities

- **Visual Org Chart:** Toggle between *By Departments* (horizontal tree with collapsible sub-departments) and *By Reporting Line* (`reportsTo`), plus organization-level staff/exec memberships.
- **Unified Agent Profile:** Click any agent in the chart or directory to inspect `org_my_context`, open or start a chat, edit roles/reporting lines, remove memberships, configure token budgets, or send a direct task.
- **Direct Agent Messaging & Quick-Task:** Use **⚡ Ask Agent** to dispatch a tracked task without creating a mission, or jump straight into a direct agent chat.
- **Projects, Missions & Autonomous Manager Loop:** Link projects to departments and real workspace directories, track missions with `maxTasks`/`maxRetries`, task dependencies (`dependsOnTaskId`), and automatic worker → independent reviewer → manager handoffs.
- **Governance & Automation:** Approval gates (`requireApproval`), per-agent and per-mission token budgets, recurring scheduled routines (`routines`), live status polling, org-wide activity feed, diagnostics/recovery, and schema-versioned JSON backup/restore.

## Installation in Pithagoras

The extension installs directly through the Pithagoras portal UI (no host core patches required; built artifacts are committed to the repository):

1. Open **Settings → Extensions** in your Pithagoras portal.
2. Choose **Install by name** (or **Find packages**) and enter:
   ```
   git:github.com/PHIL0000/pithagoras-organizations@main
   ```
3. Wait for Pithagoras to load the package. In the server log you should see:
   `pithagoras-org server half started (dataDir=...)`
4. Open the **Organization** page in the portal navigation (`nav.page` slot).
5. **Quick verification:**
   - Create an organization and a department, and assign two existing Pithagoras agents (assignee and reviewer must differ).
   - Run a task (via **⚡ Ask Agent** or a mission) and verify it dispatches in the assignee's native agent folder, then complete an independent review as the reviewer agent.
   - Check **Inbox & Decisions → Diagnostics, Recovery & Backup** to export a JSON backup.

All extension state is stored in SQLite inside `portal.dataDir()` — no host database tables are read or modified.
For full REST endpoints, upgrade notes, and standalone `pi --extension` usage, see [docs/portal-extension.md](docs/portal-extension.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

## Development and validation

Follow [AGENTS.md](AGENTS.md). Technical writing, code, commits, and PRs use English.
Public examples and documentation must be generic and contain no personal or
private deployment information.

The toolchain is intentionally small: TypeScript typecheck (`tsc --noEmit`),
unit tests (`node --test test/*.test.ts`), the portal build (`npm run build`),
and the M0 lifecycle/real-host check scripts. Commands are documented per
milestone. Distinguish unit tests, mocked runtime tests, and observed
native-host integration results. Never present a mock as proof of real
identity isolation or cancellation.

During bootstrap, the assigned developer may implement M0 directly in a separate
checkout. Do not claim that a manager delegated through this extension before the
native delegation capability exists and has passed its acceptance checks.

## Migration

Keep existing agent identities and credentials separate from this repository.
Back up legacy task data before cutover. Move organization/project metadata and
open work deliberately; historical chat migration is not an M0 dependency. Retire
legacy orchestration services only after the native workflow and
stop/recovery tests pass. Do not run competing schedulers against the same worker
or workspace during migration.

## License

A project license has not yet been selected. Do not copy Paperclip, pi-corp, or
other upstream implementation code without reviewing its exact license,
dependencies, required notices, and provenance. Existing public APIs may be
studied as references; this plan grants no blanket code-reuse permission.
