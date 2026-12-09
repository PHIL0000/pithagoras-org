/**
 * M1 workspace schema: organizations, departments, agent memberships,
 * projects, tasks, task reviews, and audit events.
 *
 * Added on top of the M0 dispatch schema (schema_version 2). All IDs are
 * stable strings; organization scoping is enforced in the service layer.
 * Foreign keys are declared for documentation value; SQLite FK enforcement
 * is enabled per connection.
 */

import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION_2 = "2";
export const SCHEMA_VERSION_3 = "3";
export const SCHEMA_VERSION_4 = "4";
export const SCHEMA_VERSION_5 = "5";
export const SCHEMA_VERSION_6 = "6";

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
	const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
	return columns.some((entry) => entry.name === column);
}

export function migrateToV3(db: DatabaseSync): void {
	if (!hasColumn(db, "agent_memberships", "description")) {
		db.exec("ALTER TABLE agent_memberships ADD COLUMN description TEXT;");
	}
	if (!hasColumn(db, "projects", "description")) {
		db.exec("ALTER TABLE projects ADD COLUMN description TEXT;");
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS project_memberships (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL REFERENCES projects(id),
			agent_id TEXT NOT NULL,
			role TEXT,
			description TEXT,
			created_at TEXT NOT NULL,
			UNIQUE (project_id, agent_id)
		);

		CREATE TABLE IF NOT EXISTS missions (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			department_id TEXT REFERENCES departments(id),
			project_id TEXT REFERENCES projects(id),
			title TEXT NOT NULL,
			goal TEXT NOT NULL,
			acceptance_criteria TEXT,
			manager_agent_id TEXT,
			state TEXT NOT NULL DEFAULT 'active',
			created_by TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_project_memberships_project ON project_memberships(project_id);
		CREATE INDEX IF NOT EXISTS idx_missions_org ON missions(organization_id);
	`);

	if (!hasColumn(db, "tasks", "mission_id")) {
		db.exec("ALTER TABLE tasks ADD COLUMN mission_id TEXT REFERENCES missions(id);");
	}
}

/**
 * Schema v4: nested departments, organization-level agent memberships, and
 * reporting lines.
 *
 * - `departments.parent_department_id`: departments can nest (sub-departments).
 *   Cycles are rejected in the service layer; deleting a parent with children
 *   is refused there too.
 * - `agent_memberships` is rebuilt so an agent can be a member of an
 *   organization directly (organization-level membership, e.g. staff / exec /
 *   org pool) without a department, and can be assigned to a department at any
 *   later time. Exactly one of `organization_id` / `department_id` is set; the
 *   organization is derived from the department when it is set.
 * - `agent_memberships.reports_to_agent_id`: optional reporting line to another
 *   agent (no self-reporting, no cycles — validated in the service layer).
 * - `folder_orders`: per-organization display order of portal folders in the
 *   "Workspaces & Ordner" view (extension-owned data only).
 */
export function migrateToV4(db: DatabaseSync): void {
	if (!hasColumn(db, "departments", "parent_department_id")) {
		db.exec("ALTER TABLE departments ADD COLUMN parent_department_id TEXT REFERENCES departments(id);");
	}

	const membershipColumns = db.prepare("PRAGMA table_info(agent_memberships)").all() as Array<{ name: string }>;
	const hasNewMembershipShape = membershipColumns.some((column) => column.name === "organization_id");
	if (!hasNewMembershipShape) {
		// Rebuild agent_memberships: department_id becomes nullable, an
		// organization_id is added, and a reporting line is introduced. Data is
		// copied; the organization is derived from each membership's department.
		db.exec(`
			BEGIN IMMEDIATE;
			ALTER TABLE agent_memberships RENAME TO agent_memberships_v3;
			CREATE TABLE agent_memberships (
				id TEXT PRIMARY KEY,
				agent_id TEXT NOT NULL,
				organization_id TEXT REFERENCES organizations(id),
				department_id TEXT REFERENCES departments(id),
				role TEXT,
				description TEXT,
				reports_to_agent_id TEXT,
				created_at TEXT NOT NULL,
				-- organization_id is always set: directly for organization-level
				-- memberships, derived from the department otherwise.
				CHECK (organization_id IS NOT NULL)
			);
			INSERT INTO agent_memberships (id, agent_id, organization_id, department_id, role, description, reports_to_agent_id, created_at)
			SELECT
				old.id,
				old.agent_id,
				(SELECT d.organization_id FROM departments d WHERE d.id = old.department_id),
				old.department_id,
				old.role,
				old.description,
				NULL,
				old.created_at
			FROM agent_memberships_v3 old;
			DROP TABLE agent_memberships_v3;
			CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_agent_dept ON agent_memberships(agent_id, department_id) WHERE department_id IS NOT NULL;
			CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_agent_org ON agent_memberships(organization_id, agent_id) WHERE department_id IS NULL;
			CREATE INDEX IF NOT EXISTS idx_membership_org ON agent_memberships(organization_id);
			CREATE INDEX IF NOT EXISTS idx_membership_reports_to ON agent_memberships(reports_to_agent_id);
			COMMIT;
		`);
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS folder_orders (
			organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
			folder_order TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
	`);
}

export const MISSION_STATES = ["active", "paused", "blocked", "completed", "stopped"] as const;
export type MissionState = (typeof MISSION_STATES)[number];

export function migrateToV2(db: DatabaseSync): void {
	db.exec(`
		PRAGMA foreign_keys = ON;

		CREATE TABLE IF NOT EXISTS organizations (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			description TEXT,
			state TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS departments (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			name TEXT NOT NULL,
			purpose TEXT,
			manager_agent_id TEXT,
			state TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL,
			UNIQUE (organization_id, name)
		);

		CREATE TABLE IF NOT EXISTS agent_memberships (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			department_id TEXT NOT NULL REFERENCES departments(id),
			role TEXT,
			created_at TEXT NOT NULL,
			UNIQUE (agent_id, department_id)
		);

		CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			name TEXT NOT NULL,
			responsible_department_id TEXT NOT NULL REFERENCES departments(id),
			workspace_ref TEXT,
			state TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL,
			UNIQUE (organization_id, name)
		);

		CREATE TABLE IF NOT EXISTS tasks (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			project_id TEXT REFERENCES projects(id),
			title TEXT NOT NULL,
			description TEXT,
			assignee_agent_id TEXT,
			reviewer_agent_id TEXT,
			workspace TEXT,
			state TEXT NOT NULL DEFAULT 'planned',
			blocked_reason TEXT,
			result_summary TEXT,
			created_by TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS task_reviews (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id),
			reviewer_agent_id TEXT NOT NULL,
			decision TEXT NOT NULL,
			note TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS audit_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			actor TEXT NOT NULL,
			action TEXT NOT NULL,
			details TEXT,
			at TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_tasks_org ON tasks(organization_id);
		CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
		CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id);
		CREATE INDEX IF NOT EXISTS idx_departments_org ON departments(organization_id);
		CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(organization_id);
	`);

	// Link M0 dispatches to M1 tasks (nullable; additive migration).
	const columns = db.prepare("PRAGMA table_info(dispatches)").all() as Array<{ name: string }>;
	const hasTaskId = columns.some((column) => column.name === "task_id");
	if (!hasTaskId) {
		db.exec("ALTER TABLE dispatches ADD COLUMN task_id TEXT REFERENCES tasks(id);");
	}
}

/** Task lifecycle states (README state rules). */
export const TASK_STATES = ["planned", "ready", "running", "review", "done", "blocked", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** Valid task transitions, enforced server-side. */
export const TASK_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
	planned: ["ready", "cancelled"],
	ready: ["running", "cancelled", "blocked"],
	running: ["review", "blocked", "cancelled"],
	review: ["done", "ready", "blocked", "cancelled"],
	done: [],
	blocked: ["ready", "cancelled"],
	cancelled: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
	return TASK_TRANSITIONS[from].includes(to);
}

/**
 * Transitions a manual tool call may perform. Reaching `running`, `review`,
 * or `done` is only allowed through the verified paths: `startTask()` (after
 * an observed native start) and `submitReview()` (independent review).
 * This prevents bypassing execution proof and independent review.
 */
export const MANUAL_TRANSITION_TARGETS: readonly TaskState[] = ["ready", "blocked", "cancelled"];

export function isManualTransitionAllowed(from: TaskState, to: TaskState): boolean {
	return MANUAL_TRANSITION_TARGETS.includes(to) && canTransition(from, to);
}

/**
 * Schema v5 (M2):
 * - tasks.depends_on_task_id: task ordering / dependency gate
 * - tasks.attempt_count & tasks.max_retries: bounded retry enforcement
 * - missions.max_tasks, missions.max_retries, missions.summary: bounded autonomous manager loop
 */
export function migrateToV5(db: DatabaseSync): void {
	if (!hasColumn(db, "tasks", "depends_on_task_id")) {
		db.exec("ALTER TABLE tasks ADD COLUMN depends_on_task_id TEXT REFERENCES tasks(id);");
	}
	if (!hasColumn(db, "tasks", "attempt_count")) {
		db.exec("ALTER TABLE tasks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;");
	}
	if (!hasColumn(db, "tasks", "max_retries")) {
		db.exec("ALTER TABLE tasks ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 2;");
	}
	if (!hasColumn(db, "missions", "max_tasks")) {
		db.exec("ALTER TABLE missions ADD COLUMN max_tasks INTEGER NOT NULL DEFAULT 10;");
	}
	if (!hasColumn(db, "missions", "max_retries")) {
		db.exec("ALTER TABLE missions ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 2;");
	}
	if (!hasColumn(db, "missions", "summary")) {
		db.exec("ALTER TABLE missions ADD COLUMN summary TEXT;");
	}
}

export const APPROVAL_STATES = ["pending", "approved", "rejected"] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/**
 * Schema v6: Paperclip governance & automation features:
 * - Approval gates (approvals table + require_approval flags on tasks/missions)
 * - Token/cost budgets per agent (agent_budgets) and per mission (budget_tokens, used_tokens)
 * - Recurring routines (routines)
 */
export function migrateToV6(db: DatabaseSync): void {
	if (!hasColumn(db, "tasks", "require_approval")) {
		db.exec("ALTER TABLE tasks ADD COLUMN require_approval INTEGER NOT NULL DEFAULT 0;");
	}
	if (!hasColumn(db, "missions", "require_approval")) {
		db.exec("ALTER TABLE missions ADD COLUMN require_approval INTEGER NOT NULL DEFAULT 0;");
	}
	if (!hasColumn(db, "missions", "budget_tokens")) {
		db.exec("ALTER TABLE missions ADD COLUMN budget_tokens INTEGER;");
	}
	if (!hasColumn(db, "missions", "used_tokens")) {
		db.exec("ALTER TABLE missions ADD COLUMN used_tokens INTEGER NOT NULL DEFAULT 0;");
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS approvals (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			action TEXT NOT NULL,
			title TEXT NOT NULL,
			details TEXT,
			requested_by TEXT NOT NULL,
			required_approver TEXT,
			state TEXT NOT NULL DEFAULT 'pending',
			decision_note TEXT,
			decided_by TEXT,
			created_at TEXT NOT NULL,
			decided_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_approvals_org ON approvals(organization_id, state);
		CREATE INDEX IF NOT EXISTS idx_approvals_entity ON approvals(entity_type, entity_id);

		CREATE TABLE IF NOT EXISTS agent_budgets (
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			agent_id TEXT NOT NULL,
			max_tokens INTEGER,
			used_tokens INTEGER NOT NULL DEFAULT 0,
			used_cost_cents INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (organization_id, agent_id)
		);

		CREATE TABLE IF NOT EXISTS routines (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL REFERENCES organizations(id),
			department_id TEXT REFERENCES departments(id),
			project_id TEXT REFERENCES projects(id),
			title TEXT NOT NULL,
			prompt TEXT NOT NULL,
			assignee_agent_id TEXT NOT NULL,
			reviewer_agent_id TEXT NOT NULL,
			interval_minutes INTEGER NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			last_run_at TEXT,
			next_run_at TEXT,
			last_task_id TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_routines_org ON routines(organization_id);
	`);
}
