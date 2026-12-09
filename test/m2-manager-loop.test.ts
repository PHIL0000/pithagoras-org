/**
 * M2 tests: task dependencies, bounded retries, autonomous manager loop
 * (worker -> reviewer -> manager handoff), stop-mid-run guard, and maxTasks bound.
 * Uses a deterministic fake driver (mocked runtime).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import { WorkspaceService } from "../src/workspace.ts";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "../src/runtime/driver.ts";

class LoopFakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";
	readonly dispatches: DriverDispatchRequest[] = [];
	onDispatch?: (request: DriverDispatchRequest) => Promise<DriverDispatchResult> | DriverDispatchResult;

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		this.dispatches.push(request);
		request.onStarted?.({ sessionRef: `/sess/${this.dispatches.length}` });
		if (this.onDispatch) {
			return this.onDispatch(request);
		}
		return {
			outcome: "completed",
			sessionRef: `/sess/${this.dispatches.length}`,
			resultText: "ok",
			identityScope: this.identityScope,
		};
	}
}

function setupM2() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-m2-"));
	const ws = path.join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([
			{ id: "manager-1", driver: "fake", workspace: ws },
			{ id: "worker-1", driver: "fake", workspace: ws },
			{ id: "reviewer-1", driver: "fake", workspace: ws },
		]),
	);
	const store = new OrgStore(dir);
	const driver = new LoopFakeDriver();
	const dispatchService = new DispatchService({ store, drivers: [driver], actor: "tester" });
	const workspace = new WorkspaceService({ store, actor: "tester", dispatchService });

	const org = workspace.createOrganization("Example Org");
	const dept = workspace.createDepartment(org.id, "Engineering", "Build software", "manager-1");
	workspace.addMembership("worker-1", dept.id, "Developer");
	workspace.addMembership("reviewer-1", dept.id, "Reviewer");
	const project = workspace.createProject(org.id, "Core", dept.id, ws);
	return { dir, store, driver, dispatchService, workspace, org, dept, project, ws };
}

test("task dependencies block early start, reject cycles, and unlock when dependency is done", async () => {
	const { dir, workspace, org, project } = setupM2();
	try {
		const t1 = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Step 1",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
		});
		const t2 = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Step 2",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			dependsOnTaskId: t1.id,
		});

		assert.throws(() => workspace.assignTask(t1.id, { dependsOnTaskId: t1.id }), /depend on itself/);
		assert.throws(() => workspace.assignTask(t1.id, { dependsOnTaskId: t2.id }), /cycle/i);
		await assert.rejects(() => workspace.startTask(t2.id), /depends on/);

		// Complete t1 + independent review -> t2 unlocks.
		await workspace.startTask(t1.id);
		workspace.submitReview(t1.id, "reviewer-1", "accept", "LGTM");
		const res2 = await workspace.startTask(t2.id);
		assert.equal(res2.task.state, "review");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bounded retries stop task after maxRetries + 1 attempts", async () => {
	const { dir, workspace, driver, org, project } = setupM2();
	try {
		driver.onDispatch = () => ({ outcome: "failed", errorText: "transient", identityScope: "parent-process" });
		const task = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Flaky work",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			maxRetries: 1,
		});

		// Attempt 1 -> blocked
		await workspace.startTask(task.id);
		assert.equal(workspace.getTask(task.id)?.attemptCount, 1);
		workspace.transitionTask(task.id, "ready");

		// Attempt 2 -> blocked
		await workspace.startTask(task.id);
		assert.equal(workspace.getTask(task.id)?.attemptCount, 2);
		workspace.transitionTask(task.id, "ready");

		// Attempt 3 -> rejected by maxRetries
		await assert.rejects(() => workspace.startTask(task.id), /exceeded max attempts/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("autonomous manager loop executes tasks in dependency order, hands off to reviewer, and completes mission", async () => {
	const { dir, workspace, driver, org, dept, project } = setupM2();
	try {
		const mission = workspace.createMission({
			organizationId: org.id,
			departmentId: dept.id,
			projectId: project.id,
			title: "Ship Feature X",
			goal: "Implement and review Feature X",
			managerAgentId: "manager-1",
			maxTasks: 5,
		});

		let managerPhase = 0;
		driver.onDispatch = (req) => {
			if (req.workerId === "manager-1") {
				managerPhase++;
				if (managerPhase === 1) {
					const t1 = workspace.createTask({
						organizationId: org.id,
						projectId: project.id,
						missionId: mission.id,
						title: "Design",
						assigneeAgentId: "worker-1",
						reviewerAgentId: "reviewer-1",
					});
					workspace.createTask({
						organizationId: org.id,
						projectId: project.id,
						missionId: mission.id,
						title: "Implement",
						assigneeAgentId: "worker-1",
						reviewerAgentId: "reviewer-1",
						dependsOnTaskId: t1.id,
					});
					return { outcome: "completed", resultText: "Planned 2 tasks.", identityScope: "parent-process" };
				}
				return { outcome: "completed", resultText: "Feature X shipped and reviewed.", identityScope: "parent-process" };
			}
			if (req.workerId === "reviewer-1") {
				// Extract taskId from prompt and submit independent review.
				const match = req.prompt.match(/taskId="([^"]+)"/);
				assert.ok(match?.[1], "Reviewer prompt must include taskId");
				workspace.submitReview(match[1], "reviewer-1", "accept", "Verified");
				return { outcome: "completed", resultText: "Approved", identityScope: "parent-process" };
			}
			return { outcome: "completed", resultText: "Implemented", identityScope: "parent-process" };
		};

		const result = await workspace.runMission(mission.id);
		assert.equal(result.mission.state, "completed");
		assert.equal(result.tasks.length, 2);
		assert.ok(result.tasks.every((t) => t.state === "done"));
		assert.ok(result.mission.summary?.includes("Feature X"));
		// Order: manager -> t1 worker -> t1 reviewer -> t2 worker -> t2 reviewer -> manager summary
		assert.deepEqual(
			driver.dispatches.map((d) => d.workerId),
			["manager-1", "worker-1", "reviewer-1", "worker-1", "reviewer-1", "manager-1"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stopping a mission mid-run prevents dispatching any successor", async () => {
	const { dir, workspace, driver, org, dept, project } = setupM2();
	try {
		const mission = workspace.createMission({
			organizationId: org.id,
			departmentId: dept.id,
			projectId: project.id,
			title: "Stoppable Mission",
			goal: "Should stop cleanly",
			managerAgentId: "manager-1",
		});
		const t1 = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "Task 1",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
		});
		workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "Task 2",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			dependsOnTaskId: t1.id,
		});

		driver.onDispatch = () => {
			// Operator stops the mission while Task 1 is running.
			workspace.updateMission(mission.id, { state: "stopped" });
			return { outcome: "completed", resultText: "done t1", identityScope: "parent-process" };
		};

		const result = await workspace.runMission(mission.id);
		assert.equal(result.mission.state, "stopped");
		assert.equal(driver.dispatches.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("maxTasks bound stops runaway task creation", async () => {
	const { dir, workspace, driver, org, dept, project } = setupM2();
	try {
		const mission = workspace.createMission({
			organizationId: org.id,
			departmentId: dept.id,
			projectId: project.id,
			title: "Bounded Mission",
			goal: "Enforce maxTasks",
			managerAgentId: "manager-1",
			maxTasks: 1,
		});
		workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "Blocked Task",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
		});
		const tasks = workspace.listTasks({ missionId: mission.id });
		workspace.transitionTask(tasks[0]!.id, "ready");
		workspace.transitionTask(tasks[0]!.id, "blocked", "Need input");

		driver.onDispatch = () => ({ outcome: "completed", resultText: "Cannot add more", identityScope: "parent-process" });
		const result = await workspace.runMission(mission.id);
		assert.equal(result.mission.state, "blocked");
		assert.equal(driver.dispatches.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
