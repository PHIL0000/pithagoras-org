/**
 * Agent-tool registration rules: worker chats are read-only, and review
 * identity comes from the runtime rather than from a model-supplied name.
 * Uses stand-ins for the pi helper libraries (mocked; no pi runtime involved).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import { WorkspaceService } from "../src/workspace.ts";
import { READ_ONLY_TOOLS, registerOrgTools, type PiLibs } from "../src/pi-tools.ts";

type RegisteredTool = {
	name: string;
	execute: (id: string, params: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
};

// Schema builders are irrelevant here; every call returns an inert object.
const fakeType = new Proxy({}, { get: () => () => ({}) });
const libs = { Type: fakeType, defineTool: (tool: unknown) => tool } as unknown as PiLibs;

function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-tools-"));
	const store = new OrgStore(dir);
	const dispatchService = new DispatchService({ store, drivers: [], actor: "tester" });
	const workspaceService = new WorkspaceService({ store, actor: "tester", dispatchService });
	return { dir, store, dispatchService, workspaceService };
}

function register(options: Parameters<typeof registerOrgTools>[3], services: ReturnType<typeof setup>) {
	const tools = new Map<string, RegisteredTool>();
	const pi = { registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool) };
	registerOrgTools(pi as never, services, libs, options);
	return tools;
}

test("a worker chat only gets read-only tools", () => {
	const services = setup();
	try {
		const tools = register({ readOnly: true }, services);
		assert.ok(tools.size > 0);
		for (const name of tools.keys()) assert.ok(READ_ONLY_TOOLS.has(name), `${name} must not be offered to a worker`);
		for (const forbidden of ["task_review", "task_start", "task_transition", "task_assign", "org_dispatch", "org_stop", "org_update", "org_create"]) {
			assert.equal(tools.has(forbidden), false, forbidden);
		}
	} finally {
		services.store.close();
		rmSync(services.dir, { recursive: true, force: true });
	}
});

test("a regular chat gets the full tool set", () => {
	const services = setup();
	try {
		const tools = register({}, services);
		for (const name of ["task_review", "task_start", "task_assign", "task_transition", "org_dispatch"]) {
			assert.ok(tools.has(name), name);
		}
	} finally {
		services.store.close();
		rmSync(services.dir, { recursive: true, force: true });
	}
});

test("task_review takes the reviewer identity from the runtime, not from the model", async () => {
	const services = setup();
	try {
		const { workspaceService } = services;
		const org = workspaceService.createOrganization("Example Org");
		const dept = workspaceService.createDepartment(org.id, "Dev");
		workspaceService.addMembership("agent-1", dept.id);
		workspaceService.addMembership("agent-2", dept.id);
		const task = workspaceService.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-1",
			reviewerAgentId: "agent-2",
		});
		// Put the task in review without a real run.
		services.store.updateTask(task.id, { state: "review" });

		// A chat running as the assignee cannot pose as the reviewer.
		const asWorker = register({ trustedAgent: () => "agent-1" }, services).get("task_review")!;
		const spoof = await asWorker.execute("1", { taskId: task.id, reviewerAgent: "agent-2", decision: "accept" });
		assert.equal(spoof.isError, true);
		assert.equal(workspaceService.getTask(task.id)?.state, "review");

		// Unknown identity (e.g. a chat in a project folder) is refused.
		const unknown = register({ trustedAgent: () => undefined }, services).get("task_review")!;
		const refused = await unknown.execute("2", { taskId: task.id, reviewerAgent: "agent-2", decision: "accept" });
		assert.equal(refused.isError, true);
		assert.equal(workspaceService.getTask(task.id)?.state, "review");

		// The real reviewer's own chat is accepted.
		const asReviewer = register({ trustedAgent: () => "agent-2" }, services).get("task_review")!;
		const ok = await asReviewer.execute("3", { taskId: task.id, reviewerAgent: "agent-2", decision: "accept" });
		assert.notEqual(ok.isError, true);
		assert.equal(workspaceService.getTask(task.id)?.state, "done");
	} finally {
		services.store.close();
		rmSync(services.dir, { recursive: true, force: true });
	}
});

test("worker provider entries are merged; workers.json wins on the same id", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-workers-"));
	mkdirSync(path.join(dir, "a"));
	const store = new OrgStore(dir);
	try {
		store.setWorkerProvider(() => [
			{ id: "alpha", driver: "portal-chats", workspace: "/agents/alpha" },
			{ id: "beta", driver: "portal-chats", workspace: "/agents/beta" },
		]);
		assert.deepEqual(store.loadWorkers().map((worker) => worker.id).sort(), ["alpha", "beta"]);
		writeFileSync(path.join(dir, "workers.json"), JSON.stringify([{ id: "alpha", driver: "worker-launch", workspace: "/custom" }]));
		const merged = store.loadWorkers();
		assert.equal(merged.find((worker) => worker.id === "alpha")?.driver, "worker-launch");
		assert.equal(merged.find((worker) => worker.id === "beta")?.driver, "portal-chats");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("org_my_context is available in read-only worker chats and resolves trustedAgent", async () => {
	const services = setup();
	try {
		const org = services.workspaceService.createOrganization("Example Org");
		const dept = services.workspaceService.createDepartment(org.id, "Engineering", "Build product", "agent-lead");
		services.workspaceService.addMembership("agent-1", dept.id, "Developer", "Writes TypeScript features");

		const workerTools = register({ readOnly: true, trustedAgent: () => "agent-1" }, services);
		const ctxTool = workerTools.get("org_my_context");
		assert.ok(ctxTool, "org_my_context must be offered to worker chats");
		const res = await ctxTool.execute("1", {});
		assert.notEqual(res.isError, true);
		assert.ok(res.content[0]?.text.includes("Writes TypeScript features"));
	} finally {
		services.store.close();
		rmSync(services.dir, { recursive: true, force: true });
	}
});
