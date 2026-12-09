# M0 API survey — supported Pithagoras/Pi interfaces

Survey date: 2026-12-08 (UTC). All facts below were read from the actually
installed packages, not from upstream documentation alone.

## Installed runtime (pinned)

| Component | Version | Location |
| --- | --- | --- |
| `@earendil-works/pi-coding-agent` | **1.1.0** | `<installation>/node_modules/@earendil-works/pi-coding-agent` |
| Node.js | v22.23.5 (runs `.ts` via native type stripping; `node:sqlite` available, experimental warning) | host |
| Sibling packages | `pi-agent-core`, `pi-ai`, `pi-tui`, `pi-mcp`, `chord` — all 1.1.0 | same tree |

The M0 prototype is built and tested against exactly these versions.

## Extension API surface used by this prototype (verified in `dist/core/extensions/types.d.ts`)

- `ExtensionAPI.registerTool(defineTool(...))` — model-callable tools with
  TypeBox parameters, `content` + `details` results.
- `ExtensionAPI.registerCommand`, `pi.on("session_start" | "session_shutdown")`.
- `ExtensionContext`: `cwd`, `sessionManager` (read-only), `modelRegistry`,
  `abort()`, `isIdle()`.
- `pi.sendMessage()` for user-visible reconciliation notices.
- Extensions load as direct TypeScript via jiti (`pi --extension ./src/index.ts`);
  no compile step required. Verified: the prototype extension loads and its
  factory runs (creates its SQLite database) with no extension errors.

## SDK surface used by the runtime adapter (verified in `dist/core/sdk.d.ts`)

- `createAgentSession(options)` with `cwd`, `agentDir`, `tools` allowlist,
  `sessionManager`, `noTools`. Returns a persistent `AgentSession`.
- `SessionManager.create(cwd)` — file-backed sessions; `session.sessionFile`
  gives the native session reference recorded by the adapter.
- `session.prompt()` resolves after the run; `session.abort()` stops active
  work; `session.getLastAssistantText()` returns the final assistant text;
  `session.dispose()` cleans up.
- `agent_settled` session event marks "Pi will not continue automatically".

## Pithagoras portal API survey (2026-12-09, UTC)

The public repositories `thecodacus/pithagoras` and
`prometheion/pithagoras-extensions` were studied in temporary checkouts
**outside** this repository, per their README/AGENTS.md: only public API
types and the manifest contract were read; no implementation code was copied.
Both repositories are licensed **Apache-2.0**; this project remains
Apache-2.0 and compatible.

Studied surfaces (from `packages/extension-api` 0.3.0 typings and the portal
docs `guide/extensions.md`, `guide/extension-ui.md`):

- **Manifest contract** (`package.json`): `type: "module"`,
  `keywords: ["pi-package", ...]`, optional `pi: { extensions, skills,
  prompts, themes }`, and the portal half `pithagoras: { client, style,
  server }`. Git installs (`git:github.com/user/repo@v1`) read the repository
  as it is, so **built artifacts (`web/`, `server.js`) must be committed**.
- **Browser half** (`Portal`): `slots.register(slot, entry)` with slots
  including `nav.page` (`{ id, title, icon?, useShown?, component }`),
  `settings.page`, `chat.*` slots; `navigate`, `useLocation`, `ui`,
  `api.json`/`api.url`, i18n helpers. React is provided by the portal.
- **Server half** (`ServerPortal`): `dataDir()` (per-extension directory,
  host-verified in `core/server/src/extension-data.ts`), Express `router`
  with `portal.http.json()`, `chats.extend` (pi tools from the server half),
  and `folders`.
- **Build**: `buildExtension({ dir, server })` from
  `@pithagoras/extension-api/build` bundles `src/client.tsx` →
  `web/client.js` + `web/client.css` and `src/server.ts` → `server.js`
  (packages external). Tailwind optional; plain CSS used here.

### Gap resolution via the portal API

1. **`dataDir()` — resolved in portal mode.** `ServerPortal.dataDir()` gives
   the extension a private, host-managed data directory. Standalone pi mode
   still uses `PITHAGORAS_ORG_DATA_DIR` (default `<package>/.data`).
2. **Worker-identity execution — resolved in portal mode.**
   `portal.chats.start({ folder, title })` starts a task chat in an agent's
   folder; the portal's sandbox runs such a session **as the agent whose home
   the workspace belongs to** (verified against `core/server/src/child-chats.ts`).
   Combined with `chats.prompt` (observed `done`/`stopped`/`error` + answer),
   `chats.abort` (verified stop), `chats.owner` (identity verification) and
   `chats.lastAnswer` (restart-surviving inspection), this is the native
   worker-identity dispatch path. Implemented as `PortalChatsDriver`
   (`src/runtime/portal-chats-driver.ts`). The pi-coding-agent 1.1.0 SDK alone
   still cannot do this; the portal is the required host surface.
3. **Web UI — resolved in portal mode.** `nav.page` slot registration gives
   the M1 organization UI as a native Pithagoras page
   (`src/client.tsx`). Acceptance still requires a live portal installation.

Remaining limits (unchanged): the development sandbox has no provider
credentials and no portal installation, so portal-mode behavior is verified by
contract/type checks and unit tests only, not live; and the sandbox credential
isolation note below still applies to standalone runs.

## Gaps relevant to M0 (documented, not worked around)

1. **No extension-provided `dataDir()` in pi-coding-agent 1.1.0.** Resolved in
   portal mode via `ServerPortal.dataDir()`; standalone mode keeps
   `PITHAGORAS_ORG_DATA_DIR` (default `<package>/.data`).
2. **No native cross-identity dispatch in pi-coding-agent 1.1.0.** Resolved in
   portal mode via `chats.start` in an agent folder (sandbox runs the session
   as that agent). Standalone mode still cannot dispatch under another agent's
   identity; see [m0-integration.md](m0-integration.md).
3. **No web UI hook in pi-coding-agent 1.1.0.** Resolved in portal mode via
   the `nav.page` slot; standalone mode stays tool-based.
4. **Sandbox credential isolation.** In a credential-less development sandbox, nested model
   runs fail with "No API key found for the selected model" because provider
   credentials are not exposed to the sandbox. The prototype records this
   truthfully as a `failed` outcome with the real error and a real session
   reference; it never claims success.

## Verification commands (reproducible)

```bash
# Unit tests (store + service rules, mocked driver, real SQLite)
node --test test/*.test.ts

# M0 lifecycle check (mocked runtime, real store): PASS expected
node scripts/m0-lifecycle-check.ts

# M0 real-host check (real SDK sessions, real error capture, restart inspection)
node scripts/m0-real-host-check.ts

# Extension load check (factory runs, DB created; model call fails without credentials)
pi --extension ./src/index.ts -p "ping"
```
