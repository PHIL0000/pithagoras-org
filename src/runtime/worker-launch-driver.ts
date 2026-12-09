/**
 * Worker-launch runtime driver (M0 prototype, blocked on native capability).
 *
 * Goal: execute a dispatch under the *assigned worker's* identity rather than
 * the dispatching agent's identity. The currently installed Pithagoras
 * runtime (pi-coding-agent 1.1.0) exposes no native API to start a session
 * as another agent identity from inside an extension:
 *
 * - Extensions run inside the host Pi process with the host's identity.
 * - SDK `createAgentSession()` supports `agentDir`/`cwd` overrides, but the
 *   dispatcher has no authorized access to another agent's agent dir or
 *   credentials, and spawning that agent's CLI as the same OS user would not
 *   provide real identity isolation either.
 * - The host orchestrator (not the extension) is the component that starts
 *   agents under their own identities.
 *
 * This driver therefore refuses dispatches unless the operator explicitly
 * provides a worker launch configuration in the extension data directory
 * (`workers.json` entry with `config.commandTemplate`), and it labels every
 * resulting execution with identityScope "worker-agent (operator-configured,
 * unverified)". See docs/m0-integration.md for the minimal upstream change
 * this waits for.
 *
 * Execution details:
 * - The child is spawned in its own process group (`detached`) so a stop
 *   request kills the whole group, not only the shell.
 * - Prompt and session-reference paths are passed via environment variables,
 *   not string substitution into the shell command.
 * - A stop is only reported after the process group actually exited; SIGKILL
 *   escalates after a grace period.
 * - stderr is captured (bounded) and persisted as error evidence.
 * - The temporary work directory is always removed.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "./driver.ts";

const STDERR_CAP = 16 * 1024;
const KILL_GRACE_MS = 5000;

export class WorkerLaunchDriver implements WorkerRuntimeDriver {
	readonly name = "worker-launch";
	readonly identityScope = "worker-agent (operator-configured, unverified)";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		const template = request.config?.["commandTemplate"];
		if (typeof template !== "string" || template.trim() === "") {
			return {
				outcome: "failed",
				errorText:
					"No operator-provided worker launch configuration (config.commandTemplate) " +
					"for worker '" + request.workerId + "'. Worker-identity execution is not " +
					"natively available yet; see docs/m0-integration.md.",
				identityScope: this.identityScope,
			};
		}
		if (request.signal.aborted) {
			return { outcome: "stopped", identityScope: this.identityScope };
		}

		const workDir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-"));
		const promptFile = path.join(workDir, "prompt.txt");
		const sessionFile = path.join(workDir, "session-ref.txt");
		writeFileSync(promptFile, request.prompt, "utf8");

		try {
			return await this.runChild({
				template,
				workspace: request.workspace,
				dispatchId: request.dispatchId,
				promptFile,
				sessionFile,
				signal: request.signal,
				identityScope: this.identityScope,
			});
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	}

	private runChild(options: {
		template: string;
		workspace: string;
		dispatchId: string;
		promptFile: string;
		sessionFile: string;
		signal: AbortSignal;
		identityScope: string;
	}): Promise<DriverDispatchResult> {
		const { template, workspace, dispatchId, promptFile, sessionFile, signal, identityScope } = options;
		return new Promise<DriverDispatchResult>((resolve) => {
			const child = spawn("/bin/sh", ["-c", template], {
				cwd: workspace,
				detached: true,
				env: {
					...process.env,
					PITHAGORAS_ORG_DISPATCH_ID: dispatchId,
					PITHAGORAS_ORG_PROMPT_FILE: promptFile,
					PITHAGORAS_ORG_SESSION_FILE: sessionFile,
				},
			});
			let stdout = "";
			let stderr = "";
			let settled = false;
			let killed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;

			const finish = (result: DriverDispatchResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				signal.removeEventListener("abort", onAbort);
				resolve(result);
			};
			const killGroup = (signal: NodeJS.Signals) => {
				const pid = child.pid;
				try {
					if (pid !== undefined) process.kill(-pid, signal);
					else child.kill(signal);
				} catch {
					// Process already gone; nothing to kill.
				}
			};
			const onAbort = () => {
				// Kill the whole process group; escalate to SIGKILL if needed.
				killGroup("SIGTERM");
				killed = true;
				killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
				killTimer.unref();
			};

			signal.addEventListener("abort", onAbort, { once: true });
			child.stdout?.on("data", (chunk: Buffer) => {
				if (stdout.length < STDERR_CAP * 4) stdout += chunk.toString();
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < STDERR_CAP) stderr += chunk.toString();
			});
			child.on("error", (error) =>
				finish({ outcome: "failed", errorText: String(error), identityScope }),
			);
			child.on("close", (code) => {
				// The close event means the process (group leader) exited; a
				// stop is only confirmed at this point.
				let sessionRef: string | undefined;
				try {
					sessionRef = readFileSync(sessionFile, "utf8").trim() || undefined;
				} catch {
					sessionRef = undefined;
				}
				if (killed || signal.aborted) {
					finish({
						outcome: "stopped",
						sessionRef,
						errorText: stderr.trim() || undefined,
						identityScope,
					});
				} else if (code === 0) {
					finish({
						outcome: "completed",
						sessionRef,
						resultText: stdout.trim() || undefined,
						identityScope,
					});
				} else {
					finish({
						outcome: "failed",
						sessionRef,
						errorText: `Worker process exited with code ${code}.${stderr.trim() ? ` stderr: ${stderr.trim().slice(0, 500)}` : ""}`,
						identityScope,
					});
				}
			});
		});
	}
}
