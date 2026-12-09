/**
 * M0 real-host check (real Pithagoras SDK, real sessions).
 *
 * Runs against the actual installed pi-coding-agent runtime:
 * 1. Dispatches a harmless read-only task through SdkDriver and records the
 *    real native session file reference and observed outcome.
 * 2. Dispatches a second task and aborts it mid-run to verify the stop path.
 * 3. Reopens the store to prove dispatch records survive restart inspection.
 *
 * On a host where the dispatching agent has model credentials, step 1 must
 * end in "completed". Where credentials are missing (e.g. a sandbox without
 * provider auth), the run must still end in a recorded, truthful outcome
 * ("failed" with the real error) and a session reference — never a silent
 * success claim. Worker-identity execution is out of scope here; see
 * docs/m0-integration.md.
 *
 * Usage: node scripts/m0-real-host-check.ts [workspaceDir]
 */

import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import type { DispatchRecord } from "../src/types.ts";
import { DispatchService } from "../src/service.ts";
import { SdkDriver } from "../src/runtime/sdk-driver.ts";

const workspace = process.argv[2] ?? mkdtempSync(path.join(tmpdir(), "pithagoras-org-ws-"));
const dataDir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-data-"));

if (!existsSync(path.join(workspace, "README.md"))) {
	writeFileSync(path.join(workspace, "README.md"), "# Fixture\n\nThis fixture exists for the M0 read-only check.\n");
}
writeFileSync(
	path.join(dataDir, "workers.json"),
	JSON.stringify([{ id: "self-check", driver: "sdk", workspace }]),
);

const store = new OrgStore(dataDir);
const service = new DispatchService({
	store,
	drivers: [new SdkDriver()],
	actor: `os-user:${process.env["USER"] ?? "unknown"}`,
});

console.log(`workspace: ${workspace}`);
console.log(`dataDir:   ${dataDir}`);
console.log(`identity:  ${process.env["USER"] ?? "unknown"} (pid ${process.pid})`);

try {
	// 1. Read-only dispatch, observed outcome.
	console.log("\n[1] read-only dispatch ...");
	const first = await service.dispatch({
		idempotencyKey: `real-1-${Date.now()}`,
		workerId: "self-check",
		taskTitle: "M0 read-only check",
		prompt: "Read README.md in the current workspace and reply with exactly one short sentence describing it. Do not use any other tools.",
	});
	console.log(`    state=${first.record.state} sessionRef=${first.record.sessionRef}`);
	if (first.record.errorText) console.log(`    error=${first.record.errorText.slice(0, 300)}`);
	if (first.record.resultText) console.log(`    result=${first.record.resultText.slice(0, 300)}`);
	const firstOk =
		first.record.state === "completed" ||
		(first.record.state === "failed" && first.record.errorText !== null && first.record.sessionRef !== null);
	console.log(`    truthful outcome recorded: ${firstOk ? "PASS" : "FAIL"}`);

	// 2. Stop path: only counts as PASS if a stop was actually requested while
	//    the dispatch was still running AND it settled as stopped. If the run
	//    finishes before an abort can be requested (e.g. no credentials, fast
	//    model), the check is reported as SKIPPED, never as PASS.
	console.log("\n[2] stop during run ...");
	const pending = service.dispatch({
		idempotencyKey: `real-2-${Date.now()}`,
		workerId: "self-check",
		taskTitle: "M0 stop check",
		prompt: "Describe every file in the current workspace in detail, one paragraph each.",
	});
	const terminal = ["completed", "failed", "stopped", "uncertain"];
	let runningRecord: DispatchRecord | undefined;
	let sawRunningWithSessionRef = false;
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const candidate = store.listDispatches().find((record) => record.taskTitle === "M0 stop check");
		if (candidate && candidate.state === "running" && candidate.sessionRef !== null) {
			sawRunningWithSessionRef = true;
		}
		if (candidate && (candidate.state === "running" || candidate.state === "dispatching")) {
			runningRecord = candidate;
			break;
		}
		if (candidate && terminal.includes(candidate.state)) break;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	console.log(`    running state with persisted sessionRef observed: ${sawRunningWithSessionRef ? "yes" : "no"}`);
	let stopResult: "PASS" | "FAIL" | "SKIP" = "SKIP";
	if (runningRecord) {
		await service.stop(runningRecord.id);
		const settled = await service.waitUntilSettled(runningRecord.id, 20_000);
		console.log(`    settled after stop request: ${settled?.state ?? "-"}`);
		stopResult = settled?.state === "stopped" ? "PASS" : "FAIL";
	} else {
		console.log("    SKIPPED: dispatch settled before an abort could be requested (needs a live long-running model run). Not counted as PASS.");
	}
	const second = await pending;
	console.log(`    final state=${second.record.state} sessionRef=${second.record.sessionRef}`);

	// 3. Restart inspection.
	console.log("\n[3] restart inspection ...");
	const reopened = new OrgStore(dataDir);
	const records = reopened.listDispatches();
	console.log(`    dispatches after reopen: ${records.length}`);
	for (const record of records) {
		console.log(`    - ${record.id.slice(0, 8)} ${record.state} ref=${record.sessionRef ?? "-"}`);
	}
	const inspectOk = records.length === 2 && records.every((record) => record.sessionRef !== null || record.state !== "dispatching");
	console.log(`    records inspectable after restart: ${inspectOk ? "PASS" : "FAIL"}`);
	reopened.close();

	if (!firstOk || stopResult === "FAIL" || !inspectOk) process.exit(1);
	console.log(
		`\nM0 real-host check finished (stop check: ${stopResult}). NOTE: completed state and a verified mid-run stop require provider credentials and a live long-running model run on the host.`,
	);
} finally {
	store.close();
	rmSync(dataDir, { recursive: true, force: true });
	if (!process.argv[2]) rmSync(workspace, { recursive: true, force: true });
}
