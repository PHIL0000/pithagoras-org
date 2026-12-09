/**
 * Dispatch service: orchestrates one bounded dispatch end to end.
 *
 * Rules enforced here (M0 subset of the README state rules):
 * - Intent is persisted BEFORE dispatch (idempotent by idempotency key;
 *   idempotency is checked before any busy/active rejection so a repeated
 *   submission during a run returns the existing dispatch).
 * - The worker registry workspace is a hard boundary: a requested workspace
 *   must equal it or live inside it, validated server-side after canonical
 *   path resolution. It can never widen the boundary.
 * - One active dispatch per worker AND one active dispatch per workspace
 *   (one writer per shared workspace).
 * - "running" is persisted only when the driver observes the native start
 *   (onStarted callback), together with the native session reference and
 *   startedAt. A claim without a native reference is never reported running.
 * - Outcomes are completed / failed / stopped / uncertain, taken from the
 *   driver's observed result, never from a model-supplied statement. A late
 *   result never overwrites an already terminal state.
 * - Restart reconciliation marks non-terminal dispatches uncertain; it never
 *   blindly replays them.
 *
 * This module has no dependency on the Pi runtime, so it is unit-testable
 * with fake drivers.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { OrgStore } from "./store.ts";
import type { DispatchRecord, DispatchRequest, WorkerEntry } from "./types.ts";
import { TERMINAL_STATES } from "./types.ts";
import type { DriverDispatchResult, WorkerRuntimeDriver } from "./runtime/driver.ts";

export interface ServiceOptions {
	store: OrgStore;
	drivers: WorkerRuntimeDriver[];
	/** Authenticated actor performing dispatches (from trusted runtime context, not model input). */
	actor: string;
}

/** Canonical path for boundary comparison; falls back to resolve when unreadable. */
function canonicalWorkspace(candidate: string): string {
	try {
		return realpathSync(candidate);
	} catch {
		return path.resolve(candidate);
	}
}

function isInsideOrEqual(inner: string, outer: string): boolean {
	const prefix = outer.endsWith(path.sep) ? outer : outer + path.sep;
	return inner === outer || inner.startsWith(prefix);
}

export class DispatchService {
	private readonly store: OrgStore;
	private readonly drivers: Map<string, WorkerRuntimeDriver>;
	private readonly actor: string;
	/** In-flight dispatch controllers, keyed by dispatch id. */
	private readonly controllers = new Map<string, AbortController>();

	constructor(options: ServiceOptions) {
		this.store = options.store;
		this.drivers = new Map(options.drivers.map((driver) => [driver.name, driver]));
		this.actor = options.actor;
	}

	/** Mark non-terminal dispatches from a previous run as uncertain. Call once at startup. */
	reconcileOnStartup(): string[] {
		return this.store.reconcileUncertain();
	}

	async dispatch(request: DispatchRequest): Promise<{ record: DispatchRecord; created: boolean }> {
		// 1. Idempotency first: a repeated submission during a running dispatch
		//    returns the existing record instead of a busy error.
		const existing = this.store.getDispatchByIdempotencyKey(request.idempotencyKey);
		if (existing) {
			this.store.appendEvent(existing.id, this.actor, "dispatch.duplicate", "Idempotent re-submit; existing dispatch returned.");
			return { record: existing, created: false };
		}

		const workers = this.store.loadWorkers();
		const worker = workers.find((entry) => entry.id === request.workerId);
		if (!worker) {
			throw new Error(`Unknown worker '${request.workerId}'. Register it in the data directory workers.json first.`);
		}
		const driverName = request.driver ?? worker.driver;
		const driver = this.drivers.get(driverName);
		if (!driver) {
			throw new Error(`No runtime driver '${driverName}' is registered.`);
		}

		// 2. Workspace boundary: the worker registry workspace is mandatory and
		//    a requested workspace must equal or live inside the worker's primary
		//    workspace or an explicitly approved project workspace root.
		if (!worker.workspace) {
			throw new Error(`No workspace configured for worker '${request.workerId}'.`);
		}
		const primaryBoundary = canonicalWorkspace(worker.workspace);
		const allowedRoots = [primaryBoundary, ...(worker.allowedWorkspaces ?? []).map(canonicalWorkspace)];
		let workspace = primaryBoundary;
		if (request.workspace) {
			const requested = canonicalWorkspace(request.workspace);
			if (!allowedRoots.some((root) => isInsideOrEqual(requested, root))) {
				throw new Error(
					`Requested workspace '${request.workspace}' is outside the worker boundary '${worker.workspace}'.`,
				);
			}
			workspace = requested;
		}

		// 3. One active dispatch per worker and per workspace (one writer).
		const active = this.store.findActive();
		const busyWorker = active.find((record) => record.workerId === request.workerId);
		if (busyWorker) {
			throw new Error(
				`Worker '${request.workerId}' already has an active dispatch (${busyWorker.id}, state ${busyWorker.state}). Stop or resolve it first.`,
			);
		}
		const busyWorkspace = active.find((record) => record.workspace === workspace);
		if (busyWorkspace) {
			throw new Error(
				`Workspace '${workspace}' already has an active dispatch (${busyWorkspace.id}, state ${busyWorkspace.state}); only one writer per workspace.`,
			);
		}

		const id = randomUUID();
		const createdAt = new Date().toISOString();
		let inserted: { record: DispatchRecord; created: boolean };
		try {
			inserted = this.store.insertDispatch({
				id,
				idempotencyKey: request.idempotencyKey,
				workerId: request.workerId,
				driver: driver.name,
				identityScope: driver.identityScope,
				taskTitle: request.taskTitle,
				prompt: request.prompt,
				workspace,
				state: "dispatching",
				createdAt,
				executorUser: safeUser(),
				executorPid: process.pid,
				taskId: request.taskId ?? null,
			});
		} catch (error) {
			// Partial unique indexes reject concurrent duplicate active dispatches.
			throw new Error(
				`Dispatch rejected (worker or workspace already active): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const { record: intent, created } = inserted;
		if (!created) {
			// Lost a race against an identical concurrent submission.
			this.store.appendEvent(intent.id, this.actor, "dispatch.duplicate", "Idempotent re-submit; existing dispatch returned.");
			return { record: intent, created: false };
		}
		this.store.appendEvent(intent.id, this.actor, "dispatch.intent", `Driver ${driver.name}, workspace ${workspace}.`);

		const controller = new AbortController();
		this.controllers.set(intent.id, controller);
		if (request.signal) {
			if (request.signal.aborted) controller.abort();
			else request.signal.addEventListener("abort", () => controller.abort(), { once: true });
		}

		const result = await driver
			.dispatch({
				dispatchId: intent.id,
				prompt: request.prompt,
				workspace,
				workerId: request.workerId,
				config: worker.config,
				signal: controller.signal,
				onStarted: (info) => {
					// Persist the observed native start immediately: state,
					// session reference, and startedAt survive a crash mid-run.
					this.store.updateDispatch(intent.id, {
						state: "running",
						sessionRef: info.sessionRef ?? null,
						startedAt: new Date().toISOString(),
					});
					this.store.appendEvent(
						intent.id,
						this.actor,
						"dispatch.running",
						info.sessionRef ?? "native start observed without session reference",
					);
					request.onStarted?.(info);
				},
			})
			.catch((error): DriverDispatchResult => ({
				outcome: "failed",
				errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				identityScope: driver.identityScope,
			}));
		this.controllers.delete(intent.id);

		// 4. Never overwrite an already terminal state (e.g. uncertain set by
		//    an out-of-process stop); surface the late result as an event.
		const current = this.store.getDispatch(intent.id);
		if (current && TERMINAL_STATES.includes(current.state)) {
			this.store.appendEvent(
				intent.id,
				this.actor,
				"dispatch.late-result",
				`Driver reported ${result.outcome} after terminal state ${current.state}: ${result.errorText ?? result.resultText?.slice(0, 300) ?? ""}`,
			);
			return { record: current, created: true };
		}

		const settledAt = new Date().toISOString();
		this.store.updateDispatch(intent.id, {
			state: result.outcome,
			sessionRef: result.sessionRef ?? current?.sessionRef ?? null,
			resultText: result.resultText ?? null,
			errorText: result.errorText ?? null,
			settledAt,
		});
		this.store.appendEvent(
			intent.id,
			this.actor,
			`dispatch.${result.outcome}`,
			result.errorText ?? result.resultText?.slice(0, 500) ?? null,
		);
		return { record: this.store.getDispatch(intent.id)!, created: true };
	}

	/**
	 * Request a stop of a running dispatch. Returns false when there is
	 * nothing active to stop. The dispatch settles as "stopped" only once the
	 * driver confirms; use waitUntilSettled() to observe the final state.
	 */
	async stop(dispatchId: string): Promise<boolean> {
		const record = this.store.getDispatch(dispatchId);
		if (!record) throw new Error(`Unknown dispatch '${dispatchId}'.`);
		if (TERMINAL_STATES.includes(record.state)) return false;
		const controller = this.controllers.get(dispatchId);
		if (!controller) {
			// Not running in this process: mark uncertain rather than pretend.
			this.store.updateDispatch(dispatchId, {
				state: "uncertain",
				errorText: "Stop requested but no in-process execution is tracked; needs inspection.",
				settledAt: new Date().toISOString(),
			});
			this.store.appendEvent(dispatchId, this.actor, "dispatch.stop.untracked");
			return true;
		}
		this.store.appendEvent(dispatchId, this.actor, "dispatch.stop.requested");
		controller.abort();
		return true;
	}

	/** Poll until the dispatch reaches a terminal state or the timeout elapses. */
	async waitUntilSettled(dispatchId: string, timeoutMs = 10_000): Promise<DispatchRecord | undefined> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const record = this.store.getDispatch(dispatchId);
			if (!record || TERMINAL_STATES.includes(record.state)) return record;
			if (Date.now() >= deadline) return record;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}

	/** Trusted actor label recorded on dispatches (from runtime context). */
	actorLabel(): string {
		return this.actor;
	}

	/** Default canonical workspace registered for a worker, if any. */
	defaultWorkspaceForWorker(workerId: string): string | undefined {
		const worker = this.store.loadWorkers().find((entry) => entry.id === workerId);
		return worker?.workspace ? canonicalWorkspace(worker.workspace) : undefined;
	}

	getDispatch(id: string): DispatchRecord | undefined {
		return this.store.getDispatch(id);
	}

	listDispatches(): DispatchRecord[] {
		return this.store.listDispatches();
	}
}

function safeUser(): string {
	try {
		return process.env["USER"] ?? process.env["LOGNAME"] ?? "unknown";
	} catch {
		return "unknown";
	}
}

export type { WorkerEntry };
