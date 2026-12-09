/**
 * Core domain types for the pithagoras-org M0 prototype.
 *
 * M0 scope: prove that a bounded native dispatch runs under an observable
 * identity, records its real outcome (completed / failed / stopped /
 * uncertain), keeps a native session reference, and survives restart
 * inspection. Organization/department/project modeling starts in M1.
 */

/** Lifecycle state of a single dispatch (a bounded task execution). */
export type DispatchState =
	| "dispatching" // intent persisted, driver not confirmed yet
	| "running" // driver started the native execution
	| "completed" // execution finished with a result
	| "failed" // execution finished with an error
	| "stopped" // stop was requested and verified
	| "uncertain"; // outcome could not be determined after restart

/** Terminal states; no further transitions are allowed from these. */
export const TERMINAL_STATES: readonly DispatchState[] = [
	"completed",
	"failed",
	"stopped",
	"uncertain",
];

export interface DispatchRecord {
	id: string;
	idempotencyKey: string;
	/** M1: linked organization task, when dispatched through a task. */
	taskId?: string | null;
	workerId: string;
	driver: string;
	/** What identity the execution actually ran under (never inferred from input). */
	identityScope: string;
	taskTitle: string;
	prompt: string;
	workspace: string;
	state: DispatchState;
	/** Native session reference (session file path or native session id), if any. */
	sessionRef: string | null;
	/** OS user the execution ran as, recorded at dispatch time. */
	executorUser: string | null;
	/** Process id of the dispatcher, recorded at dispatch time. */
	executorPid: number | null;
	resultText: string | null;
	errorText: string | null;
	createdAt: string;
	startedAt: string | null;
	settledAt: string | null;
}

export interface EventRecord {
	id: number;
	dispatchId: string;
	actor: string;
	action: string;
	details: string | null;
	at: string;
}

/** Registry entry describing an existing worker an agent may be assigned to. */
export interface WorkerEntry {
	id: string;
	/** Driver name that can execute for this worker. */
	driver: string;
	/** Primary workspace constraint for executions of this worker. */
	workspace?: string;
	/**
	 * Additional operator/portal-approved workspace roots (e.g. registered
	 * Pithagoras project folders) that this worker may be dispatched against.
	 */
	allowedWorkspaces?: string[];
	/** Driver-specific settings, e.g. an agent dir for worker-launch. */
	config?: Record<string, unknown>;
}

export interface DispatchRequest {
	idempotencyKey: string;
	workerId: string;
	taskTitle: string;
	prompt: string;
	/**
	 * Optional workspace selection. Server-side validated: it must equal the
	 * worker's configured workspace or live inside it. It can never widen the
	 * worker boundary.
	 */
	workspace?: string;
	driver?: string;
	/**
	 * Optional external abort signal (e.g. the calling tool's signal). When it
	 * aborts, the dispatch stop is requested like org_stop.
	 */
	signal?: AbortSignal;
	/** M1: link the dispatch to an organization task. */
	taskId?: string;
	/** Optional caller callback invoked when the driver observes the native start. */
	onStarted?: (info: { sessionRef?: string }) => void;
}
