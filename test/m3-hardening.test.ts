/**
 * M3 hardening tests: schema-versioned export/restore, restore guards,
 * diagnostics reporting, and manual resolution of uncertain dispatches.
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

class SimpleDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		request.onStarted?.({ sessionRef: "/sess/1" });
		return { outcome: "completed", sessionRef: "/sess/1", resultText: "done", identityScope: this.identityScope };
	}
}

function setupM3() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-m3-"));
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
	const driver = new SimpleDriver();
	const dispatchService = new DispatchService({ store, drivers: [driver], actor: "tester" });
	const workspace = new WorkspaceService({ store, actor: "tester", dispatchService });
	return { dir, store, dispatchService, workspace, ws };
}

test("export and restore round-trip organizations, nested departments, missions, tasks, and folder order", async () => {
	const { dir, store, workspace, ws } = setupM3();
	try {
		const org = workspace.createOrganization("Example Org", "Synthetic org");
		const parent = workspace.createDepartment(org.id, "Engineering", "Build", "worker-1");
		const child = workspace.createDepartment(org.id, "QA", "Verify", "reviewer-1", parent.id);
		workspace.addMembership("worker-1", parent.id, "Developer");
		workspace.addMembership("reviewer-1", child.id, "Reviewer", undefined, { reportsToAgentId: "worker-1" });
		const project = workspace.createProject(org.id, "Core", parent.id, ws);
		const mission = workspace.createMission({
			organizationId: org.id,
			departmentId: parent.id,
			projectId: project.id,
			title: "Release 1",
			goal: "Ship v1",
			maxTasks: 6,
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
		await workspace.startTask(t1.id);
		workspace.submitReview(t1.id, "reviewer-1", "accept", "Nice");
		store.setFolderOrder(org.id, [ws]);

		const snapshot = workspace.exportSnapshot();
		assert.equal(snapshot.version, 6);
		assert.equal(snapshot.organizations.length, 1);
		assert.equal(snapshot.departments.length, 2);
		assert.equal(snapshot.tasks.length, 2);
		assert.equal(snapshot.taskReviews.length, 1);

		// Restore into a fresh store directory.
		const dir2 = mkdtempSync(path.join(tmpdir(), "pithagoras-org-m3-restore-"));
		try {
			const store2 = new OrgStore(dir2);
			const ws2 = new WorkspaceService({ store: store2, actor: "restorer" });
			const restored = ws2.restoreSnapshot(snapshot);
			assert.equal(restored.restored.organizations, 1);
			assert.equal(restored.restored.departments, 2);
			assert.equal(restored.restored.tasks, 2);
			assert.equal(ws2.listTasks({ organizationId: org.id }).find((t) => t.title === "Task 2")?.dependsOnTaskId, t1.id);
			assert.deepEqual(store2.getFolderOrder(org.id), [ws]);
			store2.close();
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restore rejects unsupported schema version and malformed payloads", () => {
	const { dir, workspace } = setupM3();
	try {
		assert.throws(() => workspace.restoreSnapshot({ version: 999, organizations: [] }), /Unsupported snapshot version/);
		assert.throws(() => workspace.restoreSnapshot("not-an-object"), /JSON object/);
		assert.throws(() => workspace.restoreSnapshot({ version: 5, organizations: "bad" }), /must be an array/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("diagnostics reports uncertain dispatches and resolveDispatch settles them", () => {
	const { dir, store, workspace, ws } = setupM3();
	try {
		const org = workspace.createOrganization("Example Org");
		store.insertDispatch({
			id: "disp-uncertain-1",
			idempotencyKey: "k-uncertain-1",
			workerId: "worker-1",
			driver: "fake",
			identityScope: "parent-process",
			taskTitle: "Interrupted",
			prompt: "work",
			workspace: ws,
			state: "running",
			executorUser: null,
			executorPid: null,
			createdAt: new Date().toISOString(),
			taskId: null,
		});
		store.reconcileUncertain();

		const diag1 = workspace.getDiagnostics(org.id);
		assert.equal(diag1.schemaVersion, "6");
		assert.equal(diag1.uncertainDispatches.length, 1);
		assert.equal(diag1.uncertainDispatches[0]!.id, "disp-uncertain-1");

		const resolved = workspace.resolveDispatch("disp-uncertain-1", "stopped", "Verified stopped on host", "operator-1");
		assert.equal(resolved.state, "stopped");
		const diag2 = workspace.getDiagnostics(org.id);
		assert.equal(diag2.uncertainDispatches.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
