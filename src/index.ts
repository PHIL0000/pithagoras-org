/**
 * pithagoras-org standalone pi extension entry.
 *
 * Registers the organization tools (M0 dispatch proof tools and the M1
 * organization workspace tools) for use inside a Pi session without the
 * Pithagoras portal. The portal extension mode (src/server.ts + src/client.tsx)
 * registers the same tools via `chats.extend` and adds the browser UI; this
 * entry keeps the extension usable in plain Pi (SDK/dev mode).
 *
 * State is persisted in SQLite under PITHAGORAS_ORG_DATA_DIR (default:
 * <package>/.data). The extension never touches host database tables.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { OrgStore } from "./store.ts";
import { DispatchService } from "./service.ts";
import { WorkspaceService } from "./workspace.ts";
import { SdkDriver } from "./runtime/sdk-driver.ts";
import { WorkerLaunchDriver } from "./runtime/worker-launch-driver.ts";
import { registerOrgTools } from "./pi-tools.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function dataDir(): string {
	return process.env["PITHAGORAS_ORG_DATA_DIR"] ?? path.join(PACKAGE_ROOT, ".data");
}

export default function (pi: ExtensionAPI) {
	const store = new OrgStore(dataDir());
	const service = new DispatchService({
		store,
		drivers: [new SdkDriver(), new WorkerLaunchDriver()],
		// Trusted runtime identity: the process user, not a model-supplied name.
		actor: `os-user:${process.env["USER"] ?? "unknown"}`,
	});
	const workspaceService = new WorkspaceService({ store, actor: service.actorLabel(), dispatchService: service });

	const reconciled = service.reconcileOnStartup();
	const reconciledTasks = workspaceService.reconcileTasksOnStartup();
	if (reconciled.length > 0 || reconciledTasks.length > 0) {
		pi.sendMessage({
			customType: "pithagoras-org-reconcile",
			content: `pithagoras-org: restart reconciliation — ${reconciled.length} dispatch(es) marked uncertain, ${reconciledTasks.length} task(s) marked blocked. Inspect before re-dispatch.`,
			display: true,
		});
	}

	registerOrgTools(pi, { store, workspaceService, dispatchService: service }, { Type, defineTool });

	pi.on("session_shutdown", () => {
		store.close();
	});
}
