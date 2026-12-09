/**
 * Unit tests for the dispatch service lifecycle with a fake driver.
 * These are mocked-runtime tests: they prove service rules, not native
 * identity or cancellation behavior.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "../src/runtime/driver.ts";

class FakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";
	lastSignal: AbortSignal | undefined;
	behavior: "complete" | "fail" | "hang" = "complete";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		this.lastSignal = request.signal;
		request.onStarted?.({ sessionRef: "/sess/fake-started" });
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
			resultText: "done",
			identityScope: this.identityScope,
		};
	}
}

function setup(behavior: FakeDriver["behavior"] = "complete") {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-svc-"));
	const store = new OrgStore(dir);
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([{ id: "worker-a", driver: "fake", workspace: "/tmp/ws" }]),
	);
	const driver = new FakeDriver();
	driver.behavior = behavior;
	const service = new DispatchService({ store, drivers: [driver], actor: "tester" });
	return { dir, store, service, driver };
}

const request = {
	idempotencyKey: "k1",
	workerId: "worker-a",
	taskTitle: "read fixture",
	prompt: "Read README and summarize.",
};

test("dispatch persists intent, records real outcome and session ref", async () => {
	const { dir, store, service } = setup();
	try {
		const { record, created } = await service.dispatch(request);
		assert.equal(created, true);
		assert.equal(record.state, "completed");
		assert.equal(record.sessionRef, "/sess/fake");
		assert.equal(record.resultText, "done");
		const events = store.listEvents(record.id).map((event) => event.action);
		assert.ok(events.includes("dispatch.intent"));
		assert.ok(events.includes("dispatch.completed"));
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("duplicate submission is idempotent and does not dispatch twice", async () => {
	const { dir, store, service, driver } = setup();
	try {
		await service.dispatch(request);
		const second = await service.dispatch({ ...request, idempotencyKey: "k1" });
		assert.equal(second.created, false);
		assert.equal(second.record.state, "completed");
		// Driver was invoked exactly once for the key.
		assert.equal(store.listEvents(second.record.id).filter((event) => event.action === "dispatch.intent").length, 1);
		void driver;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("one active dispatch per worker is enforced", async () => {
	const { dir, store, service } = setup("hang");
	try {
		const pending = service.dispatch({ ...request, idempotencyKey: "k1" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		await assert.rejects(
			() => service.dispatch({ ...request, idempotencyKey: "k2" }),
			/already has an active dispatch/,
		);
		await service.stop(service.listDispatches()[0]!.id);
		await pending;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stop requests abort and settle as stopped", async () => {
	const { dir, store, service } = setup("hang");
	try {
		const pending = service.dispatch({ ...request, idempotencyKey: "k1" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		const id = service.listDispatches()[0]!.id;
		const stopped = await service.stop(id);
		assert.equal(stopped, true);
		const { record } = await pending;
		assert.equal(record.state, "stopped");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unknown worker and unknown driver are rejected", async () => {
	const { dir, store, service } = setup();
	try {
		await assert.rejects(
			() => service.dispatch({ ...request, workerId: "ghost" }),
			/Unknown worker/,
		);
		await assert.rejects(
			() => service.dispatch({ ...request, driver: "ghost" }),
			/No runtime driver/,
		);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("driver failure is recorded as failed outcome", async () => {
	const { dir, store, service } = setup("fail");
	try {
		const { record } = await service.dispatch(request);
		assert.equal(record.state, "failed");
		assert.equal(record.errorText, "boom");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workspace override outside the worker boundary is rejected", async () => {
	const { dir, store, service } = setup();
	try {
		await assert.rejects(
			() => service.dispatch({ ...request, workspace: "/" }),
			/outside the worker boundary/,
		);
		// A workspace equal to the boundary is accepted.
		const { record } = await service.dispatch({ ...request, workspace: "/tmp/ws" });
		assert.equal(record.state, "completed");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("idempotent re-submit during a running dispatch returns the existing record", async () => {
	const { dir, store, service } = setup("hang");
	try {
		const pending = service.dispatch(request);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const repeat = await service.dispatch(request);
		assert.equal(repeat.created, false);
		const id = service.listDispatches()[0]!.id;
		await service.stop(id);
		await pending;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("running state and session ref are persisted while the driver runs", async () => {
	const { dir, store, service } = setup("hang");
	try {
		const pending = service.dispatch(request);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const record = service.listDispatches()[0]!;
		assert.equal(record.state, "running");
		assert.equal(record.sessionRef, "/sess/fake-started");
		assert.notEqual(record.startedAt, null);
		await service.stop(record.id);
		await pending;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("one active dispatch per workspace (one writer)", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-svc-"));
	const store = new OrgStore(dir);
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([
			{ id: "worker-a", driver: "fake", workspace: "/tmp/ws" },
			{ id: "worker-b", driver: "fake", workspace: "/tmp/ws" },
		]),
	);
	const driver = new FakeDriver();
	driver.behavior = "hang";
	const service = new DispatchService({ store, drivers: [driver], actor: "tester" });
	try {
		const pending = service.dispatch({ ...request, idempotencyKey: "wa" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		await assert.rejects(
			() => service.dispatch({ ...request, idempotencyKey: "wb", workerId: "worker-b" }),
			/only one writer per workspace/,
		);
		await service.stop(service.listDispatches()[0]!.id);
		await pending;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
