/**
 * Runtime driver contract for M0.
 *
 * A driver executes one bounded dispatch and reports its real outcome.
 * Drivers must never claim success without an observed native result, and
 * must record which identity scope the execution ran under. The extension
 * persists this before dispatch and reconciles after restart.
 */

export type DispatchOutcome = "completed" | "failed" | "stopped";

export interface DriverDispatchRequest {
	dispatchId: string;
	prompt: string;
	workspace: string;
	workerId: string;
	/** Driver-specific settings from the worker registry entry. */
	config?: Record<string, unknown>;
	/** Abort this signal to request a verified stop of the execution. */
	signal: AbortSignal;
	/**
	 * Called as soon as the driver observes the native execution start (for
	 * example right after the session file is created), so the dispatcher can
	 * persist state=running with the native session reference before the run
	 * finishes.
	 */
	onStarted?: (info: { sessionRef?: string }) => void;
}

export interface DriverDispatchResult {
	outcome: DispatchOutcome;
	/** Native session reference: session file path, native session id, or external id. */
	sessionRef?: string;
	/** Final assistant text when the run completed. */
	resultText?: string;
	/** Error description when the run failed. */
	errorText?: string;
	/** Identity scope actually observed, e.g. "parent-process" or "worker-agent". */
	identityScope: string;
}

export interface WorkerRuntimeDriver {
	/** Stable driver name used in the worker registry. */
	readonly name: string;
	/**
	 * Honest statement of which identity an execution runs under.
	 * "parent-process" means the dispatching agent's own runtime identity;
	 * such a dispatch is NOT proof of an assigned-worker execution.
	 */
	readonly identityScope: string;
	dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult>;
}
