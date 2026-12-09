# Portal extension packaging and installation

`pithagoras-org` is packaged as a native Pithagoras portal extension. This
document describes the package layout, the build, and the installation steps
that require an operator with access to a running Pithagoras instance.

## Package layout

```
package.json        portal manifest (pithagoras.client/style/server, pi package keywords)
build.mjs           builds web/client.js, web/client.css, server.js (committed artifacts)
src/client.tsx      browser half: "Organization" nav page
src/client.css      browser-half stylesheet (bundled into web/client.css)
src/server.ts       server half: REST routes, chats.extend tools, drivers, reconciliation
src/pi-tools.ts     shared tool registration (used by both runtime modes)
src/index.ts        standalone pi extension entry (no portal required)
src/runtime/        drivers: sdk, worker-launch, portal-chats (worker identity)
src/store.ts        SQLite persistence (dispatches, events, workspace v2 schema)
src/workspace.ts    organization workspace service (orgs, departments, projects, tasks)
```

Both runtime modes share one rule set and one database layout:

- **Portal mode** (primary): installed via the portal. The server half owns
  the data in `portal.dataDir()`, registers the organization tools in every
  chat via `chats.extend`, and serves the REST routes used by the browser
  half. Dispatches can run under the assigned worker's agent identity via the
  `portal-chats` driver.
- **Standalone mode**: `pi --extension ./src/index.ts` (or a pi package that
  lists it). Tools work without the portal; state lives in
  `PITHAGORAS_ORG_DATA_DIR` (default `<package>/.data`). No browser UI and no
  worker-identity dispatch in this mode.

## Build

```bash
npm install          # dev dependencies (build tooling only)
npm run build        # -> web/client.js, web/client.css, server.js
```

The built files are **committed** on purpose: Git installs
(`git:github.com/user/repo@ref`) read the repository contents as they are.
Rebuild and commit them together with source changes.

## Installation (operator steps)

Prerequisites: a running Pithagoras instance with portal access, and the
repository reachable by the instance (public GitHub or a local mirror).

1. Open **Settings → Extensions → Find packages** (or **Install by name**).
2. Install `pithagoras-org` from the repository, e.g. by name spec
   `git:github.com/PHIL0000/pithagoras-organizations@main` (or the branch/tag of the
   revision under test; built artifacts are committed).
3. Wait for the portal to load the package; the server half logs
   `pithagoras-org server half started (dataDir=...)`.
4. Open the **Organization** page in the portal navigation (registered via the
   `nav.page` slot).
5. Smoke test (recommended, bounded; the agents must already exist in the portal):
   - create an organization and a department,
   - add two agents as members (assignee and reviewer must differ),
   - create a task, assign assignee/reviewer and a workspace that is the
     assignee's agent home (or inside it),
   - start the task: with the `portal-chats` driver registered, the dispatch
     runs in a chat in the assignee agent's folder (worker identity), and the
     native chat id is recorded as the session reference,
   - submit the independent review decision and observe the task state
     transition (`accept` → done, `request_changes` → ready, `block` →
     blocked),
   - stop a running dispatch and verify the observed outcome is `stopped`.
   If something fails, check the portal log first: a missing
   `pithagoras-org server half started` line means the server half did not
   load; `organization tools unavailable` means only the agent tools are
   missing.
6. Verify persistence across a portal restart: dispatch records, task states,
   and audit history survive; orphaned running tasks are blocked on startup
   with a restart reason (never blindly replayed).

No host database tables are read or written by this extension; all state is
inside the extension's `dataDir()`.

## REST surface (browser half ↔ server half)

All routes are under the package's portal API prefix
(`portal.api.url(...)` in the browser half):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/portal-resources` | list discovered Pithagoras host agents and project folders |
| GET | `/agents/:agentId/context` | organizational context (departments, roles, projects, missions, tasks) |
| GET/POST | `/organizations` | list / create organizations |
| GET | `/organizations/:id/overview` | snapshot of org, departments, team, projects, missions, tasks, dispatches |
| PATCH | `/organizations/:id` | update name/description/state |
| GET/POST | `/organizations/:id/departments` | list / create departments (purpose, managerAgent, parentDepartmentId) |
| PATCH/DELETE | `/departments/:id` | update department name/purpose/manager/parent/state or delete empty department (refused with sub-departments) |
| GET/POST | `/departments/:id/members` | list / assign agents with role, responsibilities, reportsToAgent |
| POST | `/organizations/:id/members` | assign an agent at organization level (no department) |
| PATCH/DELETE | `/memberships/:id` | update role/description/reportsToAgent/departmentId (reassignment) or remove membership |
| GET | `/workspaces` | portal folders (agents/projects) with their chats, for the Workspaces & Ordner view |
| GET/POST | `/workspaces/order` | saved per-organization folder display order |
| GET/POST | `/projects` | list / create projects (department, workspaceRef, description) |
| PATCH/DELETE | `/projects/:id` | update project metadata, department, workspaceRef, state, or delete |
| GET/POST | `/projects/:id/members` | list / assign organization agents to a project team |
| PATCH/DELETE | `/project-memberships/:id` | update project role/description or remove from project |
| GET/POST | `/missions` | list / create missions and goals (org/department/project scoped) |
| PATCH/DELETE | `/missions/:id` | update mission goal, criteria, manager, state, or delete |
| GET/POST | `/tasks` | list / create tasks (project + mission scoped) |
| GET/DELETE | `/tasks/:id` | task + reviews + dispatches + audit + next action, or delete non-running task |
| POST | `/tasks/:id/assign` | assign assignee/reviewer/project/mission/workspace |
| POST | `/tasks/:id/start` | dispatch a ready task |
| POST | `/tasks/:id/review` | submit independent review decision |
| POST | `/tasks/:id/transition` | manual-safe transition (ready/blocked/cancelled) |
| GET | `/dispatches`, `/dispatches/:id` | dispatch records and history |
| POST | `/dispatches/:id/stop` | request a verified stop |

All state-changing routes enforce the same server-side rules as the agent
tools: organization scoping, independent review (reviewer ≠ assignee),
membership requirements, workspace boundaries, and the manual-transition
whitelist.

## Sidebar folder grouping — verified limit and minimal upstream proposal

Verified against `@pithagoras/extension-api` 0.3.0 (`index.d.ts` `SlotMap`):
the portal's left sidebar (host folder/agent list) offers **no extension slot**
to regroup, reorder, or annotate its entries. Available slots are chat panels,
chat header actions, nav pages, settings pages, voice slots, and chat-internal
slots only. The host core is not patched.

Instead, this extension provides its own **"Workspaces & Ordner"** view on the
Organization page: all portal-listed agent and project folders (via the server
half's `/workspaces` route, which adds each folder's chats), grouped by
organization/department, with a saved per-organization display order (up/down
reordering, persisted in the extension's own SQLite store) and Open Chat links.

**Minimal upstream proposal** (if real sidebar grouping is ever wanted): add a
`sidebar.folder` slot (or a `folders.decorate(folderId) → { group?, order? }`
hook) to the portal's sidebar, letting installed extensions propose a group
label and sort order for host folders without the portal re-implementing
grouping logic. Until then, no host changes are made.

## Workers (portal mode)

Every **agent home** the portal lists (`portal.folders.list()`, kind `agent`)
is a worker automatically: worker id = agent name, driver `portal-chats`,
workspace boundary = the agent's home folder. No `workers.json` is needed.
An optional `<dataDir>/workers.json` entry with the same id overrides the
derived one (for example to point `config.agentFolder` elsewhere).

Consequences to keep in mind:

- A task's **workspace must be the assignee's agent home or a folder inside
  it**; otherwise start is rejected with "outside the worker boundary".
- The `portal-chats` driver starts the worker chat in the agent's folder. The
  validated task workspace is a server-side boundary check and a record, not a
  directory the portal sandbox switches to.
- The in-process `sdk` driver is not registered in portal mode (it would run
  in the portal's own identity, not the worker's).

If a worker cannot be resolved, dispatch fails with an explicit error — the
driver never guesses an identity and never broadens permissions. The portal
sandbox decides what the worker's session can reach.

## Agent tools: who may do what

- **Worker chats** (started by the `portal-chats` driver, title prefix
  `org-task `) get read-only tools only (`org_status`, `org_list`,
  `dept_list`, `membership_list`, `project_list`, `task_list`, `task_detail`).
  They cannot start, review, assign, transition or administer anything.
- **Other chats** get the full tool set. `task_review` takes the reviewer
  identity from the portal runtime (`chats.owner`: the agent whose home the
  chat runs in) and refuses a different `reviewerAgent`, or any chat whose
  identity is not an agent home (for example a project folder).
- The **Organization page** is operated by the portal user, who chooses the
  reviewer agent in the form. REST routes are served through the portal; whether
  a sandboxed agent can reach them must be checked on the live instance (open
  item for the install test).
- If the pi helper packages cannot be resolved by the installed package, the
  agent tools are missing in chats (the portal log says
  `organization tools unavailable: ...`); the Organization page keeps working.
