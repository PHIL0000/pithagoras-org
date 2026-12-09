/**
 * Portal chats runtime driver (worker-identity execution).
 *
 * This driver closes the M0 worker-identity gap using the Pithagoras portal
 * server API (`@pithagoras/extension-api/server`):
 *
 * - `portal.chats.start({ folder, title })` starts a task chat in an agent's
 *   folder. The portal's sandbox runs such a chat as the agent whose home the
 *   workspace belongs to, so the execution runs under the assigned worker's
 *   identity — not the dispatching agent's.
 * - `portal.chats.prompt(chatId, message)` resolves when the run ends, with
 *   the observed outcome (`done` / `stopped` / `error`) and the final answer.
 * - `portal.chats.abort(chatId)` requests a verified stop.
 * - `portal.chats.owner(chatId)` verifies whose chat it is, so the recorded
 *   identity is checked against the worker's agent folder.
 * - `portal.chats.lastAnswer(chatId)` survives restarts of the portal or the
 *   server half, which makes restart inspection possible (M3 groundwork).
 *
 * The chat id is the native session reference recorded with the dispatch.
 *
 * Requirements: the worker must resolve to an agent folder — either through
 * the worker registry entry's `config.agentFolder` (a path from
 * `portal.folders.list()`) or by agent name matching an agent home. The
 * driver never broadens permissions; the portal sandbox decides what the
 * worker's session can reach.
 */

import type { ChatAnswer, ServerPortal } from "@pithagoras/extension-api/server";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "./driver.ts";

/** Title prefix of every worker chat this driver starts; used to recognise worker chats. */
export const WORKER_CHAT_TITLE_PREFIX = "org-task ";

export class PortalChatsDriver implements WorkerRuntimeDriver {
	readonly name = "portal-chats";
	readonly identityScope = "worker-agent (portal sandbox)";
	private readonly portal: ServerPortal;
	/** dispatchId -> native chat id, for in-process stop and inspection. */
	private readonly chats = new Map<string, string>();

	constructor(portal: ServerPortal) {
		this.portal = portal;
	}

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		if (request.signal.aborted) {
			return { outcome: "stopped", identityScope: this.identityScope };
		}

		const folder = this.resolveWorkerFolder(request);
		if (!folder) {
			return {
				outcome: "failed",
				errorText:
					`No agent folder for worker '${request.workerId}'. Provide config.agentFolder ` +
					"(a path from portal.folders.list()) or name an existing agent home.",
				identityScope: this.identityScope,
			};
		}

		let chatId: string;
		try {
			const chat = this.portal.chats.start({
				folder: folder.path,
				title: `${WORKER_CHAT_TITLE_PREFIX}${request.dispatchId.slice(0, 8)}`,
			});
			chatId = chat.id;
		} catch (error) {
			return {
				outcome: "failed",
				errorText: `Could not start a worker chat: ${error instanceof Error ? error.message : String(error)}`,
				identityScope: this.identityScope,
			};
		}
		this.chats.set(request.dispatchId, chatId);
		// The native session reference is known before the run starts.
		request.onStarted?.({ sessionRef: chatId });

		// Verify the chat's identity owner matches the worker's folder.
		const owner = this.portal.chats.owner(chatId);
		if (!owner || owner.path !== folder.path) {
			void this.portal.chats.abort(chatId).catch(() => {});
			return {
				outcome: "failed",
				sessionRef: chatId,
				errorText: "Identity check failed: the started chat is not owned by the worker's agent folder.",
				identityScope: this.identityScope,
			};
		}

		const onAbort = () => {
			void this.portal.chats.abort(chatId).catch(() => {});
		};
		request.signal.addEventListener("abort", onAbort, { once: true });

		try {
			const effectivePrompt =
				request.workspace && request.workspace !== folder.path
					? `Project workspace: ${request.workspace}\n\n${request.prompt}`
					: request.prompt;
			const run = await this.portal.chats.prompt(chatId, effectivePrompt);
			if (request.signal.aborted) {
				return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
			}
			if (run.status === "done") {
				return {
					outcome: "completed",
					sessionRef: chatId,
					resultText: run.answer || undefined,
					identityScope: this.identityScope,
				};
			}
			if (run.status === "stopped") {
				return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
			}
			return {
				outcome: "failed",
				sessionRef: chatId,
				errorText: run.error || "Worker run ended with an error.",
				identityScope: this.identityScope,
			};
		} catch (error) {
			if (request.signal.aborted) {
				return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
			}
			return {
				outcome: "failed",
				sessionRef: chatId,
				errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				identityScope: this.identityScope,
			};
		} finally {
			request.signal.removeEventListener("abort", onAbort);
			this.chats.delete(request.dispatchId);
		}
	}

	/**
	 * Restart inspection: the last run outcome of a started chat, held by the
	 * portal across restarts. Returns undefined when the chat is gone or was
	 * never run.
	 */
	inspect(sessionRef: string): ChatAnswer | undefined {
		try {
			return this.portal.chats.lastAnswer(sessionRef);
		} catch {
			return undefined;
		}
	}

	/** Resolve the worker's agent folder from the registry config or agent name. */
	private resolveWorkerFolder(request: DriverDispatchRequest): { path: string } | undefined {
		const configured = request.config?.["agentFolder"];
		const folders = this.portal.folders.list();
		if (typeof configured === "string" && configured !== "") {
			const match = folders.find((folder) => folder.path === configured);
			if (match) return match;
		}
		return folders.find((folder) => folder.kind === "agent" && folder.name === request.workerId);
	}
}
