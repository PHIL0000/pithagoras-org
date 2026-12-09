/**
 * Shared organization tool registration.
 *
 * Used by both runtime modes:
 * - the standalone pi extension entry (src/index.ts), and
 * - the portal server half via `chats.extend` (src/server.ts),
 * so the agent tools and the portal UI share one state and one rule set.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OrgStore } from "./store.ts";
import type { DispatchService } from "./service.ts";
import type { WorkspaceService, Task, TaskReview, AuditEvent } from "./workspace.ts";
import type { DispatchRecord, EventRecord } from "./types.ts";
import type { MissionState, TaskState } from "./schema-v2.ts";

/**
 * The pi helper libraries, passed in by the caller. The standalone entry
 * imports them statically (pi provides them); the portal server half loads them
 * lazily so a package that cannot resolve them degrades to "no agent tools"
 * instead of failing to start (the browser UI keeps working).
 */
export interface PiLibs {
	Type: typeof import("@earendil-works/pi-ai").Type;
	defineTool: typeof import("@earendil-works/pi-coding-agent").defineTool;
}

export interface OrgToolOptions {
	/**
	 * Worker chats get read-only tools: they must not start, review, assign,
	 * transition or administer anything (a worker could otherwise approve its
	 * own task).
	 */
	readOnly?: boolean;
	/**
	 * The calling chat's agent identity from the portal runtime (not from the
	 * model). When set, `task_review` is only accepted from that agent.
	 * Resolved lazily at call time; undefined result means unknown.
	 */
	trustedAgent?: () => string | undefined;
}

/** Tools that only read state; the only ones a worker chat is given. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"org_status",
	"org_list",
	"org_my_context",
	"dept_list",
	"membership_list",
	"project_list",
	"project_member_list",
	"mission_list",
	"task_list",
	"task_detail",
	"approval_list",
	"budget_list",
	"routine_list",
]);

export interface OrgToolServices {
	store: OrgStore;
	workspaceService: WorkspaceService;
	dispatchService: DispatchService;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function registerOrgTools(
	pi: ExtensionAPI,
	services: OrgToolServices,
	libs: PiLibs,
	options: OrgToolOptions = {},
): void {
	const { store, workspaceService, dispatchService } = services;
	const { Type, defineTool } = libs;
	const register = (tool: { name: string }): void => {
		if (options.readOnly && !READ_ONLY_TOOLS.has(tool.name)) return;
		pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	};

	// --- M0 dispatch tools ---------------------------------------------------

	register(
		defineTool({
			name: "org_dispatch",
			label: "Org dispatch",
			description:
				"Dispatch one bounded task to a registered worker. Persists intent first, records the native session reference and the real outcome. Worker must exist in the extension data directory workers.json.",
			parameters: Type.Object({
				idempotencyKey: Type.String({ description: "Stable key making repeat submissions idempotent" }),
				workerId: Type.String({ description: "Registered worker id" }),
				taskTitle: Type.String({ description: "Short task title" }),
				prompt: Type.String({ description: "Bounded task prompt" }),
				workspace: Type.Optional(
					Type.String({
						description:
							"Optional workspace selection; must equal or live inside the worker's configured workspace boundary. It can never widen the boundary.",
					}),
				),
			}),
			async execute(_toolCallId, params, signal) {
				const { record, created } = await dispatchService.dispatch({
					idempotencyKey: params.idempotencyKey,
					workerId: params.workerId,
					taskTitle: params.taskTitle,
					prompt: params.prompt,
					workspace: params.workspace,
					signal,
				});
				return {
					content: [
						{
							type: "text",
							text: text({
								status: created ? "dispatched" : "duplicate-of-existing",
								id: record.id,
								state: record.state,
								workerId: record.workerId,
								driver: record.driver,
								identityScope: record.identityScope,
								sessionRef: record.sessionRef,
								resultText: record.resultText,
								errorText: record.errorText,
							}),
						},
					],
					details: record,
				};
			},
		}),
	);

	const orgStatusParams = Type.Object({
		 dispatchId: Type.Optional(Type.String({ description: "Inspect a single dispatch" })),
	});
	interface OrgStatusDetails {
		record: DispatchRecord | null;
		events: EventRecord[];
		records: DispatchRecord[] | null;
	}
	register(
		defineTool<typeof orgStatusParams, OrgStatusDetails>({
			name: "org_status",
			label: "Org status",
			description: "List recorded dispatches, or inspect one dispatch including its event history.",
			parameters: orgStatusParams,
			async execute(_toolCallId, params) {
				if (params.dispatchId) {
					const record = dispatchService.getDispatch(params.dispatchId);
					if (!record) {
						return {
							content: [{ type: "text", text: `Unknown dispatch '${params.dispatchId}'.` }],
							details: { record: null, events: [], records: null },
							isError: true,
						};
					}
					const events = store.listEvents(record.id);
					return { content: [{ type: "text", text: text({ record, events }) }], details: { record, events, records: null } };
				}
				const records = dispatchService.listDispatches();
				return { content: [{ type: "text", text: text(records) }], details: { record: null, events: [], records } };
			},
		}),
	);

	register(
		defineTool({
			name: "org_stop",
			label: "Org stop",
			description: "Request a verified stop of a running dispatch. No new work is dispatched after the stop intent.",
			parameters: Type.Object({
				dispatchId: Type.String({ description: "Dispatch to stop" }),
			}),
			async execute(_toolCallId, params) {
				const stopped = await dispatchService.stop(params.dispatchId);
				const record = stopped
					? await dispatchService.waitUntilSettled(params.dispatchId, 10_000)
					: dispatchService.getDispatch(params.dispatchId);
				return {
					content: [
						{
							type: "text",
							text: text({
								stopRequested: stopped,
								state: record?.state ?? "unknown",
								sessionRef: record?.sessionRef ?? null,
							}),
						},
					],
					details: { stopped, record },
				};
			},
		}),
	);

	// --- organization workspace tools -----------------------------------------

	register(
		defineTool({
			name: "org_create",
			label: "Org create",
			description: "Create an organization with a unique name and optional description.",
			parameters: Type.Object({
				name: Type.String({ description: "Unique organization name" }),
				description: Type.Optional(Type.String({ description: "What this organization does" })),
			}),
			async execute(_toolCallId, params) {
				const org = workspaceService.createOrganization(params.name, params.description);
				return { content: [{ type: "text", text: text(org) }], details: org };
			},
		}),
	);

	register(
		defineTool({
			name: "org_list",
			label: "Org list",
			description: "List all organizations.",
			parameters: Type.Object({}),
			async execute() {
				const organizations = workspaceService.listOrganizations();
				return { content: [{ type: "text", text: text(organizations) }], details: { organizations } };
			},
		}),
	);

	register(
		defineTool({
			name: "org_update",
			label: "Org update",
			description: "Update an organization's name, description, or lifecycle state (active|archived).",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Organization id" }),
				name: Type.Optional(Type.String({ description: "New unique name" })),
				description: Type.Optional(Type.String({ description: "New description" })),
				state: Type.Optional(Type.String({ description: "New state: active|archived" })),
			}),
			async execute(_toolCallId, params) {
				const org = workspaceService.updateOrganization(params.organizationId, {
					name: params.name,
					description: params.description,
					state: params.state,
				});
				return { content: [{ type: "text", text: text(org) }], details: org };
			},
		}),
	);

	register(
		defineTool({
			name: "dept_create",
			label: "Dept create",
			description:
				"Create a department inside an organization. managerAgent references an existing agent id; membership is not granted by it. parentDepartmentId nests the department under another department of the same organization (no cycles).",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Owning organization id" }),
				name: Type.String({ description: "Department name (unique per organization)" }),
				purpose: Type.Optional(Type.String({ description: "Department purpose" })),
				managerAgent: Type.Optional(Type.String({ description: "Existing agent id as department manager" })),
				parentDepartmentId: Type.Optional(Type.String({ description: "Parent department id (same organization; cycles rejected)" })),
			}),
			async execute(_toolCallId, params) {
				const department = workspaceService.createDepartment(
					params.organizationId,
					params.name,
					params.purpose,
					params.managerAgent,
					params.parentDepartmentId,
				);
				return { content: [{ type: "text", text: text(department) }], details: department };
			},
		}),
	);

	register(
		defineTool({
			name: "dept_update",
			label: "Dept update",
			description: "Update a department's name, purpose, manager agent, parent department, or state (active|archived).",
			parameters: Type.Object({
				departmentId: Type.String({ description: "Department id" }),
				name: Type.Optional(Type.String({ description: "New department name" })),
				purpose: Type.Optional(Type.String({ description: "New purpose" })),
				managerAgent: Type.Optional(Type.String({ description: "Manager agent id (empty string clears)" })),
				parentDepartmentId: Type.Optional(Type.String({ description: "New parent department id (empty string clears; same organization, no cycles)" })),
				state: Type.Optional(Type.String({ description: "active|archived" })),
			}),
			async execute(_toolCallId, params) {
				const department = workspaceService.updateDepartment(params.departmentId, {
					name: params.name,
					purpose: params.purpose,
					managerAgentId: params.managerAgent,
					parentDepartmentId: params.parentDepartmentId,
					state: params.state,
				});
				return { content: [{ type: "text", text: text(department) }], details: department };
			},
		}),
	);

	register(
		defineTool({
			name: "dept_list",
			label: "Dept list",
			description: "List departments of an organization.",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Organization id" }),
			}),
			async execute(_toolCallId, params) {
				const departments = workspaceService.listDepartments(params.organizationId);
				return { content: [{ type: "text", text: text(departments) }], details: { departments } };
			},
		}),
	);

	register(
		defineTool({
			name: "membership_add",
			label: "Membership add",
			description:
				"Assign an existing agent to a department or directly to an organization (organization-level membership, e.g. staff/exec; departmentId then omitted, organizationId required). Optional role, role description, and reporting line (reportsTo must be a member of the same organization; no self-reporting, no cycles). Membership grants organizational membership only, not filesystem or infrastructure permissions. One membership per agent per organization.",
			parameters: Type.Object({
				agentId: Type.String({ description: "Existing agent id" }),
				departmentId: Type.Optional(Type.String({ description: "Department id (omit for an organization-level membership)" })),
				organizationId: Type.Optional(Type.String({ description: "Organization id (required when departmentId is omitted)" })),
				role: Type.Optional(Type.String({ description: "Role title" })),
				description: Type.Optional(Type.String({ description: "Responsibilities / role description" })),
				reportsTo: Type.Optional(Type.String({ description: "Agent id this agent reports to (same organization)" })),
			}),
			async execute(_toolCallId, params) {
				const membership = workspaceService.addMembership(params.agentId, params.departmentId, params.role, params.description, {
					organizationId: params.organizationId,
					reportsToAgentId: params.reportsTo,
				});
				return { content: [{ type: "text", text: text(membership) }], details: membership };
			},
		}),
	);

	register(
		defineTool({
			name: "membership_update",
			label: "Membership update",
			description:
				"Update an agent membership: role, role description, reporting line (reportsTo), or department assignment (departmentId: another department of the same organization, or empty string to move to organization level).",
			parameters: Type.Object({
				membershipId: Type.String({ description: "Membership id" }),
				role: Type.Optional(Type.String({ description: "Role title" })),
				description: Type.Optional(Type.String({ description: "Role description / responsibilities" })),
				reportsTo: Type.Optional(Type.String({ description: "Agent id this agent reports to (empty string clears)" })),
				departmentId: Type.Optional(Type.String({ description: "New department id, or empty string for organization level" })),
			}),
			async execute(_toolCallId, params) {
				const membership = workspaceService.updateMembership(params.membershipId, {
					role: params.role,
					description: params.description,
					reportsToAgentId: params.reportsTo,
					departmentId: params.departmentId,
				});
				return { content: [{ type: "text", text: text(membership) }], details: membership };
			},
		}),
	);

	register(
		defineTool({
			name: "membership_remove",
			label: "Membership remove",
			description: "Remove an agent membership from a department.",
			parameters: Type.Object({
				membershipId: Type.String({ description: "Membership id" }),
			}),
			async execute(_toolCallId, params) {
				workspaceService.removeMembership(params.membershipId);
				return { content: [{ type: "text", text: text({ removed: params.membershipId }) }], details: { removed: params.membershipId } };
			},
		}),
	);

	register(
		defineTool({
			name: "membership_list",
			label: "Membership list",
			description: "List agent memberships, optionally filtered by department.",
			parameters: Type.Object({
				departmentId: Type.Optional(Type.String({ description: "Filter by department" })),
			}),
			async execute(_toolCallId, params) {
				const memberships = workspaceService.listMemberships(params.departmentId);
				return { content: [{ type: "text", text: text(memberships) }], details: { memberships } };
			},
		}),
	);

	register(
		defineTool({
			name: "project_create",
			label: "Project create",
			description:
				"Create a project in an organization with a responsible department from the same organization. workspaceRef must be an existing absolute directory when provided.",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Owning organization id" }),
				name: Type.String({ description: "Project name (unique per organization)" }),
				departmentId: Type.String({ description: "Responsible department id (same organization)" }),
				workspaceRef: Type.Optional(Type.String({ description: "Existing absolute workspace directory" })),
				description: Type.Optional(Type.String({ description: "Project summary / scope" })),
			}),
			async execute(_toolCallId, params) {
				const project = workspaceService.createProject(
					params.organizationId,
					params.name,
					params.departmentId,
					params.workspaceRef,
					params.description,
				);
				return { content: [{ type: "text", text: text(project) }], details: project };
			},
		}),
	);

	register(
		defineTool({
			name: "project_update",
			label: "Project update",
			description: "Update a project's name, description, responsible department, workspace directory, or state (active|archived).",
			parameters: Type.Object({
				projectId: Type.String({ description: "Project id" }),
				name: Type.Optional(Type.String({ description: "Project name" })),
				description: Type.Optional(Type.String({ description: "Project description" })),
				departmentId: Type.Optional(Type.String({ description: "Responsible department id" })),
				workspaceRef: Type.Optional(Type.String({ description: "Existing absolute workspace directory" })),
				state: Type.Optional(Type.String({ description: "active|archived" })),
			}),
			async execute(_toolCallId, params) {
				const project = workspaceService.updateProject(params.projectId, {
					name: params.name,
					description: params.description,
					responsibleDepartmentId: params.departmentId,
					workspaceRef: params.workspaceRef,
					state: params.state,
				});
				return { content: [{ type: "text", text: text(project) }], details: project };
			},
		}),
	);

	register(
		defineTool({
			name: "project_list",
			label: "Project list",
			description: "List projects, optionally filtered by organization.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String({ description: "Filter by organization" })),
			}),
			async execute(_toolCallId, params) {
				const projects = workspaceService.listProjects(params.organizationId);
				return { content: [{ type: "text", text: text(projects) }], details: { projects } };
			},
		}),
	);

	register(
		defineTool({
			name: "project_member_add",
			label: "Project member add",
			description: "Assign an organization member agent to a project with an optional project role and description.",
			parameters: Type.Object({
				projectId: Type.String({ description: "Project id" }),
				agentId: Type.String({ description: "Existing agent id (must belong to the project's organization)" }),
				role: Type.Optional(Type.String({ description: "Project role" })),
				description: Type.Optional(Type.String({ description: "Project responsibilities" })),
			}),
			async execute(_toolCallId, params) {
				const membership = workspaceService.addProjectMembership(params.projectId, params.agentId, params.role, params.description);
				return { content: [{ type: "text", text: text(membership) }], details: membership };
			},
		}),
	);

	register(
		defineTool({
			name: "project_member_list",
			label: "Project member list",
			description: "List agents assigned to a project (or all project assignments).",
			parameters: Type.Object({
				projectId: Type.Optional(Type.String({ description: "Filter by project id" })),
			}),
			async execute(_toolCallId, params) {
				const memberships = workspaceService.listProjectMemberships(params.projectId);
				return { content: [{ type: "text", text: text(memberships) }], details: { memberships } };
			},
		}),
	);

	register(
		defineTool({
			name: "project_member_remove",
			label: "Project member remove",
			description: "Remove an agent assignment from a project.",
			parameters: Type.Object({
				projectMembershipId: Type.String({ description: "Project membership id" }),
			}),
			async execute(_toolCallId, params) {
				workspaceService.removeProjectMembership(params.projectMembershipId);
				return {
					content: [{ type: "text", text: text({ removed: params.projectMembershipId }) }],
					details: { removed: params.projectMembershipId },
				};
			},
		}),
	);

	// --- missions / goals -------------------------------------------------------

	register(
		defineTool({
			name: "mission_create",
			label: "Mission create",
			description: "Create a mission / goal for an organization, department, or project with optional acceptance criteria and manager agent.",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Owning organization id" }),
				departmentId: Type.Optional(Type.String({ description: "Responsible department id" })),
				projectId: Type.Optional(Type.String({ description: "Target project id" })),
				title: Type.String({ description: "Short mission title" }),
				goal: Type.String({ description: "Concrete goal statement" }),
				acceptanceCriteria: Type.Optional(Type.String({ description: "Acceptance criteria" })),
				managerAgent: Type.Optional(Type.String({ description: "Manager agent id (defaults to department manager)" })),
				maxTasks: Type.Optional(Type.Number({ description: "Max tasks allowed in autonomous loop (1-50, default 10)" })),
				maxRetries: Type.Optional(Type.Number({ description: "Default max retries per task (0-10, default 2)" })),
				requireApproval: Type.Optional(Type.Boolean({ description: "Require approval gate before running mission" })),
				budgetTokens: Type.Optional(Type.Number({ description: "Optional token budget cap for this mission" })),
			}),
			async execute(_toolCallId, params) {
				const mission = workspaceService.createMission({
					organizationId: params.organizationId,
					departmentId: params.departmentId,
					projectId: params.projectId,
					title: params.title,
					goal: params.goal,
					acceptanceCriteria: params.acceptanceCriteria,
					managerAgentId: params.managerAgent,
					maxTasks: params.maxTasks,
					maxRetries: params.maxRetries,
					requireApproval: params.requireApproval,
					budgetTokens: params.budgetTokens,
				});
				return { content: [{ type: "text", text: text(mission) }], details: mission };
			},
		}),
	);

	register(
		defineTool({
			name: "mission_list",
			label: "Mission list",
			description: "List missions / goals, optionally filtered by organization, department, project, or state.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String({ description: "Filter by organization" })),
				departmentId: Type.Optional(Type.String({ description: "Filter by department" })),
				projectId: Type.Optional(Type.String({ description: "Filter by project" })),
				state: Type.Optional(Type.String({ description: "active|paused|blocked|completed|stopped" })),
			}),
			async execute(_toolCallId, params) {
				const missions = workspaceService.listMissions({
					organizationId: params.organizationId,
					departmentId: params.departmentId,
					projectId: params.projectId,
					state: params.state as MissionState | undefined,
				});
				return { content: [{ type: "text", text: text(missions) }], details: { missions } };
			},
		}),
	);

	register(
		defineTool({
			name: "mission_update",
			label: "Mission update",
			description: "Update a mission's title, goal, acceptance criteria, manager, or lifecycle state (active|paused|blocked|completed|stopped).",
			parameters: Type.Object({
				missionId: Type.String({ description: "Mission id" }),
				title: Type.Optional(Type.String({ description: "New title" })),
				goal: Type.Optional(Type.String({ description: "New goal" })),
				acceptanceCriteria: Type.Optional(Type.String({ description: "New acceptance criteria" })),
				managerAgent: Type.Optional(Type.String({ description: "Manager agent id" })),
				state: Type.Optional(Type.String({ description: "active|paused|blocked|completed|stopped" })),
				maxTasks: Type.Optional(Type.Number({ description: "Max tasks allowed in autonomous loop (1-50)" })),
				maxRetries: Type.Optional(Type.Number({ description: "Default max retries per task (0-10)" })),
				summary: Type.Optional(Type.String({ description: "Final or status summary" })),
			}),
			async execute(_toolCallId, params) {
				const mission = workspaceService.updateMission(params.missionId, {
					title: params.title,
					goal: params.goal,
					acceptanceCriteria: params.acceptanceCriteria,
					managerAgentId: params.managerAgent,
					state: params.state as MissionState | undefined,
					maxTasks: params.maxTasks,
					maxRetries: params.maxRetries,
					summary: params.summary,
				});
				return { content: [{ type: "text", text: text(mission) }], details: mission };
			},
		}),
	);

	register(
		defineTool({
			name: "mission_run",
			label: "Mission run",
			description:
				"Run the bounded autonomous manager loop for an active mission: dispatches independent reviewers for review tasks, starts ready tasks in dependency order, and wakes the manager agent.",
			parameters: Type.Object({
				missionId: Type.String({ description: "Mission id" }),
				maxSteps: Type.Optional(Type.Number({ description: "Optional step cap for this run" })),
			}),
			async execute(_toolCallId, params, signal) {
				const result = await workspaceService.runMission(params.missionId, {
					maxSteps: params.maxSteps,
					signal,
				});
				return { content: [{ type: "text", text: text(result) }], details: result };
			},
		}),
	);

	register(
		defineTool({
			name: "org_my_context",
			label: "Org context",
			description:
				"Inspect an agent's organizational context: departments (role, responsibilities, manager, teammates), assigned projects, active missions, and open/review tasks. Defaults to the current chat's agent.",
			parameters: Type.Object({
				agentId: Type.Optional(Type.String({ description: "Agent id to inspect (defaults to the current chat's agent)" })),
			}),
			async execute(_toolCallId, params) {
				const resolvedAgent = params.agentId?.trim() || options.trustedAgent?.();
				if (!resolvedAgent) {
					return {
						content: [{ type: "text", text: "Pass agentId explicitly when calling from a non-agent chat." }],
						details: undefined,
						isError: true,
					};
				}
				const ctx = workspaceService.getAgentContext(resolvedAgent);
				return { content: [{ type: "text", text: text(ctx) }], details: ctx };
			},
		}),
	);

	// --- task tools -------------------------------------------------------------

	register(
		defineTool({
			name: "task_create",
			label: "Task create",
			description:
				"Create a bounded task. reviewerAgent must differ from assigneeAgent (independent review). Tasks start in state 'planned'.",
			parameters: Type.Object({
				organizationId: Type.String({ description: "Owning organization id" }),
				projectId: Type.Optional(Type.String({ description: "Project id within the same organization" })),
				missionId: Type.Optional(Type.String({ description: "Mission id within the same organization" })),
				title: Type.String({ description: "Task title" }),
				description: Type.Optional(Type.String({ description: "Task description / work package content" })),
				assigneeAgent: Type.Optional(Type.String({ description: "Assigned existing agent id (must be a registered worker to start)" })),
				reviewerAgent: Type.Optional(Type.String({ description: "Reviewing existing agent id (must differ from assignee)" })),
				workspace: Type.Optional(Type.String({ description: "Existing workspace directory; must live inside the project workspace when set" })),
				dependsOnTaskId: Type.Optional(Type.String({ description: "Optional task id that must be 'done' before this task can start" })),
				maxRetries: Type.Optional(Type.Number({ description: "Max retries allowed (0-10, default from mission or 2)" })),
				requireApproval: Type.Optional(Type.Boolean({ description: "Require approval gate before starting task" })),
			}),
			async execute(_toolCallId, params) {
				const task = workspaceService.createTask({
					organizationId: params.organizationId,
					projectId: params.projectId,
					missionId: params.missionId,
					title: params.title,
					description: params.description,
					assigneeAgentId: params.assigneeAgent,
					reviewerAgentId: params.reviewerAgent,
					workspace: params.workspace,
					dependsOnTaskId: params.dependsOnTaskId,
					maxRetries: params.maxRetries,
					requireApproval: params.requireApproval,
				});
				return { content: [{ type: "text", text: text(task) }], details: task };
			},
		}),
	);

	register(
		defineTool({
			name: "task_assign",
			label: "Task assign",
			description:
				"Assign or update a task's assignee, reviewer, project, mission, or workspace after creation. Allowed while the task is planned, ready, or blocked. Reviewer must differ from assignee.",
			parameters: Type.Object({
				taskId: Type.String({ description: "Task id" }),
				assigneeAgent: Type.Optional(Type.String({ description: "New assignee agent id" })),
				reviewerAgent: Type.Optional(Type.String({ description: "New reviewer agent id" })),
				projectId: Type.Optional(Type.String({ description: "Project id" })),
				missionId: Type.Optional(Type.String({ description: "Mission id" })),
				workspace: Type.Optional(Type.String({ description: "New workspace directory" })),
				dependsOnTaskId: Type.Optional(Type.String({ description: "Dependency task id (or empty string to clear)" })),
				maxRetries: Type.Optional(Type.Number({ description: "Max retries allowed (0-10)" })),
			}),
			async execute(_toolCallId, params) {
				const task = workspaceService.assignTask(params.taskId, {
					assigneeAgentId: params.assigneeAgent,
					reviewerAgentId: params.reviewerAgent,
					projectId: params.projectId,
					missionId: params.missionId,
					workspace: params.workspace,
					dependsOnTaskId: params.dependsOnTaskId,
					maxRetries: params.maxRetries,
				});
				return { content: [{ type: "text", text: text(task) }], details: task };
			},
		}),
	);

	register(
		defineTool({
			name: "task_list",
			label: "Task list",
			description: "List tasks, optionally filtered by organization, project, mission, and state.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String({ description: "Filter by organization" })),
				projectId: Type.Optional(Type.String({ description: "Filter by project" })),
				missionId: Type.Optional(Type.String({ description: "Filter by mission" })),
				state: Type.Optional(Type.String({ description: "Filter by state: planned|ready|running|review|done|blocked|cancelled" })),
			}),
			async execute(_toolCallId, params) {
				const tasks = workspaceService.listTasks({
					organizationId: params.organizationId,
					projectId: params.projectId,
					missionId: params.missionId,
					state: params.state as TaskState | undefined,
				});
				return { content: [{ type: "text", text: text(tasks) }], details: { tasks } };
			},
		}),
	);

	const taskDetailParams = Type.Object({
		taskId: Type.String({ description: "Task id" }),
	});
	interface TaskDetailDetails {
		task: Task | null;
		nextRequiredAction: string | null;
		reviews: TaskReview[];
		dispatches: DispatchRecord[];
		audit: AuditEvent[];
	}
	register(
		defineTool<typeof taskDetailParams, TaskDetailDetails>({
			name: "task_detail",
			label: "Task detail",
			description: "Show one task with its reviews, linked dispatches (native session references), and audit history.",
			parameters: taskDetailParams,
			async execute(_toolCallId, params) {
				const task = workspaceService.getTask(params.taskId);
				if (!task) {
					return {
						content: [{ type: "text", text: `Unknown task '${params.taskId}'.` }],
						details: { task: null, nextRequiredAction: null, reviews: [], dispatches: [], audit: [] },
						isError: true,
					};
				}
				const detail: TaskDetailDetails = {
					task,
					nextRequiredAction: workspaceService.nextRequiredAction(task),
					reviews: workspaceService.listTaskReviews(task.id),
					dispatches: store.listDispatchesByTask(task.id),
					audit: workspaceService.listAudit("task", task.id),
				};
				return { content: [{ type: "text", text: text(detail) }], details: detail };
			},
		}),
	);

	register(
		defineTool({
			name: "task_start",
			label: "Task start",
			description:
				"Start a ready/planned task: dispatches it through the native runtime, records the session reference and outcome, and moves it to review (or blocked on failure/stop). Requires assignee, reviewer, and workspace. Cancelled tasks never start.",
			parameters: Type.Object({
				taskId: Type.String({ description: "Task id" }),
				prompt: Type.Optional(Type.String({ description: "Override prompt for this execution" })),
			}),
			async execute(_toolCallId, params, signal) {
				const result = await workspaceService.startTask(params.taskId, params.prompt, signal);
				return { content: [{ type: "text", text: text(result) }], details: result };
			},
		}),
	);

	const taskReviewParams = Type.Object({
		taskId: Type.String({ description: "Task id" }),
		reviewerAgent: Type.String({ description: "Reviewer agent id (must match the task's assigned reviewer)" }),
		decision: Type.String({ description: "accept | request_changes | block" }),
		note: Type.Optional(Type.String({ description: "Review note" })),
	});
	interface TaskReviewToolDetails {
		review: TaskReview | null;
	}
	register(
		defineTool<typeof taskReviewParams, TaskReviewToolDetails>({
			name: "task_review",
			label: "Task review",
			description:
				"Submit an independent review decision for a task in review state. reviewerAgent must be the task's assigned reviewer and differ from the assignee. accept -> done, request_changes -> ready, block -> blocked.",
			parameters: taskReviewParams,
			async execute(_toolCallId, params) {
				const decision = params.decision as "accept" | "request_changes" | "block";
				if (!["accept", "request_changes", "block"].includes(decision)) {
					return {
						content: [{ type: "text", text: `Invalid decision '${params.decision}'.` }],
						details: { review: null },
						isError: true,
					};
				}
				let reviewer = params.reviewerAgent;
				if (options.trustedAgent) {
					const trusted = options.trustedAgent();
					if (!trusted) {
						return {
							content: [
								{
									type: "text",
									text: "Review refused: the calling agent's identity cannot be determined. Submit the review from the reviewer agent's own chat or from the Organization page.",
								},
							],
							details: { review: null },
							isError: true,
						};
					}
					if (reviewer.trim() !== trusted) {
						return {
							content: [
								{
									type: "text",
									text: `Review refused: this chat runs as agent '${trusted}'; reviewerAgent must be that agent, not '${reviewer}'.`,
								},
							],
							details: { review: null },
							isError: true,
						};
					}
					reviewer = trusted;
				}
				const review = workspaceService.submitReview(params.taskId, reviewer, decision, params.note);
				return { content: [{ type: "text", text: text(review) }], details: { review } };
			},
		}),
	);

	register(
		defineTool({
			name: "task_transition",
			label: "Task transition",
			description:
				"Manually transition a task to a manual-safe state (ready, blocked, cancelled). Reaching running/review/done requires the verified paths task_start/task_review; those manual transitions are rejected server-side.",
			parameters: Type.Object({
				taskId: Type.String({ description: "Task id" }),
				to: Type.String({ description: "Target state: planned|ready|running|review|done|blocked|cancelled" }),
				reason: Type.Optional(Type.String({ description: "Reason, required context for blocked" })),
			}),
			async execute(_toolCallId, params) {
				const task = workspaceService.transitionTask(params.taskId, params.to as TaskState, params.reason);
				return { content: [{ type: "text", text: text(task) }], details: task };
			},
		}),
	);

	register(
		defineTool({
			name: "task_delete",
			label: "Task delete",
			description: "Delete a non-running task. Active executions must be stopped first.",
			parameters: Type.Object({
				taskId: Type.String({ description: "Task id" }),
			}),
			async execute(_toolCallId, params) {
				workspaceService.deleteTask(params.taskId);
				return { content: [{ type: "text", text: text({ deleted: params.taskId }) }], details: { deleted: params.taskId } };
			},
		}),
	);

	// --- approval gates, budgets & recurring routines --------------------------

	register(
		defineTool({
			name: "approval_request",
			label: "Approval request",
			description: "Create an approval gate request for a critical action on a task, mission, or agent.",
			parameters: Type.Object({
				organizationId: Type.String(),
				entityType: Type.String(),
				entityId: Type.String(),
				action: Type.String(),
				title: Type.String(),
				details: Type.Optional(Type.String()),
				requiredApprover: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params) {
				const approval = workspaceService.requestApproval({
					organizationId: params.organizationId,
					entityType: params.entityType,
					entityId: params.entityId,
					action: params.action,
					title: params.title,
					details: params.details,
					requiredApprover: params.requiredApprover,
				});
				return { content: [{ type: "text", text: text(approval) }], details: approval };
			},
		}),
	);

	register(
		defineTool({
			name: "approval_list",
			label: "Approval list",
			description: "List approval gate requests for an organization.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String()),
				state: Type.Optional(Type.String({ description: "pending|approved|rejected" })),
			}),
			async execute(_toolCallId, params) {
				const approvals = workspaceService.listApprovals({
					organizationId: params.organizationId,
					state: params.state as "pending" | "approved" | "rejected" | undefined,
				});
				return { content: [{ type: "text", text: text(approvals) }], details: { approvals } };
			},
		}),
	);

	register(
		defineTool({
			name: "approval_decide",
			label: "Approval decide",
			description: "Approve or reject a pending approval gate request.",
			parameters: Type.Object({
				approvalId: Type.String(),
				decision: Type.String({ description: "approved|rejected" }),
				note: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params) {
				const approval = workspaceService.decideApproval(
					params.approvalId,
					params.decision as "approved" | "rejected",
					params.note,
					options.trustedAgent?.(),
				);
				return { content: [{ type: "text", text: text(approval) }], details: approval };
			},
		}),
	);

	register(
		defineTool({
			name: "budget_set",
			label: "Budget set",
			description: "Set or clear an agent's token budget within an organization.",
			parameters: Type.Object({
				organizationId: Type.String(),
				agentId: Type.String(),
				maxTokens: Type.Union([Type.Number(), Type.Null()]),
			}),
			async execute(_toolCallId, params) {
				const budget = workspaceService.setAgentBudget(params.organizationId, params.agentId, params.maxTokens);
				return { content: [{ type: "text", text: text(budget) }], details: budget };
			},
		}),
	);

	register(
		defineTool({
			name: "budget_list",
			label: "Budget list",
			description: "List agent token/cost budgets for an organization.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params) {
				const budgets = workspaceService.listAgentBudgets(params.organizationId);
				return { content: [{ type: "text", text: text(budgets) }], details: { budgets } };
			},
		}),
	);

	register(
		defineTool({
			name: "routine_create",
			label: "Routine create",
			description: "Create a recurring routine that periodically creates and runs a bounded task.",
			parameters: Type.Object({
				organizationId: Type.String(),
				title: Type.String(),
				prompt: Type.String(),
				assigneeAgent: Type.String(),
				reviewerAgent: Type.String(),
				intervalMinutes: Type.Number(),
				projectId: Type.Optional(Type.String()),
				departmentId: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params) {
				const routine = workspaceService.createRoutine({
					organizationId: params.organizationId,
					title: params.title,
					prompt: params.prompt,
					assigneeAgentId: params.assigneeAgent,
					reviewerAgentId: params.reviewerAgent,
					intervalMinutes: params.intervalMinutes,
					projectId: params.projectId,
					departmentId: params.departmentId,
				});
				return { content: [{ type: "text", text: text(routine) }], details: routine };
			},
		}),
	);

	register(
		defineTool({
			name: "routine_list",
			label: "Routine list",
			description: "List recurring routines for an organization.",
			parameters: Type.Object({
				organizationId: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params) {
				const routines = workspaceService.listRoutines(params.organizationId);
				return { content: [{ type: "text", text: text(routines) }], details: { routines } };
			},
		}),
	);

	register(
		defineTool({
			name: "routine_run",
			label: "Routine run",
			description: "Trigger a recurring routine immediately.",
			parameters: Type.Object({
				routineId: Type.String(),
			}),
			async execute(_toolCallId, params) {
				const result = await workspaceService.runRoutine(params.routineId, true);
				return { content: [{ type: "text", text: text(result) }], details: result };
			},
		}),
	);

}
