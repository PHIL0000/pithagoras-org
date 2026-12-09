/**
 * M1 workspace tests: organization scoping, validated workspace references,
 * independent review enforcement, task lifecycle protection, restart
 * reconciliation, and persistence. Uses a fake dispatch driver (mocked
 * runtime; native identity/cancellation are not proven here).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import { WorkspaceService } from "../src/workspace.ts";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "../src/runtime/driver.ts";

class FakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";
	behavior: "complete" | "fail" | "hang" = "complete";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		request.onStarted?.({ sessionRef: "/sess/fake" });
		if (this.behavior === "fail") {
			return { outcome: "failed", errorText: "boom", identityScope: this.identityScope };
		}
		if (this.behavior === "hang") {
			return new Promise<DriverDispatchResult>((resolve) => {
				request.signal.addEventListener(
					"abort",
					() => resolve({ outcome: "stopped", sessionRef: "/sess/fake", identityScope: this.identityScope }),
					{ once: true },
				);
			});
		}
		return {
			outcome: "completed",
			sessionRef: "/sess/fake",
			resultText: "task result",
			identityScope: this.identityScope,
		};
	}
}

function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-m1-"));
	const projectWorkspace = path.join(dir, "project-ws");
	mkdirSync(projectWorkspace, { recursive: true });
	const store = new OrgStore(dir);
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([{ id: "agent-1", driver: "fake", workspace: projectWorkspace }]),
	);
	const driver = new FakeDriver();
	const dispatchService = new DispatchService({ store, drivers: [driver], actor: "tester" });
	const workspace = new WorkspaceService({ store, actor: "tester", dispatchService });
	// Canonical form: tmpdirs can be symlinks (e.g. macOS /var -> /private/var).
	return { dir, store, workspace, dispatchService, driver, projectWorkspace, canonicalProjectWorkspace: realpathSync(projectWorkspace) };
}

/** Create an organization with a department and both test agents as members. */
function orgWithMembers(workspace: WorkspaceService) {
	const org = workspace.createOrganization("Example Org");
	const dept = workspace.createDepartment(org.id, "Dev", "Development department", "agent-manager");
	workspace.addMembership("agent-1", dept.id, "developer");
	workspace.addMembership("agent-2", dept.id, "reviewer");
	return { org, dept };
}

test("organization lifecycle and audit trail", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Example Org", "Example organization for tests");
		assert.equal(org.name, "Example Org");
		assert.equal(workspace.listOrganizations().length, 1);
		const audit = workspace.listAudit("organization", org.id);
		assert.ok(audit.some((event) => event.action === "organization.created"));
		assert.equal(audit[0]?.actor, "tester");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("organization state is validated and archived organizations block new work", () => {
	const { dir, store, workspace } = setup();
	try {
		const { org, dept } = orgWithMembers(workspace);
		assert.throws(() => workspace.updateOrganization(org.id, { state: "paused" }), /Invalid organization state/);
		// A task created before archiving remains manageable afterwards.
		const task = workspace.createTask({ organizationId: org.id, title: "Existing" });
		workspace.updateOrganization(org.id, { state: "archived" });
		assert.throws(() => workspace.createTask({ organizationId: org.id, title: "T" }), /archived/);
		assert.throws(() => workspace.createProject(org.id, "P2", dept.id), /archived/);
		assert.equal(workspace.getTask(task.id)?.state, "planned");
		workspace.transitionTask(task.id, "ready");
		assert.equal(workspace.getTask(task.id)?.state, "ready");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("departments are organization-scoped and memberships work", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		assert.throws(() => workspace.createDepartment("no-such-org", "D"), /Unknown organization/);
		const dept = workspace.createDepartment(org.id, "R&D", "Development", "agent-manager");
		assert.equal(dept.organizationId, org.id);
		const membership = workspace.addMembership("agent-1", dept.id, "developer");
		assert.equal(membership.agentId, "agent-1");
		assert.throws(() => workspace.addMembership("agent-2", "no-such-dept"), /Unknown department/);
		// One membership per agent per organization: duplicates are rejected
		// server-side (service-level check, backed by partial unique indexes).
		assert.throws(() => workspace.addMembership("agent-1", dept.id), /already a member of organization/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("projects validate department ownership and existing workspace references", () => {
	const { dir, store, workspace, projectWorkspace, canonicalProjectWorkspace } = setup();
	try {
		const orgA = workspace.createOrganization("Org A");
		const orgB = workspace.createOrganization("Org B");
		const deptA = workspace.createDepartment(orgA.id, "R&D");
		const deptB = workspace.createDepartment(orgB.id, "Ops");

		// Cross-organization department is rejected.
		assert.throws(() => workspace.createProject(orgA.id, "P", deptB.id), /belongs to organization/);
		// Missing workspace directory is rejected.
		assert.throws(
			() => workspace.createProject(orgA.id, "P", deptA.id, path.join(dir, "missing")),
			/does not exist/,
		);
		// Relative paths are rejected.
		assert.throws(() => workspace.createProject(orgA.id, "P", deptA.id, "relative/ws"), /absolute path/);
		// A regular file is not a valid workspace directory.
		const filePath = path.join(dir, "not-a-dir.txt");
		writeFileSync(filePath, "x");
		assert.throws(() => workspace.createProject(orgA.id, "P", deptA.id, filePath), /not a directory/);
		// Existing workspace is accepted and canonicalized.
		const project = workspace.createProject(orgA.id, "P", deptA.id, projectWorkspace);
		assert.equal(project.workspaceRef, canonicalProjectWorkspace);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tasks enforce independent review, project scoping, and workspace containment", () => {
	const { dir, store, workspace, projectWorkspace, canonicalProjectWorkspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const dept = workspace.createDepartment(org.id, "R&D");
		const project = workspace.createProject(org.id, "P", dept.id, projectWorkspace);

		assert.throws(
			() => workspace.createTask({ organizationId: org.id, title: "T", assigneeAgentId: "a", reviewerAgentId: "a" }),
			/Reviewer must be a different agent/,
		);
		const otherOrg = workspace.createOrganization("Org B");
		assert.throws(
			() => workspace.createTask({ organizationId: otherOrg.id, projectId: project.id, title: "T" }),
			/belongs to organization/,
		);
		const task = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Implement fixture reader",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		assert.equal(task.state, "planned");
		assert.equal(task.workspace, canonicalProjectWorkspace);
		// Empty title is rejected.
		assert.throws(() => workspace.createTask({ organizationId: org.id, title: "  " }), /must not be empty/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("manual transitions cannot bypass execution proof or independent review", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const task = workspace.createTask({ organizationId: org.id, title: "T" });
		// running/review/done are reserved for the verified paths.
		assert.throws(() => workspace.transitionTask(task.id, "running"), /verified paths/);
		assert.throws(() => workspace.transitionTask(task.id, "review"), /verified paths/);
		assert.throws(() => workspace.transitionTask(task.id, "done"), /verified paths/);
		// Manual-safe transitions still work.
		workspace.transitionTask(task.id, "ready");
		assert.equal(workspace.getTask(task.id)?.state, "ready");
		workspace.transitionTask(task.id, "cancelled");
		assert.equal(workspace.getTask(task.id)?.state, "cancelled");
		assert.throws(() => workspace.transitionTask(task.id, "ready"), /not allowed/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startTask requires organization membership for assignee and reviewer", async () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		// No memberships at all.
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
			workspace: dir,
		});
		await assert.rejects(() => workspace.startTask(task.id), /not a member of any department/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("task start dispatches, shows running, and independent review completes it", async () => {
	const { dir, store, workspace, projectWorkspace, canonicalProjectWorkspace } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const project = workspace.createProject(org.id, "P", workspace.listDepartments(org.id)[0]!.id, projectWorkspace);
		const task = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Read fixture",
			description: "Read README.md and summarize it.",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		assert.equal(task.workspace, canonicalProjectWorkspace);

		const result = await workspace.startTask(task.id);
		assert.equal(result.outcome, "completed");
		assert.equal(result.task.state, "review");
		assert.equal(result.task.resultSummary, "task result");
		// The dispatch is linked and carries the native session reference.
		const dispatches = store.listDispatchesByTask(task.id);
		assert.equal(dispatches.length, 1);
		assert.equal(dispatches[0]?.sessionRef, "/sess/fake");

		// Wrong reviewer is rejected.
		assert.throws(() => workspace.submitReview(task.id, "agent-3", "accept"), /not the assigned reviewer/);
		// Assignee cannot review its own task.
		assert.throws(() => workspace.submitReview(task.id, "agent-1", "accept"), /not the assigned reviewer|different agent/);
		// Assigned reviewer accepts.
		const review = workspace.submitReview(task.id, "agent-2", "accept", "Looks good.");
		assert.equal(review.decision, "accept");
		assert.equal(workspace.getTask(task.id)?.state, "done");
		assert.equal(workspace.listTaskReviews(task.id).length, 1);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("task shows running while the execution runs and stop settles it", async () => {
	const { dir, store, workspace, driver, dispatchService } = setup();
	try {
		driver.behavior = "hang";
		const { org } = orgWithMembers(workspace);
		const workerWorkspace = JSON.parse(readFileSync(path.join(dir, "workers.json"), "utf8"))[0].workspace as string;
		const task = workspace.createTask({
			organizationId: org.id,
			title: "Long task",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
			workspace: workerWorkspace,
		});
		const pending = workspace.startTask(task.id);
		// Poll until the task is visibly running with the persisted session ref.
		let runningTask: ReturnType<typeof workspace.getTask>;
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			runningTask = workspace.getTask(task.id);
			if (runningTask?.state === "running") break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(runningTask?.state, "running");
		const dispatches = store.listDispatchesByTask(task.id);
		assert.equal(dispatches[0]?.sessionRef, "/sess/fake");
		// Stop the active dispatch; the task then settles as blocked (stopped).
		await dispatchService.stop(dispatches[0]!.id);
		const result = await pending;
		assert.equal(result.outcome, "stopped");
		assert.equal(workspace.getTask(task.id)?.state, "blocked");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("request_changes returns a task to ready; failures block it", async () => {
	const { dir, store, workspace, driver } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const workerWorkspace = JSON.parse(readFileSync(path.join(dir, "workers.json"), "utf8"))[0].workspace as string;
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
			workspace: workerWorkspace,
		});
		await workspace.startTask(task.id);
		workspace.submitReview(task.id, "agent-2", "request_changes", "Fix the summary.");
		assert.equal(workspace.getTask(task.id)?.state, "ready");

		// Now make the driver fail and restart the task as a new attempt.
		driver.behavior = "fail";
		await workspace.startTask(task.id);
		const blocked = workspace.getTask(task.id);
		assert.equal(blocked?.state, "blocked");
		assert.ok(blocked?.blockedReason?.includes("boom"));
		// The second attempt uses a distinct idempotency key.
		const dispatches = store.listDispatchesByTask(task.id);
		assert.equal(dispatches.length, 2);
		assert.notEqual(dispatches[0]?.idempotencyKey, dispatches[1]?.idempotencyKey);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("duplicate start while an execution is active is rejected", async () => {
	const { dir, store, workspace } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const workerWorkspace = JSON.parse(readFileSync(path.join(dir, "workers.json"), "utf8"))[0].workspace as string;
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
			workspace: workerWorkspace,
		});
		// Use the hang behavior by swapping the driver behavior through a second service is complex;
		// instead assert the guard directly: create a fake active dispatch record.
		store.insertDispatch({
			id: "fake-active",
			idempotencyKey: "fake-active-key",
			workerId: "agent-1",
			driver: "fake",
			identityScope: "parent-process",
			taskTitle: task.title,
			prompt: "p",
			workspace: workerWorkspace,
			state: "running",
			createdAt: new Date().toISOString(),
			executorUser: "tester",
			executorPid: process.pid,
			taskId: task.id,
		});
		await assert.rejects(() => workspace.startTask(task.id), /already has an active execution/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart reconciliation blocks tasks left in running", () => {
	const { dir, store, workspace } = setup();
	let taskId = "";
	try {
		const { org } = orgWithMembers(workspace);
		const task = workspace.createTask({ organizationId: org.id, title: "T" });
		taskId = task.id;
		store.updateTask(task.id, { state: "running" });
		store.close();
	} finally {
		// Reopen for the reconciliation check below.
	}
	const reopened = new OrgStore(dir);
	try {
		const workspace2 = new WorkspaceService({ store: reopened, actor: "tester" });
		const affected = workspace2.reconcileTasksOnStartup();
		assert.ok(affected.includes(taskId));
		const task = workspace2.getTask(taskId);
		assert.equal(task?.state, "blocked");
		assert.ok(task?.blockedReason?.includes("restart"));
	} finally {
		reopened.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("organization update and next-required-action derivation", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const updated = workspace.updateOrganization(org.id, { description: "Updated.", state: "active" });
		assert.equal(updated.description, "Updated.");
		assert.equal(updated.state, "active");
		assert.throws(() => workspace.updateOrganization(org.id, { name: "  " }), /must not be empty/);

		const planned = workspace.createTask({ organizationId: org.id, title: "T" });
		assert.ok(workspace.nextRequiredAction(planned)?.includes("Assign"));
		const assigned = workspace.createTask({
			organizationId: org.id,
			title: "T2",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		assert.ok(workspace.nextRequiredAction(assigned)?.includes("task_start"));
		workspace.transitionTask(assigned.id, "ready");
		assert.ok(workspace.nextRequiredAction(workspace.getTask(assigned.id)!)?.includes("task_start"));
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("task_assign updates assignment with independent-review and workspace rules", () => {
	const { dir, workspace, projectWorkspace, canonicalProjectWorkspace } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const task = workspace.createTask({ organizationId: org.id, title: "T" });
		const assigned = workspace.assignTask(task.id, { assigneeAgentId: "agent-1", reviewerAgentId: "agent-2" });
		assert.equal(assigned.assigneeAgentId, "agent-1");
		assert.equal(assigned.reviewerAgentId, "agent-2");
		// Independent review: reviewer must differ from the assignee.
		assert.throws(() => workspace.assignTask(task.id, { reviewerAgentId: "agent-1" }), /different agent/);
		// Workspace assignment is validated and recorded.
		const withWorkspace = workspace.assignTask(task.id, { workspace: projectWorkspace });
		assert.equal(withWorkspace.workspace, canonicalProjectWorkspace);
		// Unknown task.
		assert.throws(() => workspace.assignTask("nope", { assigneeAgentId: "agent-1" }), /Unknown task/);
		// Audit trail records the assignment.
		assert.ok(workspace.listAudit("task", task.id).some((event) => event.action === "task.assigned"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("task_assign is rejected once the task runs or is finished", () => {
	const { dir, store, workspace } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		// Simulate a started execution without a real driver run.
		store.updateTask(task.id, { state: "running" });
		assert.throws(() => workspace.assignTask(task.id, { assigneeAgentId: "agent-2" }), /cannot be reassigned/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cancel guard: a cancelled task never starts", async () => {
	const { dir, workspace, projectWorkspace } = setup();
	try {
		const { org } = orgWithMembers(workspace);
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
			workspace: projectWorkspace,
		});
		workspace.transitionTask(task.id, "cancelled");
		await assert.rejects(() => workspace.startTask(task.id), /cancelled; it cannot be started/);
		// Assignment is also closed for cancelled tasks.
		assert.throws(() => workspace.assignTask(task.id, { assigneeAgentId: "agent-2" }), /cannot be reassigned/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workspace data survives a store reopen (restart persistence)", () => {
	const { dir, store, workspace } = setup();
	let orgId = "";
	let taskId = "";
	try {
		const org = workspace.createOrganization("Persist Org");
		orgId = org.id;
		const task = workspace.createTask({ organizationId: org.id, title: "Persist task" });
		taskId = task.id;
	} finally {
		store.close();
	}
	// Reopen like after a host restart.
	const reopened = new OrgStore(dir);
	try {
		const workspace2 = new WorkspaceService({ store: reopened, actor: "tester" });
		assert.equal(workspace2.getOrganization(orgId)?.name, "Persist Org");
		assert.equal(workspace2.getTask(taskId)?.title, "Persist task");
		assert.ok(workspace2.listAudit("task", taskId).length >= 1);
	} finally {
		reopened.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("department update, role descriptions, membership removal, project teams, missions, and agent context", async () => {
	const { dir, store, workspace, projectWorkspace } = setup();
	try {
		const org = workspace.createOrganization("Acme Org", "Synthetic organization");
		const dept = workspace.createDepartment(org.id, "Platform", "Core platform systems", "agent-lead");
		const updatedDept = workspace.updateDepartment(dept.id, {
			purpose: "Platform & runtime infrastructure",
			managerAgentId: "agent-lead",
		});
		assert.equal(updatedDept.purpose, "Platform & runtime infrastructure");

		const m1 = workspace.addMembership("agent-1", dept.id, "Backend Developer", "Implements services and SQLite migrations");
		const m2 = workspace.addMembership("agent-2", dept.id, "QA Reviewer", "Performs independent verification");
		assert.equal(m1.description, "Implements services and SQLite migrations");

		const m1Updated = workspace.updateMembership(m1.id, { role: "Senior Backend Developer" });
		assert.equal(m1Updated.role, "Senior Backend Developer");

		const project = workspace.createProject(org.id, "Core Engine", dept.id, projectWorkspace, "Primary repository");
		assert.equal(project.description, "Primary repository");
		const updatedProject = workspace.updateProject(project.id, { description: "Updated project scope" });
		assert.equal(updatedProject.description, "Updated project scope");

		// Foreign agent not in org cannot be assigned to project.
		assert.throws(() => workspace.addProjectMembership(project.id, "outsider-agent", "Dev"), /not a member of organization/);
		const pm1 = workspace.addProjectMembership(project.id, "agent-1", "Implementer", "Owns storage layer");
		assert.equal(workspace.listProjectMemberships(project.id).length, 1);

		// Missions inherit department manager when managerAgentId is omitted.
		const mission = workspace.createMission({
			organizationId: org.id,
			projectId: project.id,
			title: "Deliver v1 Storage",
			goal: "Ship validated SQLite storage with migrations",
			acceptanceCriteria: "All unit tests pass",
		});
		assert.equal(mission.managerAgentId, "agent-lead");
		assert.equal(mission.departmentId, dept.id);

		// Task linked to mission inherits project and runs without explicit workspace override.
		const task = workspace.createTask({
			organizationId: org.id,
			missionId: mission.id,
			title: "Add schema v3 migration",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		assert.equal(task.projectId, project.id);
		assert.equal(task.missionId, mission.id);

		// Agent context aggregates departments, teammates, projects, missions, and tasks.
		const ctx = workspace.getAgentContext("agent-1");
		assert.equal(ctx.organizations.length, 1);
		assert.equal(ctx.departments[0]?.role, "Senior Backend Developer");
		assert.equal(ctx.departments[0]?.teammates[0]?.agentId, "agent-2");
		assert.equal(ctx.projects[0]?.projectId, project.id);
		assert.equal(ctx.missions[0]?.id, mission.id);
		assert.equal(ctx.assignedTasks[0]?.id, task.id);

		// Mission state update and membership removal work cleanly.
		const completedMission = workspace.updateMission(mission.id, { state: "completed" });
		assert.equal(completedMission.state, "completed");

		workspace.removeProjectMembership(pm1.id);
		assert.equal(workspace.listProjectMemberships(project.id).length, 0);
		workspace.removeMembership(m2.id);
		assert.equal(workspace.listMemberships(dept.id).length, 1);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("task, mission, project, and department deletion preserve foreign keys and reject deleting running tasks", async () => {
	const { dir, store, workspace, projectWorkspace } = setup();
	try {
		const { org, dept } = orgWithMembers(workspace);
		const project = workspace.createProject(org.id, "Deletable Project", dept.id, projectWorkspace);
		const mission = workspace.createMission({
			organizationId: org.id,
			projectId: project.id,
			title: "Deletable Mission",
			goal: "Test cleanup",
		});
		const task = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "Deletable Task",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});

		// Running tasks cannot be deleted.
		store.updateTask(task.id, { state: "running" });
		assert.throws(() => workspace.deleteTask(task.id), /currently running/);
		store.updateTask(task.id, { state: "ready" });

		// Run and review the task so both dispatches and task_reviews reference it.
		const run = await workspace.startTask(task.id);
		workspace.submitReview(task.id, "agent-2", "accept", "Approved");

		// Deleting the finished task succeeds and retains the historical dispatch with taskId unlinked.
		workspace.deleteTask(task.id);
		assert.equal(workspace.getTask(task.id), undefined);
		assert.equal(store.getDispatch(run.dispatchId)?.taskId, null);

		// Department cannot be deleted while it still owns a project.
		assert.throws(() => workspace.deleteDepartment(dept.id), /still owns 1 project/);

		workspace.deleteMission(mission.id);
		assert.equal(workspace.getMission(mission.id), undefined);

		workspace.deleteProject(project.id);
		assert.equal(workspace.getProject(project.id), undefined);

		workspace.deleteDepartment(dept.id);
		assert.equal(workspace.getDepartment(dept.id), undefined);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
