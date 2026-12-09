/**
 * SDK runtime driver (M0 prototype).
 *
 * Executes one bounded dispatch as a real, persistent in-process Pithagoras
 * agent session via `createAgentSession()`:
 *
 * - the session gets its own native session file (reported via onStarted as
 *   soon as it is created, and recorded as sessionRef),
 * - tools are restricted to a read-only allowlist by default,
 * - resource discovery is disabled for the dispatched workspace (no
 *   workspace .pi extensions, skills, prompt templates, or context files can
 *   alter the dispatched run),
 * - the run outcome is observed from the real session; a provider/model error
 *   stop reason is recorded as failed, never as completed,
 * - an abort request during the run produces a verified "stopped" outcome.
 *
 * Identity caveat: this driver runs inside the dispatching agent's process
 * and therefore under the dispatching agent's runtime identity. It is the
 * mechanism for M0 lifecycle proof and for worker dispatch once a worker
 * identity path exists, but a dispatch through it is NOT by itself proof of
 * an assigned-worker execution. The worker-launch driver covers the
 * separate-identity case (see worker-launch-driver.ts and
 * docs/m0-integration.md).
 */

import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "./driver.ts";

const DEFAULT_READONLY_TOOLS = ["read", "ls", "grep", "find"];

export class SdkDriver implements WorkerRuntimeDriver {
	readonly name = "sdk";
	readonly identityScope = "parent-process";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		if (request.signal.aborted) {
			return { outcome: "stopped", identityScope: this.identityScope };
		}

		const sessionManager = SessionManager.create(request.workspace);
		const { session } = await createAgentSession({
			cwd: request.workspace,
			sessionManager,
			tools: (request.config?.["toolsAllowlist"] as string[] | undefined) ?? DEFAULT_READONLY_TOOLS,
			// Isolate the dispatched run from the target workspace's resources:
			// no workspace extensions, skills, prompt templates, or context
			// files may alter it.
			resourceLoader: new DefaultResourceLoader({
				cwd: request.workspace,
				agentDir: getAgentDir(),
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noContextFiles: true,
			}),
		});

		const sessionRef = session.sessionFile;
		// Persist the native start reference before the run can finish.
		request.onStarted?.({ sessionRef });

		let stopRequested = false;
		const onAbort = () => {
			stopRequested = true;
			void session.abort().catch(() => {});
		};
		request.signal.addEventListener("abort", onAbort, { once: true });

		try {
			await session.prompt(request.prompt);
			if (stopRequested || request.signal.aborted) {
				return { outcome: "stopped", sessionRef, identityScope: this.identityScope };
			}
			// Inspect the final assistant message: provider/model errors carry
			// an error stop reason and must not count as completed.
			const messages = session.messages;
			const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
			if (lastAssistant && lastAssistant.role === "assistant") {
				const errorLike = lastAssistant as {
					stopReason?: string;
					errorMessage?: string;
				};
				if (errorLike.stopReason === "error" || errorLike.errorMessage) {
					return {
						outcome: "failed",
						sessionRef,
						errorText: errorLike.errorMessage ?? `Assistant message ended with stopReason=${errorLike.stopReason}.`,
						identityScope: this.identityScope,
					};
				}
			}
			const resultText = session.getLastAssistantText();
			if (!resultText) {
				return {
					outcome: "failed",
					sessionRef,
					errorText: "Session settled without assistant output.",
					identityScope: this.identityScope,
				};
			}
			return { outcome: "completed", sessionRef, resultText, identityScope: this.identityScope };
		} catch (error) {
			if (stopRequested || request.signal.aborted) {
				return { outcome: "stopped", sessionRef, identityScope: this.identityScope };
			}
			return {
				outcome: "failed",
				sessionRef,
				errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				identityScope: this.identityScope,
			};
		} finally {
			request.signal.removeEventListener("abort", onAbort);
			session.dispose();
		}
	}
}
