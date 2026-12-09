/**
 * M1 organization workspace service.
 *
 * Provides organizations, departments, agent memberships, projects, and
 * tasks on top of the M0 dispatch machinery, with server-side enforcement of:
 *
 * - organization scoping (departments/projects/tasks belong to an
 *   organization; cross-organization references are rejected),
 * - an authenticated actor recorded from trusted runtime context for every
 *   mutation (never a model-supplied name),
 * - independent review: the reviewer of a task must differ from its
 *   assignee, at creation and at review submission,
 * - validated workspace references: project workspace refs must exist as
 *   directories; task workspaces must live inside the project workspace,
 * - task lifecycle transitions restricted to the documented state machine,
 * - one active task per agent (assignee) enforced at start time.
 *
 * This module has no dependency on the Pi runtime; it is unit-testable.
 */

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { OrgStore } from "./store.ts";
import type { DispatchService } from "./service.ts";
import {
	APPROVAL_STATES,
	isManualTransitionAllowed,
	MISSION_STATES,
	type ApprovalState,
	type MissionState,
	type TaskState,
} from "./schema-v2.ts";

export interface Organization {
	id: string;
	name: string;
	description: string | null;
	state: string;
	createdAt: string;
}

export interface Department {
	id: string;
	organizationId: string;
	name: string;
	purpose: string | null;
	managerAgentId: string | null;
	/** Optional parent department (sub-departments). Same organization; no cycles. */
	parentDepartmentId: string | null;
	state: string;
	createdAt: string;
}

export interface Membership {
	id: string;
	agentId: string;
	/**
	 * The organization the membership belongs to. Always set: directly for
	 * organization-level memberships, derived from the department otherwise.
	 */ organizationId: string | null;
	/** Null for organization-level memberships (staff / exec / org pool). */
	departmentId: string | null;
	role: string | null;
	description: string | null;
	/** Optional reporting line: which other agent this agent reports to. */
	reportsToAgentId: string | null;
	createdAt: string;
}

export interface Project {
	id: string;
	organizationId: string;
	name: string;
	description: string | null;
	responsibleDepartmentId: string;
	workspaceRef: string | null;
	state: string;
	createdAt: string;
}

export interface ProjectMembership {
	id: string;
	projectId: string;
	agentId: string;
	role: string | null;
	description: string | null;
	createdAt: string;
}

export interface Mission {
	id: string;
	organizationId: string;
	departmentId: string | null;
	projectId: string | null;
	title: string;
	goal: string;
	acceptanceCriteria: string | null;
	managerAgentId: string | null;
	state: MissionState;
	maxTasks: number;
	maxRetries: number;
	summary: string | null;
	requireApproval: boolean;
	budgetTokens: number | null;
	usedTokens: number;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
}

export interface Task {
	id: string;
	organizationId: string;
	projectId: string | null;
	missionId: string | null;
	title: string;
	description: string | null;
	assigneeAgentId: string | null;
	reviewerAgentId: string | null;
	workspace: string | null;
	state: TaskState;
	blockedReason: string | null;
	resultSummary: string | null;
	dependsOnTaskId: string | null;
	attemptCount: number;
	maxRetries: number;
	requireApproval: boolean;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
}

export interface Approval {
	id: string;
	organizationId: string;
	entityType: string;
	entityId: string;
	action: string;
	title: string;
	details: string | null;
	requestedBy: string;
	requiredApprover: string | null;
	state: ApprovalState;
	decisionNote: string | null;
	decidedBy: string | null;
	createdAt: string;
	decidedAt: string | null;
}

export interface AgentBudget {
	organizationId: string;
	agentId: string;
	maxTokens: number | null;
	usedTokens: number;
	usedCostCents: number;
	updatedAt: string;
}

export interface Routine {
	id: string;
	organizationId: string;
	departmentId: string | null;
	projectId: string | null;
	title: string;
	prompt: string;
	assigneeAgentId: string;
	reviewerAgentId: string;
	intervalMinutes: number;
	enabled: boolean;
	lastRunAt: string | null;
	nextRunAt: string | null;
	lastTaskId: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface TaskReview {
	id: string;
	taskId: string;
	reviewerAgentId: string;
	decision: "accept" | "request_changes" | "block";
	note: string | null;
	createdAt: string;
}

export interface AuditEvent {
	id: number;
	entityType: string;
	entityId: string;
	actor: string;
	action: string;
	details: string | null;
	at: string;
}

export class WorkspaceService {
	private readonly store: OrgStore;
	private readonly actor: string;
	private readonly dispatchService: DispatchService | undefined;

	constructor(options: { store: OrgStore; actor: string; dispatchService?: DispatchService }) {
		this.store = options.store;
		this.actor = options.actor;
		this.dispatchService = options.dispatchService;
	}

	// --- organizations ----------------------------------------------------------

	createOrganization(name: string, description?: string): Organization {
		const trimmed = name.trim();
		if (trimmed === "") throw new Error("Organization name must not be empty.");
		const org: Organization = {
			id: randomUUID(),
			name: trimmed,
			description: description?.trim() || null,
			state: "active",
			createdAt: new Date().toISOString(),
		};
		this.store.insertOrganization(org);
		this.recordAudit("organization", org.id, "organization.created", `name=${org.name}`);
		return org;
	}

	listOrganizations(): Organization[] {
		return this.store.listOrganizations();
	}

	/** Update organization name/description/state; returns the updated record. */
	updateOrganization(
		id: string,
		fields: Partial<Pick<Organization, "name" | "description" | "state">>,
	): Organization {
		const org = this.store.getOrganization(id);
		if (!org) throw new Error(`Unknown organization '${id}'.`);
		if (fields.state !== undefined && fields.state !== "active" && fields.state !== "archived") {
			throw new Error(`Invalid organization state '${fields.state}'. Allowed: active, archived.`);
		}
		if (fields.name !== undefined) {
			const trimmed = fields.name.trim();
			if (trimmed === "") throw new Error("Organization name must not be empty.");
			fields = { ...fields, name: trimmed };
		}
		this.store.updateOrganization(id, fields);
		this.recordAudit("organization", id, "organization.updated", JSON.stringify(fields));
		return this.store.getOrganization(id)!;
	}

	getOrganization(id: string): Organization | undefined {
		return this.store.getOrganization(id);
	}

	// --- departments -------------------------------------------------------------

	createDepartment(
		organizationId: string,
		name: string,
		purpose?: string,
		managerAgentId?: string,
		parentDepartmentId?: string | null,
	): Department {
		const org = this.store.getOrganization(organizationId);
		if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
		if (org.state === "archived") {
			throw new Error(`Organization '${org.name}' is archived; no new departments may be created.`);
		}
		const trimmed = name.trim();
		if (trimmed === "") throw new Error("Department name must not be empty.");
		let parent: Department | null = null;
		if (parentDepartmentId) {
			parent = this.validateDepartmentParent(organizationId, parentDepartmentId, null);
		}
		const department: Department = {
			id: randomUUID(),
			organizationId,
			name: trimmed,
			purpose: purpose?.trim() || null,
			managerAgentId: managerAgentId?.trim() || null,
			parentDepartmentId: parent?.id ?? null,
			state: "active",
			createdAt: new Date().toISOString(),
		};
		this.store.insertDepartment(department);
		this.recordAudit(
			"department",
			department.id,
			"department.created",
			`org=${organizationId} name=${department.name} parent=${parent?.id ?? "-"}`,
		);
		return department;
	}

	updateDepartment(
		id: string,
		fields: { name?: string; purpose?: string | null; managerAgentId?: string | null; parentDepartmentId?: string | null; state?: string },
	): Department {
		const department = this.store.getDepartment(id);
		if (!department) throw new Error(`Unknown department '${id}'.`);
		if (fields.state !== undefined && fields.state !== "active" && fields.state !== "archived") {
			throw new Error(`Invalid department state '${fields.state}'. Allowed: active, archived.`);
		}
		const update: Partial<Pick<Department, "name" | "purpose" | "managerAgentId" | "parentDepartmentId" | "state">> = {};
		if (fields.name !== undefined) {
			const trimmed = fields.name.trim();
			if (trimmed === "") throw new Error("Department name must not be empty.");
			update.name = trimmed;
		}
		if (fields.purpose !== undefined) update.purpose = fields.purpose?.trim() || null;
		if (fields.managerAgentId !== undefined) update.managerAgentId = fields.managerAgentId?.trim() || null;
		if (fields.parentDepartmentId !== undefined) {
			if (fields.parentDepartmentId === null || fields.parentDepartmentId === "") {
				update.parentDepartmentId = null;
			} else {
				// Same organization, and no cycles: the parent may not be the
				// department itself nor one of its own descendants.
				this.validateDepartmentParent(department.organizationId, fields.parentDepartmentId, id);
				update.parentDepartmentId = fields.parentDepartmentId;
			}
		}
		if (fields.state !== undefined) update.state = fields.state;
		this.store.updateDepartment(id, update);
		this.recordAudit("department", id, "department.updated", JSON.stringify(update));
		return this.store.getDepartment(id)!;
	}

	/**
	 * Validate a prospective parent department: it must exist, belong to the
	 * same organization, and must not be `departmentId` itself or one of its
	 * descendants (cycle protection for nested departments).
	 */
	private validateDepartmentParent(organizationId: string, parentDepartmentId: string, departmentId: string | null): Department {
		const parent = this.store.getDepartment(parentDepartmentId);
		if (!parent) throw new Error(`Unknown parent department '${parentDepartmentId}'.`);
		if (parent.organizationId !== organizationId) {
			throw new Error(
				`Parent department '${parentDepartmentId}' belongs to organization '${parent.organizationId}', not '${organizationId}'.`,
			);
		}
		if (departmentId && parentDepartmentId === departmentId) {
			throw new Error("A department cannot be its own parent.");
		}
		if (departmentId) {
			// Walk down from the department: the parent must not be a descendant.
			const descendants = this.collectDescendantDepartmentIds(departmentId);
			if (descendants.has(parentDepartmentId)) {
				throw new Error("Parent department would create a cycle in the department tree.");
			}
		}
		return parent;
	}

	/** All descendant department ids of `departmentId` (excluding itself). */
	private collectDescendantDepartmentIds(departmentId: string): Set<string> {
		const result = new Set<string>();
		const queue = [departmentId];
		while (queue.length > 0) {
			const current = queue.shift()!;
			for (const department of this.store.listDepartments(this.store.getDepartment(current)!.organizationId)) {
				if (department.parentDepartmentId === current && !result.has(department.id)) {
					result.add(department.id);
					queue.push(department.id);
				}
			}
		}
		return result;
	}

	getDepartment(id: string): Department | undefined {
		return this.store.getDepartment(id);
	}

	deleteDepartment(id: string): void {
		const department = this.store.getDepartment(id);
		if (!department) throw new Error(`Unknown department '${id}'.`);
		const linkedProjects = this.store
			.listProjects(department.organizationId)
			.filter((project) => project.responsibleDepartmentId === id);
		if (linkedProjects.length > 0) {
			throw new Error(
				`Department '${department.name}' still owns ${linkedProjects.length} project(s). Reassign or delete those projects first.`,
			);
		}
		// Sub-departments must be rehomed or deleted first; silent cascades are
		// never performed.
		const children = this.store.listDepartments(department.organizationId).filter((dept) => dept.parentDepartmentId === id);
		if (children.length > 0) {
			throw new Error(
				`Department '${department.name}' still has ${children.length} sub-department(s). Reassign them to another parent or delete them first.`,
			);
		}
		this.store.deleteDepartment(id);
		this.recordAudit("department", id, "department.deleted", `name=${department.name}`);
	}

	listDepartments(organizationId: string): Department[] {
		return this.store.listDepartments(organizationId);
	}

	// --- memberships ---------------------------------------------------------------

	/**
	 * Assign an agent to an organization. With `departmentId` the membership is
	 * a department membership (organization derived from the department);
	 * without it the agent becomes an organization-level member (staff / exec /
	 * org pool) and can be assigned to a department at any later time via
	 * `updateMembership`. One membership per agent per organization; reporting
	 * lines are validated (no self-reporting, no cycles, target in the same
	 * organization).
	 */
	addMembership(
		agentId: string,
		departmentId?: string | null,
		role?: string,
		description?: string,
		options?: { organizationId?: string; reportsToAgentId?: string | null },
	): Membership {
		const trimmedAgent = agentId.trim();
		if (trimmedAgent === "") throw new Error("Agent id must not be empty.");

		let organizationId: string;
		let resolvedDepartmentId: string | null = null;
		if (departmentId) {
			const department = this.store.getDepartment(departmentId);
			if (!department) throw new Error(`Unknown department '${departmentId}'.`);
			organizationId = department.organizationId;
			resolvedDepartmentId = department.id;
		} else if (options?.organizationId) {
			const org = this.store.getOrganization(options.organizationId);
			if (!org) throw new Error(`Unknown organization '${options.organizationId}'.`);
			organizationId = org.id;
		} else {
			throw new Error("Either a department or an organizationId is required for a membership.");
		}

		// One membership per agent per organization (department or org-level).
		const existing = this.store.listMemberships(undefined, organizationId).find((m) => m.agentId === trimmedAgent);
		if (existing) {
			throw new Error(
				`Agent '${trimmedAgent}' is already a member of organization '${organizationId}'. Update the existing membership instead.`,
			);
		}

		const reportsToAgentId = options?.reportsToAgentId?.trim() || null;
		if (reportsToAgentId) {
			this.validateReportsTo(trimmedAgent, organizationId, reportsToAgentId);
		}

		const membership: Membership = {
			id: randomUUID(),
			agentId: trimmedAgent,
			organizationId,
			departmentId: resolvedDepartmentId,
			role: role?.trim() || null,
			description: description?.trim() || null,
			reportsToAgentId,
			createdAt: new Date().toISOString(),
		};
		this.store.insertMembership(membership);
		this.recordAudit(
			"membership",
			membership.id,
			"membership.added",
			`agent=${trimmedAgent} organization=${organizationId} department=${resolvedDepartmentId ?? "- (organization-level)"} reportsTo=${reportsToAgentId ?? "-"}`,
		);
		return membership;
	}

	updateMembership(
		id: string,
		fields: { role?: string | null; description?: string | null; reportsToAgentId?: string | null; departmentId?: string | null },
	): Membership {
		const existing = this.store.getMembership(id);
		if (!existing) throw new Error(`Unknown membership '${id}'.`);
		const organizationId = existing.organizationId;
		if (!organizationId) throw new Error(`Membership '${id}' has no organization.`);
		const update: Partial<Pick<Membership, "role" | "description" | "reportsToAgentId" | "departmentId" | "organizationId">> = {};
		if (fields.role !== undefined) update.role = fields.role?.trim() || null;
		if (fields.description !== undefined) update.description = fields.description?.trim() || null;
		if (fields.reportsToAgentId !== undefined) {
			const reportsTo = fields.reportsToAgentId?.trim() || null;
			if (reportsTo) this.validateReportsTo(existing.agentId, organizationId, reportsTo);
			update.reportsToAgentId = reportsTo;
		}
		if (fields.departmentId !== undefined) {
			// Reassignment: move the membership to another department (same
			// organization) or to organization level (null).
			if (fields.departmentId === null || fields.departmentId === "") {
				update.departmentId = null;
			} else {
				const department = this.store.getDepartment(fields.departmentId);
				if (!department) throw new Error(`Unknown department '${fields.departmentId}'.`);
				if (department.organizationId !== organizationId) {
					throw new Error(
						`Department '${department.id}' belongs to organization '${department.organizationId}', not '${organizationId}'.`,
					);
				}
				const clash = this.store
					.listMemberships(department.id, organizationId)
					.find((m) => m.agentId === existing.agentId && m.id !== id);
				if (clash) {
					throw new Error(`Agent '${existing.agentId}' is already a member of department '${department.id}'.`);
				}
				update.departmentId = department.id;
			}
		}
		this.store.updateMembership(id, update);
		this.recordAudit("membership", id, "membership.updated", JSON.stringify(update));
		return this.store.getMembership(id)!;
	}

	/**
	 * Validate a reporting line: no self-reporting, the target must be a member
	 * of the same organization, and the new edge must not close a reporting
	 * cycle (the target must not report, directly or indirectly, back to the
	 * agent).
	 */
	private validateReportsTo(agentId: string, organizationId: string, reportsToAgentId: string): void {
		if (reportsToAgentId === agentId) {
			throw new Error("An agent cannot report to itself.");
		}
		const orgMemberships = this.store.listMemberships(undefined, organizationId);
		const target = orgMemberships.find((m) => m.agentId === reportsToAgentId);
		if (!target) {
			throw new Error(
				`Reports-to agent '${reportsToAgentId}' is not a member of organization '${organizationId}'.`,
			);
		}
		// Walk up from the target: reaching the agent would close a cycle.
		const byAgent = new Map(orgMemberships.map((m) => [m.agentId, m]));
		const seen = new Set<string>();
		let current: string | null = reportsToAgentId;
		while (current) {
			if (current === agentId) {
				throw new Error("Reporting line would create a cycle (the target reports back to this agent).");
			}
			if (seen.has(current)) break; // Pre-existing cycle: stop, do not loop.
			seen.add(current);
			current = byAgent.get(current)?.reportsToAgentId ?? null;
		}
	}

	removeMembership(id: string): void {
		const existing = this.store.getMembership(id);
		if (!existing) throw new Error(`Unknown membership '${id}'.`);
		this.store.deleteMembership(id);
		this.recordAudit("membership", id, "membership.removed", `agent=${existing.agentId} department=${existing.departmentId}`);
	}

	listMemberships(departmentId?: string): Membership[] {
		return this.store.listMemberships(departmentId);
	}

	/** All memberships of an organization: department memberships and organization-level memberships. */
	listOrganizationMemberships(organizationId: string): Membership[] {
		return this.store.listMemberships(undefined, organizationId);
	}

	/**
	 * Derive the next required action for a task from its state, for display
	 * in task_detail. Returns null for terminal tasks.
	 */
	nextRequiredAction(task: Task): string | null {
		if ((task.state === "planned" || task.state === "ready") && task.dependsOnTaskId) {
			const dep = this.store.getTask(task.dependsOnTaskId);
			if (dep && dep.state !== "done") {
				return `Waiting on dependency task '${dep.title}' (${dep.state}).`;
			}
		}
		switch (task.state) {
			case "planned":
				return task.assigneeAgentId && task.reviewerAgentId
					? "Start the task (task_start) or transition it to ready."
					: "Assign an assignee and an independent reviewer first.";
			case "ready":
				return "Start the task (task_start); it dispatches through the native runtime.";
			case "running":
				return "Wait for the execution to settle; use org_stop to request a verified stop.";
			case "review":
				return `Independent review by '${task.reviewerAgentId ?? "the assigned reviewer"}' (task_review).`;
			case "blocked":
				return "Resolve the blocker, then transition the task back to ready (task_transition).";
			case "done":
			case "cancelled":
				return null;
		}
	}

	// --- projects -------------------------------------------------------------------

	createProject(
		organizationId: string,
		name: string,
		responsibleDepartmentId: string,
		workspaceRef?: string,
		description?: string,
	): Project {
		const org = this.store.getOrganization(organizationId);
		if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
		if (org.state === "archived") {
			throw new Error(`Organization '${org.name}' is archived; no new projects may be created.`);
		}
		const trimmedName = name.trim();
		if (trimmedName === "") throw new Error("Project name must not be empty.");
		const department = this.store.getDepartment(responsibleDepartmentId);
		if (!department) throw new Error(`Unknown department '${responsibleDepartmentId}'.`);
		if (department.organizationId !== organizationId) {
			throw new Error(
				`Department '${responsibleDepartmentId}' belongs to organization '${department.organizationId}', not '${organizationId}'.`,
			);
		}
		let resolvedWorkspace: string | null = null;
		if (workspaceRef && workspaceRef.trim() !== "") {
			resolvedWorkspace = this.validateWorkspaceDirectory(workspaceRef.trim());
		}
		const project: Project = {
			id: randomUUID(),
			organizationId,
			name: trimmedName,
			description: description?.trim() || null,
			responsibleDepartmentId,
			workspaceRef: resolvedWorkspace,
			state: "active",
			createdAt: new Date().toISOString(),
		};
		this.store.insertProject(project);
		this.recordAudit("project", project.id, "project.created", `org=${organizationId} name=${project.name}`);
		return project;
	}

	updateProject(
		id: string,
		fields: {
			name?: string;
			description?: string | null;
			responsibleDepartmentId?: string;
			workspaceRef?: string | null;
			state?: string;
		},
	): Project {
		const project = this.store.getProject(id);
		if (!project) throw new Error(`Unknown project '${id}'.`);
		if (fields.state !== undefined && fields.state !== "active" && fields.state !== "archived") {
			throw new Error(`Invalid project state '${fields.state}'. Allowed: active, archived.`);
		}
		const update: Partial<Pick<Project, "name" | "description" | "responsibleDepartmentId" | "workspaceRef" | "state">> = {};
		if (fields.name !== undefined) {
			const trimmed = fields.name.trim();
			if (trimmed === "") throw new Error("Project name must not be empty.");
			update.name = trimmed;
		}
		if (fields.description !== undefined) update.description = fields.description?.trim() || null;
		if (fields.responsibleDepartmentId !== undefined) {
			const department = this.store.getDepartment(fields.responsibleDepartmentId);
			if (!department) throw new Error(`Unknown department '${fields.responsibleDepartmentId}'.`);
			if (department.organizationId !== project.organizationId) {
				throw new Error(
					`Department '${fields.responsibleDepartmentId}' belongs to organization '${department.organizationId}', not '${project.organizationId}'.`,
				);
			}
			update.responsibleDepartmentId = fields.responsibleDepartmentId;
		}
		if (fields.workspaceRef !== undefined) {
			update.workspaceRef =
				fields.workspaceRef === null || fields.workspaceRef.trim() === ""
					? null
					: this.validateWorkspaceDirectory(fields.workspaceRef.trim());
		}
		if (fields.state !== undefined) update.state = fields.state;
		this.store.updateProject(id, update);
		this.recordAudit("project", id, "project.updated", JSON.stringify(update));
		return this.store.getProject(id)!;
	}

	getProject(id: string): Project | undefined {
		return this.store.getProject(id);
	}

	deleteProject(id: string): void {
		const project = this.store.getProject(id);
		if (!project) throw new Error(`Unknown project '${id}'.`);
		this.store.deleteProject(id);
		this.recordAudit("project", id, "project.deleted", `name=${project.name}`);
	}

	listProjects(organizationId?: string): Project[] {
		return this.store.listProjects(organizationId);
	}

	// --- project agent assignments -------------------------------------------------

	addProjectMembership(projectId: string, agentId: string, role?: string, description?: string): ProjectMembership {
		const trimmedAgent = agentId.trim();
		if (trimmedAgent === "") throw new Error("Agent id must not be empty.");
		const project = this.store.getProject(projectId);
		if (!project) throw new Error(`Unknown project '${projectId}'.`);
		if (!this.isAgentInOrganization(trimmedAgent, project.organizationId)) {
			throw new Error(
				`Agent '${trimmedAgent}' is not a member of organization '${project.organizationId}'. Assign the agent to a department first.`,
			);
		}
		const membership: ProjectMembership = {
			id: randomUUID(),
			projectId,
			agentId: trimmedAgent,
			role: role?.trim() || null,
			description: description?.trim() || null,
			createdAt: new Date().toISOString(),
		};
		this.store.insertProjectMembership(membership);
		this.recordAudit("project_membership", membership.id, "project.member.added", `project=${projectId} agent=${trimmedAgent}`);
		return membership;
	}

	updateProjectMembership(id: string, fields: { role?: string | null; description?: string | null }): ProjectMembership {
		const existing = this.store.getProjectMembership(id);
		if (!existing) throw new Error(`Unknown project membership '${id}'.`);
		const update: Partial<Pick<ProjectMembership, "role" | "description">> = {};
		if (fields.role !== undefined) update.role = fields.role?.trim() || null;
		if (fields.description !== undefined) update.description = fields.description?.trim() || null;
		this.store.updateProjectMembership(id, update);
		this.recordAudit("project_membership", id, "project.member.updated", JSON.stringify(update));
		return this.store.getProjectMembership(id)!;
	}

	removeProjectMembership(id: string): void {
		const existing = this.store.getProjectMembership(id);
		if (!existing) throw new Error(`Unknown project membership '${id}'.`);
		this.store.deleteProjectMembership(id);
		this.recordAudit("project_membership", id, "project.member.removed", `project=${existing.projectId} agent=${existing.agentId}`);
	}

	listProjectMemberships(projectId?: string): ProjectMembership[] {
		return this.store.listProjectMemberships(projectId);
	}

	listOrganizationProjectMemberships(organizationId: string): ProjectMembership[] {
		const projectIds = new Set(this.store.listProjects(organizationId).map((project) => project.id));
		return this.store.listProjectMemberships().filter((membership) => projectIds.has(membership.projectId));
	}

	// --- missions / goals ----------------------------------------------------------

	createMission(input: {
		organizationId: string;
		departmentId?: string | null;
		projectId?: string | null;
		title: string;
		goal: string;
		acceptanceCriteria?: string | null;
		managerAgentId?: string | null;
		maxTasks?: number;
		maxRetries?: number;
		requireApproval?: boolean;
		budgetTokens?: number | null;
	}): Mission {
		const org = this.store.getOrganization(input.organizationId);
		if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
		if (org.state === "archived") {
			throw new Error(`Organization '${org.name}' is archived; no new missions may be created.`);
		}
		const title = input.title.trim();
		if (title === "") throw new Error("Mission title must not be empty.");
		const goal = input.goal.trim();
		if (goal === "") throw new Error("Mission goal must not be empty.");

		let department: Department | undefined;
		let project: Project | undefined;
		if (input.projectId) {
			project = this.store.getProject(input.projectId);
			if (!project) throw new Error(`Unknown project '${input.projectId}'.`);
			if (project.organizationId !== input.organizationId) {
				throw new Error(`Project '${project.id}' belongs to organization '${project.organizationId}', not '${input.organizationId}'.`);
			}
		}
		const deptId = input.departmentId || project?.responsibleDepartmentId || undefined;
		if (deptId) {
			department = this.store.getDepartment(deptId);
			if (!department) throw new Error(`Unknown department '${deptId}'.`);
			if (department.organizationId !== input.organizationId) {
				throw new Error(`Department '${department.id}' belongs to organization '${department.organizationId}', not '${input.organizationId}'.`);
			}
		}

		const maxTasks = input.maxTasks ?? 10;
		const maxRetries = input.maxRetries ?? 2;
		if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 50) {
			throw new Error("Mission maxTasks must be an integer between 1 and 50.");
		}
		if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
			throw new Error("Mission maxRetries must be an integer between 0 and 10.");
		}

		const budgetTokens = input.budgetTokens ?? null;
		if (budgetTokens !== null && (!Number.isInteger(budgetTokens) || budgetTokens < 1)) {
			throw new Error("Mission budgetTokens must be a positive integer.");
		}

		const managerAgentId = input.managerAgentId?.trim() || department?.managerAgentId || null;
		const now = new Date().toISOString();
		const mission: Mission = {
			id: randomUUID(),
			organizationId: input.organizationId,
			departmentId: department?.id ?? null,
			projectId: project?.id ?? null,
			title,
			goal,
			acceptanceCriteria: input.acceptanceCriteria?.trim() || null,
			managerAgentId,
			state: "active",
			maxTasks,
			maxRetries,
			summary: null,
			requireApproval: Boolean(input.requireApproval),
			budgetTokens,
			usedTokens: 0,
			createdBy: this.actor,
			createdAt: now,
			updatedAt: now,
		};
		this.store.insertMission(mission);
		this.recordAudit("mission", mission.id, "mission.created", `title=${title} manager=${managerAgentId ?? "-"}`);
		return mission;
	}

	updateMission(
		id: string,
		fields: {
			title?: string;
			goal?: string;
			acceptanceCriteria?: string | null;
			departmentId?: string | null;
			projectId?: string | null;
			managerAgentId?: string | null;
			state?: MissionState;
			maxTasks?: number;
			maxRetries?: number;
			summary?: string | null;
			requireApproval?: boolean;
			budgetTokens?: number | null;
		},
	): Mission {
		const mission = this.store.getMission(id);
		if (!mission) throw new Error(`Unknown mission '${id}'.`);
		if (fields.state !== undefined && !MISSION_STATES.includes(fields.state)) {
			throw new Error(`Invalid mission state '${fields.state}'. Allowed: ${MISSION_STATES.join(", ")}.`);
		}
		const update: Parameters<OrgStore["updateMission"]>[1] = { updatedAt: new Date().toISOString() };
		if (fields.title !== undefined) {
			const trimmed = fields.title.trim();
			if (trimmed === "") throw new Error("Mission title must not be empty.");
			update.title = trimmed;
		}
		if (fields.goal !== undefined) {
			const trimmed = fields.goal.trim();
			if (trimmed === "") throw new Error("Mission goal must not be empty.");
			update.goal = trimmed;
		}
		if (fields.acceptanceCriteria !== undefined) update.acceptanceCriteria = fields.acceptanceCriteria?.trim() || null;
		if (fields.departmentId !== undefined) {
			if (fields.departmentId) {
				const department = this.store.getDepartment(fields.departmentId);
				if (!department || department.organizationId !== mission.organizationId) {
					throw new Error(`Department '${fields.departmentId}' is not in organization '${mission.organizationId}'.`);
				}
				update.departmentId = department.id;
			} else {
				update.departmentId = null;
			}
		}
		if (fields.projectId !== undefined) {
			if (fields.projectId) {
				const project = this.store.getProject(fields.projectId);
				if (!project || project.organizationId !== mission.organizationId) {
					throw new Error(`Project '${fields.projectId}' is not in organization '${mission.organizationId}'.`);
				}
				update.projectId = project.id;
			} else {
				update.projectId = null;
			}
		}
		if (fields.managerAgentId !== undefined) update.managerAgentId = fields.managerAgentId?.trim() || null;
		if (fields.state !== undefined) update.state = fields.state;
		if (fields.maxTasks !== undefined) {
			if (!Number.isInteger(fields.maxTasks) || fields.maxTasks < 1 || fields.maxTasks > 50) {
				throw new Error("Mission maxTasks must be an integer between 1 and 50.");
			}
			update.maxTasks = fields.maxTasks;
		}
		if (fields.maxRetries !== undefined) {
			if (!Number.isInteger(fields.maxRetries) || fields.maxRetries < 0 || fields.maxRetries > 10) {
				throw new Error("Mission maxRetries must be an integer between 0 and 10.");
			}
			update.maxRetries = fields.maxRetries;
		}
		if (fields.summary !== undefined) update.summary = fields.summary?.trim() || null;
		if (fields.requireApproval !== undefined) update.requireApproval = Boolean(fields.requireApproval);
		if (fields.budgetTokens !== undefined) {
			if (fields.budgetTokens !== null && (!Number.isInteger(fields.budgetTokens) || fields.budgetTokens < 1)) {
				throw new Error("Mission budgetTokens must be a positive integer.");
			}
			update.budgetTokens = fields.budgetTokens;
		}
		this.store.updateMission(id, update);
		this.recordAudit("mission", id, "mission.updated", JSON.stringify(update));
		return this.store.getMission(id)!;
	}

	getMission(id: string): Mission | undefined {
		return this.store.getMission(id);
	}

	deleteMission(id: string): void {
		const mission = this.store.getMission(id);
		if (!mission) throw new Error(`Unknown mission '${id}'.`);
		this.store.deleteMission(id);
		this.recordAudit("mission", id, "mission.deleted", `title=${mission.title}`);
	}

	listMissions(filters?: { organizationId?: string; departmentId?: string; projectId?: string; state?: MissionState }): Mission[] {
		return this.store.listMissions(filters);
	}

	/** Validate that a workspace reference exists as a real directory; return its canonical path. */
	private validateWorkspaceDirectory(candidate: string): string {
		if (!path.isAbsolute(candidate)) {
			throw new Error(`Workspace reference '${candidate}' must be an absolute path.`);
		}
		if (!existsSync(candidate)) {
			throw new Error(`Workspace reference '${candidate}' does not exist. Create it before registering it.`);
		}
		let resolved: string;
		try {
			resolved = realpathSync(candidate);
		} catch {
			throw new Error(`Workspace reference '${candidate}' could not be resolved.`);
		}
		if (!statSync(resolved).isDirectory()) {
			throw new Error(`Workspace reference '${candidate}' is not a directory.`);
		}
		return resolved;
	}

	// --- tasks ------------------------------------------------------------------------

	createTask(input: {
		organizationId: string;
		projectId?: string;
		missionId?: string;
		title: string;
		description?: string;
		assigneeAgentId?: string;
		reviewerAgentId?: string;
		workspace?: string;
		dependsOnTaskId?: string;
		maxRetries?: number;
		requireApproval?: boolean;
	}): Task {
		const org = this.store.getOrganization(input.organizationId);
		if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
		if (org.state === "archived") {
			throw new Error(`Organization '${org.name}' is archived; no new tasks may be created.`);
		}
		const title = input.title.trim();
		if (title === "") throw new Error("Task title must not be empty.");

		let mission: Mission | undefined;
		if (input.missionId) {
			mission = this.store.getMission(input.missionId);
			if (!mission) throw new Error(`Unknown mission '${input.missionId}'.`);
			if (mission.organizationId !== input.organizationId) {
				throw new Error(`Mission '${mission.id}' belongs to organization '${mission.organizationId}', not '${input.organizationId}'.`);
			}
		}

		const effectiveProjectId = input.projectId ?? mission?.projectId ?? undefined;
		let project: Project | undefined;
		if (effectiveProjectId) {
			project = this.store.getProject(effectiveProjectId);
			if (!project) throw new Error(`Unknown project '${effectiveProjectId}'.`);
			if (project.organizationId !== input.organizationId) {
				throw new Error(`Project '${project.id}' belongs to organization '${project.organizationId}', not '${input.organizationId}'.`);
			}
		}

		const assignee = input.assigneeAgentId?.trim() || null;
		const reviewer = input.reviewerAgentId?.trim() || null;
		// Independent review rule: reviewer must differ from assignee.
		if (assignee && reviewer && assignee === reviewer) {
			throw new Error("Reviewer must be a different agent than the assignee (independent review).");
		}

		let workspace: string | null = null;
		if (input.workspace && input.workspace.trim() !== "") {
			const canonical = this.validateWorkspaceDirectory(input.workspace.trim());
			if (project?.workspaceRef) {
				const prefix = project.workspaceRef.endsWith(path.sep) ? project.workspaceRef : project.workspaceRef + path.sep;
				if (canonical !== project.workspaceRef && !canonical.startsWith(prefix)) {
					throw new Error(
						`Task workspace '${input.workspace}' is outside the project workspace '${project.workspaceRef}'.`,
					);
				}
			}
			workspace = canonical;
		} else if (project?.workspaceRef) {
			workspace = project.workspaceRef;
		}

		let dependsOnTaskId: string | null = null;
		if (input.dependsOnTaskId && input.dependsOnTaskId.trim() !== "") {
			dependsOnTaskId = this.validateTaskDependency(input.organizationId, null, input.dependsOnTaskId.trim());
		}
		const maxRetries = input.maxRetries ?? mission?.maxRetries ?? 2;
		if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
			throw new Error("Task maxRetries must be an integer between 0 and 10.");
		}

		const now = new Date().toISOString();
		const task: Task = {
			id: randomUUID(),
			organizationId: input.organizationId,
			projectId: project?.id ?? null,
			missionId: mission?.id ?? null,
			title,
			description: input.description?.trim() || null,
			assigneeAgentId: assignee,
			reviewerAgentId: reviewer,
			workspace,
			state: "planned",
			blockedReason: null,
			resultSummary: null,
			dependsOnTaskId,
			attemptCount: 0,
			maxRetries,
			requireApproval: Boolean(input.requireApproval),
			createdBy: this.actor,
			createdAt: now,
			updatedAt: now,
		};
		this.store.insertTask(task);
		this.recordAudit("task", task.id, "task.created", `title=${title} assignee=${assignee ?? "-"} reviewer=${reviewer ?? "-"}`);
		return task;
	}

	listTasks(filters?: { organizationId?: string; projectId?: string; missionId?: string; state?: TaskState }): Task[] {
		return this.store.listTasks(filters);
	}

	getTask(id: string): Task | undefined {
		return this.store.getTask(id);
	}

	/**
	 * Delete a task. Refused while the task has an active execution so a live
	 * worker session is never orphaned; linked historical dispatches are kept
	 * in the audit store with task_id unlinked.
	 */
	deleteTask(taskId: string): void {
		const task = this.store.getTask(taskId);
		if (!task) throw new Error(`Unknown task '${taskId}'.`);
		if (task.state === "running") {
			throw new Error(`Task '${taskId}' is currently running. Stop its execution before deleting it.`);
		}
		const activeDispatch = this.store
			.listDispatchesByTask(taskId)
			.find((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
		if (activeDispatch) {
			throw new Error(`Task '${taskId}' has an active execution (${activeDispatch.id}). Stop it before deleting the task.`);
		}
		this.store.deleteTask(taskId);
		this.recordAudit("task", taskId, "task.deleted", `title=${task.title}`);
	}

	/**
	 * Manual lifecycle transition. Only manual-safe targets are allowed
	 * (ready, blocked, cancelled): reaching `running`, `review`, or `done`
	 * requires the verified paths startTask()/submitReview(), so neither the
	 * execution proof nor the independent review can be bypassed. Cancelling a
	 * task with an active execution also requests a verified dispatch stop.
	 */
	transitionTask(taskId: string, to: TaskState, reason?: string): Task {
		const task = this.store.getTask(taskId);
		if (!task) throw new Error(`Unknown task '${taskId}'.`);
		if (!isManualTransitionAllowed(task.state, to)) {
			if (to === "running" || to === "review" || to === "done") {
				throw new Error(
					`Task transition to '${to}' is only allowed through the verified paths (startTask / submitReview), not manually.`,
				);
			}
			throw new Error(`Task transition ${task.state} -> ${to} is not allowed.`);
		}
		if (to === "cancelled" || to === "blocked") {
			// Stop any active execution linked to this task before cancelling/blocking.
			const activeDispatches = this.store
				.listDispatchesByTask(taskId)
				.filter((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
			for (const dispatch of activeDispatches) {
				void this.dispatchService?.stop(dispatch.id);
				this.recordAudit("task", taskId, `task.${to}.stop_dispatched`, `dispatch=${dispatch.id}`);
			}
		}
		this.store.updateTask(taskId, {
			state: to,
			blockedReason: to === "blocked" ? (reason ?? "Blocked.") : null,
			updatedAt: new Date().toISOString(),
		});
		this.recordAudit("task", taskId, `task.transition.${to}`, reason ?? null);
		return this.store.getTask(taskId)!;
	}

	/**
	 * Assign or update a task's assignee, reviewer, or workspace after
	 * creation. Allowed while the task is not running, in review, or done;
	 * the independent-review rule (reviewer != assignee) and the project
	 * workspace boundary are re-checked for the new combination.
	 */
	assignTask(
		taskId: string,
		fields: {
			assigneeAgentId?: string | null;
			reviewerAgentId?: string | null;
			workspace?: string | null;
			projectId?: string | null;
			missionId?: string | null;
			dependsOnTaskId?: string | null;
			maxRetries?: number;
			requireApproval?: boolean;
		},
	): Task {
		const task = this.store.getTask(taskId);
		if (!task) throw new Error(`Unknown task '${taskId}'.`);
		if (task.state === "running" || task.state === "review" || task.state === "done" || task.state === "cancelled") {
			throw new Error(`Task '${taskId}' cannot be reassigned from state '${task.state}'.`);
		}
		const assignee =
			fields.assigneeAgentId === undefined ? task.assigneeAgentId : fields.assigneeAgentId?.trim() || null;
		const reviewer =
			fields.reviewerAgentId === undefined ? task.reviewerAgentId : fields.reviewerAgentId?.trim() || null;
		if (assignee && reviewer && assignee === reviewer) {
			throw new Error("Reviewer must be a different agent than the assignee (independent review).");
		}
		let projectId = task.projectId;
		if (fields.projectId !== undefined) {
			if (fields.projectId) {
				const project = this.store.getProject(fields.projectId);
				if (!project || project.organizationId !== task.organizationId) {
					throw new Error(`Project '${fields.projectId}' is not in organization '${task.organizationId}'.`);
				}
				projectId = project.id;
			} else {
				projectId = null;
			}
		}
		let missionId = task.missionId;
		if (fields.missionId !== undefined) {
			if (fields.missionId) {
				const mission = this.store.getMission(fields.missionId);
				if (!mission || mission.organizationId !== task.organizationId) {
					throw new Error(`Mission '${fields.missionId}' is not in organization '${task.organizationId}'.`);
				}
				missionId = mission.id;
			} else {
				missionId = null;
			}
		}
		let workspace = task.workspace;
		if (fields.workspace !== undefined) {
			workspace = fields.workspace === null || fields.workspace.trim() === "" ? null : this.validateWorkspaceDirectory(fields.workspace.trim());
			if (workspace && projectId) {
				const project = this.store.getProject(projectId);
				if (project?.workspaceRef) {
					const prefix = project.workspaceRef.endsWith(path.sep) ? project.workspaceRef : project.workspaceRef + path.sep;
					if (workspace !== project.workspaceRef && !workspace.startsWith(prefix)) {
						throw new Error(`Task workspace is outside the project workspace '${project.workspaceRef}'.`);
					}
				}
			}
		} else if (!workspace && projectId) {
			workspace = this.store.getProject(projectId)?.workspaceRef ?? null;
		}
		let dependsOnTaskId = task.dependsOnTaskId;
		if (fields.dependsOnTaskId !== undefined) {
			dependsOnTaskId =
				fields.dependsOnTaskId && fields.dependsOnTaskId.trim() !== ""
					? this.validateTaskDependency(task.organizationId, task.id, fields.dependsOnTaskId.trim())
					: null;
		}
		let maxRetries = task.maxRetries;
		if (fields.maxRetries !== undefined) {
			if (!Number.isInteger(fields.maxRetries) || fields.maxRetries < 0 || fields.maxRetries > 10) {
				throw new Error("Task maxRetries must be an integer between 0 and 10.");
			}
			maxRetries = fields.maxRetries;
		}
		this.store.updateTask(taskId, {
			assigneeAgentId: assignee,
			reviewerAgentId: reviewer,
			workspace,
			projectId,
			missionId,
			dependsOnTaskId,
			maxRetries,
			...(fields.requireApproval !== undefined ? { requireApproval: Boolean(fields.requireApproval) } : {}),
			updatedAt: new Date().toISOString(),
		});
		this.recordAudit("task", taskId, "task.assigned", `assignee=${assignee ?? "-"} reviewer=${reviewer ?? "-"}`);
		return this.store.getTask(taskId)!;
	}

	/**
	 * Start a ready task: dispatch it through the M0 dispatch service and move
	 * the task into the review state machine based on the observed outcome.
	 * Requires an assignee (registered worker), a reviewer, and a workspace.
	 */
	async startTask(taskId: string, prompt?: string, signal?: AbortSignal): Promise<{ task: Task; dispatchId: string; outcome: string }> {
		if (!this.dispatchService) throw new Error("No dispatch service configured; cannot start tasks.");
		const task = this.store.getTask(taskId);
		if (!task) throw new Error(`Unknown task '${taskId}'.`);
		// Cancel guard: a cancelled task never starts again, even if some
		// earlier state suggested so.
		if (task.state === "cancelled") {
			throw new Error(`Task '${taskId}' is cancelled; it cannot be started.`);
		}
		if (!task.assigneeAgentId) throw new Error(`Task '${taskId}' has no assignee.`);
		if (!task.reviewerAgentId) throw new Error(`Task '${taskId}' has no reviewer; independent review is required.`);
		if (task.assigneeAgentId === task.reviewerAgentId) {
			throw new Error("Reviewer must differ from assignee (independent review).");
		}
		const effectiveWorkspace = task.workspace ?? this.dispatchService.defaultWorkspaceForWorker(task.assigneeAgentId) ?? null;
		if (!effectiveWorkspace) throw new Error(`Task '${taskId}' has no workspace.`);
		if (task.state !== "ready" && task.state !== "planned") {
			throw new Error(`Task '${taskId}' cannot be started from state '${task.state}'.`);
		}
		if (task.dependsOnTaskId) {
			const dep = this.store.getTask(task.dependsOnTaskId);
			if (!dep) throw new Error(`Dependency task '${task.dependsOnTaskId}' not found.`);
			if (dep.state !== "done") {
				throw new Error(`Task '${taskId}' depends on '${dep.id}' (state: ${dep.state}), which must be 'done' first.`);
			}
		}
		if (task.attemptCount >= task.maxRetries + 1) {
			throw new Error(`Task '${taskId}' exceeded max attempts (${task.attemptCount}/${task.maxRetries + 1}).`);
		}
		if (task.requireApproval) {
			this.ensureApproved(task.organizationId, "task", task.id, "task_start", `Approve starting task '${task.title}'`);
		}
		this.checkBudgets(task.organizationId, task.assigneeAgentId, task.missionId);

		// Organization membership: assignee and reviewer must be members (or
		// department managers) in the task's organization.
		for (const [role, agentId] of [
			["assignee", task.assigneeAgentId],
			["reviewer", task.reviewerAgentId],
		] as const) {
			if (!agentId) continue;
			if (!this.isAgentInOrganization(agentId, task.organizationId)) {
				throw new Error(`${role} '${agentId}' is not a member of any department in organization '${task.organizationId}'.`);
			}
		}

		// One active execution per task and per agent.
		const taskDispatches = this.store.listDispatchesByTask(task.id);
		const activeTaskDispatch = taskDispatches.find(
			(dispatch) => dispatch.state === "dispatching" || dispatch.state === "running",
		);
		if (activeTaskDispatch) {
			throw new Error(`Task '${taskId}' already has an active execution (${activeTaskDispatch.id}).`);
		}
		const activeForAssignee = this.store
			.listTasks({})
			.filter((candidate) => candidate.assigneeAgentId === task.assigneeAgentId && candidate.state === "running" && candidate.id !== task.id);
		const other = activeForAssignee[0];
		if (other) {
			throw new Error(`Assignee '${task.assigneeAgentId}' already has a running task (${other.id}).`);
		}

		if (task.state === "planned") {
			this.transitionTask(taskId, "ready");
		}
		// Mark the task running as soon as the driver observes the native
		// start, so the visible state matches the execution proof.
		const dispatchPrompt = prompt?.trim() || task.description || task.title;
		const attempts = taskDispatches.length;
		const nextAttemptCount = task.attemptCount + 1;
		this.store.updateTask(task.id, { attemptCount: nextAttemptCount, updatedAt: new Date().toISOString() });
		const { record } = await this.dispatchService.dispatch({
			idempotencyKey: `task-${task.id}-a${attempts + 1}`,
			workerId: task.assigneeAgentId,
			taskTitle: task.title,
			prompt: dispatchPrompt,
			workspace: effectiveWorkspace,
			taskId: task.id,
			signal,
			onStarted: () => {
				const current = this.store.getTask(task.id);
				if (current && (current.state === "ready" || current.state === "planned")) {
					this.store.updateTask(task.id, { state: "running", updatedAt: new Date().toISOString() });
					this.recordAudit("task", task.id, "task.running", "Native execution start observed.");
				}
			},
		});

		const latest = this.store.getTask(task.id);
		if (latest?.state === "cancelled") {
			this.recordAudit("task", task.id, "task.cancel.settled", `dispatch=${record.id} outcome=${record.state}`);
			return { task: latest, dispatchId: record.id, outcome: record.state };
		}

		const settledAt = new Date().toISOString();
		const estTokens = Math.max(1, Math.ceil((dispatchPrompt.length + (record.resultText?.length ?? 0)) / 4));
		this.store.addAgentUsage(task.organizationId, task.assigneeAgentId, estTokens, 0);
		if (task.missionId) this.store.addMissionUsage(task.missionId, estTokens);
		if (record.state === "completed") {
			this.store.updateTask(task.id, {
				state: "review",
				resultSummary: record.resultText?.slice(0, 2000) ?? null,
				updatedAt: settledAt,
			});
			this.recordAudit("task", task.id, "task.review.pending", `dispatch=${record.id} outcome=completed`);
		} else if (record.state === "stopped") {
			this.store.updateTask(task.id, { state: "blocked", blockedReason: "Execution stopped.", updatedAt: settledAt });
			this.recordAudit("task", task.id, "task.blocked", `dispatch=${record.id} outcome=stopped`);
		} else {
			this.store.updateTask(task.id, {
				state: "blocked",
				blockedReason: record.errorText?.slice(0, 500) ?? "Execution failed.",
				updatedAt: settledAt,
			});
			this.recordAudit("task", task.id, "task.blocked", `dispatch=${record.id} outcome=${record.state}`);
		}
		return { task: this.store.getTask(task.id)!, dispatchId: record.id, outcome: record.state };
	}

	/**
	 * Submit an independent review decision. The submitting reviewer must be
	 * the task's assigned reviewer and must differ from the assignee.
	 */
	submitReview(taskId: string, reviewerAgentId: string, decision: "accept" | "request_changes" | "block", note?: string): TaskReview {
		const task = this.store.getTask(taskId);
		if (!task) throw new Error(`Unknown task '${taskId}'.`);
		if (task.state !== "review") {
			throw new Error(`Task '${taskId}' is not in review state (current: ${task.state}).`);
		}
		if (task.reviewerAgentId !== reviewerAgentId.trim()) {
			throw new Error(`'${reviewerAgentId}' is not the assigned reviewer of task '${taskId}'.`);
		}
		if (task.assigneeAgentId && task.assigneeAgentId === reviewerAgentId.trim()) {
			throw new Error("Reviewer must differ from assignee (independent review).");
		}
		const review: TaskReview = {
			id: randomUUID(),
			taskId,
			reviewerAgentId: reviewerAgentId.trim(),
			decision,
			note: note?.trim() || null,
			createdAt: new Date().toISOString(),
		};
		this.store.insertTaskReview(review);
		this.recordAudit("task", taskId, `task.review.${decision}`, note ?? null);

		const settledAt = new Date().toISOString();
		if (decision === "accept") {
			this.store.updateTask(taskId, { state: "done", updatedAt: settledAt });
		} else if (decision === "request_changes") {
			this.store.updateTask(taskId, { state: "ready", blockedReason: null, updatedAt: settledAt });
		} else {
			this.store.updateTask(taskId, { state: "blocked", blockedReason: note?.trim() || "Blocked by review.", updatedAt: settledAt });
		}
		return review;
	}

	listTaskReviews(taskId: string): TaskReview[] {
		return this.store.listTaskReviews(taskId);
	}

	/**
	 * True when the agent is an organization-level member, a member of any
	 * department in the organization, or a manager of any of its departments.
	 */
	isAgentInOrganization(agentId: string, organizationId: string): boolean {
		if (this.store.listMemberships(undefined, organizationId).some((membership) => membership.agentId === agentId)) {
			return true;
		}
		for (const department of this.store.listDepartments(organizationId)) {
			if (department.managerAgentId === agentId) return true;
		}
		return false;
	}

	/**
	 * Organizational context for a specific agent: departments it manages or
	 * belongs to (with role, description, manager, teammates), projects it is
	 * assigned to, active missions in its scope, and tasks assigned to it.
	 */
	getAgentContext(agentId: string) {
		const trimmed = agentId.trim();
		const orgs = this.store.listOrganizations();
		const allMemberships = this.store.listMemberships();
		const allProjectMemberships = this.store.listProjectMemberships();

		const departments: Array<{
			organizationId: string;
			organizationName: string;
			departmentId: string;
			departmentName: string;
			purpose: string | null;
			isManager: boolean;
			managerAgentId: string | null;
			role: string | null;
			roleDescription: string | null;
			teammates: Array<{ agentId: string; role: string | null }>;
		}> = [];
		const memberOrgIds = new Set<string>();
		const memberDeptIds = new Set<string>();

		for (const org of orgs) {
			for (const dept of this.store.listDepartments(org.id)) {
				const deptMembers = allMemberships.filter((m) => m.departmentId === dept.id);
				const own = deptMembers.find((m) => m.agentId === trimmed);
				const isManager = dept.managerAgentId === trimmed;
				if (!own && !isManager) continue;
				memberOrgIds.add(org.id);
				memberDeptIds.add(dept.id);
				departments.push({
					organizationId: org.id,
					organizationName: org.name,
					departmentId: dept.id,
					departmentName: dept.name,
					purpose: dept.purpose,
					isManager,
					managerAgentId: dept.managerAgentId,
					role: own?.role ?? (isManager ? "Manager" : null),
					roleDescription: own?.description ?? null,
					teammates: deptMembers
						.filter((m) => m.agentId !== trimmed)
						.map((m) => ({ agentId: m.agentId, role: m.role })),
				});
			}
		}

		const projects = allProjectMemberships
			.filter((pm) => pm.agentId === trimmed)
			.map((pm) => {
				const project = this.store.getProject(pm.projectId);
				if (!project) return null;
				memberOrgIds.add(project.organizationId);
				return {
					projectId: project.id,
					projectName: project.name,
					description: project.description,
					organizationId: project.organizationId,
					responsibleDepartmentId: project.responsibleDepartmentId,
					workspaceRef: project.workspaceRef,
					role: pm.role,
					roleDescription: pm.description,
				};
			})
			.filter((entry): entry is NonNullable<typeof entry> => entry !== null);

		// Organization-level memberships (no department) and reporting lines.
		const orgLevelMemberships = allMemberships.filter((m) => m.agentId === trimmed && m.departmentId === null);
		for (const membership of orgLevelMemberships) {
			if (membership.organizationId) memberOrgIds.add(membership.organizationId);
		}
		const reportsTo =
			allMemberships.find((m) => m.agentId === trimmed)?.reportsToAgentId ?? null;
		const directReports = allMemberships
			.filter((m) => m.reportsToAgentId === trimmed)
			.map((m) => ({ agentId: m.agentId, role: m.role }));

		const projectIdSet = new Set(projects.map((p) => p.projectId));
		const missions = this.store
			.listMissions()
			.filter(
				(m) =>
					m.state !== "completed" &&
					m.state !== "stopped" &&
					(m.managerAgentId === trimmed ||
						(m.departmentId !== null && memberDeptIds.has(m.departmentId)) ||
						(m.projectId !== null && projectIdSet.has(m.projectId))),
			);

		const allTasks = this.store.listTasks({});
		const assignedTasks = allTasks.filter((t) => t.assigneeAgentId === trimmed && t.state !== "done" && t.state !== "cancelled");
		const reviewTasks = allTasks.filter((t) => t.reviewerAgentId === trimmed && t.state === "review");

		return {
			agentId: trimmed,
			organizations: orgs.filter((o) => memberOrgIds.has(o.id)),
			departments,
			organizationMemberships: orgLevelMemberships,
			reportsTo,
			directReports,
			projects,
			missions,
			assignedTasks,
			reviewTasks,
		};
	}

	/**
	 * Restart reconciliation for M1 tasks: a task left in `running` after a
	 * restart has no live execution in this process. Mark it blocked with an
	 * explicit recovery reason instead of silently leaving it running.
	 * Returns the affected task ids.
	 */
	reconcileTasksOnStartup(): string[] {
		const runningTasks = this.store.listTasks({ state: "running" });
		const affected: string[] = [];
		for (const task of runningTasks) {
			const dispatches = this.store.listDispatchesByTask(task.id);
			const live = dispatches.find((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
			if (live) continue; // Still tracked in this process (should not happen at startup).
			this.store.updateTask(task.id, {
				state: "blocked",
				blockedReason:
					"Task was running at restart without a live execution; marked blocked for inspection. " +
					(dispatches[0] ? `Last dispatch ${dispatches[0].id} state ${dispatches[0].state}.` : "No linked dispatch found."),
				updatedAt: new Date().toISOString(),
			});
			this.recordAudit("task", task.id, "task.reconcile.blocked", "Restart reconciliation.");
			affected.push(task.id);
		}
		return affected;
	}

	listAudit(entityType?: string, entityId?: string, limit = 100): AuditEvent[] {
		return this.store.listAuditEvents(entityType, entityId, limit);
	}

	/**
	 * Chronological audit feed scoped to one organization and all entities inside
	 * it (departments, memberships, projects, project memberships, missions, tasks).
	 */
	listOrganizationAudit(organizationId: string, limit = 150): AuditEvent[] {
		const org = this.store.getOrganization(organizationId);
		if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
		const deptIds = new Set(this.store.listDepartments(organizationId).map((d) => d.id));
		const membershipIds = new Set(this.listOrganizationMemberships(organizationId).map((m) => m.id));
		const projectIds = new Set(this.store.listProjects(organizationId).map((p) => p.id));
		const projectMembershipIds = new Set(this.listOrganizationProjectMemberships(organizationId).map((pm) => pm.id));
		const missionIds = new Set(this.store.listMissions({ organizationId }).map((m) => m.id));
		const taskIds = new Set(this.store.listTasks({ organizationId }).map((t) => t.id));

		return this.store
			.listAuditEvents(undefined, undefined, Math.max(limit * 3, 300))
			.filter((event) => {
				switch (event.entityType) {
					case "organization":
						return event.entityId === organizationId;
					case "department":
						return deptIds.has(event.entityId);
					case "membership":
						return membershipIds.has(event.entityId);
					case "project":
						return projectIds.has(event.entityId);
					case "project_membership":
						return projectMembershipIds.has(event.entityId);
					case "mission":
						return missionIds.has(event.entityId);
					case "task":
						return taskIds.has(event.entityId);
					default:
						return false;
				}
			})
			.slice(0, limit);
	}

	private validateTaskDependency(organizationId: string, taskId: string | null, dependsOnTaskId: string): string {
		if (taskId && dependsOnTaskId === taskId) {
			throw new Error("A task cannot depend on itself.");
		}
		const dep = this.store.getTask(dependsOnTaskId);
		if (!dep) throw new Error(`Unknown dependency task '${dependsOnTaskId}'.`);
		if (dep.organizationId !== organizationId) {
			throw new Error(`Dependency task '${dependsOnTaskId}' belongs to a different organization.`);
		}
		// Prevent dependency cycles.
		if (taskId) {
			const seen = new Set<string>([taskId]);
			let cursor: Task | undefined = dep;
			while (cursor) {
				if (seen.has(cursor.id)) {
					throw new Error("Task dependency cycle is not allowed.");
				}
				seen.add(cursor.id);
				cursor = cursor.dependsOnTaskId ? this.store.getTask(cursor.dependsOnTaskId) : undefined;
			}
		}
		return dep.id;
	}

	/**
	 * Autonomous bounded manager loop (M2).
	 *
	 * Coordinates a mission until it completes, blocks, stops, or hits its
	 * configured step/task bounds:
	 * 1. Auto-handoff: dispatches the assigned independent reviewer for any task
	 *    currently in `review`.
	 * 2. Task execution: runs the next ready/planned task whose dependency is
	 *    satisfied and whose attempt count is within `maxRetries`.
	 * 3. Manager wake-up: if no task is runnable or in review, wakes the mission
	 *    manager (or department manager fallback) to plan next tasks or summarize.
	 *
	 * Never dispatches a successor after the mission leaves `active` (e.g.
	 * stopped/paused) or when `signal` is aborted.
	 */
	async runMission(
		missionId: string,
		options?: { maxSteps?: number; signal?: AbortSignal },
	): Promise<{ mission: Mission; stepsExecuted: number; tasks: Task[] }> {
		if (!this.dispatchService) {
			throw new Error("No dispatch service configured; cannot run mission loop.");
		}
		const initial = this.store.getMission(missionId);
		if (!initial) throw new Error(`Unknown mission '${missionId}'.`);
		if (initial.state !== "active") {
			throw new Error(`Mission '${missionId}' is '${initial.state}'; only 'active' missions can be run.`);
		}
		const department = initial.departmentId ? this.store.getDepartment(initial.departmentId) : undefined;
		const managerId = initial.managerAgentId || department?.managerAgentId || null;
		if (!managerId) {
			throw new Error(`Mission '${missionId}' has no managerAgentId (and its department has no manager).`);
		}
		if (!this.isAgentInOrganization(managerId, initial.organizationId)) {
			throw new Error(`Manager '${managerId}' is not a member of organization '${initial.organizationId}'.`);
		}
		if (initial.requireApproval) {
			this.ensureApproved(initial.organizationId, "mission", initial.id, "mission_run", `Approve running mission '${initial.title}'`);
		}
		this.checkBudgets(initial.organizationId, managerId, initial.id);
		const managerWorkspace = this.dispatchService.defaultWorkspaceForWorker(managerId);
		if (!managerWorkspace) {
			throw new Error(`Manager '${managerId}' has no configured worker workspace for native dispatch.`);
		}

		const maxSteps = Math.max(1, options?.maxSteps ?? initial.maxTasks * 3 + 4);
		let stepsExecuted = 0;
		let managerRunSeq = 0;
		let reviewRunSeq = 0;
		this.recordAudit("mission", missionId, "mission.run.started", `manager=${managerId} maxSteps=${maxSteps}`);

		while (stepsExecuted < maxSteps) {
			if (options?.signal?.aborted) break;
			const mission = this.store.getMission(missionId);
			if (!mission || mission.state !== "active") break;

			const missionTasks = this.store.listTasks({ missionId });

			// 1. Auto-handoff: dispatch independent reviewer for any task in review.
			const reviewTask = missionTasks.find((t) => t.state === "review" && Boolean(t.reviewerAgentId));
			if (reviewTask && reviewTask.reviewerAgentId) {
				const reviewerWs =
					this.dispatchService.defaultWorkspaceForWorker(reviewTask.reviewerAgentId) ?? reviewTask.workspace;
				if (!reviewerWs) {
					this.store.updateTask(reviewTask.id, {
						state: "blocked",
						blockedReason: `Reviewer '${reviewTask.reviewerAgentId}' has no workspace for dispatch.`,
						updatedAt: new Date().toISOString(),
					});
					this.recordAudit("task", reviewTask.id, "task.blocked", "Missing reviewer workspace during mission loop.");
					stepsExecuted++;
					continue;
				}
				reviewRunSeq++;
				const reviewPrompt = [
					`Independent review requested for task '${reviewTask.title}' (${reviewTask.id}).`,
					`Mission: ${mission.title}`,
					`Assignee: ${reviewTask.assigneeAgentId ?? "-"}`,
					reviewTask.description ? `Instructions:\n${reviewTask.description}` : "",
					reviewTask.resultSummary ? `Worker result summary:\n${reviewTask.resultSummary}` : "",
					`Inspect the work and submit your independent review via task_review (taskId="${reviewTask.id}", decision="accept"|"request_changes"|"block", note="...").`,
				]
					.filter(Boolean)
					.join("\n\n");
				const { record } = await this.dispatchService.dispatch({
					idempotencyKey: `mission-${missionId}-review-${reviewTask.id}-${reviewRunSeq}`,
					workerId: reviewTask.reviewerAgentId,
					taskTitle: `Review: ${reviewTask.title}`,
					prompt: reviewPrompt,
					workspace: reviewerWs,
					taskId: reviewTask.id,
					signal: options?.signal,
				});
				stepsExecuted++;
				this.recordAudit("mission", missionId, "mission.run.review_handoff", `task=${reviewTask.id} outcome=${record.state}`);
				const updatedReviewTask = this.store.getTask(reviewTask.id);
				if (updatedReviewTask?.state === "review") {
					if (record.state === "stopped" || record.state === "failed" || record.state === "uncertain") {
						this.store.updateTask(reviewTask.id, {
							state: "blocked",
							blockedReason: record.errorText ?? `Reviewer dispatch settled as ${record.state}.`,
							updatedAt: new Date().toISOString(),
						});
					} else {
						// Reviewer completed text-only without calling task_review; stop loop so user/manager can inspect.
						break;
					}
				}
				continue;
			}

			// 2. Execute next ready (or assigned planned) task whose dependency is done.
			const taskById = new Map(missionTasks.map((t) => [t.id, t]));
			const runnable = missionTasks.find((t) => {
				if (t.state !== "ready" && !(t.state === "planned" && t.assigneeAgentId && t.reviewerAgentId)) return false;
				if (t.attemptCount >= t.maxRetries + 1) return false;
				if (t.dependsOnTaskId) {
					const dep = taskById.get(t.dependsOnTaskId) ?? this.store.getTask(t.dependsOnTaskId);
					if (!dep || dep.state !== "done") return false;
				}
				return true;
			});
			if (runnable) {
				await this.startTask(runnable.id, undefined, options?.signal);
				stepsExecuted++;
				this.recordAudit("mission", missionId, "mission.run.task_step", `task=${runnable.id}`);
				continue;
			}

			// 3. Check if all tasks are done and at least one task exists -> wake manager to summarize/finalize.
			const allDone = missionTasks.length > 0 && missionTasks.every((t) => t.state === "done");
			if (!allDone && missionTasks.length >= mission.maxTasks) {
				this.updateMission(missionId, {
					state: "blocked",
					summary: `Mission reached maxTasks (${mission.maxTasks}) with unfinished tasks.`,
				});
				break;
			}

			// Wake manager to plan next tasks or finalize mission.
			managerRunSeq++;
			const digest = missionTasks.map((t) => `- [${t.state}] ${t.title} (${t.id}) assignee=${t.assigneeAgentId ?? "-"} dep=${t.dependsOnTaskId ?? "-"}`).join("\n");
			const managerPrompt = [
				`You are the manager for mission '${mission.title}' (${mission.id}).`,
				`Goal: ${mission.goal}`,
				mission.acceptanceCriteria ? `Acceptance criteria: ${mission.acceptanceCriteria}` : "",
				`Task budget: ${missionTasks.length}/${mission.maxTasks} tasks created.`,
				digest ? `Current tasks:\n${digest}` : "No tasks created yet.",
				allDone
					? `All tasks are 'done'. Call mission_update(missionId="${mission.id}", state="completed", summary="...") with a concise final summary.`
					: `Create bounded next tasks with task_create (setting missionId="${mission.id}", assigneeAgent, reviewerAgent != assigneeAgent) or update/finalize the mission with mission_update.`,
			]
				.filter(Boolean)
				.join("\n\n");

			const { record: mgrRecord } = await this.dispatchService.dispatch({
				idempotencyKey: `mission-${missionId}-mgr-${managerRunSeq}`,
				workerId: managerId,
				taskTitle: `Mission Manager: ${mission.title}`,
				prompt: managerPrompt,
				workspace: managerWorkspace,
				signal: options?.signal,
			});
			const mgrTokens = Math.max(1, Math.ceil((managerPrompt.length + (mgrRecord.resultText?.length ?? 0)) / 4));
			this.store.addAgentUsage(mission.organizationId, managerId, mgrTokens, 0);
			this.store.addMissionUsage(mission.id, mgrTokens);
			stepsExecuted++;
			this.recordAudit("mission", missionId, "mission.run.manager_step", `seq=${managerRunSeq} outcome=${mgrRecord.state}`);

			const afterMgr = this.store.getMission(missionId);
			if (!afterMgr || afterMgr.state !== "active") break;
			if (mgrRecord.state !== "completed") {
				this.updateMission(missionId, {
					state: "blocked",
					summary: mgrRecord.errorText ?? `Manager dispatch settled as ${mgrRecord.state}.`,
				});
				break;
			}

			const tasksAfter = this.store.listTasks({ missionId });
			const hasNewWork = tasksAfter.some((t) => t.state === "ready" || t.state === "review" || (t.state === "planned" && t.assigneeAgentId && t.reviewerAgentId));
			if (!hasNewWork) {
				if (tasksAfter.length > 0 && tasksAfter.every((t) => t.state === "done")) {
					this.updateMission(missionId, {
						state: "completed",
						summary: mgrRecord.resultText?.slice(0, 2000) ?? "All mission tasks completed.",
					});
				}
				break;
			}
		}

		const finalMission = this.store.getMission(missionId)!;
		this.recordAudit("mission", missionId, "mission.run.settled", `state=${finalMission.state} steps=${stepsExecuted}`);
		return {
			mission: finalMission,
			stepsExecuted,
			tasks: this.store.listTasks({ missionId }),
		};
	}

	exportSnapshot() {
		return this.store.exportSnapshot();
	}

	restoreSnapshot(snapshot: unknown, actorOverride?: string) {
		const result = this.store.restoreSnapshot(snapshot);
		this.store.insertAuditEvent("system", "snapshot", actorOverride ?? this.actor, "snapshot.restored", JSON.stringify(result.restored));
		return result;
	}

	resolveDispatch(dispatchId: string, resolution: "failed" | "stopped", note?: string, actorOverride?: string) {
		const record = this.store.resolveUncertainDispatch(dispatchId, resolution, note, actorOverride ?? this.actor);
		this.store.insertAuditEvent("dispatch", dispatchId, actorOverride ?? this.actor, `dispatch.resolved.${resolution}`, note ?? null);
		return record;
	}

	getDiagnostics(organizationId?: string) {
		const allDispatches = this.store.listDispatches();
		const tasks = this.store.listTasks(organizationId ? { organizationId } : undefined);
		const activeDispatchIds = new Set(
			allDispatches.filter((d) => d.state === "dispatching" || d.state === "running").map((d) => d.id),
		);
		const orphanedRunningTasks = tasks.filter((t) => {
			if (t.state !== "running") return false;
			const taskDispatches = this.store.listDispatchesByTask(t.id);
			return !taskDispatches.some((d) => activeDispatchIds.has(d.id));
		});
		const organizations = this.store.listOrganizations();
		const departmentsCount = organizationId
			? this.store.listDepartments(organizationId).length
			: organizations.reduce((sum, org) => sum + this.store.listDepartments(org.id).length, 0);
		return {
			schemaVersion: this.store.getSchemaVersion(),
			dataDir: this.store.dataDir,
			counts: {
				organizations: organizations.length,
				departments: departmentsCount,
				memberships: this.store.listMemberships(undefined, organizationId).length,
				projects: this.store.listProjects(organizationId).length,
				missions: this.store.listMissions(organizationId ? { organizationId } : undefined).length,
				tasks: tasks.length,
				dispatches: allDispatches.length,
			},
			activeDispatches: allDispatches.filter((d) => d.state === "dispatching" || d.state === "running"),
			uncertainDispatches: allDispatches.filter((d) => d.state === "uncertain"),
			blockedTasks: tasks.filter((t) => t.state === "blocked"),
			orphanedRunningTasks,
		};
	}

	// --- approval gates -------------------------------------------------------------

	private ensureApproved(organizationId: string, entityType: string, entityId: string, action: string, defaultTitle: string): void {
		const existing = this.store.listApprovals({ organizationId, entityType, entityId }).filter((a) => a.action === action);
		if (existing.some((a) => a.state === "approved")) return;
		const rejected = existing.find((a) => a.state === "rejected");
		if (rejected) {
			throw new Error(`Approval rejected (${rejected.id}): ${rejected.decisionNote ?? "no note"}`);
		}
		let pending = existing.find((a) => a.state === "pending");
		if (!pending) {
			pending = this.requestApproval({
				organizationId,
				entityType,
				entityId,
				action,
				title: defaultTitle,
			});
		}
		throw new Error(`Approval required before '${action}' (approvalId=${pending.id}).`);
	}

	requestApproval(input: {
		organizationId: string;
		entityType: string;
		entityId: string;
		action: string;
		title: string;
		details?: string;
		requiredApprover?: string;
		requestedBy?: string;
	}): Approval {
		const org = this.store.getOrganization(input.organizationId);
		if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
		const title = input.title.trim();
		if (!title) throw new Error("Approval title must not be empty.");
		const approval: Approval = {
			id: randomUUID(),
			organizationId: input.organizationId,
			entityType: input.entityType.trim(),
			entityId: input.entityId.trim(),
			action: input.action.trim(),
			title,
			details: input.details?.trim() || null,
			requestedBy: input.requestedBy?.trim() || this.actor,
			requiredApprover: input.requiredApprover?.trim() || null,
			state: "pending",
			decisionNote: null,
			decidedBy: null,
			createdAt: new Date().toISOString(),
			decidedAt: null,
		};
		this.store.insertApproval(approval);
		this.recordAudit("approval", approval.id, "approval.requested", `${approval.entityType}:${approval.entityId} action=${approval.action}`);
		return approval;
	}

	listApprovals(filters?: { organizationId?: string; entityType?: string; entityId?: string; state?: ApprovalState }): Approval[] {
		return this.store.listApprovals(filters);
	}

	decideApproval(approvalId: string, decision: "approved" | "rejected", note?: string, actorOverride?: string): Approval {
		if (decision !== "approved" && decision !== "rejected") {
			throw new Error("Decision must be 'approved' or 'rejected'.");
		}
		const existing = this.store.getApproval(approvalId);
		if (!existing) throw new Error(`Unknown approval '${approvalId}'.`);
		if (existing.state !== "pending") {
			throw new Error(`Approval '${approvalId}' is already '${existing.state}'.`);
		}
		const decidedBy = actorOverride?.trim() || this.actor;
		if (existing.requiredApprover && existing.requiredApprover !== decidedBy) {
			throw new Error(`Approval '${approvalId}' requires '${existing.requiredApprover}', got '${decidedBy}'.`);
		}
		const decidedAt = new Date().toISOString();
		this.store.updateApproval(approvalId, {
			state: decision,
			decisionNote: note?.trim() || null,
			decidedBy,
			decidedAt,
		});
		this.store.insertAuditEvent("approval", approvalId, decidedBy, `approval.${decision}`, note ?? null);
		return this.store.getApproval(approvalId)!;
	}

	// --- budgets --------------------------------------------------------------------

	private checkBudgets(organizationId: string, agentId: string | null, missionId: string | null): void {
		if (agentId) {
			const ab = this.store.getAgentBudget(organizationId, agentId);
			if (ab && ab.maxTokens !== null && ab.usedTokens >= ab.maxTokens) {
				const override = this.store
					.listApprovals({ organizationId, entityType: "agent", entityId: agentId, state: "approved" })
					.some((a) => a.action === "budget_override");
				if (!override) {
					throw new Error(`Agent '${agentId}' exceeded token budget (${ab.usedTokens}/${ab.maxTokens}).`);
				}
			}
		}
		if (missionId) {
			const mission = this.store.getMission(missionId);
			if (mission && mission.budgetTokens !== null && mission.usedTokens >= mission.budgetTokens) {
				const override = this.store
					.listApprovals({ organizationId, entityType: "mission", entityId: missionId, state: "approved" })
					.some((a) => a.action === "budget_override");
				if (!override) {
					throw new Error(`Mission '${mission.title}' exceeded token budget (${mission.usedTokens}/${mission.budgetTokens}).`);
				}
			}
		}
	}

	setAgentBudget(organizationId: string, agentId: string, maxTokens: number | null): AgentBudget {
		const org = this.store.getOrganization(organizationId);
		if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
		const trimmedAgent = agentId.trim();
		if (!trimmedAgent) throw new Error("Agent id must not be empty.");
		if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
			throw new Error("maxTokens must be a positive integer or null.");
		}
		const budget = this.store.upsertAgentBudget(organizationId, trimmedAgent, maxTokens);
		this.recordAudit("organization", organizationId, "budget.updated", `agent=${trimmedAgent} maxTokens=${maxTokens ?? "unlimited"}`);
		return budget;
	}

	getAgentBudget(organizationId: string, agentId: string): AgentBudget | undefined {
		return this.store.getAgentBudget(organizationId, agentId);
	}

	listAgentBudgets(organizationId?: string): AgentBudget[] {
		return this.store.listAgentBudgets(organizationId);
	}

	recordUsage(organizationId: string, agentId: string, tokens: number, costCents = 0, missionId?: string): void {
		this.store.addAgentUsage(organizationId, agentId, tokens, costCents);
		if (missionId) this.store.addMissionUsage(missionId, tokens);
		this.recordAudit("organization", organizationId, "usage.recorded", `agent=${agentId} tokens=${tokens} costCents=${costCents}`);
	}

	// --- recurring routines ---------------------------------------------------------

	createRoutine(input: {
		organizationId: string;
		departmentId?: string | null;
		projectId?: string | null;
		title: string;
		prompt: string;
		assigneeAgentId: string;
		reviewerAgentId: string;
		intervalMinutes: number;
		enabled?: boolean;
	}): Routine {
		const org = this.store.getOrganization(input.organizationId);
		if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
		if (org.state === "archived") throw new Error(`Organization '${org.name}' is archived.`);
		const title = input.title.trim();
		const prompt = input.prompt.trim();
		const assignee = input.assigneeAgentId.trim();
		const reviewer = input.reviewerAgentId.trim();
		if (!title) throw new Error("Routine title must not be empty.");
		if (!prompt) throw new Error("Routine prompt must not be empty.");
		if (!assignee || !reviewer) throw new Error("Routine requires both assigneeAgentId and reviewerAgentId.");
		if (assignee === reviewer) throw new Error("Routine reviewer must differ from assignee.");
		if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 1) {
			throw new Error("intervalMinutes must be an integer >= 1.");
		}
		const now = new Date();
		const enabled = input.enabled ?? true;
		const nextRunAt = enabled ? new Date(now.getTime() + input.intervalMinutes * 60_000).toISOString() : null;
		const routine: Routine = {
			id: randomUUID(),
			organizationId: input.organizationId,
			departmentId: input.departmentId?.trim() || null,
			projectId: input.projectId?.trim() || null,
			title,
			prompt,
			assigneeAgentId: assignee,
			reviewerAgentId: reviewer,
			intervalMinutes: input.intervalMinutes,
			enabled,
			lastRunAt: null,
			nextRunAt,
			lastTaskId: null,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		};
		this.store.insertRoutine(routine);
		this.recordAudit("organization", input.organizationId, "routine.created", `routine=${routine.id} title=${title}`);
		return routine;
	}

	listRoutines(organizationId?: string): Routine[] {
		return this.store.listRoutines(organizationId);
	}

	updateRoutine(
		id: string,
		fields: Partial<
			Pick<Routine, "title" | "prompt" | "assigneeAgentId" | "reviewerAgentId" | "intervalMinutes" | "enabled" | "departmentId" | "projectId">
		>,
	): Routine {
		const existing = this.store.getRoutine(id);
		if (!existing) throw new Error(`Unknown routine '${id}'.`);
		const assignee = fields.assigneeAgentId?.trim() || existing.assigneeAgentId;
		const reviewer = fields.reviewerAgentId?.trim() || existing.reviewerAgentId;
		if (assignee === reviewer) throw new Error("Routine reviewer must differ from assignee.");
		if (fields.intervalMinutes !== undefined && (!Number.isInteger(fields.intervalMinutes) || fields.intervalMinutes < 1)) {
			throw new Error("intervalMinutes must be an integer >= 1.");
		}
		const interval = fields.intervalMinutes ?? existing.intervalMinutes;
		const enabled = fields.enabled ?? existing.enabled;
		const now = new Date();
		const nextRunAt = enabled
			? existing.nextRunAt && fields.enabled === undefined && fields.intervalMinutes === undefined
				? existing.nextRunAt
				: new Date(now.getTime() + interval * 60_000).toISOString()
			: null;
		this.store.updateRoutine(id, {
			...fields,
			assigneeAgentId: assignee,
			reviewerAgentId: reviewer,
			intervalMinutes: interval,
			enabled,
			nextRunAt,
			updatedAt: now.toISOString(),
		});
		return this.store.getRoutine(id)!;
	}

	deleteRoutine(id: string): void {
		const existing = this.store.getRoutine(id);
		if (!existing) throw new Error(`Unknown routine '${id}'.`);
		this.store.deleteRoutine(id);
		this.recordAudit("organization", existing.organizationId, "routine.deleted", `routine=${id}`);
	}

	async runRoutine(id: string, startImmediately = true): Promise<{ routine: Routine; task: Task }> {
		const routine = this.store.getRoutine(id);
		if (!routine) throw new Error(`Unknown routine '${id}'.`);
		const task = this.createTask({
			organizationId: routine.organizationId,
			projectId: routine.projectId ?? undefined,
			title: `[Routine] ${routine.title}`,
			description: routine.prompt,
			assigneeAgentId: routine.assigneeAgentId,
			reviewerAgentId: routine.reviewerAgentId,
		});
		const now = new Date();
		const nextRunAt = routine.enabled ? new Date(now.getTime() + routine.intervalMinutes * 60_000).toISOString() : null;
		this.store.updateRoutine(id, {
			lastRunAt: now.toISOString(),
			nextRunAt,
			lastTaskId: task.id,
			updatedAt: now.toISOString(),
		});
		this.recordAudit("organization", routine.organizationId, "routine.triggered", `routine=${id} task=${task.id}`);
		if (startImmediately && this.dispatchService) {
			await this.startTask(task.id, routine.prompt);
		}
		return { routine: this.store.getRoutine(id)!, task: this.store.getTask(task.id)! };
	}

	async tickDueRoutines(nowIso = new Date().toISOString()): Promise<string[]> {
		const due = this.store.listRoutines().filter((r) => r.enabled && r.nextRunAt !== null && r.nextRunAt <= nowIso);
		const triggered: string[] = [];
		for (const r of due) {
			try {
				await this.runRoutine(r.id, true);
				triggered.push(r.id);
			} catch (error) {
				this.recordAudit("organization", r.organizationId, "routine.error", `routine=${r.id} ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return triggered;
	}

	private recordAudit(entityType: string, entityId: string, action: string, details: string | null): void {
		this.store.insertAuditEvent(entityType, entityId, this.actor, action, details);
	}
}
