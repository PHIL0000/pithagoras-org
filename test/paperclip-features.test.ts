/**
 * Paperclip governance & automation tests:
 * - Approval gates on tasks & missions
 * - Agent & mission token budgets + usage tracking + budget override
 * - Recurring routines + due-tick execution
 * - Schema v6 snapshot round-trip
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

class GovernanceFakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		request.onStarted?.({ sessionRef: "/sess/gov" });
		return {
			outcome: "completed",
			sessionRef: "/sess/gov",
			resultText: "done",
			identityScope: this.identityScope,
		};
	}
}

function setupGov() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-v6-"));
	const ws = path.join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([
			{ id: "worker-1", driver: "fake", workspace: ws },
			{ id: "reviewer-1", driver: "fake", workspace: ws },
		]),
	);
	const store = new OrgStore(dir);
	const driver = new GovernanceFakeDriver();
	const dispatchService = new DispatchService({ store, drivers: [driver], actor: "tester" });
	const workspace = new WorkspaceService({ store, actor: "tester", dispatchService });
	const org = workspace.createOrganization("Example Org");
	const dept = workspace.createDepartment(org.id, "Ops", "Operations", "worker-1");
	workspace.addMembership("worker-1", dept.id, "Worker");
	workspace.addMembership("reviewer-1", dept.id, "Reviewer");
	const project = workspace.createProject(org.id, "Core", dept.id, ws);
	return { dir, store, workspace, org, dept, project };
}

test("approval gates block task execution until approved and stay blocked when rejected", async () => {
	const { dir, workspace, org, project } = setupGov();
	try {
		const task = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Deploy change",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			requireApproval: true,
		});

		await assert.rejects(() => workspace.startTask(task.id), /Approval required/);
		const pending = workspace.listApprovals({ organizationId: org.id, state: "pending" });
		assert.equal(pending.length, 1);

		workspace.decideApproval(pending[0]!.id, "approved", "Go ahead", "operator-1");
		const started = await workspace.startTask(task.id);
		assert.equal(started.task.state, "review");

		const rejectedTask = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			title: "Risky change",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			requireApproval: true,
		});
		await assert.rejects(() => workspace.startTask(rejectedTask.id), /Approval required/);
		const pending2 = workspace.listApprovals({ organizationId: org.id, state: "pending" });
		workspace.decideApproval(pending2[0]!.id, "rejected", "Too risky", "operator-1");
		await assert.rejects(() => workspace.startTask(rejectedTask.id), /Approval rejected/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agent and mission token budgets enforce limits and support budget_override approvals", async () => {
	const { dir, workspace, org, dept, project } = setupGov();
	try {
		workspace.setAgentBudget(org.id, "worker-1", 5);
		const mission = workspace.createMission({
			organizationId: org.id,
			departmentId: dept.id,
			projectId: project.id,
			title: "Budgeted Mission",
			goal: "Stay within budget",
			budgetTokens: 100,
		});

		const t1 = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "First run",
			description: "12345678901234567890", // >= 5 estimated tokens
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
		});
		await workspace.startTask(t1.id);
		const ab = workspace.getAgentBudget(org.id, "worker-1");
		assert.ok((ab?.usedTokens ?? 0) >= 5);

		const t2 = workspace.createTask({
			organizationId: org.id,
			projectId: project.id,
			missionId: mission.id,
			title: "Over budget",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
		});
		await assert.rejects(() => workspace.startTask(t2.id), /exceeded token budget/);

		// Grant budget_override approval
		const ov = workspace.requestApproval({
			organizationId: org.id,
			entityType: "agent",
			entityId: "worker-1",
			action: "budget_override",
			title: "Allow extra tokens",
		});
		workspace.decideApproval(ov.id, "approved", "Approved", "operator-1");
		const res2 = await workspace.startTask(t2.id);
		assert.equal(res2.task.state, "review");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("recurring routines create and run tasks and round-trip in v6 snapshot", async () => {
	const { dir, store, workspace, org, dept, project } = setupGov();
	try {
		const routine = workspace.createRoutine({
			organizationId: org.id,
			departmentId: dept.id,
			projectId: project.id,
			title: "Daily Health Check",
			prompt: "Check service health",
			assigneeAgentId: "worker-1",
			reviewerAgentId: "reviewer-1",
			intervalMinutes: 60,
		});
		assert.equal(routine.enabled, true);

		const runRes = await workspace.runRoutine(routine.id, true);
		assert.equal(runRes.task.state, "review");
		assert.equal(runRes.routine.lastTaskId, runRes.task.id);

		// Snapshot v6 preserves routines, approvals, and budgets
		workspace.setAgentBudget(org.id, "worker-1", 500);
		const snap = workspace.exportSnapshot();
		assert.equal(snap.version, 6);
		assert.equal(snap.routines.length, 1);
		assert.equal(snap.agentBudgets.length, 1);

		const dir2 = mkdtempSync(path.join(tmpdir(), "pithagoras-org-v6-restore-"));
		try {
			const store2 = new OrgStore(dir2);
			const ws2 = new WorkspaceService({ store: store2, actor: "restorer" });
			ws2.restoreSnapshot(snap);
			assert.equal(ws2.listRoutines(org.id).length, 1);
			assert.equal(ws2.getAgentBudget(org.id, "worker-1")?.maxTokens, 500);
			store2.close();
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
		void store;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
