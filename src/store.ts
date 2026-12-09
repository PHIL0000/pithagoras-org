/**
 * Durable dispatch store backed by node:sqlite.
 *
 * The database lives in the extension's private data directory
 * (PITHAGORAS_ORG_DATA_DIR, default <package>/.data). No host database is
 * touched. All timestamps are ISO-8601 UTC.
 */

import { type SQLInputValue, DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DispatchRecord, EventRecord, WorkerEntry } from "./types.ts";
import {
	migrateToV2,
	migrateToV3,
	migrateToV4,
	migrateToV5,
	migrateToV6,
	SCHEMA_VERSION_6,
	type ApprovalState,
	type MissionState,
	type TaskState,
} from "./schema-v2.ts";
import type {
	AgentBudget,
	Approval,
	AuditEvent,
	Department,
	Membership,
	Mission,
	Organization,
	Project,
	ProjectMembership,
	Routine,
	Task,
	TaskReview,
} from "./workspace.ts";

/** Current schema: v1..v5 + v6 Paperclip governance & automation (approvals, budgets, routines). */
const SCHEMA_VERSION = SCHEMA_VERSION_6;

export class OrgStore {
	private db: DatabaseSync;
	readonly dataDir: string;

	constructor(dataDir: string) {
		this.dataDir = dataDir;
		mkdirSync(dataDir, { recursive: true });
		this.db = new DatabaseSync(path.join(dataDir, "pithagoras-org.db"));
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS schema_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS dispatches (
				id TEXT PRIMARY KEY,
				idempotency_key TEXT NOT NULL UNIQUE,
				worker_id TEXT NOT NULL,
				driver TEXT NOT NULL,
				identity_scope TEXT NOT NULL,
				task_title TEXT NOT NULL,
				prompt TEXT NOT NULL,
				workspace TEXT NOT NULL,
				state TEXT NOT NULL,
				session_ref TEXT,
				executor_user TEXT,
				executor_pid INTEGER,
				result_text TEXT,
				error_text TEXT,
				created_at TEXT NOT NULL,
				started_at TEXT,
				settled_at TEXT
			);
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				dispatch_id TEXT NOT NULL,
				actor TEXT NOT NULL,
				action TEXT NOT NULL,
				details TEXT,
				at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_events_dispatch ON events(dispatch_id);
			-- Database-level enforcement of one active dispatch per worker and
			-- one writer per workspace, independent of application-side checks
			-- (covers concurrent submission races).
			CREATE UNIQUE INDEX IF NOT EXISTS idx_active_worker
				ON dispatches(worker_id) WHERE state IN ('dispatching', 'running');
			CREATE UNIQUE INDEX IF NOT EXISTS idx_active_workspace
				ON dispatches(workspace) WHERE state IN ('dispatching', 'running');
		`);
		// M1: organization/department/project/task workspace tables.
		migrateToV2(this.db);
		migrateToV3(this.db);
		// v4: nested departments, organization-level memberships, reporting lines.
		migrateToV4(this.db);
		// v5: M2 task dependencies, bounded retries, mission limits & summary.
		migrateToV5(this.db);
		// v6: approvals, agent/mission budgets, recurring routines.
		migrateToV6(this.db);
		this.db
			.prepare(
				`INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			)
			.run(SCHEMA_VERSION);
	}

	/** Insert a dispatch intent. Returns the existing record for a duplicate idempotency key. */
	insertDispatch(
		record: Omit<DispatchRecord, "state" | "sessionRef" | "resultText" | "errorText" | "startedAt" | "settledAt"> & {
			state?: DispatchRecord["state"];
			sessionRef?: string | null;
		},
	): { record: DispatchRecord; created: boolean } {
		const existing = this.getDispatchByIdempotencyKey(record.idempotencyKey);
		if (existing) return { record: existing, created: false };
		this.db
			.prepare(
				`INSERT INTO dispatches (
					id, idempotency_key, worker_id, driver, identity_scope, task_title,
					prompt, workspace, state, session_ref, executor_user, executor_pid,
					result_text, error_text, created_at, started_at, settled_at, task_id
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.id,
				record.idempotencyKey,
				record.workerId,
				record.driver,
				record.identityScope,
				record.taskTitle,
				record.prompt,
				record.workspace,
				record.state ?? "dispatching",
				record.sessionRef ?? null,
				record.executorUser ?? null,
				record.executorPid ?? null,
				null,
				null,
				record.createdAt,
				null,
				null,
				(record as { taskId?: string | null }).taskId ?? null,
			);
		return { record: this.getDispatch(record.id)!, created: true };
	}

	getDispatch(id: string): DispatchRecord | undefined {
		return this.rowToDispatch(
			this.db.prepare("SELECT * FROM dispatches WHERE id = ?").get(id),
		);
	}

	getDispatchByIdempotencyKey(key: string): DispatchRecord | undefined {
		return this.rowToDispatch(
			this.db.prepare("SELECT * FROM dispatches WHERE idempotency_key = ?").get(key),
		);
	}

	listDispatches(): DispatchRecord[] {
		return this.db
			.prepare("SELECT * FROM dispatches ORDER BY created_at DESC")
			.all()
			.map((row) => this.rowToDispatch(row)!);
	}

	/** Dispatches linked to an M1 task, newest first. */
	listDispatchesByTask(taskId: string): DispatchRecord[] {
		return this.db
			.prepare("SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at DESC")
			.all(taskId)
			.map((row) => this.rowToDispatch(row)!);
	}

	/** All dispatches in a non-terminal state (dispatching or running). */
	findActive(): DispatchRecord[] {
		return this.db
			.prepare("SELECT * FROM dispatches WHERE state IN ('dispatching', 'running')")
			.all()
			.map((row) => this.rowToDispatch(row)!);
	}

	updateDispatch(
		id: string,
		fields: Partial<Pick<DispatchRecord, "state" | "sessionRef" | "resultText" | "errorText" | "startedAt" | "settledAt">>,
	): void {
		const columnByField: Record<string, string> = {
			state: "state",
			sessionRef: "session_ref",
			resultText: "result_text",
			errorText: "error_text",
			startedAt: "started_at",
			settledAt: "settled_at",
		};
		const sets: string[] = [];
		const values: unknown[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push((fields as Record<string, unknown>)[field] ?? null);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE dispatches SET ${sets.join(", ")} WHERE id = ?`).run(...(values as SQLInputValue[]));
	}

	appendEvent(dispatchId: string, actor: string, action: string, details?: string | null): void {
		this.db
			.prepare(
				"INSERT INTO events (dispatch_id, actor, action, details, at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(dispatchId, actor, action, details ?? null, new Date().toISOString());
	}

	listEvents(dispatchId: string): EventRecord[] {
		return this.db
			.prepare("SELECT * FROM events WHERE dispatch_id = ? ORDER BY id")
			.all(dispatchId)
			.map((row) => ({
				id: Number(row["id"]),
				dispatchId: String(row["dispatch_id"]),
				actor: String(row["actor"]),
				action: String(row["action"]),
				details: row["details"] == null ? null : String(row["details"]),
				at: String(row["at"]),
			}));
	}

	/**
	 * Restart reconciliation: any dispatch left in a non-terminal state by a
	 * crash is marked `uncertain`. It is never silently replayed; inspection
	 * against the native session reference is required before re-dispatch.
	 * Returns the ids that were marked uncertain.
	 */
	reconcileUncertain(): string[] {
		const rows = this.db
			.prepare(
				"SELECT id FROM dispatches WHERE state IN ('dispatching', 'running')",
			)
			.all() as Array<{ id: string }>;
		for (const row of rows) {
			this.updateDispatch(row.id, {
				state: "uncertain",
				errorText: "Non-terminal state found at startup; marked uncertain, no automatic replay.",
				settledAt: new Date().toISOString(),
			});
			this.appendEvent(row.id, "system", "reconcile.uncertain", "Marked uncertain at startup.");
		}
		return rows.map((row) => row.id);
	}

	private workerProvider: (() => WorkerEntry[]) | undefined;

	/**
	 * Register an additional source of worker entries (portal mode derives
	 * workers from the portal's agent homes). Entries in workers.json win over
	 * provided entries with the same id.
	 */
	setWorkerProvider(provider: () => WorkerEntry[]): void {
		this.workerProvider = provider;
	}

	/** Load the worker registry: workers.json in the data directory plus provided entries. */
	loadWorkers(): WorkerEntry[] {
		const file = path.join(this.dataDir, "workers.json");
		let fromFile: WorkerEntry[] = [];
		if (existsSync(file)) {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (!Array.isArray(parsed)) throw new Error(`workers.json must be an array in ${file}`);
			fromFile = parsed as WorkerEntry[];
		}
		const provided = (this.workerProvider?.() ?? []).filter((entry) => !fromFile.some((own) => own.id === entry.id));
		return [...fromFile, ...provided];
	}

	// --- M1 workspace persistence ------------------------------------------------

	insertOrganization(org: Organization): void {
		this.db
			.prepare(
				"INSERT INTO organizations (id, name, description, state, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(org.id, org.name, org.description, org.state, org.createdAt);
	}

	getOrganization(id: string): Organization | undefined {
		const row = this.db.prepare("SELECT * FROM organizations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		return {
			id: String(row["id"]),
			name: String(row["name"]),
			description: row["description"] == null ? null : String(row["description"]),
			state: String(row["state"]),
			createdAt: String(row["created_at"]),
		};
	}

	listOrganizations(): Organization[] {
		return (this.db.prepare("SELECT * FROM organizations ORDER BY created_at").all() as Array<Record<string, unknown>>).map((row) => ({
			id: String(row["id"]),
			name: String(row["name"]),
			description: row["description"] == null ? null : String(row["description"]),
			state: String(row["state"]),
			createdAt: String(row["created_at"]),
		}));
	}

	private rowToDepartment(row: Record<string, unknown>): Department {
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			name: String(row["name"]),
			purpose: row["purpose"] == null ? null : String(row["purpose"]),
			managerAgentId: row["manager_agent_id"] == null ? null : String(row["manager_agent_id"]),
			parentDepartmentId: row["parent_department_id"] == null ? null : String(row["parent_department_id"]),
			state: String(row["state"]),
			createdAt: String(row["created_at"]),
		};
	}

	insertDepartment(department: Department): void {
		this.db
			.prepare(
				"INSERT INTO departments (id, organization_id, name, purpose, manager_agent_id, parent_department_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				department.id,
				department.organizationId,
				department.name,
				department.purpose,
				department.managerAgentId,
				department.parentDepartmentId,
				department.state,
				department.createdAt,
			);
	}

	getDepartment(id: string): Department | undefined {
		const row = this.db.prepare("SELECT * FROM departments WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		return this.rowToDepartment(row);
	}

	listDepartments(organizationId: string): Department[] {
		return (this.db
			.prepare("SELECT * FROM departments WHERE organization_id = ? ORDER BY name")
			.all(organizationId) as Array<Record<string, unknown>>).map((row) => this.rowToDepartment(row));
	}

	updateDepartment(
		id: string,
		fields: Partial<Pick<Department, "name" | "purpose" | "managerAgentId" | "parentDepartmentId" | "state">>,
	): void {
		const columnByField: Record<string, string> = {
			name: "name",
			purpose: "purpose",
			managerAgentId: "manager_agent_id",
			parentDepartmentId: "parent_department_id",
			state: "state",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push(((fields as Record<string, unknown>)[field] ?? null) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE departments SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	private rowToMembership(row: Record<string, unknown>): Membership {
		return {
			id: String(row["id"]),
			agentId: String(row["agent_id"]),
			organizationId: row["organization_id"] == null ? null : String(row["organization_id"]),
			departmentId: row["department_id"] == null ? null : String(row["department_id"]),
			role: row["role"] == null ? null : String(row["role"]),
			description: row["description"] == null ? null : String(row["description"]),
			reportsToAgentId: row["reports_to_agent_id"] == null ? null : String(row["reports_to_agent_id"]),
			createdAt: String(row["created_at"]),
		};
	}

	insertMembership(membership: Membership): void {
		this.db
			.prepare(
				"INSERT INTO agent_memberships (id, agent_id, organization_id, department_id, role, description, reports_to_agent_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				membership.id,
				membership.agentId,
				membership.organizationId,
				membership.departmentId,
				membership.role,
				membership.description,
				membership.reportsToAgentId,
				membership.createdAt,
			);
	}

	getMembership(id: string): Membership | undefined {
		const row = this.db.prepare("SELECT * FROM agent_memberships WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		return this.rowToMembership(row);
	}

	listMemberships(departmentId?: string, organizationId?: string): Membership[] {
		const clauses: string[] = [];
		const values: SQLInputValue[] = [];
		if (departmentId) {
			clauses.push("department_id = ?");
			values.push(departmentId);
		}
		if (organizationId) {
			clauses.push("organization_id = ?");
			values.push(organizationId);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM agent_memberships ${where} ORDER BY created_at`)
			.all(...values) as Array<Record<string, unknown>>;
		return rows.map((row) => this.rowToMembership(row));
	}

	updateMembership(
		id: string,
		fields: Partial<Pick<Membership, "role" | "description" | "reportsToAgentId" | "departmentId" | "organizationId">>,
	): void {
		const columnByField: Record<string, string> = {
			role: "role",
			description: "description",
			reportsToAgentId: "reports_to_agent_id",
			departmentId: "department_id",
			organizationId: "organization_id",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push(((fields as Record<string, unknown>)[field] ?? null) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE agent_memberships SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	deleteMembership(id: string): void {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			// Reporting lines pointing at this membership's agent are cleared
			// first, so no dangling "reports to" references remain.
			const membership = this.getMembership(id);
			if (membership) {
				this.db.prepare("UPDATE agent_memberships SET reports_to_agent_id = NULL WHERE reports_to_agent_id = ?").run(membership.agentId);
			}
			this.db.prepare("DELETE FROM agent_memberships WHERE id = ?").run(id);
			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}
	}

	// --- folder display order ("Workspaces & Ordner") ---------------------------

	/** Saved display order of portal folders for an organization (paths). */
	getFolderOrder(organizationId: string): string[] | null {
		const row = this.db
			.prepare("SELECT folder_order FROM folder_orders WHERE organization_id = ?")
			.get(organizationId) as { folder_order: string } | undefined;
		if (!row) return null;
		try {
			const parsed = JSON.parse(row.folder_order);
			return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null;
		} catch {
			return null;
		}
	}

	setFolderOrder(organizationId: string, folderOrder: string[]): void {
		this.db
			.prepare(
				`INSERT INTO folder_orders (organization_id, folder_order, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT(organization_id) DO UPDATE SET folder_order = excluded.folder_order, updated_at = excluded.updated_at`,
			)
			.run(organizationId, JSON.stringify(folderOrder), new Date().toISOString());
	}

	deleteDepartment(id: string): void {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db.prepare("UPDATE missions SET department_id = NULL WHERE department_id = ?").run(id);
			this.db.prepare("DELETE FROM agent_memberships WHERE department_id = ?").run(id);
			this.db.prepare("DELETE FROM departments WHERE id = ?").run(id);
			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}
	}

	insertProject(project: Project): void {
		this.db
			.prepare(
				"INSERT INTO projects (id, organization_id, name, description, responsible_department_id, workspace_ref, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				project.id,
				project.organizationId,
				project.name,
				project.description,
				project.responsibleDepartmentId,
				project.workspaceRef,
				project.state,
				project.createdAt,
			);
	}

	getProject(id: string): Project | undefined {
		const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			name: String(row["name"]),
			description: row["description"] == null ? null : String(row["description"]),
			responsibleDepartmentId: String(row["responsible_department_id"]),
			workspaceRef: row["workspace_ref"] == null ? null : String(row["workspace_ref"]),
			state: String(row["state"]),
			createdAt: String(row["created_at"]),
		};
	}

	listProjects(organizationId?: string): Project[] {
		const rows = (organizationId
			? this.db.prepare("SELECT * FROM projects WHERE organization_id = ? ORDER BY name").all(organizationId)
			: this.db.prepare("SELECT * FROM projects ORDER BY name").all()) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			name: String(row["name"]),
			description: row["description"] == null ? null : String(row["description"]),
			responsibleDepartmentId: String(row["responsible_department_id"]),
			workspaceRef: row["workspace_ref"] == null ? null : String(row["workspace_ref"]),
			state: String(row["state"]),
			createdAt: String(row["created_at"]),
		}));
	}

	updateProject(
		id: string,
		fields: Partial<Pick<Project, "name" | "description" | "responsibleDepartmentId" | "workspaceRef" | "state">>,
	): void {
		const columnByField: Record<string, string> = {
			name: "name",
			description: "description",
			responsibleDepartmentId: "responsible_department_id",
			workspaceRef: "workspace_ref",
			state: "state",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push(((fields as Record<string, unknown>)[field] ?? null) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	insertProjectMembership(membership: ProjectMembership): void {
		this.db
			.prepare(
				"INSERT INTO project_memberships (id, project_id, agent_id, role, description, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(membership.id, membership.projectId, membership.agentId, membership.role, membership.description, membership.createdAt);
	}

	getProjectMembership(id: string): ProjectMembership | undefined {
		const row = this.db.prepare("SELECT * FROM project_memberships WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		return {
			id: String(row["id"]),
			projectId: String(row["project_id"]),
			agentId: String(row["agent_id"]),
			role: row["role"] == null ? null : String(row["role"]),
			description: row["description"] == null ? null : String(row["description"]),
			createdAt: String(row["created_at"]),
		};
	}

	listProjectMemberships(projectId?: string): ProjectMembership[] {
		const rows = (projectId
			? this.db.prepare("SELECT * FROM project_memberships WHERE project_id = ? ORDER BY created_at").all(projectId)
			: this.db.prepare("SELECT * FROM project_memberships ORDER BY created_at").all()) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: String(row["id"]),
			projectId: String(row["project_id"]),
			agentId: String(row["agent_id"]),
			role: row["role"] == null ? null : String(row["role"]),
			description: row["description"] == null ? null : String(row["description"]),
			createdAt: String(row["created_at"]),
		}));
	}

	updateProjectMembership(id: string, fields: Partial<Pick<ProjectMembership, "role" | "description">>): void {
		const columnByField: Record<string, string> = { role: "role", description: "description" };
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push(((fields as Record<string, unknown>)[field] ?? null) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE project_memberships SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	deleteProjectMembership(id: string): void {
		this.db.prepare("DELETE FROM project_memberships WHERE id = ?").run(id);
	}

	deleteProject(id: string): void {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db.prepare("UPDATE tasks SET project_id = NULL WHERE project_id = ?").run(id);
			this.db.prepare("UPDATE missions SET project_id = NULL WHERE project_id = ?").run(id);
			this.db.prepare("DELETE FROM project_memberships WHERE project_id = ?").run(id);
			this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}
	}

	insertMission(mission: Mission): void {
		this.db
			.prepare(
				`INSERT INTO missions (id, organization_id, department_id, project_id, title, goal,
					acceptance_criteria, manager_agent_id, state, max_tasks, max_retries, summary, require_approval, budget_tokens, used_tokens, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				mission.id,
				mission.organizationId,
				mission.departmentId,
				mission.projectId,
				mission.title,
				mission.goal,
				mission.acceptanceCriteria,
				mission.managerAgentId,
				mission.state,
				mission.maxTasks,
				mission.maxRetries,
				mission.summary,
				mission.requireApproval ? 1 : 0,
				mission.budgetTokens,
				mission.usedTokens,
				mission.createdBy,
				mission.createdAt,
				mission.updatedAt,
			);
	}

	getMission(id: string): Mission | undefined {
		const row = this.db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.rowToMission(row) : undefined;
	}

	listMissions(filters?: { organizationId?: string; departmentId?: string; projectId?: string; state?: MissionState }): Mission[] {
		const clauses: string[] = [];
		const values: SQLInputValue[] = [];
		if (filters?.organizationId) {
			clauses.push("organization_id = ?");
			values.push(filters.organizationId);
		}
		if (filters?.departmentId) {
			clauses.push("department_id = ?");
			values.push(filters.departmentId);
		}
		if (filters?.projectId) {
			clauses.push("project_id = ?");
			values.push(filters.projectId);
		}
		if (filters?.state) {
			clauses.push("state = ?");
			values.push(filters.state);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		return (this.db.prepare(`SELECT * FROM missions ${where} ORDER BY created_at DESC`).all(...values) as Array<Record<string, unknown>>).map(
			(row) => this.rowToMission(row),
		);
	}

	updateMission(
		id: string,
		fields: Partial<
			Pick<
				Mission,
				| "title"
				| "goal"
				| "acceptanceCriteria"
				| "departmentId"
				| "projectId"
				| "managerAgentId"
				| "state"
				| "maxTasks"
				| "maxRetries"
				| "summary"
				| "requireApproval"
				| "budgetTokens"
				| "usedTokens"
				| "updatedAt"
			>
		>,
	): void {
		const columnByField: Record<string, string> = {
			title: "title",
			goal: "goal",
			acceptanceCriteria: "acceptance_criteria",
			departmentId: "department_id",
			projectId: "project_id",
			managerAgentId: "manager_agent_id",
			state: "state",
			maxTasks: "max_tasks",
			maxRetries: "max_retries",
			summary: "summary",
			requireApproval: "require_approval",
			budgetTokens: "budget_tokens",
			usedTokens: "used_tokens",
			updatedAt: "updated_at",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				const raw = (fields as Record<string, unknown>)[field];
				values.push((typeof raw === "boolean" ? (raw ? 1 : 0) : (raw ?? null)) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE missions SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	deleteMission(id: string): void {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db.prepare("UPDATE tasks SET mission_id = NULL WHERE mission_id = ?").run(id);
			this.db.prepare("DELETE FROM missions WHERE id = ?").run(id);
			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}
	}

	private rowToMission(row: Record<string, unknown>): Mission {
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			departmentId: row["department_id"] == null ? null : String(row["department_id"]),
			projectId: row["project_id"] == null ? null : String(row["project_id"]),
			title: String(row["title"]),
			goal: String(row["goal"]),
			acceptanceCriteria: row["acceptance_criteria"] == null ? null : String(row["acceptance_criteria"]),
			managerAgentId: row["manager_agent_id"] == null ? null : String(row["manager_agent_id"]),
			state: String(row["state"]) as MissionState,
			maxTasks: row["max_tasks"] == null ? 10 : Number(row["max_tasks"]),
			maxRetries: row["max_retries"] == null ? 2 : Number(row["max_retries"]),
			summary: row["summary"] == null ? null : String(row["summary"]),
			requireApproval: Boolean(row["require_approval"]),
			budgetTokens: row["budget_tokens"] == null ? null : Number(row["budget_tokens"]),
			usedTokens: row["used_tokens"] == null ? 0 : Number(row["used_tokens"]),
			createdBy: String(row["created_by"]),
			createdAt: String(row["created_at"]),
			updatedAt: String(row["updated_at"]),
		};
	}

	insertTask(task: Task): void {
		this.db
			.prepare(
				`INSERT INTO tasks (id, organization_id, project_id, mission_id, title, description, assignee_agent_id,
					reviewer_agent_id, workspace, state, blocked_reason, result_summary, depends_on_task_id, attempt_count, max_retries, require_approval, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				task.id,
				task.organizationId,
				task.projectId,
				task.missionId,
				task.title,
				task.description,
				task.assigneeAgentId,
				task.reviewerAgentId,
				task.workspace,
				task.state,
				task.blockedReason,
				task.resultSummary,
				task.dependsOnTaskId,
				task.attemptCount,
				task.maxRetries,
				task.requireApproval ? 1 : 0,
				task.createdBy,
				task.createdAt,
				task.updatedAt,
			);
	}

	getTask(id: string): Task | undefined {
		const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.rowToTask(row) : undefined;
	}

	listTasks(filters?: { organizationId?: string; projectId?: string; missionId?: string; state?: TaskState }): Task[] {
		const clauses: string[] = [];
		const values: SQLInputValue[] = [];
		if (filters?.organizationId) {
			clauses.push("organization_id = ?");
			values.push(filters.organizationId);
		}
		if (filters?.projectId) {
			clauses.push("project_id = ?");
			values.push(filters.projectId);
		}
		if (filters?.missionId) {
			clauses.push("mission_id = ?");
			values.push(filters.missionId);
		}
		if (filters?.state) {
			clauses.push("state = ?");
			values.push(filters.state);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		return (this.db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC`).all(...values) as Array<Record<string, unknown>>).map(
			(row) => this.rowToTask(row),
		);
	}

	updateOrganization(
		id: string,
		fields: Partial<Pick<Organization, "name" | "description" | "state">>,
	): void {
		const columnByField: Record<string, string> = { name: "name", description: "description", state: "state" };
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push((fields as Record<string, unknown>)[field] as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	updateTask(
		id: string,
		fields: Partial<
			Pick<
				Task,
				| "state"
				| "blockedReason"
				| "resultSummary"
				| "updatedAt"
				| "assigneeAgentId"
				| "reviewerAgentId"
				| "workspace"
				| "title"
				| "description"
				| "projectId"
				| "missionId"
				| "dependsOnTaskId"
				| "attemptCount"
				| "maxRetries"
				| "requireApproval"
			>
		>,
	): void {
		const columnByField: Record<string, string> = {
			state: "state",
			blockedReason: "blocked_reason",
			resultSummary: "result_summary",
			updatedAt: "updated_at",
			assigneeAgentId: "assignee_agent_id",
			reviewerAgentId: "reviewer_agent_id",
			workspace: "workspace",
			title: "title",
			description: "description",
			projectId: "project_id",
			missionId: "mission_id",
			dependsOnTaskId: "depends_on_task_id",
			attemptCount: "attempt_count",
			maxRetries: "max_retries",
			requireApproval: "require_approval",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				const raw = (fields as Record<string, unknown>)[field];
				values.push((typeof raw === "boolean" ? (raw ? 1 : 0) : (raw ?? null)) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	deleteTask(id: string): void {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db.prepare("UPDATE tasks SET depends_on_task_id = NULL WHERE depends_on_task_id = ?").run(id);
			this.db.prepare("UPDATE dispatches SET task_id = NULL WHERE task_id = ?").run(id);
			this.db.prepare("DELETE FROM task_reviews WHERE task_id = ?").run(id);
			this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}
	}

	private rowToTask(row: Record<string, unknown>): Task {
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			projectId: row["project_id"] == null ? null : String(row["project_id"]),
			missionId: row["mission_id"] == null ? null : String(row["mission_id"]),
			title: String(row["title"]),
			description: row["description"] == null ? null : String(row["description"]),
			assigneeAgentId: row["assignee_agent_id"] == null ? null : String(row["assignee_agent_id"]),
			reviewerAgentId: row["reviewer_agent_id"] == null ? null : String(row["reviewer_agent_id"]),
			workspace: row["workspace"] == null ? null : String(row["workspace"]),
			state: String(row["state"]) as TaskState,
			blockedReason: row["blocked_reason"] == null ? null : String(row["blocked_reason"]),
			resultSummary: row["result_summary"] == null ? null : String(row["result_summary"]),
			dependsOnTaskId: row["depends_on_task_id"] == null ? null : String(row["depends_on_task_id"]),
			attemptCount: row["attempt_count"] == null ? 0 : Number(row["attempt_count"]),
			maxRetries: row["max_retries"] == null ? 2 : Number(row["max_retries"]),
			requireApproval: Boolean(row["require_approval"]),
			createdBy: String(row["created_by"]),
			createdAt: String(row["created_at"]),
			updatedAt: String(row["updated_at"]),
		};
	}

	insertTaskReview(review: TaskReview): void {
		this.db
			.prepare("INSERT INTO task_reviews (id, task_id, reviewer_agent_id, decision, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(review.id, review.taskId, review.reviewerAgentId, review.decision, review.note, review.createdAt);
	}

	listTaskReviews(taskId: string): TaskReview[] {
		return (this.db
			.prepare("SELECT * FROM task_reviews WHERE task_id = ? ORDER BY created_at")
			.all(taskId) as Array<Record<string, unknown>>).map((row) => ({
			id: String(row["id"]),
			taskId: String(row["task_id"]),
			reviewerAgentId: String(row["reviewer_agent_id"]),
			decision: String(row["decision"]) as TaskReview["decision"],
			note: row["note"] == null ? null : String(row["note"]),
			createdAt: String(row["created_at"]),
		}));
	}

	insertAuditEvent(entityType: string, entityId: string, actor: string, action: string, details: string | null): void {
		this.db
			.prepare("INSERT INTO audit_events (entity_type, entity_id, actor, action, details, at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(entityType, entityId, actor, action, details, new Date().toISOString());
	}

	listAuditEvents(entityType?: string, entityId?: string, limit = 100): AuditEvent[] {
		const clauses: string[] = [];
		const values: SQLInputValue[] = [];
		if (entityType) {
			clauses.push("entity_type = ?");
			values.push(entityType);
		}
		if (entityId) {
			clauses.push("entity_id = ?");
			values.push(entityId);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		values.push(limit);
		return (this.db
			.prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`)
			.all(...values) as Array<Record<string, unknown>>).map((row) => ({
			id: Number(row["id"]),
			entityType: String(row["entity_type"]),
			entityId: String(row["entity_id"]),
			actor: String(row["actor"]),
			action: String(row["action"]),
			details: row["details"] == null ? null : String(row["details"]),
			at: String(row["at"]),
		}));
	}

	getSchemaVersion(): string {
		const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
		return row?.value ?? SCHEMA_VERSION;
	}

	resolveUncertainDispatch(dispatchId: string, resolution: "failed" | "stopped", note?: string, actor = "operator"): DispatchRecord {
		const existing = this.getDispatch(dispatchId);
		if (!existing) throw new Error(`Unknown dispatch '${dispatchId}'.`);
		if (existing.state !== "uncertain") {
			throw new Error(`Dispatch '${dispatchId}' is '${existing.state}', not 'uncertain'.`);
		}
		const settledAt = new Date().toISOString();
		const errorText = note?.trim() || existing.errorText || `Manually resolved as ${resolution}.`;
		this.db
			.prepare("UPDATE dispatches SET state = ?, error_text = ?, settled_at = ? WHERE id = ?")
			.run(resolution, errorText, settledAt, dispatchId);
		this.appendEvent(dispatchId, actor, `dispatch.resolved.${resolution}`, errorText);
		return this.getDispatch(dispatchId)!;
	}

	exportSnapshot(): {
		version: number;
		exportedAt: string;
		organizations: Organization[];
		departments: Department[];
		memberships: Membership[];
		projects: Project[];
		projectMemberships: ProjectMembership[];
		missions: Mission[];
		tasks: Task[];
		taskReviews: TaskReview[];
		folderOrders: Array<{ organizationId: string; folderOrder: string[]; updatedAt: string }>;
		approvals: Approval[];
		agentBudgets: AgentBudget[];
		routines: Routine[];
	} {
		const organizations = this.listOrganizations();
		const departments = organizations.flatMap((org) => this.listDepartments(org.id));
		const memberships = this.listMemberships();
		const projects = this.listProjects();
		const projectMemberships = this.listProjectMemberships();
		const missions = this.listMissions();
		const tasks = this.listTasks();
		const taskReviews = (this.db.prepare("SELECT * FROM task_reviews ORDER BY created_at").all() as Array<Record<string, unknown>>).map(
			(row) => ({
				id: String(row["id"]),
				taskId: String(row["task_id"]),
				reviewerAgentId: String(row["reviewer_agent_id"]),
				decision: String(row["decision"]) as TaskReview["decision"],
				note: row["note"] == null ? null : String(row["note"]),
				createdAt: String(row["created_at"]),
			}),
		);
		const folderOrders = (this.db.prepare("SELECT * FROM folder_orders").all() as Array<Record<string, unknown>>).map((row) => ({
			organizationId: String(row["organization_id"]),
			folderOrder: (() => {
				try {
					const parsed = JSON.parse(String(row["folder_order"]));
					return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string") : [];
				} catch {
					return [];
				}
			})(),
			updatedAt: String(row["updated_at"]),
		}));
		return {
			version: Number(SCHEMA_VERSION),
			exportedAt: new Date().toISOString(),
			organizations,
			departments,
			memberships,
			projects,
			projectMemberships,
			missions,
			tasks,
			taskReviews,
			folderOrders,
			approvals: this.listApprovals(),
			agentBudgets: this.listAgentBudgets(),
			routines: this.listRoutines(),
		};
	}

	restoreSnapshot(input: unknown): { restored: Record<string, number> } {
		if (!input || typeof input !== "object" || Array.isArray(input)) {
			throw new Error("Snapshot must be a JSON object.");
		}
		const snap = input as Record<string, unknown>;
		const version = Number(snap["version"]);
		if (!Number.isInteger(version) || version < 1 || version > Number(SCHEMA_VERSION)) {
			throw new Error(`Unsupported snapshot version '${String(snap["version"])}'.`);
		}
		const activeDispatches = this.listDispatches().filter((d) => d.state === "dispatching" || d.state === "running");
		if (activeDispatches.length > 0) {
			throw new Error("Cannot restore snapshot while dispatches are running.");
		}

		const asArray = <T>(val: unknown, label: string): T[] => {
			if (val === undefined) return [];
			if (!Array.isArray(val)) throw new Error(`Snapshot field '${label}' must be an array.`);
			return val as T[];
		};

		const organizations = asArray<Organization>(snap["organizations"], "organizations");
		const departments = asArray<Department>(snap["departments"], "departments");
		const memberships = asArray<Membership>(snap["memberships"], "memberships");
		const projects = asArray<Project>(snap["projects"], "projects");
		const projectMemberships = asArray<ProjectMembership>(snap["projectMemberships"], "projectMemberships");
		const missions = asArray<Mission>(snap["missions"], "missions");
		const tasks = asArray<Task>(snap["tasks"], "tasks");
		const taskReviews = asArray<TaskReview>(snap["taskReviews"], "taskReviews");
		const folderOrders = asArray<{ organizationId: string; folderOrder: string[]; updatedAt: string }>(
			snap["folderOrders"],
			"folderOrders",
		);
		const approvals = asArray<Approval>(snap["approvals"], "approvals");
		const agentBudgets = asArray<AgentBudget>(snap["agentBudgets"], "agentBudgets");
		const routines = asArray<Routine>(snap["routines"], "routines");

		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db.prepare("UPDATE dispatches SET task_id = NULL").run();
			this.db.prepare("DELETE FROM routines").run();
			this.db.prepare("DELETE FROM agent_budgets").run();
			this.db.prepare("DELETE FROM approvals").run();
			this.db.prepare("DELETE FROM task_reviews").run();
			this.db.prepare("DELETE FROM tasks").run();
			this.db.prepare("DELETE FROM missions").run();
			this.db.prepare("DELETE FROM project_memberships").run();
			this.db.prepare("DELETE FROM projects").run();
			this.db.prepare("DELETE FROM agent_memberships").run();
			this.db.prepare("DELETE FROM departments").run();
			this.db.prepare("DELETE FROM folder_orders").run();
			this.db.prepare("DELETE FROM organizations").run();

			for (const org of organizations) this.insertOrganization(org);
			// Insert parent departments before children to satisfy parent_department_id FK.
			const remainingDepts = [...departments];
			const insertedDeptIds = new Set<string>();
			while (remainingDepts.length > 0) {
				const idx = remainingDepts.findIndex((d) => !d.parentDepartmentId || insertedDeptIds.has(d.parentDepartmentId));
				const next = idx >= 0 ? remainingDepts.splice(idx, 1)[0]! : remainingDepts.shift()!;
				this.insertDepartment({ ...next, parentDepartmentId: next.parentDepartmentId && insertedDeptIds.has(next.parentDepartmentId) ? next.parentDepartmentId : null });
				insertedDeptIds.add(next.id);
			}
			for (const m of memberships) this.insertMembership(m);
			for (const p of projects) this.insertProject(p);
			for (const pm of projectMemberships) this.insertProjectMembership(pm);
			for (const mi of missions) {
				this.insertMission({
					...mi,
					maxTasks: mi.maxTasks ?? 10,
					maxRetries: mi.maxRetries ?? 2,
					summary: mi.summary ?? null,
					requireApproval: mi.requireApproval ?? false,
					budgetTokens: mi.budgetTokens ?? null,
					usedTokens: mi.usedTokens ?? 0,
				});
			}
			// Insert tasks without dependsOnTaskId first, then link dependencies so ordering never violates FK.
			for (const t of tasks) {
				this.insertTask({
					...t,
					dependsOnTaskId: null,
					attemptCount: t.attemptCount ?? 0,
					maxRetries: t.maxRetries ?? 2,
					requireApproval: t.requireApproval ?? false,
				});
			}
			for (const t of tasks) {
				if (t.dependsOnTaskId) {
					this.updateTask(t.id, { dependsOnTaskId: t.dependsOnTaskId });
				}
			}
			for (const r of taskReviews) this.insertTaskReview(r);
			for (const fo of folderOrders) this.setFolderOrder(fo.organizationId, fo.folderOrder);
			for (const ap of approvals) this.insertApproval(ap);
			for (const b of agentBudgets) {
				this.upsertAgentBudget(b.organizationId, b.agentId, b.maxTokens);
				if (b.usedTokens > 0 || b.usedCostCents > 0) {
					this.addAgentUsage(b.organizationId, b.agentId, b.usedTokens, b.usedCostCents);
				}
			}
			for (const rt of routines) this.insertRoutine(rt);

			this.db.exec("COMMIT;");
		} catch (error) {
			this.db.exec("ROLLBACK;");
			throw error;
		}

		return {
			restored: {
				organizations: organizations.length,
				departments: departments.length,
				memberships: memberships.length,
				projects: projects.length,
				missions: missions.length,
				tasks: tasks.length,
				taskReviews: taskReviews.length,
			},
		};
	}

	// --- approvals ------------------------------------------------------------------

	insertApproval(approval: Approval): void {
		this.db
			.prepare(
				`INSERT INTO approvals (id, organization_id, entity_type, entity_id, action, title, details,
					requested_by, required_approver, state, decision_note, decided_by, created_at, decided_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				approval.id,
				approval.organizationId,
				approval.entityType,
				approval.entityId,
				approval.action,
				approval.title,
				approval.details,
				approval.requestedBy,
				approval.requiredApprover,
				approval.state,
				approval.decisionNote,
				approval.decidedBy,
				approval.createdAt,
				approval.decidedAt,
			);
	}

	getApproval(id: string): Approval | undefined {
		const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.rowToApproval(row) : undefined;
	}

	listApprovals(filters?: { organizationId?: string; entityType?: string; entityId?: string; state?: ApprovalState }): Approval[] {
		const clauses: string[] = [];
		const values: SQLInputValue[] = [];
		if (filters?.organizationId) {
			clauses.push("organization_id = ?");
			values.push(filters.organizationId);
		}
		if (filters?.entityType) {
			clauses.push("entity_type = ?");
			values.push(filters.entityType);
		}
		if (filters?.entityId) {
			clauses.push("entity_id = ?");
			values.push(filters.entityId);
		}
		if (filters?.state) {
			clauses.push("state = ?");
			values.push(filters.state);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		return (this.db.prepare(`SELECT * FROM approvals ${where} ORDER BY created_at DESC`).all(...values) as Array<Record<string, unknown>>).map(
			(row) => this.rowToApproval(row),
		);
	}

	updateApproval(
		id: string,
		fields: Partial<Pick<Approval, "state" | "decisionNote" | "decidedBy" | "decidedAt">>,
	): void {
		const columnByField: Record<string, string> = {
			state: "state",
			decisionNote: "decision_note",
			decidedBy: "decided_by",
			decidedAt: "decided_at",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				values.push(((fields as Record<string, unknown>)[field] ?? null) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE approvals SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	private rowToApproval(row: Record<string, unknown>): Approval {
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			entityType: String(row["entity_type"]),
			entityId: String(row["entity_id"]),
			action: String(row["action"]),
			title: String(row["title"]),
			details: row["details"] == null ? null : String(row["details"]),
			requestedBy: String(row["requested_by"]),
			requiredApprover: row["required_approver"] == null ? null : String(row["required_approver"]),
			state: String(row["state"]) as ApprovalState,
			decisionNote: row["decision_note"] == null ? null : String(row["decision_note"]),
			decidedBy: row["decided_by"] == null ? null : String(row["decided_by"]),
			createdAt: String(row["created_at"]),
			decidedAt: row["decided_at"] == null ? null : String(row["decided_at"]),
		};
	}

	// --- agent & mission budgets ---------------------------------------------------

	getAgentBudget(organizationId: string, agentId: string): AgentBudget | undefined {
		const row = this.db
			.prepare("SELECT * FROM agent_budgets WHERE organization_id = ? AND agent_id = ?")
			.get(organizationId, agentId) as Record<string, unknown> | undefined;
		return row ? this.rowToAgentBudget(row) : undefined;
	}

	listAgentBudgets(organizationId?: string): AgentBudget[] {
		const rows = (organizationId
			? this.db.prepare("SELECT * FROM agent_budgets WHERE organization_id = ? ORDER BY agent_id").all(organizationId)
			: this.db.prepare("SELECT * FROM agent_budgets ORDER BY organization_id, agent_id").all()) as Array<Record<string, unknown>>;
		return rows.map((r) => this.rowToAgentBudget(r));
	}

	upsertAgentBudget(organizationId: string, agentId: string, maxTokens: number | null): AgentBudget {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO agent_budgets (organization_id, agent_id, max_tokens, used_tokens, used_cost_cents, updated_at)
				 VALUES (?, ?, ?, 0, 0, ?)
				 ON CONFLICT(organization_id, agent_id) DO UPDATE SET max_tokens = excluded.max_tokens, updated_at = excluded.updated_at`,
			)
			.run(organizationId, agentId, maxTokens, now);
		return this.getAgentBudget(organizationId, agentId)!;
	}

	addAgentUsage(organizationId: string, agentId: string, tokens: number, costCents = 0): void {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO agent_budgets (organization_id, agent_id, max_tokens, used_tokens, used_cost_cents, updated_at)
				 VALUES (?, ?, NULL, ?, ?, ?)
				 ON CONFLICT(organization_id, agent_id) DO UPDATE SET
				   used_tokens = used_tokens + excluded.used_tokens,
				   used_cost_cents = used_cost_cents + excluded.used_cost_cents,
				   updated_at = excluded.updated_at`,
			)
			.run(organizationId, agentId, Math.max(0, Math.round(tokens)), Math.max(0, Math.round(costCents)), now);
	}

	addMissionUsage(missionId: string, tokens: number): void {
		this.db
			.prepare("UPDATE missions SET used_tokens = used_tokens + ?, updated_at = ? WHERE id = ?")
			.run(Math.max(0, Math.round(tokens)), new Date().toISOString(), missionId);
	}

	private rowToAgentBudget(row: Record<string, unknown>): AgentBudget {
		return {
			organizationId: String(row["organization_id"]),
			agentId: String(row["agent_id"]),
			maxTokens: row["max_tokens"] == null ? null : Number(row["max_tokens"]),
			usedTokens: Number(row["used_tokens"] ?? 0),
			usedCostCents: Number(row["used_cost_cents"] ?? 0),
			updatedAt: String(row["updated_at"]),
		};
	}

	// --- recurring routines --------------------------------------------------------

	insertRoutine(routine: Routine): void {
		this.db
			.prepare(
				`INSERT INTO routines (id, organization_id, department_id, project_id, title, prompt, assignee_agent_id,
					reviewer_agent_id, interval_minutes, enabled, last_run_at, next_run_at, last_task_id, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				routine.id,
				routine.organizationId,
				routine.departmentId,
				routine.projectId,
				routine.title,
				routine.prompt,
				routine.assigneeAgentId,
				routine.reviewerAgentId,
				routine.intervalMinutes,
				routine.enabled ? 1 : 0,
				routine.lastRunAt,
				routine.nextRunAt,
				routine.lastTaskId,
				routine.createdAt,
				routine.updatedAt,
			);
	}

	getRoutine(id: string): Routine | undefined {
		const row = this.db.prepare("SELECT * FROM routines WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.rowToRoutine(row) : undefined;
	}

	listRoutines(organizationId?: string): Routine[] {
		const rows = (organizationId
			? this.db.prepare("SELECT * FROM routines WHERE organization_id = ? ORDER BY created_at DESC").all(organizationId)
			: this.db.prepare("SELECT * FROM routines ORDER BY created_at DESC").all()) as Array<Record<string, unknown>>;
		return rows.map((r) => this.rowToRoutine(r));
	}

	updateRoutine(
		id: string,
		fields: Partial<
			Pick<
				Routine,
				| "title"
				| "prompt"
				| "departmentId"
				| "projectId"
				| "assigneeAgentId"
				| "reviewerAgentId"
				| "intervalMinutes"
				| "enabled"
				| "lastRunAt"
				| "nextRunAt"
				| "lastTaskId"
				| "updatedAt"
			>
		>,
	): void {
		const columnByField: Record<string, string> = {
			title: "title",
			prompt: "prompt",
			departmentId: "department_id",
			projectId: "project_id",
			assigneeAgentId: "assignee_agent_id",
			reviewerAgentId: "reviewer_agent_id",
			intervalMinutes: "interval_minutes",
			enabled: "enabled",
			lastRunAt: "last_run_at",
			nextRunAt: "next_run_at",
			lastTaskId: "last_task_id",
			updatedAt: "updated_at",
		};
		const sets: string[] = [];
		const values: SQLInputValue[] = [];
		for (const [field, column] of Object.entries(columnByField)) {
			if (field in fields) {
				sets.push(`${column} = ?`);
				const raw = (fields as Record<string, unknown>)[field];
				values.push((typeof raw === "boolean" ? (raw ? 1 : 0) : (raw ?? null)) as SQLInputValue);
			}
		}
		if (sets.length === 0) return;
		values.push(id);
		this.db.prepare(`UPDATE routines SET ${sets.join(", ")} WHERE id = ?`).run(...values);
	}

	deleteRoutine(id: string): void {
		this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
	}

	private rowToRoutine(row: Record<string, unknown>): Routine {
		return {
			id: String(row["id"]),
			organizationId: String(row["organization_id"]),
			departmentId: row["department_id"] == null ? null : String(row["department_id"]),
			projectId: row["project_id"] == null ? null : String(row["project_id"]),
			title: String(row["title"]),
			prompt: String(row["prompt"]),
			assigneeAgentId: String(row["assignee_agent_id"]),
			reviewerAgentId: String(row["reviewer_agent_id"]),
			intervalMinutes: Number(row["interval_minutes"]),
			enabled: Boolean(row["enabled"]),
			lastRunAt: row["last_run_at"] == null ? null : String(row["last_run_at"]),
			nextRunAt: row["next_run_at"] == null ? null : String(row["next_run_at"]),
			lastTaskId: row["last_task_id"] == null ? null : String(row["last_task_id"]),
			createdAt: String(row["created_at"]),
			updatedAt: String(row["updated_at"]),
		};
	}

	close(): void {
		this.db.close();
	}

	private rowToDispatch(row: unknown): DispatchRecord | undefined {
		if (!row) return undefined;
		const r = row as Record<string, unknown>;
		return {
			id: String(r["id"]),
			idempotencyKey: String(r["idempotency_key"]),
			taskId: r["task_id"] == null ? null : String(r["task_id"]),
			workerId: String(r["worker_id"]),
			driver: String(r["driver"]),
			identityScope: String(r["identity_scope"]),
			taskTitle: String(r["task_title"]),
			prompt: String(r["prompt"]),
			workspace: String(r["workspace"]),
			state: String(r["state"]) as DispatchRecord["state"],
			sessionRef: r["session_ref"] == null ? null : String(r["session_ref"]),
			executorUser: r["executor_user"] == null ? null : String(r["executor_user"]),
			executorPid: r["executor_pid"] == null ? null : Number(r["executor_pid"]),
			resultText: r["result_text"] == null ? null : String(r["result_text"]),
			errorText: r["error_text"] == null ? null : String(r["error_text"]),
			createdAt: String(r["created_at"]),
			startedAt: r["started_at"] == null ? null : String(r["started_at"]),
			settledAt: r["settled_at"] == null ? null : String(r["settled_at"]),
		};
	}
}
