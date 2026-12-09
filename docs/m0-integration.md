# M0 integration plan — what the operator must do, and the minimal upstream ask

Status: the M0 prototype runs in a development checkout. It is **not**
installed into the live Pithagoras instance, and installation requires an
operator step that is outside the developer's authorization.

## What is proven so far (and what is not)

| Claim | Evidence level | Status |
| --- | --- | --- |
| Durable dispatch store, idempotency, one-active-per-worker, restart reconciliation | unit tests + lifecycle check (real SQLite, mocked driver) | done |
| Real native sessions created, session files recorded as references | real-host check on pi-coding-agent 1.1.0 | done |
| Truthful failure capture (real error text persisted, no success claim) | real-host check in credential-less sandbox | done |
| Stop path produces a recorded outcome | lifecycle check (mocked) + real-host check (recorded outcome; mid-run abort not yet exercised with a live model) | partial |
| Execution under an **assigned worker's identity** | — | **not proven; native capability missing** |
| Completion with a real model result | — | blocked on host credentials |

## Operator integration steps (bounded, reversible)

1. Choose a private data directory for the extension on the host, e.g.
   a host-private directory outside any repository (e.g. `/srv/pithagoras-org-data`).
2. Copy or clone this repository to a host path readable by the Pithagoras
   service user, and create a `node_modules` symlink to the installed
   `@earendil-works` tree (or install `@earendil-works/pi-ai` locally) so the
   extension's imports resolve.
3. Load the extension for the manager agent session, e.g.
   `pi --extension <repo>/src/index.ts`, with
   `PITHAGORAS_ORG_DATA_DIR=<data dir>` set in the service environment.
4. Create `<data dir>/workers.json` registering existing workers, e.g.
   `[{"id":"<worker>","driver":"sdk","workspace":"<allowed workspace>"}]`.
   Worker registry contents are host-local and must not be committed.
5. Run `node scripts/m0-real-host-check.ts` from the checkout on the host.
   Expected: dispatch [1] ends `completed` with a session reference and a
   real result text (credentials are available on the host), and the stop and
   restart checks pass. Record the actual session file paths as M0 evidence.
6. To prove worker-identity execution, the host orchestrator must provide one
   of the options below; until then, keep the M0 worker-identity gate open.

## Minimal upstream proposal (worker-identity dispatch)

Smallest change that would close the gap, in order of preference:

1. **Host orchestrator dispatch hook (preferred).** Expose a host-level
   operation — via the existing agent service interface or a scoped extension
   event — that starts a native session *as an existing agent identity*
   (agent home, credentials, workspace constraints owned by the host), and
   returns the native session reference. The extension would then only record
   dispatch intent and observe the returned reference; no credentials or agent
   homes pass through the extension.
2. **SDK `createAgentSession` with host-owned identity injection.** Allow the
   host process (not an in-session extension) to supply an identity/credential
   bundle for `agentDir`/`modelRuntime` when spawning sessions for other
   agents. Same security property: the bundle never crosses into extension
   code.
3. Anything else (shared OS user + separate agent dirs, CLI wrappers) is
   **not** identity isolation and must not be presented as M0 proof.

No change to sandboxing, firewall, or permissions is proposed.

## Non-goals retained

- No separate task server, no Paperclip bridge, no host database writes.
- No merge/release/license decisions from this repository.
