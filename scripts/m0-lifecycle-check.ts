/**
 * M0 lifecycle check (mocked runtime, real SQLite store).
 *
 * Proves the service-level M0 rules deterministically: intent-first
 * persistence, idempotent re-submission, verified stop, and restart
 * reconciliation. Native identity and cancellation are NOT proven here;
 * see scripts/m0-real-host-check.ts and docs/m0-integration.md.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "../src/runtime/driver.ts";

class LifecycleFakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";
	dispatches = 0;

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		this.dispatches += 1;
		if (process.env["M0_HANG"] === "1") {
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
			sessionRef: `/sess/fake-${this.dispatches}`,
			resultText: "task result",
			identityScope: this.identityScope,
		};
	}
}

async function main(): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-m0-"));
	const failures: string[] = [];
	const check = (name: string, condition: boolean) => {
		console.log(`${condition ? "PASS" : "FAIL"}  ${name}`);
		if (!condition) failures.push(name);
	};

	try {
		writeFileSync(
			path.join(dir, "workers.json"),
			JSON.stringify([{ id: "worker-a", driver: "fake", workspace: "/tmp/ws" }]),
		);

		// 1. Intent-first dispatch with outcome and session reference.
		{
			const store = new OrgStore(dir);
			const service = new DispatchService({ store, drivers: [new LifecycleFakeDriver()], actor: "m0-check" });
			const { record } = await service.dispatch({
				idempotencyKey: "m0-k1",
				workerId: "worker-a",
				taskTitle: "lifecycle check",
				prompt: "Summarize the fixture.",
			});
			check("dispatch settles completed", record.state === "completed");
			check("native session reference recorded", record.sessionRef !== null);
			check("intent event precedes outcome", store.listEvents(record.id)[0]?.action === "dispatch.intent");
			store.close();
		}

		// 2. Idempotent re-submission does not dispatch twice.
		{
			const store = new OrgStore(dir);
			const driver = new LifecycleFakeDriver();
			const service = new DispatchService({ store, drivers: [driver], actor: "m0-check" });
			await service.dispatch({
				idempotencyKey: "m0-k1b",
				workerId: "worker-a",
				taskTitle: "lifecycle check",
				prompt: "Summarize the fixture.",
			});
			await service.dispatch({
				idempotencyKey: "m0-k1b",
				workerId: "worker-a",
				taskTitle: "lifecycle check",
				prompt: "Summarize the fixture.",
			});
			check("duplicate submission dispatched once", driver.dispatches === 1);
			store.close();
		}

		// 3. Verified stop during a hanging execution.
		{
			process.env["M0_HANG"] = "1";
			const store = new OrgStore(dir);
			const service = new DispatchService({ store, drivers: [new LifecycleFakeDriver()], actor: "m0-check" });
			const pending = service.dispatch({
				idempotencyKey: "m0-k2",
				workerId: "worker-a",
				taskTitle: "stop check",
				prompt: "Long-running work.",
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			const running = service.listDispatches().find((record) => record.state !== "completed");
			await service.stop(running!.id);
			const { record } = await pending;
			check("stop settles stopped", record.state === "stopped");
			delete process.env["M0_HANG"];
			store.close();
		}

		// 4. Restart reconciliation: simulate a crash mid-run.
		{
			const store = new OrgStore(dir);
			store.insertDispatch({
				id: "crashed-dispatch",
				idempotencyKey: "m0-k3",
				workerId: "worker-a",
				driver: "fake",
				identityScope: "parent-process",
				taskTitle: "crashed",
				prompt: "p",
				workspace: "/tmp/ws",
				createdAt: new Date().toISOString(),
				executorUser: "m0-check",
				executorPid: process.pid,
				state: "running",
				sessionRef: "/sess/crashed",
			});
			store.close();

			const reopened = new OrgStore(dir);
			const service = new DispatchService({ store: reopened, drivers: [], actor: "m0-check" });
			const marked = service.reconcileOnStartup();
			check("restart marks non-terminal dispatch uncertain", marked.includes("crashed-dispatch"));
			check("uncertain dispatch is inspectable", reopened.getDispatch("crashed-dispatch")?.state === "uncertain");
			reopened.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	if (failures.length > 0) {
		console.error(`\n${failures.length} check(s) failed.`);
		process.exit(1);
	}
	console.log("\nM0 lifecycle check: all checks passed (mocked runtime).");
}

await main();
