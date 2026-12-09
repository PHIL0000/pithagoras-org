/**
 * pithagoras-org server half (Pithagoras portal extension).
 *
 * Runs once for all chats. Provides:
 * - the organization workspace (organizations, departments, memberships,
 *   projects, tasks) persisted in the extension's own `dataDir()`,
 * - REST routes for the browser half (Settings/pages),
 * - the organization tools in every chat's pi via `chats.extend`, backed by
 *   the same persisted state,
 * - execution through the registered runtime drivers, including the
 *   portal-chats driver that runs dispatches under the assigned worker's
 *   agent identity (the M0 worker-identity path).
 *
 * No host database is touched; all state lives in `portal.dataDir()`.
 */

import path from "node:path";
import type { ServerPortal } from "@pithagoras/extension-api/server";
import { OrgStore } from "./store.ts";
import { DispatchService } from "./service.ts";
import { WorkspaceService } from "./workspace.ts";
import { WorkerLaunchDriver } from "./runtime/worker-launch-driver.ts";
import { PortalChatsDriver, WORKER_CHAT_TITLE_PREFIX } from "./runtime/portal-chats-driver.ts";
import { registerOrgTools, type PiLibs } from "./pi-tools.ts";
import type { MissionState, TaskState } from "./schema-v2.ts";

export default function (portal: ServerPortal) {
	const dataDir = portal.dataDir();
	const store = new OrgStore(dataDir);
	// Every agent home is a worker that runs under its own identity through the
	// portal-chats driver. Portal-registered project folders are approved
	// secondary workspace roots; entries in workers.json with the same id override.
	store.setWorkerProvider(() => {
		const allFolders = portal.folders.list();
		const projectRoots = allFolders.filter((folder) => folder.kind === "project").map((folder) => folder.path);
		return allFolders
			.filter((folder) => folder.kind === "agent")
			.map((folder) => ({
				id: folder.name,
				driver: "portal-chats",
				workspace: folder.path,
				allowedWorkspaces: projectRoots,
				config: { agentFolder: folder.path },
			}));
	});
	const portalChatsDriver = new PortalChatsDriver(portal);
	const service = new DispatchService({
		store,
		// The in-process "sdk" driver is deliberately not registered here: it runs
		// in the portal's own identity, which is not worker identity.
		drivers: [new WorkerLaunchDriver(), portalChatsDriver],
		actor: `portal:${portal.extension}/os-user:${process.env["USER"] ?? "unknown"}`,
	});
	const workspaceService = new WorkspaceService({ store, actor: service.actorLabel(), dispatchService: service });

	// Startup reconciliation: dispatches and tasks left non-terminal by a
	// crash are marked uncertain/blocked, never blindly replayed.
	const reconciledDispatches = service.reconcileOnStartup();
	const reconciledTasks = workspaceService.reconcileTasksOnStartup();
	if (reconciledDispatches.length > 0 || reconciledTasks.length > 0) {
		portal.log(
			`restart reconciliation: ${reconciledDispatches.length} dispatch(es) uncertain, ${reconciledTasks.length} task(s) blocked`,
		);
	}

	// The organization tools in every chat's pi, sharing this state.
	// The pi helper packages are imported lazily: if the package cannot resolve
	// them, only the agent tools are missing (logged), not the whole extension.
	let libsPromise: Promise<PiLibs> | undefined;
	const loadLibs = (): Promise<PiLibs> => {
		libsPromise ??= Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent")]).then(
			([ai, agent]) => ({ Type: ai.Type, defineTool: agent.defineTool }),
		);
		return libsPromise;
	};
	portal.chats.extend(async (pi, chat) => {
		const libs = await loadLibs().catch((error: unknown) => {
			portal.log(`organization tools unavailable: ${errorMessage(error)}`);
			throw error;
		});
		// A worker chat started by the portal-chats driver may only read: it must
		// not start, review, assign or administer anything.
		const workerChat = chat.title.startsWith(WORKER_CHAT_TITLE_PREFIX);
		registerOrgTools(pi, { store, workspaceService, dispatchService: service }, libs, {
			readOnly: workerChat,
			// Review identity comes from the portal runtime (whose chat this is),
			// never from a model-supplied name. Only an agent's own home counts.
			trustedAgent: () => {
				const owner = portal.chats.owner(chat.id);
				return owner && owner.kind === "agent" ? owner.name : undefined;
			},
		});
	});

	const router = portal.router;
	const json = portal.http.json();

	// --- portal host resources (existing agents & workspace folders) -----------

	router.get("/portal-resources", (_req, res) => {
		const folders = portal.folders.list();
		const agents = folders
			.filter((folder) => folder.kind === "agent" && folder.name.trim() !== "")
			.map((folder) => ({
				id: folder.name.trim(),
				name: folder.name.trim(),
				path: folder.path,
				home: Boolean(folder.home),
				newChats: Boolean(folder.newChats),
			}));
		const projectFolders = folders
			.filter((folder) => folder.kind === "project")
			.map((folder) => ({
				name: folder.name,
				path: folder.path,
			}));
		res.json({ agents, projectFolders });
	});

	router.get("/agents/:agentId/context", (req, res) => {
		res.json(workspaceService.getAgentContext(String(req.params.agentId)));
	});

	router.post("/agents/:agentId/chat", json, (req, res) => {
		try {
			const agentId = String(req.params.agentId ?? "").trim();
			if (!agentId) {
				res.status(400).json({ error: "Agent id is required." });
				return;
			}
			const folder = portal.folders.list().find((entry) => entry.kind === "agent" && entry.name === agentId);
			if (!folder) {
				res.status(404).json({ error: `Agent '${agentId}' has no home folder in the portal.` });
				return;
			}
			const title = typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title.trim() : `Direct: ${agentId}`;
			const chat = portal.chats.start({ folder: folder.path, title });
			const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
			if (message) {
				void portal.chats.prompt(chat.id, message).catch((error: unknown) => {
					portal.log(`direct agent chat prompt failed (${chat.id}): ${errorMessage(error)}`);
				});
			}
			res.json({ chatId: chat.id, workspace: folder.path });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/agents/:agentId/quick-task", json, (req, res) => {
		try {
			const agentId = String(req.params.agentId ?? "").trim();
			const organizationId = String(req.body?.organizationId ?? "").trim();
			const title = String(req.body?.title ?? "").trim();
			const description = typeof req.body?.description === "string" ? req.body.description.trim() : undefined;
			const projectId = typeof req.body?.projectId === "string" && req.body.projectId.trim() ? req.body.projectId.trim() : undefined;
			const reviewerAgent = typeof req.body?.reviewerAgent === "string" && req.body.reviewerAgent.trim() ? req.body.reviewerAgent.trim() : undefined;
			const startNow = req.body?.startNow !== false;

			if (!agentId) {
				res.status(400).json({ error: "Agent id is required." });
				return;
			}
			if (!organizationId) {
				res.status(400).json({ error: "organizationId is required." });
				return;
			}
			const task = workspaceService.createTask({
				organizationId,
				projectId,
				title: title || `Task for ${agentId}`,
				description,
				assigneeAgentId: agentId,
				reviewerAgentId: reviewerAgent,
			});

			let started = false;
			if (startNow && task.assigneeAgentId && task.reviewerAgentId) {
				started = true;
				void workspaceService.startTask(task.id).catch((error: unknown) => {
					portal.log(`quick-task start failed (${task.id}): ${errorMessage(error)}`);
				});
			}
			res.json({ task, started });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- workspaces & folders ("Workspaces & Ordner") ---------------------------
	//
	// The portal's left sidebar offers no extension slot to regroup or reorder
	// its host folder list (verified against @pithagoras/extension-api
	// index.d.ts SlotMap), so this view lists the portal's agent and project
	// folders with their chats, grouped by organization/department in the
	// browser half, with a saved display order per organization.
	router.get("/workspaces", (_req, res) => {
		const folders = portal.folders.list().map((folder) => {
			let chats: Array<{ id: string; title: string; status: string }> = [];
			try {
				chats = portal.chats.inFolder(folder.path).map((chat) => ({ id: chat.id, title: chat.title, status: chat.status }));
			} catch {
				chats = [];
			}
			return {
				name: folder.name,
				path: folder.path,
				kind: folder.kind,
				home: Boolean(folder.home),
				newChats: Boolean(folder.newChats),
				chats,
			};
		});
		res.json({ folders });
	});

	router.post("/workspaces/order", json, (req, res) => {
		try {
			const organizationId = String(req.body?.organizationId ?? "");
			const order = req.body?.order;
			if (!Array.isArray(order) || !order.every((entry) => typeof entry === "string")) {
				res.status(400).json({ error: "order must be an array of folder paths." });
				return;
			}
			if (!workspaceService.getOrganization(organizationId)) {
				res.status(404).json({ error: "Unknown organization." });
				return;
			}
			store.setFolderOrder(organizationId, order as string[]);
			res.json({ saved: order.length });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/workspaces/order", (req, res) => {
		const organizationId = String(req.query.organizationId ?? "");
		res.json({ order: store.getFolderOrder(organizationId) });
	});

	// --- organizations ---------------------------------------------------------

	router.get("/organizations", (_req, res) => {
		res.json({ organizations: workspaceService.listOrganizations() });
	});

	router.get("/organizations/:id/audit", (req, res) => {
		try {
			const limit = req.query.limit ? Number(req.query.limit) : 150;
			res.json({ events: workspaceService.listOrganizationAudit(String(req.params.id), Number.isFinite(limit) ? limit : 150) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/organizations/:id/overview", (req, res) => {
		const orgId = String(req.params.id);
		const organization = workspaceService.getOrganization(orgId);
		if (!organization) {
			res.status(404).json({ error: "Unknown organization." });
			return;
		}
		const departments = workspaceService.listDepartments(orgId);
		const memberships = workspaceService.listOrganizationMemberships(orgId);
		const projects = workspaceService.listProjects(orgId);
		const projectMemberships = workspaceService.listOrganizationProjectMemberships(orgId);
		const missions = workspaceService.listMissions({ organizationId: orgId });
		const tasks = workspaceService.listTasks({ organizationId: orgId });
		const taskIds = new Set(tasks.map((task) => task.id));
		const dispatches = service.listDispatches().filter((dispatch) => dispatch.taskId && taskIds.has(dispatch.taskId));
		const approvals = workspaceService.listApprovals({ organizationId: orgId });
		const agentBudgets = workspaceService.listAgentBudgets(orgId);
		const routines = workspaceService.listRoutines(orgId);
		res.json({
			organization,
			departments,
			memberships,
			projects,
			projectMemberships,
			missions,
			tasks,
			dispatches,
			approvals,
			agentBudgets,
			routines,
		});
	});

	router.post("/organizations", json, (req, res) => {
		try {
			const org = workspaceService.createOrganization(String(req.body?.name ?? ""), req.body?.description);
			res.json({ organization: org });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/organizations/:id", json, (req, res) => {
		try {
			const body = requireBody(req.body);
			const org = workspaceService.updateOrganization(String(req.params.id), {
				name: body.name as string | undefined,
				description: body.description as string | null | undefined,
				state: body.state as string | undefined,
			});
			res.json({ organization: org });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- departments -------------------------------------------------------------

	router.get("/organizations/:id/departments", (req, res) => {
		res.json({ departments: workspaceService.listDepartments(String(req.params.id)) });
	});

	router.post("/organizations/:id/departments", json, (req, res) => {
		try {
			const department = workspaceService.createDepartment(
				String(req.params.id),
				String(req.body?.name ?? ""),
				req.body?.purpose,
				req.body?.managerAgent,
				req.body?.parentDepartmentId,
			);
			res.json({ department });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/departments/:id", json, (req, res) => {
		try {
			const body = requireBody(req.body);
			const department = workspaceService.updateDepartment(String(req.params.id), {
				name: body.name as string | undefined,
				purpose: body.purpose as string | null | undefined,
				managerAgentId: body.managerAgent as string | null | undefined,
				parentDepartmentId: body.parentDepartmentId as string | null | undefined,
				state: body.state as string | undefined,
			});
			res.json({ department });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/departments/:id", (req, res) => {
		try {
			workspaceService.deleteDepartment(String(req.params.id));
			res.json({ deleted: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- memberships ----------------------------------------------------------------

	router.get("/departments/:id/members", (req, res) => {
		res.json({ memberships: workspaceService.listMemberships(String(req.params.id)) });
	});

	router.post("/departments/:id/members", json, (req, res) => {
		try {
			const membership = workspaceService.addMembership(
				String(req.body?.agentId ?? ""),
				String(req.params.id),
				req.body?.role,
				req.body?.description,
				{ reportsToAgentId: req.body?.reportsToAgent },
			);
			res.json({ membership });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// Organization-level membership: assign an agent to the organization
	// directly (staff / exec / org pool) without a department. The agent can be
	// assigned to a department at any later time via PATCH /memberships/:id.
	router.post("/organizations/:id/members", json, (req, res) => {
		try {
			const membership = workspaceService.addMembership(
				String(req.body?.agentId ?? ""),
				null,
				req.body?.role,
				req.body?.description,
				{ organizationId: String(req.params.id), reportsToAgentId: req.body?.reportsToAgent },
			);
			res.json({ membership });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/memberships/:id", json, (req, res) => {
		try {
			const membership = workspaceService.updateMembership(String(req.params.id), {
				role: req.body?.role,
				description: req.body?.description,
				reportsToAgentId: req.body?.reportsToAgent,
				departmentId: req.body?.departmentId,
			});
			res.json({ membership });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/memberships/:id", (req, res) => {
		try {
			workspaceService.removeMembership(String(req.params.id));
			res.json({ removed: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- projects --------------------------------------------------------------------

	router.get("/projects", (req, res) => {
		res.json({ projects: workspaceService.listProjects(req.query.organizationId ? String(req.query.organizationId) : undefined) });
	});

	router.post("/projects", json, (req, res) => {
		try {
			const project = workspaceService.createProject(
				String(req.body?.organizationId ?? ""),
				String(req.body?.name ?? ""),
				String(req.body?.departmentId ?? ""),
				req.body?.workspaceRef,
				req.body?.description,
			);
			res.json({ project });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/projects/:id", json, (req, res) => {
		try {
			const body = requireBody(req.body);
			const project = workspaceService.updateProject(String(req.params.id), {
				name: body.name as string | undefined,
				description: body.description as string | null | undefined,
				responsibleDepartmentId: body.departmentId as string | undefined,
				workspaceRef: body.workspaceRef as string | null | undefined,
				state: body.state as string | undefined,
			});
			res.json({ project });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/projects/:id", (req, res) => {
		try {
			workspaceService.deleteProject(String(req.params.id));
			res.json({ deleted: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/projects/:id/members", (req, res) => {
		res.json({ memberships: workspaceService.listProjectMemberships(String(req.params.id)) });
	});

	router.post("/projects/:id/members", json, (req, res) => {
		try {
			const membership = workspaceService.addProjectMembership(
				String(req.params.id),
				String(req.body?.agentId ?? ""),
				req.body?.role,
				req.body?.description,
			);
			res.json({ membership });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/project-memberships/:id", json, (req, res) => {
		try {
			const membership = workspaceService.updateProjectMembership(String(req.params.id), {
				role: req.body?.role,
				description: req.body?.description,
			});
			res.json({ membership });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/project-memberships/:id", (req, res) => {
		try {
			workspaceService.removeProjectMembership(String(req.params.id));
			res.json({ removed: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- missions / goals ------------------------------------------------------------

	router.get("/missions", (req, res) => {
		res.json({
			missions: workspaceService.listMissions({
				organizationId: req.query.organizationId ? String(req.query.organizationId) : undefined,
				departmentId: req.query.departmentId ? String(req.query.departmentId) : undefined,
				projectId: req.query.projectId ? String(req.query.projectId) : undefined,
				state: req.query.state ? (String(req.query.state) as MissionState) : undefined,
			}),
		});
	});

	router.post("/missions", json, (req, res) => {
		try {
			const mission = workspaceService.createMission({
				organizationId: String(req.body?.organizationId ?? ""),
				departmentId: req.body?.departmentId,
				projectId: req.body?.projectId,
				title: String(req.body?.title ?? ""),
				goal: String(req.body?.goal ?? ""),
				acceptanceCriteria: req.body?.acceptanceCriteria,
				managerAgentId: req.body?.managerAgent,
				maxTasks: typeof req.body?.maxTasks === "number" ? req.body.maxTasks : undefined,
				maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : undefined,
				requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : undefined,
				budgetTokens: typeof req.body?.budgetTokens === "number" ? req.body.budgetTokens : undefined,
			});
			res.json({ mission });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/missions/:id", json, (req, res) => {
		try {
			const body = requireBody(req.body);
			const mission = workspaceService.updateMission(String(req.params.id), {
				title: body.title as string | undefined,
				goal: body.goal as string | undefined,
				acceptanceCriteria: body.acceptanceCriteria as string | null | undefined,
				departmentId: body.departmentId as string | null | undefined,
				projectId: body.projectId as string | null | undefined,
				managerAgentId: body.managerAgent as string | null | undefined,
				state: body.state as MissionState | undefined,
				maxTasks: typeof body.maxTasks === "number" ? body.maxTasks : undefined,
				maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : undefined,
				summary: body.summary as string | null | undefined,
				requireApproval: typeof body.requireApproval === "boolean" ? body.requireApproval : undefined,
				budgetTokens: body.budgetTokens === null ? null : typeof body.budgetTokens === "number" ? body.budgetTokens : undefined,
			});
			res.json({ mission });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/missions/:id/run", json, async (req, res) => {
		try {
			const maxSteps = typeof req.body?.maxSteps === "number" ? req.body.maxSteps : undefined;
			const result = await workspaceService.runMission(String(req.params.id), { maxSteps });
			res.json(result);
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/missions/:id", (req, res) => {
		try {
			workspaceService.deleteMission(String(req.params.id));
			res.json({ deleted: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- tasks ------------------------------------------------------------------------

	router.get("/tasks", (req, res) => {
		res.json({
			tasks: workspaceService.listTasks({
				organizationId: req.query.organizationId ? String(req.query.organizationId) : undefined,
				projectId: req.query.projectId ? String(req.query.projectId) : undefined,
				missionId: req.query.missionId ? String(req.query.missionId) : undefined,
				state: req.query.state ? (String(req.query.state) as TaskState) : undefined,
			}),
		});
	});

	router.post("/tasks", json, (req, res) => {
		try {
			const task = workspaceService.createTask({
				organizationId: String(req.body?.organizationId ?? ""),
				projectId: req.body?.projectId,
				missionId: req.body?.missionId,
				title: String(req.body?.title ?? ""),
				description: req.body?.description,
				assigneeAgentId: req.body?.assigneeAgent,
				reviewerAgentId: req.body?.reviewerAgent,
				workspace: req.body?.workspace,
				dependsOnTaskId: req.body?.dependsOnTaskId,
				maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : undefined,
				requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : undefined,
			});
			res.json({ task });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/tasks/:id", (req, res) => {
		const task = workspaceService.getTask(String(req.params.id));
		if (!task) {
			res.status(404).json({ error: "Unknown task." });
			return;
		}
		res.json({
			task,
			nextRequiredAction: workspaceService.nextRequiredAction(task),
			reviews: workspaceService.listTaskReviews(task.id),
			dispatches: store.listDispatchesByTask(task.id),
			audit: workspaceService.listAudit("task", task.id),
		});
	});

	router.post("/tasks/:id/assign", json, (req, res) => {
		try {
			const task = workspaceService.assignTask(String(req.params.id), {
				assigneeAgentId: req.body?.assigneeAgent,
				reviewerAgentId: req.body?.reviewerAgent,
				projectId: req.body?.projectId,
				missionId: req.body?.missionId,
				workspace: req.body?.workspace,
				dependsOnTaskId: req.body?.dependsOnTaskId,
				maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : undefined,
				requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : undefined,
			});
			res.json({ task });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/tasks/:id/start", json, async (req, res) => {
		try {
			const result = await workspaceService.startTask(String(req.params.id), req.body?.prompt);
			res.json(result);
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/tasks/:id/review", json, (req, res) => {
		try {
			const decision = String(req.body?.decision ?? "");
			if (!["accept", "request_changes", "block"].includes(decision)) {
				res.status(400).json({ error: "Invalid decision." });
				return;
			}
			const review = workspaceService.submitReview(
				String(req.params.id),
				String(req.body?.reviewerAgent ?? ""),
				decision as "accept" | "request_changes" | "block",
				req.body?.note,
			);
			res.json({ review });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/tasks/:id/transition", json, (req, res) => {
		try {
			const task = workspaceService.transitionTask(
				String(req.params.id),
				String(req.body?.to ?? "") as TaskState,
				req.body?.reason,
			);
			res.json({ task });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/tasks/:id", (req, res) => {
		try {
			workspaceService.deleteTask(String(req.params.id));
			res.json({ deleted: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- dispatches -------------------------------------------------------------------

	router.get("/dispatches", (_req, res) => {
		res.json({ dispatches: service.listDispatches() });
	});

	router.get("/dispatches/:id", (req, res) => {
		const record = service.getDispatch(String(req.params.id));
		if (!record) {
			res.status(404).json({ error: "Unknown dispatch." });
			return;
		}
		res.json({ dispatch: record });
	});

	router.post("/dispatches/:id/stop", async (req, res) => {
		try {
			const stopped = await service.stop(String(req.params.id));
			const record = stopped ? await service.waitUntilSettled(String(req.params.id), 10_000) : service.getDispatch(String(req.params.id));
			res.json({ stopRequested: stopped, dispatch: record ?? null });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/dispatches/:id/resolve", json, (req, res) => {
		try {
			const resolution = String(req.body?.resolution ?? "");
			if (resolution !== "failed" && resolution !== "stopped") {
				res.status(400).json({ error: "resolution must be 'failed' or 'stopped'." });
				return;
			}
			const actor = portal.http.person?.(req)?.name;
			const dispatch = workspaceService.resolveDispatch(String(req.params.id), resolution, req.body?.note, actor);
			res.json({ dispatch });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// --- M3 hardening: backup/export, restore, diagnostics --------------------------

	router.get("/export", (_req, res) => {
		res.json(workspaceService.exportSnapshot());
	});

	router.post("/restore", json, (req, res) => {
		try {
			const actor = portal.http.person?.(req)?.name;
			const result = workspaceService.restoreSnapshot(req.body, actor);
			res.json(result);
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/diagnostics", (req, res) => {
		const orgId = req.query.organizationId ? String(req.query.organizationId) : undefined;
		res.json(workspaceService.getDiagnostics(orgId));
	});

	// --- approvals, budgets & routines ---------------------------------------------

	router.get("/organizations/:id/approvals", (req, res) => {
		const state = req.query.state ? (String(req.query.state) as "pending" | "approved" | "rejected") : undefined;
		res.json({ approvals: workspaceService.listApprovals({ organizationId: String(req.params.id), state }) });
	});

	router.post("/organizations/:id/approvals", json, (req, res) => {
		try {
			const actor = portal.http.person?.(req)?.name;
			const approval = workspaceService.requestApproval({
				organizationId: String(req.params.id),
				entityType: String(req.body?.entityType ?? "custom"),
				entityId: String(req.body?.entityId ?? "manual"),
				action: String(req.body?.action ?? "manual_gate"),
				title: String(req.body?.title ?? ""),
				details: req.body?.details,
				requiredApprover: req.body?.requiredApprover,
				requestedBy: actor,
			});
			res.json({ approval });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/approvals/:id/decide", json, (req, res) => {
		try {
			const actor = portal.http.person?.(req)?.name;
			const decision = String(req.body?.decision ?? "") as "approved" | "rejected";
			const approval = workspaceService.decideApproval(String(req.params.id), decision, req.body?.note, actor);
			res.json({ approval });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/organizations/:id/budgets", (req, res) => {
		res.json({ budgets: workspaceService.listAgentBudgets(String(req.params.id)) });
	});

	router.post("/organizations/:id/budgets", json, (req, res) => {
		try {
			const maxTokens = req.body?.maxTokens === null || req.body?.maxTokens === "" ? null : Number(req.body?.maxTokens);
			const budget = workspaceService.setAgentBudget(String(req.params.id), String(req.body?.agentId ?? ""), maxTokens);
			res.json({ budget });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.get("/organizations/:id/routines", (req, res) => {
		res.json({ routines: workspaceService.listRoutines(String(req.params.id)) });
	});

	router.post("/organizations/:id/routines", json, (req, res) => {
		try {
			const routine = workspaceService.createRoutine({
				organizationId: String(req.params.id),
				departmentId: req.body?.departmentId,
				projectId: req.body?.projectId,
				title: String(req.body?.title ?? ""),
				prompt: String(req.body?.prompt ?? ""),
				assigneeAgentId: String(req.body?.assigneeAgentId ?? ""),
				reviewerAgentId: String(req.body?.reviewerAgentId ?? ""),
				intervalMinutes: Number(req.body?.intervalMinutes ?? 60),
				enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : true,
			});
			res.json({ routine });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.patch("/routines/:id", json, (req, res) => {
		try {
			const body = requireBody(req.body);
			const routine = workspaceService.updateRoutine(String(req.params.id), {
				title: body.title as string | undefined,
				prompt: body.prompt as string | undefined,
				assigneeAgentId: body.assigneeAgentId as string | undefined,
				reviewerAgentId: body.reviewerAgentId as string | undefined,
				intervalMinutes: typeof body.intervalMinutes === "number" ? body.intervalMinutes : undefined,
				enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
			});
			res.json({ routine });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.delete("/routines/:id", (req, res) => {
		try {
			workspaceService.deleteRoutine(String(req.params.id));
			res.json({ deleted: String(req.params.id) });
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	router.post("/routines/:id/run", async (req, res) => {
		try {
			const result = await workspaceService.runRoutine(String(req.params.id), true);
			res.json(result);
		} catch (error) {
			res.status(400).json({ error: errorMessage(error) });
		}
	});

	// Periodic scheduler for recurring routines (non-blocking timer).
	const routineTimer = setInterval(() => {
		void workspaceService.tickDueRoutines();
	}, 60_000);
	routineTimer.unref();

	portal.log(`pithagoras-org server half started (dataDir=${dataDir})`);
}

function requireBody(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== "object") {
		throw new Error("Missing or invalid JSON request body.");
	}
	return body as Record<string, unknown>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
