/**
 * Unit tests for the durable dispatch store (real node:sqlite, temp data dir).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";

function tempStore(): { store: OrgStore; dir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-test-"));
	return { store: new OrgStore(dir), dir };
}

function baseRecord(id: string, key: string) {
	return {
		id,
		idempotencyKey: key,
		workerId: "worker-a",
		driver: "fake",
		identityScope: "parent-process",
		taskTitle: "t",
		prompt: "p",
		workspace: "/tmp/ws",
		createdAt: new Date().toISOString(),
		executorUser: "tester",
		executorPid: process.pid,
	};
}

test("store round-trips a dispatch record", () => {
	const { store, dir } = tempStore();
	try {
		const { record, created } = store.insertDispatch(baseRecord("d1", "k1"));
		assert.equal(created, true);
		assert.equal(record.state, "dispatching");
		const fetched = store.getDispatch("d1");
		assert.equal(fetched?.workerId, "worker-a");
		assert.equal(fetched?.sessionRef, null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("idempotency key returns the existing record", () => {
	const { store, dir } = tempStore();
	try {
		store.insertDispatch(baseRecord("d1", "k1"));
		const { record, created } = store.insertDispatch({ ...baseRecord("d2", "k1"), id: "d2" });
		assert.equal(created, false);
		assert.equal(record.id, "d1");
		assert.equal(store.getDispatch("d2"), undefined);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("update and event history", () => {
	const { store, dir } = tempStore();
	try {
		store.insertDispatch(baseRecord("d1", "k1"));
		store.updateDispatch("d1", { state: "running", sessionRef: "/sess/1.jsonl", startedAt: "2026-01-01T00:00:00Z" });
		store.appendEvent("d1", "actor", "dispatch.running");
		const record = store.getDispatch("d1");
		assert.equal(record?.state, "running");
		assert.equal(record?.sessionRef, "/sess/1.jsonl");
		const events = store.listEvents("d1");
		assert.equal(events.length, 1);
		assert.equal(events[0]?.action, "dispatch.running");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart reconciliation marks non-terminal dispatches uncertain", () => {
	const { store, dir } = tempStore();
	try {
		store.insertDispatch(baseRecord("d1", "k1"));
		store.updateDispatch("d1", { state: "running", sessionRef: "/sess/1.jsonl" });
		store.insertDispatch({ ...baseRecord("d2", "k2"), state: "completed" });
		const marked = store.reconcileUncertain();
		assert.deepEqual(marked, ["d1"]);
		assert.equal(store.getDispatch("d1")?.state, "uncertain");
		assert.equal(store.getDispatch("d2")?.state, "completed");
		// Second startup is a no-op.
		assert.deepEqual(store.reconcileUncertain(), []);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worker registry loads from workers.json", () => {
	const { store, dir } = tempStore();
	try {
		writeFileSync(
			path.join(dir, "workers.json"),
			JSON.stringify([{ id: "worker-a", driver: "fake", workspace: "/tmp/ws" }]),
		);
		const workers = store.loadWorkers();
		assert.equal(workers.length, 1);
		assert.equal(workers[0]?.id, "worker-a");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
