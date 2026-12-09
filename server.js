// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

// src/schema-v2.ts
var SCHEMA_VERSION_6 = "6";
function hasColumn(db, table, column) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  return columns.some((entry) => entry.name === column);
}
function migrateToV3(db) {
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
function migrateToV4(db) {
  if (!hasColumn(db, "departments", "parent_department_id")) {
    db.exec("ALTER TABLE departments ADD COLUMN parent_department_id TEXT REFERENCES departments(id);");
  }
  const membershipColumns = db.prepare("PRAGMA table_info(agent_memberships)").all();
  const hasNewMembershipShape = membershipColumns.some((column) => column.name === "organization_id");
  if (!hasNewMembershipShape) {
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
var MISSION_STATES = ["active", "paused", "blocked", "completed", "stopped"];
function migrateToV2(db) {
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
  const columns = db.prepare("PRAGMA table_info(dispatches)").all();
  const hasTaskId = columns.some((column) => column.name === "task_id");
  if (!hasTaskId) {
    db.exec("ALTER TABLE dispatches ADD COLUMN task_id TEXT REFERENCES tasks(id);");
  }
}
var TASK_TRANSITIONS = {
  planned: ["ready", "cancelled"],
  ready: ["running", "cancelled", "blocked"],
  running: ["review", "blocked", "cancelled"],
  review: ["done", "ready", "blocked", "cancelled"],
  done: [],
  blocked: ["ready", "cancelled"],
  cancelled: []
};
function canTransition(from, to) {
  return TASK_TRANSITIONS[from].includes(to);
}
var MANUAL_TRANSITION_TARGETS = ["ready", "blocked", "cancelled"];
function isManualTransitionAllowed(from, to) {
  return MANUAL_TRANSITION_TARGETS.includes(to) && canTransition(from, to);
}
function migrateToV5(db) {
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
function migrateToV6(db) {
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

// src/store.ts
var SCHEMA_VERSION = SCHEMA_VERSION_6;
var OrgStore = class {
  db;
  dataDir;
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "pithagoras-org.db"));
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }
  migrate() {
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
    migrateToV2(this.db);
    migrateToV3(this.db);
    migrateToV4(this.db);
    migrateToV5(this.db);
    migrateToV6(this.db);
    this.db.prepare(
      `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(SCHEMA_VERSION);
  }
  /** Insert a dispatch intent. Returns the existing record for a duplicate idempotency key. */
  insertDispatch(record) {
    const existing = this.getDispatchByIdempotencyKey(record.idempotencyKey);
    if (existing) return { record: existing, created: false };
    this.db.prepare(
      `INSERT INTO dispatches (
					id, idempotency_key, worker_id, driver, identity_scope, task_title,
					prompt, workspace, state, session_ref, executor_user, executor_pid,
					result_text, error_text, created_at, started_at, settled_at, task_id
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      record.taskId ?? null
    );
    return { record: this.getDispatch(record.id), created: true };
  }
  getDispatch(id) {
    return this.rowToDispatch(
      this.db.prepare("SELECT * FROM dispatches WHERE id = ?").get(id)
    );
  }
  getDispatchByIdempotencyKey(key) {
    return this.rowToDispatch(
      this.db.prepare("SELECT * FROM dispatches WHERE idempotency_key = ?").get(key)
    );
  }
  listDispatches() {
    return this.db.prepare("SELECT * FROM dispatches ORDER BY created_at DESC").all().map((row) => this.rowToDispatch(row));
  }
  /** Dispatches linked to an M1 task, newest first. */
  listDispatchesByTask(taskId) {
    return this.db.prepare("SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at DESC").all(taskId).map((row) => this.rowToDispatch(row));
  }
  /** All dispatches in a non-terminal state (dispatching or running). */
  findActive() {
    return this.db.prepare("SELECT * FROM dispatches WHERE state IN ('dispatching', 'running')").all().map((row) => this.rowToDispatch(row));
  }
  updateDispatch(id, fields) {
    const columnByField = {
      state: "state",
      sessionRef: "session_ref",
      resultText: "result_text",
      errorText: "error_text",
      startedAt: "started_at",
      settledAt: "settled_at"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE dispatches SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  appendEvent(dispatchId, actor, action, details) {
    this.db.prepare(
      "INSERT INTO events (dispatch_id, actor, action, details, at) VALUES (?, ?, ?, ?, ?)"
    ).run(dispatchId, actor, action, details ?? null, (/* @__PURE__ */ new Date()).toISOString());
  }
  listEvents(dispatchId) {
    return this.db.prepare("SELECT * FROM events WHERE dispatch_id = ? ORDER BY id").all(dispatchId).map((row) => ({
      id: Number(row["id"]),
      dispatchId: String(row["dispatch_id"]),
      actor: String(row["actor"]),
      action: String(row["action"]),
      details: row["details"] == null ? null : String(row["details"]),
      at: String(row["at"])
    }));
  }
  /**
   * Restart reconciliation: any dispatch left in a non-terminal state by a
   * crash is marked `uncertain`. It is never silently replayed; inspection
   * against the native session reference is required before re-dispatch.
   * Returns the ids that were marked uncertain.
   */
  reconcileUncertain() {
    const rows = this.db.prepare(
      "SELECT id FROM dispatches WHERE state IN ('dispatching', 'running')"
    ).all();
    for (const row of rows) {
      this.updateDispatch(row.id, {
        state: "uncertain",
        errorText: "Non-terminal state found at startup; marked uncertain, no automatic replay.",
        settledAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      this.appendEvent(row.id, "system", "reconcile.uncertain", "Marked uncertain at startup.");
    }
    return rows.map((row) => row.id);
  }
  workerProvider;
  /**
   * Register an additional source of worker entries (portal mode derives
   * workers from the portal's agent homes). Entries in workers.json win over
   * provided entries with the same id.
   */
  setWorkerProvider(provider) {
    this.workerProvider = provider;
  }
  /** Load the worker registry: workers.json in the data directory plus provided entries. */
  loadWorkers() {
    const file = path.join(this.dataDir, "workers.json");
    let fromFile = [];
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(parsed)) throw new Error(`workers.json must be an array in ${file}`);
      fromFile = parsed;
    }
    const provided = (this.workerProvider?.() ?? []).filter((entry) => !fromFile.some((own) => own.id === entry.id));
    return [...fromFile, ...provided];
  }
  // --- M1 workspace persistence ------------------------------------------------
  insertOrganization(org) {
    this.db.prepare(
      "INSERT INTO organizations (id, name, description, state, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(org.id, org.name, org.description, org.state, org.createdAt);
  }
  getOrganization(id) {
    const row = this.db.prepare("SELECT * FROM organizations WHERE id = ?").get(id);
    if (!row) return void 0;
    return {
      id: String(row["id"]),
      name: String(row["name"]),
      description: row["description"] == null ? null : String(row["description"]),
      state: String(row["state"]),
      createdAt: String(row["created_at"])
    };
  }
  listOrganizations() {
    return this.db.prepare("SELECT * FROM organizations ORDER BY created_at").all().map((row) => ({
      id: String(row["id"]),
      name: String(row["name"]),
      description: row["description"] == null ? null : String(row["description"]),
      state: String(row["state"]),
      createdAt: String(row["created_at"])
    }));
  }
  rowToDepartment(row) {
    return {
      id: String(row["id"]),
      organizationId: String(row["organization_id"]),
      name: String(row["name"]),
      purpose: row["purpose"] == null ? null : String(row["purpose"]),
      managerAgentId: row["manager_agent_id"] == null ? null : String(row["manager_agent_id"]),
      parentDepartmentId: row["parent_department_id"] == null ? null : String(row["parent_department_id"]),
      state: String(row["state"]),
      createdAt: String(row["created_at"])
    };
  }
  insertDepartment(department) {
    this.db.prepare(
      "INSERT INTO departments (id, organization_id, name, purpose, manager_agent_id, parent_department_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      department.id,
      department.organizationId,
      department.name,
      department.purpose,
      department.managerAgentId,
      department.parentDepartmentId,
      department.state,
      department.createdAt
    );
  }
  getDepartment(id) {
    const row = this.db.prepare("SELECT * FROM departments WHERE id = ?").get(id);
    if (!row) return void 0;
    return this.rowToDepartment(row);
  }
  listDepartments(organizationId) {
    return this.db.prepare("SELECT * FROM departments WHERE organization_id = ? ORDER BY name").all(organizationId).map((row) => this.rowToDepartment(row));
  }
  updateDepartment(id, fields) {
    const columnByField = {
      name: "name",
      purpose: "purpose",
      managerAgentId: "manager_agent_id",
      parentDepartmentId: "parent_department_id",
      state: "state"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE departments SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  rowToMembership(row) {
    return {
      id: String(row["id"]),
      agentId: String(row["agent_id"]),
      organizationId: row["organization_id"] == null ? null : String(row["organization_id"]),
      departmentId: row["department_id"] == null ? null : String(row["department_id"]),
      role: row["role"] == null ? null : String(row["role"]),
      description: row["description"] == null ? null : String(row["description"]),
      reportsToAgentId: row["reports_to_agent_id"] == null ? null : String(row["reports_to_agent_id"]),
      createdAt: String(row["created_at"])
    };
  }
  insertMembership(membership) {
    this.db.prepare(
      "INSERT INTO agent_memberships (id, agent_id, organization_id, department_id, role, description, reports_to_agent_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      membership.id,
      membership.agentId,
      membership.organizationId,
      membership.departmentId,
      membership.role,
      membership.description,
      membership.reportsToAgentId,
      membership.createdAt
    );
  }
  getMembership(id) {
    const row = this.db.prepare("SELECT * FROM agent_memberships WHERE id = ?").get(id);
    if (!row) return void 0;
    return this.rowToMembership(row);
  }
  listMemberships(departmentId, organizationId) {
    const clauses = [];
    const values = [];
    if (departmentId) {
      clauses.push("department_id = ?");
      values.push(departmentId);
    }
    if (organizationId) {
      clauses.push("organization_id = ?");
      values.push(organizationId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM agent_memberships ${where} ORDER BY created_at`).all(...values);
    return rows.map((row) => this.rowToMembership(row));
  }
  updateMembership(id, fields) {
    const columnByField = {
      role: "role",
      description: "description",
      reportsToAgentId: "reports_to_agent_id",
      departmentId: "department_id",
      organizationId: "organization_id"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE agent_memberships SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  deleteMembership(id) {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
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
  getFolderOrder(organizationId) {
    const row = this.db.prepare("SELECT folder_order FROM folder_orders WHERE organization_id = ?").get(organizationId);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.folder_order);
      return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : null;
    } catch {
      return null;
    }
  }
  setFolderOrder(organizationId, folderOrder) {
    this.db.prepare(
      `INSERT INTO folder_orders (organization_id, folder_order, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT(organization_id) DO UPDATE SET folder_order = excluded.folder_order, updated_at = excluded.updated_at`
    ).run(organizationId, JSON.stringify(folderOrder), (/* @__PURE__ */ new Date()).toISOString());
  }
  deleteDepartment(id) {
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
  insertProject(project) {
    this.db.prepare(
      "INSERT INTO projects (id, organization_id, name, description, responsible_department_id, workspace_ref, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      project.id,
      project.organizationId,
      project.name,
      project.description,
      project.responsibleDepartmentId,
      project.workspaceRef,
      project.state,
      project.createdAt
    );
  }
  getProject(id) {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    if (!row) return void 0;
    return {
      id: String(row["id"]),
      organizationId: String(row["organization_id"]),
      name: String(row["name"]),
      description: row["description"] == null ? null : String(row["description"]),
      responsibleDepartmentId: String(row["responsible_department_id"]),
      workspaceRef: row["workspace_ref"] == null ? null : String(row["workspace_ref"]),
      state: String(row["state"]),
      createdAt: String(row["created_at"])
    };
  }
  listProjects(organizationId) {
    const rows = organizationId ? this.db.prepare("SELECT * FROM projects WHERE organization_id = ? ORDER BY name").all(organizationId) : this.db.prepare("SELECT * FROM projects ORDER BY name").all();
    return rows.map((row) => ({
      id: String(row["id"]),
      organizationId: String(row["organization_id"]),
      name: String(row["name"]),
      description: row["description"] == null ? null : String(row["description"]),
      responsibleDepartmentId: String(row["responsible_department_id"]),
      workspaceRef: row["workspace_ref"] == null ? null : String(row["workspace_ref"]),
      state: String(row["state"]),
      createdAt: String(row["created_at"])
    }));
  }
  updateProject(id, fields) {
    const columnByField = {
      name: "name",
      description: "description",
      responsibleDepartmentId: "responsible_department_id",
      workspaceRef: "workspace_ref",
      state: "state"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  insertProjectMembership(membership) {
    this.db.prepare(
      "INSERT INTO project_memberships (id, project_id, agent_id, role, description, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(membership.id, membership.projectId, membership.agentId, membership.role, membership.description, membership.createdAt);
  }
  getProjectMembership(id) {
    const row = this.db.prepare("SELECT * FROM project_memberships WHERE id = ?").get(id);
    if (!row) return void 0;
    return {
      id: String(row["id"]),
      projectId: String(row["project_id"]),
      agentId: String(row["agent_id"]),
      role: row["role"] == null ? null : String(row["role"]),
      description: row["description"] == null ? null : String(row["description"]),
      createdAt: String(row["created_at"])
    };
  }
  listProjectMemberships(projectId) {
    const rows = projectId ? this.db.prepare("SELECT * FROM project_memberships WHERE project_id = ? ORDER BY created_at").all(projectId) : this.db.prepare("SELECT * FROM project_memberships ORDER BY created_at").all();
    return rows.map((row) => ({
      id: String(row["id"]),
      projectId: String(row["project_id"]),
      agentId: String(row["agent_id"]),
      role: row["role"] == null ? null : String(row["role"]),
      description: row["description"] == null ? null : String(row["description"]),
      createdAt: String(row["created_at"])
    }));
  }
  updateProjectMembership(id, fields) {
    const columnByField = { role: "role", description: "description" };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE project_memberships SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  deleteProjectMembership(id) {
    this.db.prepare("DELETE FROM project_memberships WHERE id = ?").run(id);
  }
  deleteProject(id) {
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
  insertMission(mission) {
    this.db.prepare(
      `INSERT INTO missions (id, organization_id, department_id, project_id, title, goal,
					acceptance_criteria, manager_agent_id, state, max_tasks, max_retries, summary, require_approval, budget_tokens, used_tokens, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      mission.updatedAt
    );
  }
  getMission(id) {
    const row = this.db.prepare("SELECT * FROM missions WHERE id = ?").get(id);
    return row ? this.rowToMission(row) : void 0;
  }
  listMissions(filters) {
    const clauses = [];
    const values = [];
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
    return this.db.prepare(`SELECT * FROM missions ${where} ORDER BY created_at DESC`).all(...values).map(
      (row) => this.rowToMission(row)
    );
  }
  updateMission(id, fields) {
    const columnByField = {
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
      updatedAt: "updated_at"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        const raw = fields[field];
        values.push(typeof raw === "boolean" ? raw ? 1 : 0 : raw ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE missions SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  deleteMission(id) {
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
  rowToMission(row) {
    return {
      id: String(row["id"]),
      organizationId: String(row["organization_id"]),
      departmentId: row["department_id"] == null ? null : String(row["department_id"]),
      projectId: row["project_id"] == null ? null : String(row["project_id"]),
      title: String(row["title"]),
      goal: String(row["goal"]),
      acceptanceCriteria: row["acceptance_criteria"] == null ? null : String(row["acceptance_criteria"]),
      managerAgentId: row["manager_agent_id"] == null ? null : String(row["manager_agent_id"]),
      state: String(row["state"]),
      maxTasks: row["max_tasks"] == null ? 10 : Number(row["max_tasks"]),
      maxRetries: row["max_retries"] == null ? 2 : Number(row["max_retries"]),
      summary: row["summary"] == null ? null : String(row["summary"]),
      requireApproval: Boolean(row["require_approval"]),
      budgetTokens: row["budget_tokens"] == null ? null : Number(row["budget_tokens"]),
      usedTokens: row["used_tokens"] == null ? 0 : Number(row["used_tokens"]),
      createdBy: String(row["created_by"]),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"])
    };
  }
  insertTask(task) {
    this.db.prepare(
      `INSERT INTO tasks (id, organization_id, project_id, mission_id, title, description, assignee_agent_id,
					reviewer_agent_id, workspace, state, blocked_reason, result_summary, depends_on_task_id, attempt_count, max_retries, require_approval, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      task.updatedAt
    );
  }
  getTask(id) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row ? this.rowToTask(row) : void 0;
  }
  listTasks(filters) {
    const clauses = [];
    const values = [];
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
    return this.db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC`).all(...values).map(
      (row) => this.rowToTask(row)
    );
  }
  updateOrganization(id, fields) {
    const columnByField = { name: "name", description: "description", state: "state" };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field]);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  updateTask(id, fields) {
    const columnByField = {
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
      requireApproval: "require_approval"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        const raw = fields[field];
        values.push(typeof raw === "boolean" ? raw ? 1 : 0 : raw ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  deleteTask(id) {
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
  rowToTask(row) {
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
      state: String(row["state"]),
      blockedReason: row["blocked_reason"] == null ? null : String(row["blocked_reason"]),
      resultSummary: row["result_summary"] == null ? null : String(row["result_summary"]),
      dependsOnTaskId: row["depends_on_task_id"] == null ? null : String(row["depends_on_task_id"]),
      attemptCount: row["attempt_count"] == null ? 0 : Number(row["attempt_count"]),
      maxRetries: row["max_retries"] == null ? 2 : Number(row["max_retries"]),
      requireApproval: Boolean(row["require_approval"]),
      createdBy: String(row["created_by"]),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"])
    };
  }
  insertTaskReview(review) {
    this.db.prepare("INSERT INTO task_reviews (id, task_id, reviewer_agent_id, decision, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(review.id, review.taskId, review.reviewerAgentId, review.decision, review.note, review.createdAt);
  }
  listTaskReviews(taskId) {
    return this.db.prepare("SELECT * FROM task_reviews WHERE task_id = ? ORDER BY created_at").all(taskId).map((row) => ({
      id: String(row["id"]),
      taskId: String(row["task_id"]),
      reviewerAgentId: String(row["reviewer_agent_id"]),
      decision: String(row["decision"]),
      note: row["note"] == null ? null : String(row["note"]),
      createdAt: String(row["created_at"])
    }));
  }
  insertAuditEvent(entityType, entityId, actor, action, details) {
    this.db.prepare("INSERT INTO audit_events (entity_type, entity_id, actor, action, details, at) VALUES (?, ?, ?, ?, ?, ?)").run(entityType, entityId, actor, action, details, (/* @__PURE__ */ new Date()).toISOString());
  }
  listAuditEvents(entityType, entityId, limit = 100) {
    const clauses = [];
    const values = [];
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
    return this.db.prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`).all(...values).map((row) => ({
      id: Number(row["id"]),
      entityType: String(row["entity_type"]),
      entityId: String(row["entity_id"]),
      actor: String(row["actor"]),
      action: String(row["action"]),
      details: row["details"] == null ? null : String(row["details"]),
      at: String(row["at"])
    }));
  }
  getSchemaVersion() {
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    return row?.value ?? SCHEMA_VERSION;
  }
  resolveUncertainDispatch(dispatchId, resolution, note, actor = "operator") {
    const existing = this.getDispatch(dispatchId);
    if (!existing) throw new Error(`Unknown dispatch '${dispatchId}'.`);
    if (existing.state !== "uncertain") {
      throw new Error(`Dispatch '${dispatchId}' is '${existing.state}', not 'uncertain'.`);
    }
    const settledAt = (/* @__PURE__ */ new Date()).toISOString();
    const errorText = note?.trim() || existing.errorText || `Manually resolved as ${resolution}.`;
    this.db.prepare("UPDATE dispatches SET state = ?, error_text = ?, settled_at = ? WHERE id = ?").run(resolution, errorText, settledAt, dispatchId);
    this.appendEvent(dispatchId, actor, `dispatch.resolved.${resolution}`, errorText);
    return this.getDispatch(dispatchId);
  }
  exportSnapshot() {
    const organizations = this.listOrganizations();
    const departments = organizations.flatMap((org) => this.listDepartments(org.id));
    const memberships = this.listMemberships();
    const projects = this.listProjects();
    const projectMemberships = this.listProjectMemberships();
    const missions = this.listMissions();
    const tasks = this.listTasks();
    const taskReviews = this.db.prepare("SELECT * FROM task_reviews ORDER BY created_at").all().map(
      (row) => ({
        id: String(row["id"]),
        taskId: String(row["task_id"]),
        reviewerAgentId: String(row["reviewer_agent_id"]),
        decision: String(row["decision"]),
        note: row["note"] == null ? null : String(row["note"]),
        createdAt: String(row["created_at"])
      })
    );
    const folderOrders = this.db.prepare("SELECT * FROM folder_orders").all().map((row) => ({
      organizationId: String(row["organization_id"]),
      folderOrder: (() => {
        try {
          const parsed = JSON.parse(String(row["folder_order"]));
          return Array.isArray(parsed) ? parsed.filter((e) => typeof e === "string") : [];
        } catch {
          return [];
        }
      })(),
      updatedAt: String(row["updated_at"])
    }));
    return {
      version: Number(SCHEMA_VERSION),
      exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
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
      routines: this.listRoutines()
    };
  }
  restoreSnapshot(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Snapshot must be a JSON object.");
    }
    const snap = input;
    const version = Number(snap["version"]);
    if (!Number.isInteger(version) || version < 1 || version > Number(SCHEMA_VERSION)) {
      throw new Error(`Unsupported snapshot version '${String(snap["version"])}'.`);
    }
    const activeDispatches = this.listDispatches().filter((d) => d.state === "dispatching" || d.state === "running");
    if (activeDispatches.length > 0) {
      throw new Error("Cannot restore snapshot while dispatches are running.");
    }
    const asArray = (val, label) => {
      if (val === void 0) return [];
      if (!Array.isArray(val)) throw new Error(`Snapshot field '${label}' must be an array.`);
      return val;
    };
    const organizations = asArray(snap["organizations"], "organizations");
    const departments = asArray(snap["departments"], "departments");
    const memberships = asArray(snap["memberships"], "memberships");
    const projects = asArray(snap["projects"], "projects");
    const projectMemberships = asArray(snap["projectMemberships"], "projectMemberships");
    const missions = asArray(snap["missions"], "missions");
    const tasks = asArray(snap["tasks"], "tasks");
    const taskReviews = asArray(snap["taskReviews"], "taskReviews");
    const folderOrders = asArray(
      snap["folderOrders"],
      "folderOrders"
    );
    const approvals = asArray(snap["approvals"], "approvals");
    const agentBudgets = asArray(snap["agentBudgets"], "agentBudgets");
    const routines = asArray(snap["routines"], "routines");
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
      const remainingDepts = [...departments];
      const insertedDeptIds = /* @__PURE__ */ new Set();
      while (remainingDepts.length > 0) {
        const idx = remainingDepts.findIndex((d) => !d.parentDepartmentId || insertedDeptIds.has(d.parentDepartmentId));
        const next = idx >= 0 ? remainingDepts.splice(idx, 1)[0] : remainingDepts.shift();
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
          usedTokens: mi.usedTokens ?? 0
        });
      }
      for (const t of tasks) {
        this.insertTask({
          ...t,
          dependsOnTaskId: null,
          attemptCount: t.attemptCount ?? 0,
          maxRetries: t.maxRetries ?? 2,
          requireApproval: t.requireApproval ?? false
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
        taskReviews: taskReviews.length
      }
    };
  }
  // --- approvals ------------------------------------------------------------------
  insertApproval(approval) {
    this.db.prepare(
      `INSERT INTO approvals (id, organization_id, entity_type, entity_id, action, title, details,
					requested_by, required_approver, state, decision_note, decided_by, created_at, decided_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      approval.decidedAt
    );
  }
  getApproval(id) {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    return row ? this.rowToApproval(row) : void 0;
  }
  listApprovals(filters) {
    const clauses = [];
    const values = [];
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
    return this.db.prepare(`SELECT * FROM approvals ${where} ORDER BY created_at DESC`).all(...values).map(
      (row) => this.rowToApproval(row)
    );
  }
  updateApproval(id, fields) {
    const columnByField = {
      state: "state",
      decisionNote: "decision_note",
      decidedBy: "decided_by",
      decidedAt: "decided_at"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        values.push(fields[field] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE approvals SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  rowToApproval(row) {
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
      state: String(row["state"]),
      decisionNote: row["decision_note"] == null ? null : String(row["decision_note"]),
      decidedBy: row["decided_by"] == null ? null : String(row["decided_by"]),
      createdAt: String(row["created_at"]),
      decidedAt: row["decided_at"] == null ? null : String(row["decided_at"])
    };
  }
  // --- agent & mission budgets ---------------------------------------------------
  getAgentBudget(organizationId, agentId) {
    const row = this.db.prepare("SELECT * FROM agent_budgets WHERE organization_id = ? AND agent_id = ?").get(organizationId, agentId);
    return row ? this.rowToAgentBudget(row) : void 0;
  }
  listAgentBudgets(organizationId) {
    const rows = organizationId ? this.db.prepare("SELECT * FROM agent_budgets WHERE organization_id = ? ORDER BY agent_id").all(organizationId) : this.db.prepare("SELECT * FROM agent_budgets ORDER BY organization_id, agent_id").all();
    return rows.map((r) => this.rowToAgentBudget(r));
  }
  upsertAgentBudget(organizationId, agentId, maxTokens) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO agent_budgets (organization_id, agent_id, max_tokens, used_tokens, used_cost_cents, updated_at)
				 VALUES (?, ?, ?, 0, 0, ?)
				 ON CONFLICT(organization_id, agent_id) DO UPDATE SET max_tokens = excluded.max_tokens, updated_at = excluded.updated_at`
    ).run(organizationId, agentId, maxTokens, now);
    return this.getAgentBudget(organizationId, agentId);
  }
  addAgentUsage(organizationId, agentId, tokens, costCents = 0) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    this.db.prepare(
      `INSERT INTO agent_budgets (organization_id, agent_id, max_tokens, used_tokens, used_cost_cents, updated_at)
				 VALUES (?, ?, NULL, ?, ?, ?)
				 ON CONFLICT(organization_id, agent_id) DO UPDATE SET
				   used_tokens = used_tokens + excluded.used_tokens,
				   used_cost_cents = used_cost_cents + excluded.used_cost_cents,
				   updated_at = excluded.updated_at`
    ).run(organizationId, agentId, Math.max(0, Math.round(tokens)), Math.max(0, Math.round(costCents)), now);
  }
  addMissionUsage(missionId, tokens) {
    this.db.prepare("UPDATE missions SET used_tokens = used_tokens + ?, updated_at = ? WHERE id = ?").run(Math.max(0, Math.round(tokens)), (/* @__PURE__ */ new Date()).toISOString(), missionId);
  }
  rowToAgentBudget(row) {
    return {
      organizationId: String(row["organization_id"]),
      agentId: String(row["agent_id"]),
      maxTokens: row["max_tokens"] == null ? null : Number(row["max_tokens"]),
      usedTokens: Number(row["used_tokens"] ?? 0),
      usedCostCents: Number(row["used_cost_cents"] ?? 0),
      updatedAt: String(row["updated_at"])
    };
  }
  // --- recurring routines --------------------------------------------------------
  insertRoutine(routine) {
    this.db.prepare(
      `INSERT INTO routines (id, organization_id, department_id, project_id, title, prompt, assignee_agent_id,
					reviewer_agent_id, interval_minutes, enabled, last_run_at, next_run_at, last_task_id, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      routine.updatedAt
    );
  }
  getRoutine(id) {
    const row = this.db.prepare("SELECT * FROM routines WHERE id = ?").get(id);
    return row ? this.rowToRoutine(row) : void 0;
  }
  listRoutines(organizationId) {
    const rows = organizationId ? this.db.prepare("SELECT * FROM routines WHERE organization_id = ? ORDER BY created_at DESC").all(organizationId) : this.db.prepare("SELECT * FROM routines ORDER BY created_at DESC").all();
    return rows.map((r) => this.rowToRoutine(r));
  }
  updateRoutine(id, fields) {
    const columnByField = {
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
      updatedAt: "updated_at"
    };
    const sets = [];
    const values = [];
    for (const [field, column] of Object.entries(columnByField)) {
      if (field in fields) {
        sets.push(`${column} = ?`);
        const raw = fields[field];
        values.push(typeof raw === "boolean" ? raw ? 1 : 0 : raw ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE routines SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }
  deleteRoutine(id) {
    this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
  }
  rowToRoutine(row) {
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
      updatedAt: String(row["updated_at"])
    };
  }
  close() {
    this.db.close();
  }
  rowToDispatch(row) {
    if (!row) return void 0;
    const r = row;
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
      state: String(r["state"]),
      sessionRef: r["session_ref"] == null ? null : String(r["session_ref"]),
      executorUser: r["executor_user"] == null ? null : String(r["executor_user"]),
      executorPid: r["executor_pid"] == null ? null : Number(r["executor_pid"]),
      resultText: r["result_text"] == null ? null : String(r["result_text"]),
      errorText: r["error_text"] == null ? null : String(r["error_text"]),
      createdAt: String(r["created_at"]),
      startedAt: r["started_at"] == null ? null : String(r["started_at"]),
      settledAt: r["settled_at"] == null ? null : String(r["settled_at"])
    };
  }
};

// src/service.ts
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path2 from "node:path";

// src/types.ts
var TERMINAL_STATES = [
  "completed",
  "failed",
  "stopped",
  "uncertain"
];

// src/service.ts
function canonicalWorkspace(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return path2.resolve(candidate);
  }
}
function isInsideOrEqual(inner, outer) {
  const prefix = outer.endsWith(path2.sep) ? outer : outer + path2.sep;
  return inner === outer || inner.startsWith(prefix);
}
var DispatchService = class {
  store;
  drivers;
  actor;
  /** In-flight dispatch controllers, keyed by dispatch id. */
  controllers = /* @__PURE__ */ new Map();
  constructor(options) {
    this.store = options.store;
    this.drivers = new Map(options.drivers.map((driver) => [driver.name, driver]));
    this.actor = options.actor;
  }
  /** Mark non-terminal dispatches from a previous run as uncertain. Call once at startup. */
  reconcileOnStartup() {
    return this.store.reconcileUncertain();
  }
  async dispatch(request) {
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
          `Requested workspace '${request.workspace}' is outside the worker boundary '${worker.workspace}'.`
        );
      }
      workspace = requested;
    }
    const active = this.store.findActive();
    const busyWorker = active.find((record) => record.workerId === request.workerId);
    if (busyWorker) {
      throw new Error(
        `Worker '${request.workerId}' already has an active dispatch (${busyWorker.id}, state ${busyWorker.state}). Stop or resolve it first.`
      );
    }
    const busyWorkspace = active.find((record) => record.workspace === workspace);
    if (busyWorkspace) {
      throw new Error(
        `Workspace '${workspace}' already has an active dispatch (${busyWorkspace.id}, state ${busyWorkspace.state}); only one writer per workspace.`
      );
    }
    const id = randomUUID();
    const createdAt = (/* @__PURE__ */ new Date()).toISOString();
    let inserted;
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
        taskId: request.taskId ?? null
      });
    } catch (error) {
      throw new Error(
        `Dispatch rejected (worker or workspace already active): ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const { record: intent, created } = inserted;
    if (!created) {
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
    const result = await driver.dispatch({
      dispatchId: intent.id,
      prompt: request.prompt,
      workspace,
      workerId: request.workerId,
      config: worker.config,
      signal: controller.signal,
      onStarted: (info) => {
        this.store.updateDispatch(intent.id, {
          state: "running",
          sessionRef: info.sessionRef ?? null,
          startedAt: (/* @__PURE__ */ new Date()).toISOString()
        });
        this.store.appendEvent(
          intent.id,
          this.actor,
          "dispatch.running",
          info.sessionRef ?? "native start observed without session reference"
        );
        request.onStarted?.(info);
      }
    }).catch((error) => ({
      outcome: "failed",
      errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      identityScope: driver.identityScope
    }));
    this.controllers.delete(intent.id);
    const current = this.store.getDispatch(intent.id);
    if (current && TERMINAL_STATES.includes(current.state)) {
      this.store.appendEvent(
        intent.id,
        this.actor,
        "dispatch.late-result",
        `Driver reported ${result.outcome} after terminal state ${current.state}: ${result.errorText ?? result.resultText?.slice(0, 300) ?? ""}`
      );
      return { record: current, created: true };
    }
    const settledAt = (/* @__PURE__ */ new Date()).toISOString();
    this.store.updateDispatch(intent.id, {
      state: result.outcome,
      sessionRef: result.sessionRef ?? current?.sessionRef ?? null,
      resultText: result.resultText ?? null,
      errorText: result.errorText ?? null,
      settledAt
    });
    this.store.appendEvent(
      intent.id,
      this.actor,
      `dispatch.${result.outcome}`,
      result.errorText ?? result.resultText?.slice(0, 500) ?? null
    );
    return { record: this.store.getDispatch(intent.id), created: true };
  }
  /**
   * Request a stop of a running dispatch. Returns false when there is
   * nothing active to stop. The dispatch settles as "stopped" only once the
   * driver confirms; use waitUntilSettled() to observe the final state.
   */
  async stop(dispatchId) {
    const record = this.store.getDispatch(dispatchId);
    if (!record) throw new Error(`Unknown dispatch '${dispatchId}'.`);
    if (TERMINAL_STATES.includes(record.state)) return false;
    const controller = this.controllers.get(dispatchId);
    if (!controller) {
      this.store.updateDispatch(dispatchId, {
        state: "uncertain",
        errorText: "Stop requested but no in-process execution is tracked; needs inspection.",
        settledAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      this.store.appendEvent(dispatchId, this.actor, "dispatch.stop.untracked");
      return true;
    }
    this.store.appendEvent(dispatchId, this.actor, "dispatch.stop.requested");
    controller.abort();
    return true;
  }
  /** Poll until the dispatch reaches a terminal state or the timeout elapses. */
  async waitUntilSettled(dispatchId, timeoutMs = 1e4) {
    const deadline = Date.now() + timeoutMs;
    for (; ; ) {
      const record = this.store.getDispatch(dispatchId);
      if (!record || TERMINAL_STATES.includes(record.state)) return record;
      if (Date.now() >= deadline) return record;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** Trusted actor label recorded on dispatches (from runtime context). */
  actorLabel() {
    return this.actor;
  }
  /** Default canonical workspace registered for a worker, if any. */
  defaultWorkspaceForWorker(workerId) {
    const worker = this.store.loadWorkers().find((entry) => entry.id === workerId);
    return worker?.workspace ? canonicalWorkspace(worker.workspace) : void 0;
  }
  getDispatch(id) {
    return this.store.getDispatch(id);
  }
  listDispatches() {
    return this.store.listDispatches();
  }
};
function safeUser() {
  try {
    return process.env["USER"] ?? process.env["LOGNAME"] ?? "unknown";
  } catch {
    return "unknown";
  }
}

// src/workspace.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { existsSync as existsSync2, realpathSync as realpathSync2, statSync } from "node:fs";
import path3 from "node:path";
var WorkspaceService = class {
  store;
  actor;
  dispatchService;
  constructor(options) {
    this.store = options.store;
    this.actor = options.actor;
    this.dispatchService = options.dispatchService;
  }
  // --- organizations ----------------------------------------------------------
  createOrganization(name, description) {
    const trimmed = name.trim();
    if (trimmed === "") throw new Error("Organization name must not be empty.");
    const org = {
      id: randomUUID2(),
      name: trimmed,
      description: description?.trim() || null,
      state: "active",
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertOrganization(org);
    this.recordAudit("organization", org.id, "organization.created", `name=${org.name}`);
    return org;
  }
  listOrganizations() {
    return this.store.listOrganizations();
  }
  /** Update organization name/description/state; returns the updated record. */
  updateOrganization(id, fields) {
    const org = this.store.getOrganization(id);
    if (!org) throw new Error(`Unknown organization '${id}'.`);
    if (fields.state !== void 0 && fields.state !== "active" && fields.state !== "archived") {
      throw new Error(`Invalid organization state '${fields.state}'. Allowed: active, archived.`);
    }
    if (fields.name !== void 0) {
      const trimmed = fields.name.trim();
      if (trimmed === "") throw new Error("Organization name must not be empty.");
      fields = { ...fields, name: trimmed };
    }
    this.store.updateOrganization(id, fields);
    this.recordAudit("organization", id, "organization.updated", JSON.stringify(fields));
    return this.store.getOrganization(id);
  }
  getOrganization(id) {
    return this.store.getOrganization(id);
  }
  // --- departments -------------------------------------------------------------
  createDepartment(organizationId, name, purpose, managerAgentId, parentDepartmentId) {
    const org = this.store.getOrganization(organizationId);
    if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
    if (org.state === "archived") {
      throw new Error(`Organization '${org.name}' is archived; no new departments may be created.`);
    }
    const trimmed = name.trim();
    if (trimmed === "") throw new Error("Department name must not be empty.");
    let parent = null;
    if (parentDepartmentId) {
      parent = this.validateDepartmentParent(organizationId, parentDepartmentId, null);
    }
    const department = {
      id: randomUUID2(),
      organizationId,
      name: trimmed,
      purpose: purpose?.trim() || null,
      managerAgentId: managerAgentId?.trim() || null,
      parentDepartmentId: parent?.id ?? null,
      state: "active",
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertDepartment(department);
    this.recordAudit(
      "department",
      department.id,
      "department.created",
      `org=${organizationId} name=${department.name} parent=${parent?.id ?? "-"}`
    );
    return department;
  }
  updateDepartment(id, fields) {
    const department = this.store.getDepartment(id);
    if (!department) throw new Error(`Unknown department '${id}'.`);
    if (fields.state !== void 0 && fields.state !== "active" && fields.state !== "archived") {
      throw new Error(`Invalid department state '${fields.state}'. Allowed: active, archived.`);
    }
    const update = {};
    if (fields.name !== void 0) {
      const trimmed = fields.name.trim();
      if (trimmed === "") throw new Error("Department name must not be empty.");
      update.name = trimmed;
    }
    if (fields.purpose !== void 0) update.purpose = fields.purpose?.trim() || null;
    if (fields.managerAgentId !== void 0) update.managerAgentId = fields.managerAgentId?.trim() || null;
    if (fields.parentDepartmentId !== void 0) {
      if (fields.parentDepartmentId === null || fields.parentDepartmentId === "") {
        update.parentDepartmentId = null;
      } else {
        this.validateDepartmentParent(department.organizationId, fields.parentDepartmentId, id);
        update.parentDepartmentId = fields.parentDepartmentId;
      }
    }
    if (fields.state !== void 0) update.state = fields.state;
    this.store.updateDepartment(id, update);
    this.recordAudit("department", id, "department.updated", JSON.stringify(update));
    return this.store.getDepartment(id);
  }
  /**
   * Validate a prospective parent department: it must exist, belong to the
   * same organization, and must not be `departmentId` itself or one of its
   * descendants (cycle protection for nested departments).
   */
  validateDepartmentParent(organizationId, parentDepartmentId, departmentId) {
    const parent = this.store.getDepartment(parentDepartmentId);
    if (!parent) throw new Error(`Unknown parent department '${parentDepartmentId}'.`);
    if (parent.organizationId !== organizationId) {
      throw new Error(
        `Parent department '${parentDepartmentId}' belongs to organization '${parent.organizationId}', not '${organizationId}'.`
      );
    }
    if (departmentId && parentDepartmentId === departmentId) {
      throw new Error("A department cannot be its own parent.");
    }
    if (departmentId) {
      const descendants = this.collectDescendantDepartmentIds(departmentId);
      if (descendants.has(parentDepartmentId)) {
        throw new Error("Parent department would create a cycle in the department tree.");
      }
    }
    return parent;
  }
  /** All descendant department ids of `departmentId` (excluding itself). */
  collectDescendantDepartmentIds(departmentId) {
    const result = /* @__PURE__ */ new Set();
    const queue = [departmentId];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const department of this.store.listDepartments(this.store.getDepartment(current).organizationId)) {
        if (department.parentDepartmentId === current && !result.has(department.id)) {
          result.add(department.id);
          queue.push(department.id);
        }
      }
    }
    return result;
  }
  getDepartment(id) {
    return this.store.getDepartment(id);
  }
  deleteDepartment(id) {
    const department = this.store.getDepartment(id);
    if (!department) throw new Error(`Unknown department '${id}'.`);
    const linkedProjects = this.store.listProjects(department.organizationId).filter((project) => project.responsibleDepartmentId === id);
    if (linkedProjects.length > 0) {
      throw new Error(
        `Department '${department.name}' still owns ${linkedProjects.length} project(s). Reassign or delete those projects first.`
      );
    }
    const children = this.store.listDepartments(department.organizationId).filter((dept) => dept.parentDepartmentId === id);
    if (children.length > 0) {
      throw new Error(
        `Department '${department.name}' still has ${children.length} sub-department(s). Reassign them to another parent or delete them first.`
      );
    }
    this.store.deleteDepartment(id);
    this.recordAudit("department", id, "department.deleted", `name=${department.name}`);
  }
  listDepartments(organizationId) {
    return this.store.listDepartments(organizationId);
  }
  // --- memberships ---------------------------------------------------------------
  /**
   * Assign an agent to an organization. With `departmentId` the membership is
   * a department membership (organization derived from the department);
   * without it the agent becomes an organization-level member (staff / exec /
   * org pool) and can be assigned to a department at any later time via
   * `updateMembership`. One membership per agent per organization; reporting
   * lines are validated (no self-reporting, no cycles, target in the same
   * organization).
   */
  addMembership(agentId, departmentId, role, description, options) {
    const trimmedAgent = agentId.trim();
    if (trimmedAgent === "") throw new Error("Agent id must not be empty.");
    let organizationId;
    let resolvedDepartmentId = null;
    if (departmentId) {
      const department = this.store.getDepartment(departmentId);
      if (!department) throw new Error(`Unknown department '${departmentId}'.`);
      organizationId = department.organizationId;
      resolvedDepartmentId = department.id;
    } else if (options?.organizationId) {
      const org = this.store.getOrganization(options.organizationId);
      if (!org) throw new Error(`Unknown organization '${options.organizationId}'.`);
      organizationId = org.id;
    } else {
      throw new Error("Either a department or an organizationId is required for a membership.");
    }
    const existing = this.store.listMemberships(void 0, organizationId).find((m) => m.agentId === trimmedAgent);
    if (existing) {
      throw new Error(
        `Agent '${trimmedAgent}' is already a member of organization '${organizationId}'. Update the existing membership instead.`
      );
    }
    const reportsToAgentId = options?.reportsToAgentId?.trim() || null;
    if (reportsToAgentId) {
      this.validateReportsTo(trimmedAgent, organizationId, reportsToAgentId);
    }
    const membership = {
      id: randomUUID2(),
      agentId: trimmedAgent,
      organizationId,
      departmentId: resolvedDepartmentId,
      role: role?.trim() || null,
      description: description?.trim() || null,
      reportsToAgentId,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertMembership(membership);
    this.recordAudit(
      "membership",
      membership.id,
      "membership.added",
      `agent=${trimmedAgent} organization=${organizationId} department=${resolvedDepartmentId ?? "- (organization-level)"} reportsTo=${reportsToAgentId ?? "-"}`
    );
    return membership;
  }
  updateMembership(id, fields) {
    const existing = this.store.getMembership(id);
    if (!existing) throw new Error(`Unknown membership '${id}'.`);
    const organizationId = existing.organizationId;
    if (!organizationId) throw new Error(`Membership '${id}' has no organization.`);
    const update = {};
    if (fields.role !== void 0) update.role = fields.role?.trim() || null;
    if (fields.description !== void 0) update.description = fields.description?.trim() || null;
    if (fields.reportsToAgentId !== void 0) {
      const reportsTo = fields.reportsToAgentId?.trim() || null;
      if (reportsTo) this.validateReportsTo(existing.agentId, organizationId, reportsTo);
      update.reportsToAgentId = reportsTo;
    }
    if (fields.departmentId !== void 0) {
      if (fields.departmentId === null || fields.departmentId === "") {
        update.departmentId = null;
      } else {
        const department = this.store.getDepartment(fields.departmentId);
        if (!department) throw new Error(`Unknown department '${fields.departmentId}'.`);
        if (department.organizationId !== organizationId) {
          throw new Error(
            `Department '${department.id}' belongs to organization '${department.organizationId}', not '${organizationId}'.`
          );
        }
        const clash = this.store.listMemberships(department.id, organizationId).find((m) => m.agentId === existing.agentId && m.id !== id);
        if (clash) {
          throw new Error(`Agent '${existing.agentId}' is already a member of department '${department.id}'.`);
        }
        update.departmentId = department.id;
      }
    }
    this.store.updateMembership(id, update);
    this.recordAudit("membership", id, "membership.updated", JSON.stringify(update));
    return this.store.getMembership(id);
  }
  /**
   * Validate a reporting line: no self-reporting, the target must be a member
   * of the same organization, and the new edge must not close a reporting
   * cycle (the target must not report, directly or indirectly, back to the
   * agent).
   */
  validateReportsTo(agentId, organizationId, reportsToAgentId) {
    if (reportsToAgentId === agentId) {
      throw new Error("An agent cannot report to itself.");
    }
    const orgMemberships = this.store.listMemberships(void 0, organizationId);
    const target = orgMemberships.find((m) => m.agentId === reportsToAgentId);
    if (!target) {
      throw new Error(
        `Reports-to agent '${reportsToAgentId}' is not a member of organization '${organizationId}'.`
      );
    }
    const byAgent = new Map(orgMemberships.map((m) => [m.agentId, m]));
    const seen = /* @__PURE__ */ new Set();
    let current = reportsToAgentId;
    while (current) {
      if (current === agentId) {
        throw new Error("Reporting line would create a cycle (the target reports back to this agent).");
      }
      if (seen.has(current)) break;
      seen.add(current);
      current = byAgent.get(current)?.reportsToAgentId ?? null;
    }
  }
  removeMembership(id) {
    const existing = this.store.getMembership(id);
    if (!existing) throw new Error(`Unknown membership '${id}'.`);
    this.store.deleteMembership(id);
    this.recordAudit("membership", id, "membership.removed", `agent=${existing.agentId} department=${existing.departmentId}`);
  }
  listMemberships(departmentId) {
    return this.store.listMemberships(departmentId);
  }
  /** All memberships of an organization: department memberships and organization-level memberships. */
  listOrganizationMemberships(organizationId) {
    return this.store.listMemberships(void 0, organizationId);
  }
  /**
   * Derive the next required action for a task from its state, for display
   * in task_detail. Returns null for terminal tasks.
   */
  nextRequiredAction(task) {
    if ((task.state === "planned" || task.state === "ready") && task.dependsOnTaskId) {
      const dep = this.store.getTask(task.dependsOnTaskId);
      if (dep && dep.state !== "done") {
        return `Waiting on dependency task '${dep.title}' (${dep.state}).`;
      }
    }
    switch (task.state) {
      case "planned":
        return task.assigneeAgentId && task.reviewerAgentId ? "Start the task (task_start) or transition it to ready." : "Assign an assignee and an independent reviewer first.";
      case "ready":
        return "Start the task (task_start); it dispatches through the native runtime.";
      case "running":
        return "Wait for the execution to settle; use org_stop to request a verified stop.";
      case "review":
        return `Independent review by '${task.reviewerAgentId ?? "the assigned reviewer"}' (task_review).`;
      case "blocked":
        return "Resolve the blocker, then transition the task back to ready (task_transition).";
      case "done":
      case "cancelled":
        return null;
    }
  }
  // --- projects -------------------------------------------------------------------
  createProject(organizationId, name, responsibleDepartmentId, workspaceRef, description) {
    const org = this.store.getOrganization(organizationId);
    if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
    if (org.state === "archived") {
      throw new Error(`Organization '${org.name}' is archived; no new projects may be created.`);
    }
    const trimmedName = name.trim();
    if (trimmedName === "") throw new Error("Project name must not be empty.");
    const department = this.store.getDepartment(responsibleDepartmentId);
    if (!department) throw new Error(`Unknown department '${responsibleDepartmentId}'.`);
    if (department.organizationId !== organizationId) {
      throw new Error(
        `Department '${responsibleDepartmentId}' belongs to organization '${department.organizationId}', not '${organizationId}'.`
      );
    }
    let resolvedWorkspace = null;
    if (workspaceRef && workspaceRef.trim() !== "") {
      resolvedWorkspace = this.validateWorkspaceDirectory(workspaceRef.trim());
    }
    const project = {
      id: randomUUID2(),
      organizationId,
      name: trimmedName,
      description: description?.trim() || null,
      responsibleDepartmentId,
      workspaceRef: resolvedWorkspace,
      state: "active",
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertProject(project);
    this.recordAudit("project", project.id, "project.created", `org=${organizationId} name=${project.name}`);
    return project;
  }
  updateProject(id, fields) {
    const project = this.store.getProject(id);
    if (!project) throw new Error(`Unknown project '${id}'.`);
    if (fields.state !== void 0 && fields.state !== "active" && fields.state !== "archived") {
      throw new Error(`Invalid project state '${fields.state}'. Allowed: active, archived.`);
    }
    const update = {};
    if (fields.name !== void 0) {
      const trimmed = fields.name.trim();
      if (trimmed === "") throw new Error("Project name must not be empty.");
      update.name = trimmed;
    }
    if (fields.description !== void 0) update.description = fields.description?.trim() || null;
    if (fields.responsibleDepartmentId !== void 0) {
      const department = this.store.getDepartment(fields.responsibleDepartmentId);
      if (!department) throw new Error(`Unknown department '${fields.responsibleDepartmentId}'.`);
      if (department.organizationId !== project.organizationId) {
        throw new Error(
          `Department '${fields.responsibleDepartmentId}' belongs to organization '${department.organizationId}', not '${project.organizationId}'.`
        );
      }
      update.responsibleDepartmentId = fields.responsibleDepartmentId;
    }
    if (fields.workspaceRef !== void 0) {
      update.workspaceRef = fields.workspaceRef === null || fields.workspaceRef.trim() === "" ? null : this.validateWorkspaceDirectory(fields.workspaceRef.trim());
    }
    if (fields.state !== void 0) update.state = fields.state;
    this.store.updateProject(id, update);
    this.recordAudit("project", id, "project.updated", JSON.stringify(update));
    return this.store.getProject(id);
  }
  getProject(id) {
    return this.store.getProject(id);
  }
  deleteProject(id) {
    const project = this.store.getProject(id);
    if (!project) throw new Error(`Unknown project '${id}'.`);
    this.store.deleteProject(id);
    this.recordAudit("project", id, "project.deleted", `name=${project.name}`);
  }
  listProjects(organizationId) {
    return this.store.listProjects(organizationId);
  }
  // --- project agent assignments -------------------------------------------------
  addProjectMembership(projectId, agentId, role, description) {
    const trimmedAgent = agentId.trim();
    if (trimmedAgent === "") throw new Error("Agent id must not be empty.");
    const project = this.store.getProject(projectId);
    if (!project) throw new Error(`Unknown project '${projectId}'.`);
    if (!this.isAgentInOrganization(trimmedAgent, project.organizationId)) {
      throw new Error(
        `Agent '${trimmedAgent}' is not a member of organization '${project.organizationId}'. Assign the agent to a department first.`
      );
    }
    const membership = {
      id: randomUUID2(),
      projectId,
      agentId: trimmedAgent,
      role: role?.trim() || null,
      description: description?.trim() || null,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertProjectMembership(membership);
    this.recordAudit("project_membership", membership.id, "project.member.added", `project=${projectId} agent=${trimmedAgent}`);
    return membership;
  }
  updateProjectMembership(id, fields) {
    const existing = this.store.getProjectMembership(id);
    if (!existing) throw new Error(`Unknown project membership '${id}'.`);
    const update = {};
    if (fields.role !== void 0) update.role = fields.role?.trim() || null;
    if (fields.description !== void 0) update.description = fields.description?.trim() || null;
    this.store.updateProjectMembership(id, update);
    this.recordAudit("project_membership", id, "project.member.updated", JSON.stringify(update));
    return this.store.getProjectMembership(id);
  }
  removeProjectMembership(id) {
    const existing = this.store.getProjectMembership(id);
    if (!existing) throw new Error(`Unknown project membership '${id}'.`);
    this.store.deleteProjectMembership(id);
    this.recordAudit("project_membership", id, "project.member.removed", `project=${existing.projectId} agent=${existing.agentId}`);
  }
  listProjectMemberships(projectId) {
    return this.store.listProjectMemberships(projectId);
  }
  listOrganizationProjectMemberships(organizationId) {
    const projectIds = new Set(this.store.listProjects(organizationId).map((project) => project.id));
    return this.store.listProjectMemberships().filter((membership) => projectIds.has(membership.projectId));
  }
  // --- missions / goals ----------------------------------------------------------
  createMission(input) {
    const org = this.store.getOrganization(input.organizationId);
    if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
    if (org.state === "archived") {
      throw new Error(`Organization '${org.name}' is archived; no new missions may be created.`);
    }
    const title = input.title.trim();
    if (title === "") throw new Error("Mission title must not be empty.");
    const goal = input.goal.trim();
    if (goal === "") throw new Error("Mission goal must not be empty.");
    let department;
    let project;
    if (input.projectId) {
      project = this.store.getProject(input.projectId);
      if (!project) throw new Error(`Unknown project '${input.projectId}'.`);
      if (project.organizationId !== input.organizationId) {
        throw new Error(`Project '${project.id}' belongs to organization '${project.organizationId}', not '${input.organizationId}'.`);
      }
    }
    const deptId = input.departmentId || project?.responsibleDepartmentId || void 0;
    if (deptId) {
      department = this.store.getDepartment(deptId);
      if (!department) throw new Error(`Unknown department '${deptId}'.`);
      if (department.organizationId !== input.organizationId) {
        throw new Error(`Department '${department.id}' belongs to organization '${department.organizationId}', not '${input.organizationId}'.`);
      }
    }
    const maxTasks = input.maxTasks ?? 10;
    const maxRetries = input.maxRetries ?? 2;
    if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 50) {
      throw new Error("Mission maxTasks must be an integer between 1 and 50.");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new Error("Mission maxRetries must be an integer between 0 and 10.");
    }
    const budgetTokens = input.budgetTokens ?? null;
    if (budgetTokens !== null && (!Number.isInteger(budgetTokens) || budgetTokens < 1)) {
      throw new Error("Mission budgetTokens must be a positive integer.");
    }
    const managerAgentId = input.managerAgentId?.trim() || department?.managerAgentId || null;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const mission = {
      id: randomUUID2(),
      organizationId: input.organizationId,
      departmentId: department?.id ?? null,
      projectId: project?.id ?? null,
      title,
      goal,
      acceptanceCriteria: input.acceptanceCriteria?.trim() || null,
      managerAgentId,
      state: "active",
      maxTasks,
      maxRetries,
      summary: null,
      requireApproval: Boolean(input.requireApproval),
      budgetTokens,
      usedTokens: 0,
      createdBy: this.actor,
      createdAt: now,
      updatedAt: now
    };
    this.store.insertMission(mission);
    this.recordAudit("mission", mission.id, "mission.created", `title=${title} manager=${managerAgentId ?? "-"}`);
    return mission;
  }
  updateMission(id, fields) {
    const mission = this.store.getMission(id);
    if (!mission) throw new Error(`Unknown mission '${id}'.`);
    if (fields.state !== void 0 && !MISSION_STATES.includes(fields.state)) {
      throw new Error(`Invalid mission state '${fields.state}'. Allowed: ${MISSION_STATES.join(", ")}.`);
    }
    const update = { updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    if (fields.title !== void 0) {
      const trimmed = fields.title.trim();
      if (trimmed === "") throw new Error("Mission title must not be empty.");
      update.title = trimmed;
    }
    if (fields.goal !== void 0) {
      const trimmed = fields.goal.trim();
      if (trimmed === "") throw new Error("Mission goal must not be empty.");
      update.goal = trimmed;
    }
    if (fields.acceptanceCriteria !== void 0) update.acceptanceCriteria = fields.acceptanceCriteria?.trim() || null;
    if (fields.departmentId !== void 0) {
      if (fields.departmentId) {
        const department = this.store.getDepartment(fields.departmentId);
        if (!department || department.organizationId !== mission.organizationId) {
          throw new Error(`Department '${fields.departmentId}' is not in organization '${mission.organizationId}'.`);
        }
        update.departmentId = department.id;
      } else {
        update.departmentId = null;
      }
    }
    if (fields.projectId !== void 0) {
      if (fields.projectId) {
        const project = this.store.getProject(fields.projectId);
        if (!project || project.organizationId !== mission.organizationId) {
          throw new Error(`Project '${fields.projectId}' is not in organization '${mission.organizationId}'.`);
        }
        update.projectId = project.id;
      } else {
        update.projectId = null;
      }
    }
    if (fields.managerAgentId !== void 0) update.managerAgentId = fields.managerAgentId?.trim() || null;
    if (fields.state !== void 0) update.state = fields.state;
    if (fields.maxTasks !== void 0) {
      if (!Number.isInteger(fields.maxTasks) || fields.maxTasks < 1 || fields.maxTasks > 50) {
        throw new Error("Mission maxTasks must be an integer between 1 and 50.");
      }
      update.maxTasks = fields.maxTasks;
    }
    if (fields.maxRetries !== void 0) {
      if (!Number.isInteger(fields.maxRetries) || fields.maxRetries < 0 || fields.maxRetries > 10) {
        throw new Error("Mission maxRetries must be an integer between 0 and 10.");
      }
      update.maxRetries = fields.maxRetries;
    }
    if (fields.summary !== void 0) update.summary = fields.summary?.trim() || null;
    if (fields.requireApproval !== void 0) update.requireApproval = Boolean(fields.requireApproval);
    if (fields.budgetTokens !== void 0) {
      if (fields.budgetTokens !== null && (!Number.isInteger(fields.budgetTokens) || fields.budgetTokens < 1)) {
        throw new Error("Mission budgetTokens must be a positive integer.");
      }
      update.budgetTokens = fields.budgetTokens;
    }
    this.store.updateMission(id, update);
    this.recordAudit("mission", id, "mission.updated", JSON.stringify(update));
    return this.store.getMission(id);
  }
  getMission(id) {
    return this.store.getMission(id);
  }
  deleteMission(id) {
    const mission = this.store.getMission(id);
    if (!mission) throw new Error(`Unknown mission '${id}'.`);
    this.store.deleteMission(id);
    this.recordAudit("mission", id, "mission.deleted", `title=${mission.title}`);
  }
  listMissions(filters) {
    return this.store.listMissions(filters);
  }
  /** Validate that a workspace reference exists as a real directory; return its canonical path. */
  validateWorkspaceDirectory(candidate) {
    if (!path3.isAbsolute(candidate)) {
      throw new Error(`Workspace reference '${candidate}' must be an absolute path.`);
    }
    if (!existsSync2(candidate)) {
      throw new Error(`Workspace reference '${candidate}' does not exist. Create it before registering it.`);
    }
    let resolved;
    try {
      resolved = realpathSync2(candidate);
    } catch {
      throw new Error(`Workspace reference '${candidate}' could not be resolved.`);
    }
    if (!statSync(resolved).isDirectory()) {
      throw new Error(`Workspace reference '${candidate}' is not a directory.`);
    }
    return resolved;
  }
  // --- tasks ------------------------------------------------------------------------
  createTask(input) {
    const org = this.store.getOrganization(input.organizationId);
    if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
    if (org.state === "archived") {
      throw new Error(`Organization '${org.name}' is archived; no new tasks may be created.`);
    }
    const title = input.title.trim();
    if (title === "") throw new Error("Task title must not be empty.");
    let mission;
    if (input.missionId) {
      mission = this.store.getMission(input.missionId);
      if (!mission) throw new Error(`Unknown mission '${input.missionId}'.`);
      if (mission.organizationId !== input.organizationId) {
        throw new Error(`Mission '${mission.id}' belongs to organization '${mission.organizationId}', not '${input.organizationId}'.`);
      }
    }
    const effectiveProjectId = input.projectId ?? mission?.projectId ?? void 0;
    let project;
    if (effectiveProjectId) {
      project = this.store.getProject(effectiveProjectId);
      if (!project) throw new Error(`Unknown project '${effectiveProjectId}'.`);
      if (project.organizationId !== input.organizationId) {
        throw new Error(`Project '${project.id}' belongs to organization '${project.organizationId}', not '${input.organizationId}'.`);
      }
    }
    const assignee = input.assigneeAgentId?.trim() || null;
    const reviewer = input.reviewerAgentId?.trim() || null;
    if (assignee && reviewer && assignee === reviewer) {
      throw new Error("Reviewer must be a different agent than the assignee (independent review).");
    }
    let workspace = null;
    if (input.workspace && input.workspace.trim() !== "") {
      const canonical = this.validateWorkspaceDirectory(input.workspace.trim());
      if (project?.workspaceRef) {
        const prefix = project.workspaceRef.endsWith(path3.sep) ? project.workspaceRef : project.workspaceRef + path3.sep;
        if (canonical !== project.workspaceRef && !canonical.startsWith(prefix)) {
          throw new Error(
            `Task workspace '${input.workspace}' is outside the project workspace '${project.workspaceRef}'.`
          );
        }
      }
      workspace = canonical;
    } else if (project?.workspaceRef) {
      workspace = project.workspaceRef;
    }
    let dependsOnTaskId = null;
    if (input.dependsOnTaskId && input.dependsOnTaskId.trim() !== "") {
      dependsOnTaskId = this.validateTaskDependency(input.organizationId, null, input.dependsOnTaskId.trim());
    }
    const maxRetries = input.maxRetries ?? mission?.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new Error("Task maxRetries must be an integer between 0 and 10.");
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const task = {
      id: randomUUID2(),
      organizationId: input.organizationId,
      projectId: project?.id ?? null,
      missionId: mission?.id ?? null,
      title,
      description: input.description?.trim() || null,
      assigneeAgentId: assignee,
      reviewerAgentId: reviewer,
      workspace,
      state: "planned",
      blockedReason: null,
      resultSummary: null,
      dependsOnTaskId,
      attemptCount: 0,
      maxRetries,
      requireApproval: Boolean(input.requireApproval),
      createdBy: this.actor,
      createdAt: now,
      updatedAt: now
    };
    this.store.insertTask(task);
    this.recordAudit("task", task.id, "task.created", `title=${title} assignee=${assignee ?? "-"} reviewer=${reviewer ?? "-"}`);
    return task;
  }
  listTasks(filters) {
    return this.store.listTasks(filters);
  }
  getTask(id) {
    return this.store.getTask(id);
  }
  /**
   * Delete a task. Refused while the task has an active execution so a live
   * worker session is never orphaned; linked historical dispatches are kept
   * in the audit store with task_id unlinked.
   */
  deleteTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task '${taskId}'.`);
    if (task.state === "running") {
      throw new Error(`Task '${taskId}' is currently running. Stop its execution before deleting it.`);
    }
    const activeDispatch = this.store.listDispatchesByTask(taskId).find((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
    if (activeDispatch) {
      throw new Error(`Task '${taskId}' has an active execution (${activeDispatch.id}). Stop it before deleting the task.`);
    }
    this.store.deleteTask(taskId);
    this.recordAudit("task", taskId, "task.deleted", `title=${task.title}`);
  }
  /**
   * Manual lifecycle transition. Only manual-safe targets are allowed
   * (ready, blocked, cancelled): reaching `running`, `review`, or `done`
   * requires the verified paths startTask()/submitReview(), so neither the
   * execution proof nor the independent review can be bypassed. Cancelling a
   * task with an active execution also requests a verified dispatch stop.
   */
  transitionTask(taskId, to, reason) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task '${taskId}'.`);
    if (!isManualTransitionAllowed(task.state, to)) {
      if (to === "running" || to === "review" || to === "done") {
        throw new Error(
          `Task transition to '${to}' is only allowed through the verified paths (startTask / submitReview), not manually.`
        );
      }
      throw new Error(`Task transition ${task.state} -> ${to} is not allowed.`);
    }
    if (to === "cancelled" || to === "blocked") {
      const activeDispatches = this.store.listDispatchesByTask(taskId).filter((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
      for (const dispatch of activeDispatches) {
        void this.dispatchService?.stop(dispatch.id);
        this.recordAudit("task", taskId, `task.${to}.stop_dispatched`, `dispatch=${dispatch.id}`);
      }
    }
    this.store.updateTask(taskId, {
      state: to,
      blockedReason: to === "blocked" ? reason ?? "Blocked." : null,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    this.recordAudit("task", taskId, `task.transition.${to}`, reason ?? null);
    return this.store.getTask(taskId);
  }
  /**
   * Assign or update a task's assignee, reviewer, or workspace after
   * creation. Allowed while the task is not running, in review, or done;
   * the independent-review rule (reviewer != assignee) and the project
   * workspace boundary are re-checked for the new combination.
   */
  assignTask(taskId, fields) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task '${taskId}'.`);
    if (task.state === "running" || task.state === "review" || task.state === "done" || task.state === "cancelled") {
      throw new Error(`Task '${taskId}' cannot be reassigned from state '${task.state}'.`);
    }
    const assignee = fields.assigneeAgentId === void 0 ? task.assigneeAgentId : fields.assigneeAgentId?.trim() || null;
    const reviewer = fields.reviewerAgentId === void 0 ? task.reviewerAgentId : fields.reviewerAgentId?.trim() || null;
    if (assignee && reviewer && assignee === reviewer) {
      throw new Error("Reviewer must be a different agent than the assignee (independent review).");
    }
    let projectId = task.projectId;
    if (fields.projectId !== void 0) {
      if (fields.projectId) {
        const project = this.store.getProject(fields.projectId);
        if (!project || project.organizationId !== task.organizationId) {
          throw new Error(`Project '${fields.projectId}' is not in organization '${task.organizationId}'.`);
        }
        projectId = project.id;
      } else {
        projectId = null;
      }
    }
    let missionId = task.missionId;
    if (fields.missionId !== void 0) {
      if (fields.missionId) {
        const mission = this.store.getMission(fields.missionId);
        if (!mission || mission.organizationId !== task.organizationId) {
          throw new Error(`Mission '${fields.missionId}' is not in organization '${task.organizationId}'.`);
        }
        missionId = mission.id;
      } else {
        missionId = null;
      }
    }
    let workspace = task.workspace;
    if (fields.workspace !== void 0) {
      workspace = fields.workspace === null || fields.workspace.trim() === "" ? null : this.validateWorkspaceDirectory(fields.workspace.trim());
      if (workspace && projectId) {
        const project = this.store.getProject(projectId);
        if (project?.workspaceRef) {
          const prefix = project.workspaceRef.endsWith(path3.sep) ? project.workspaceRef : project.workspaceRef + path3.sep;
          if (workspace !== project.workspaceRef && !workspace.startsWith(prefix)) {
            throw new Error(`Task workspace is outside the project workspace '${project.workspaceRef}'.`);
          }
        }
      }
    } else if (!workspace && projectId) {
      workspace = this.store.getProject(projectId)?.workspaceRef ?? null;
    }
    let dependsOnTaskId = task.dependsOnTaskId;
    if (fields.dependsOnTaskId !== void 0) {
      dependsOnTaskId = fields.dependsOnTaskId && fields.dependsOnTaskId.trim() !== "" ? this.validateTaskDependency(task.organizationId, task.id, fields.dependsOnTaskId.trim()) : null;
    }
    let maxRetries = task.maxRetries;
    if (fields.maxRetries !== void 0) {
      if (!Number.isInteger(fields.maxRetries) || fields.maxRetries < 0 || fields.maxRetries > 10) {
        throw new Error("Task maxRetries must be an integer between 0 and 10.");
      }
      maxRetries = fields.maxRetries;
    }
    this.store.updateTask(taskId, {
      assigneeAgentId: assignee,
      reviewerAgentId: reviewer,
      workspace,
      projectId,
      missionId,
      dependsOnTaskId,
      maxRetries,
      ...fields.requireApproval !== void 0 ? { requireApproval: Boolean(fields.requireApproval) } : {},
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    this.recordAudit("task", taskId, "task.assigned", `assignee=${assignee ?? "-"} reviewer=${reviewer ?? "-"}`);
    return this.store.getTask(taskId);
  }
  /**
   * Start a ready task: dispatch it through the M0 dispatch service and move
   * the task into the review state machine based on the observed outcome.
   * Requires an assignee (registered worker), a reviewer, and a workspace.
   */
  async startTask(taskId, prompt, signal) {
    if (!this.dispatchService) throw new Error("No dispatch service configured; cannot start tasks.");
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task '${taskId}'.`);
    if (task.state === "cancelled") {
      throw new Error(`Task '${taskId}' is cancelled; it cannot be started.`);
    }
    if (!task.assigneeAgentId) throw new Error(`Task '${taskId}' has no assignee.`);
    if (!task.reviewerAgentId) throw new Error(`Task '${taskId}' has no reviewer; independent review is required.`);
    if (task.assigneeAgentId === task.reviewerAgentId) {
      throw new Error("Reviewer must differ from assignee (independent review).");
    }
    const effectiveWorkspace = task.workspace ?? this.dispatchService.defaultWorkspaceForWorker(task.assigneeAgentId) ?? null;
    if (!effectiveWorkspace) throw new Error(`Task '${taskId}' has no workspace.`);
    if (task.state !== "ready" && task.state !== "planned") {
      throw new Error(`Task '${taskId}' cannot be started from state '${task.state}'.`);
    }
    if (task.dependsOnTaskId) {
      const dep = this.store.getTask(task.dependsOnTaskId);
      if (!dep) throw new Error(`Dependency task '${task.dependsOnTaskId}' not found.`);
      if (dep.state !== "done") {
        throw new Error(`Task '${taskId}' depends on '${dep.id}' (state: ${dep.state}), which must be 'done' first.`);
      }
    }
    if (task.attemptCount >= task.maxRetries + 1) {
      throw new Error(`Task '${taskId}' exceeded max attempts (${task.attemptCount}/${task.maxRetries + 1}).`);
    }
    if (task.requireApproval) {
      this.ensureApproved(task.organizationId, "task", task.id, "task_start", `Approve starting task '${task.title}'`);
    }
    this.checkBudgets(task.organizationId, task.assigneeAgentId, task.missionId);
    for (const [role, agentId] of [
      ["assignee", task.assigneeAgentId],
      ["reviewer", task.reviewerAgentId]
    ]) {
      if (!agentId) continue;
      if (!this.isAgentInOrganization(agentId, task.organizationId)) {
        throw new Error(`${role} '${agentId}' is not a member of any department in organization '${task.organizationId}'.`);
      }
    }
    const taskDispatches = this.store.listDispatchesByTask(task.id);
    const activeTaskDispatch = taskDispatches.find(
      (dispatch) => dispatch.state === "dispatching" || dispatch.state === "running"
    );
    if (activeTaskDispatch) {
      throw new Error(`Task '${taskId}' already has an active execution (${activeTaskDispatch.id}).`);
    }
    const activeForAssignee = this.store.listTasks({}).filter((candidate) => candidate.assigneeAgentId === task.assigneeAgentId && candidate.state === "running" && candidate.id !== task.id);
    const other = activeForAssignee[0];
    if (other) {
      throw new Error(`Assignee '${task.assigneeAgentId}' already has a running task (${other.id}).`);
    }
    if (task.state === "planned") {
      this.transitionTask(taskId, "ready");
    }
    const dispatchPrompt = prompt?.trim() || task.description || task.title;
    const attempts = taskDispatches.length;
    const nextAttemptCount = task.attemptCount + 1;
    this.store.updateTask(task.id, { attemptCount: nextAttemptCount, updatedAt: (/* @__PURE__ */ new Date()).toISOString() });
    const { record } = await this.dispatchService.dispatch({
      idempotencyKey: `task-${task.id}-a${attempts + 1}`,
      workerId: task.assigneeAgentId,
      taskTitle: task.title,
      prompt: dispatchPrompt,
      workspace: effectiveWorkspace,
      taskId: task.id,
      signal,
      onStarted: () => {
        const current = this.store.getTask(task.id);
        if (current && (current.state === "ready" || current.state === "planned")) {
          this.store.updateTask(task.id, { state: "running", updatedAt: (/* @__PURE__ */ new Date()).toISOString() });
          this.recordAudit("task", task.id, "task.running", "Native execution start observed.");
        }
      }
    });
    const latest = this.store.getTask(task.id);
    if (latest?.state === "cancelled") {
      this.recordAudit("task", task.id, "task.cancel.settled", `dispatch=${record.id} outcome=${record.state}`);
      return { task: latest, dispatchId: record.id, outcome: record.state };
    }
    const settledAt = (/* @__PURE__ */ new Date()).toISOString();
    const estTokens = Math.max(1, Math.ceil((dispatchPrompt.length + (record.resultText?.length ?? 0)) / 4));
    this.store.addAgentUsage(task.organizationId, task.assigneeAgentId, estTokens, 0);
    if (task.missionId) this.store.addMissionUsage(task.missionId, estTokens);
    if (record.state === "completed") {
      this.store.updateTask(task.id, {
        state: "review",
        resultSummary: record.resultText?.slice(0, 2e3) ?? null,
        updatedAt: settledAt
      });
      this.recordAudit("task", task.id, "task.review.pending", `dispatch=${record.id} outcome=completed`);
    } else if (record.state === "stopped") {
      this.store.updateTask(task.id, { state: "blocked", blockedReason: "Execution stopped.", updatedAt: settledAt });
      this.recordAudit("task", task.id, "task.blocked", `dispatch=${record.id} outcome=stopped`);
    } else {
      this.store.updateTask(task.id, {
        state: "blocked",
        blockedReason: record.errorText?.slice(0, 500) ?? "Execution failed.",
        updatedAt: settledAt
      });
      this.recordAudit("task", task.id, "task.blocked", `dispatch=${record.id} outcome=${record.state}`);
    }
    return { task: this.store.getTask(task.id), dispatchId: record.id, outcome: record.state };
  }
  /**
   * Submit an independent review decision. The submitting reviewer must be
   * the task's assigned reviewer and must differ from the assignee.
   */
  submitReview(taskId, reviewerAgentId, decision, note) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task '${taskId}'.`);
    if (task.state !== "review") {
      throw new Error(`Task '${taskId}' is not in review state (current: ${task.state}).`);
    }
    if (task.reviewerAgentId !== reviewerAgentId.trim()) {
      throw new Error(`'${reviewerAgentId}' is not the assigned reviewer of task '${taskId}'.`);
    }
    if (task.assigneeAgentId && task.assigneeAgentId === reviewerAgentId.trim()) {
      throw new Error("Reviewer must differ from assignee (independent review).");
    }
    const review = {
      id: randomUUID2(),
      taskId,
      reviewerAgentId: reviewerAgentId.trim(),
      decision,
      note: note?.trim() || null,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.store.insertTaskReview(review);
    this.recordAudit("task", taskId, `task.review.${decision}`, note ?? null);
    const settledAt = (/* @__PURE__ */ new Date()).toISOString();
    if (decision === "accept") {
      this.store.updateTask(taskId, { state: "done", updatedAt: settledAt });
    } else if (decision === "request_changes") {
      this.store.updateTask(taskId, { state: "ready", blockedReason: null, updatedAt: settledAt });
    } else {
      this.store.updateTask(taskId, { state: "blocked", blockedReason: note?.trim() || "Blocked by review.", updatedAt: settledAt });
    }
    return review;
  }
  listTaskReviews(taskId) {
    return this.store.listTaskReviews(taskId);
  }
  /**
   * True when the agent is an organization-level member, a member of any
   * department in the organization, or a manager of any of its departments.
   */
  isAgentInOrganization(agentId, organizationId) {
    if (this.store.listMemberships(void 0, organizationId).some((membership) => membership.agentId === agentId)) {
      return true;
    }
    for (const department of this.store.listDepartments(organizationId)) {
      if (department.managerAgentId === agentId) return true;
    }
    return false;
  }
  /**
   * Organizational context for a specific agent: departments it manages or
   * belongs to (with role, description, manager, teammates), projects it is
   * assigned to, active missions in its scope, and tasks assigned to it.
   */
  getAgentContext(agentId) {
    const trimmed = agentId.trim();
    const orgs = this.store.listOrganizations();
    const allMemberships = this.store.listMemberships();
    const allProjectMemberships = this.store.listProjectMemberships();
    const departments = [];
    const memberOrgIds = /* @__PURE__ */ new Set();
    const memberDeptIds = /* @__PURE__ */ new Set();
    for (const org of orgs) {
      for (const dept of this.store.listDepartments(org.id)) {
        const deptMembers = allMemberships.filter((m) => m.departmentId === dept.id);
        const own = deptMembers.find((m) => m.agentId === trimmed);
        const isManager = dept.managerAgentId === trimmed;
        if (!own && !isManager) continue;
        memberOrgIds.add(org.id);
        memberDeptIds.add(dept.id);
        departments.push({
          organizationId: org.id,
          organizationName: org.name,
          departmentId: dept.id,
          departmentName: dept.name,
          purpose: dept.purpose,
          isManager,
          managerAgentId: dept.managerAgentId,
          role: own?.role ?? (isManager ? "Manager" : null),
          roleDescription: own?.description ?? null,
          teammates: deptMembers.filter((m) => m.agentId !== trimmed).map((m) => ({ agentId: m.agentId, role: m.role }))
        });
      }
    }
    const projects = allProjectMemberships.filter((pm) => pm.agentId === trimmed).map((pm) => {
      const project = this.store.getProject(pm.projectId);
      if (!project) return null;
      memberOrgIds.add(project.organizationId);
      return {
        projectId: project.id,
        projectName: project.name,
        description: project.description,
        organizationId: project.organizationId,
        responsibleDepartmentId: project.responsibleDepartmentId,
        workspaceRef: project.workspaceRef,
        role: pm.role,
        roleDescription: pm.description
      };
    }).filter((entry) => entry !== null);
    const orgLevelMemberships = allMemberships.filter((m) => m.agentId === trimmed && m.departmentId === null);
    for (const membership of orgLevelMemberships) {
      if (membership.organizationId) memberOrgIds.add(membership.organizationId);
    }
    const reportsTo = allMemberships.find((m) => m.agentId === trimmed)?.reportsToAgentId ?? null;
    const directReports = allMemberships.filter((m) => m.reportsToAgentId === trimmed).map((m) => ({ agentId: m.agentId, role: m.role }));
    const projectIdSet = new Set(projects.map((p) => p.projectId));
    const missions = this.store.listMissions().filter(
      (m) => m.state !== "completed" && m.state !== "stopped" && (m.managerAgentId === trimmed || m.departmentId !== null && memberDeptIds.has(m.departmentId) || m.projectId !== null && projectIdSet.has(m.projectId))
    );
    const allTasks = this.store.listTasks({});
    const assignedTasks = allTasks.filter((t) => t.assigneeAgentId === trimmed && t.state !== "done" && t.state !== "cancelled");
    const reviewTasks = allTasks.filter((t) => t.reviewerAgentId === trimmed && t.state === "review");
    return {
      agentId: trimmed,
      organizations: orgs.filter((o) => memberOrgIds.has(o.id)),
      departments,
      organizationMemberships: orgLevelMemberships,
      reportsTo,
      directReports,
      projects,
      missions,
      assignedTasks,
      reviewTasks
    };
  }
  /**
   * Restart reconciliation for M1 tasks: a task left in `running` after a
   * restart has no live execution in this process. Mark it blocked with an
   * explicit recovery reason instead of silently leaving it running.
   * Returns the affected task ids.
   */
  reconcileTasksOnStartup() {
    const runningTasks = this.store.listTasks({ state: "running" });
    const affected = [];
    for (const task of runningTasks) {
      const dispatches = this.store.listDispatchesByTask(task.id);
      const live = dispatches.find((dispatch) => dispatch.state === "dispatching" || dispatch.state === "running");
      if (live) continue;
      this.store.updateTask(task.id, {
        state: "blocked",
        blockedReason: "Task was running at restart without a live execution; marked blocked for inspection. " + (dispatches[0] ? `Last dispatch ${dispatches[0].id} state ${dispatches[0].state}.` : "No linked dispatch found."),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      this.recordAudit("task", task.id, "task.reconcile.blocked", "Restart reconciliation.");
      affected.push(task.id);
    }
    return affected;
  }
  listAudit(entityType, entityId, limit = 100) {
    return this.store.listAuditEvents(entityType, entityId, limit);
  }
  /**
   * Chronological audit feed scoped to one organization and all entities inside
   * it (departments, memberships, projects, project memberships, missions, tasks).
   */
  listOrganizationAudit(organizationId, limit = 150) {
    const org = this.store.getOrganization(organizationId);
    if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
    const deptIds = new Set(this.store.listDepartments(organizationId).map((d) => d.id));
    const membershipIds = new Set(this.listOrganizationMemberships(organizationId).map((m) => m.id));
    const projectIds = new Set(this.store.listProjects(organizationId).map((p) => p.id));
    const projectMembershipIds = new Set(this.listOrganizationProjectMemberships(organizationId).map((pm) => pm.id));
    const missionIds = new Set(this.store.listMissions({ organizationId }).map((m) => m.id));
    const taskIds = new Set(this.store.listTasks({ organizationId }).map((t) => t.id));
    return this.store.listAuditEvents(void 0, void 0, Math.max(limit * 3, 300)).filter((event) => {
      switch (event.entityType) {
        case "organization":
          return event.entityId === organizationId;
        case "department":
          return deptIds.has(event.entityId);
        case "membership":
          return membershipIds.has(event.entityId);
        case "project":
          return projectIds.has(event.entityId);
        case "project_membership":
          return projectMembershipIds.has(event.entityId);
        case "mission":
          return missionIds.has(event.entityId);
        case "task":
          return taskIds.has(event.entityId);
        default:
          return false;
      }
    }).slice(0, limit);
  }
  validateTaskDependency(organizationId, taskId, dependsOnTaskId) {
    if (taskId && dependsOnTaskId === taskId) {
      throw new Error("A task cannot depend on itself.");
    }
    const dep = this.store.getTask(dependsOnTaskId);
    if (!dep) throw new Error(`Unknown dependency task '${dependsOnTaskId}'.`);
    if (dep.organizationId !== organizationId) {
      throw new Error(`Dependency task '${dependsOnTaskId}' belongs to a different organization.`);
    }
    if (taskId) {
      const seen = /* @__PURE__ */ new Set([taskId]);
      let cursor = dep;
      while (cursor) {
        if (seen.has(cursor.id)) {
          throw new Error("Task dependency cycle is not allowed.");
        }
        seen.add(cursor.id);
        cursor = cursor.dependsOnTaskId ? this.store.getTask(cursor.dependsOnTaskId) : void 0;
      }
    }
    return dep.id;
  }
  /**
   * Autonomous bounded manager loop (M2).
   *
   * Coordinates a mission until it completes, blocks, stops, or hits its
   * configured step/task bounds:
   * 1. Auto-handoff: dispatches the assigned independent reviewer for any task
   *    currently in `review`.
   * 2. Task execution: runs the next ready/planned task whose dependency is
   *    satisfied and whose attempt count is within `maxRetries`.
   * 3. Manager wake-up: if no task is runnable or in review, wakes the mission
   *    manager (or department manager fallback) to plan next tasks or summarize.
   *
   * Never dispatches a successor after the mission leaves `active` (e.g.
   * stopped/paused) or when `signal` is aborted.
   */
  async runMission(missionId, options) {
    if (!this.dispatchService) {
      throw new Error("No dispatch service configured; cannot run mission loop.");
    }
    const initial = this.store.getMission(missionId);
    if (!initial) throw new Error(`Unknown mission '${missionId}'.`);
    if (initial.state !== "active") {
      throw new Error(`Mission '${missionId}' is '${initial.state}'; only 'active' missions can be run.`);
    }
    const department = initial.departmentId ? this.store.getDepartment(initial.departmentId) : void 0;
    const managerId = initial.managerAgentId || department?.managerAgentId || null;
    if (!managerId) {
      throw new Error(`Mission '${missionId}' has no managerAgentId (and its department has no manager).`);
    }
    if (!this.isAgentInOrganization(managerId, initial.organizationId)) {
      throw new Error(`Manager '${managerId}' is not a member of organization '${initial.organizationId}'.`);
    }
    if (initial.requireApproval) {
      this.ensureApproved(initial.organizationId, "mission", initial.id, "mission_run", `Approve running mission '${initial.title}'`);
    }
    this.checkBudgets(initial.organizationId, managerId, initial.id);
    const managerWorkspace = this.dispatchService.defaultWorkspaceForWorker(managerId);
    if (!managerWorkspace) {
      throw new Error(`Manager '${managerId}' has no configured worker workspace for native dispatch.`);
    }
    const maxSteps = Math.max(1, options?.maxSteps ?? initial.maxTasks * 3 + 4);
    let stepsExecuted = 0;
    let managerRunSeq = 0;
    let reviewRunSeq = 0;
    this.recordAudit("mission", missionId, "mission.run.started", `manager=${managerId} maxSteps=${maxSteps}`);
    while (stepsExecuted < maxSteps) {
      if (options?.signal?.aborted) break;
      const mission = this.store.getMission(missionId);
      if (!mission || mission.state !== "active") break;
      const missionTasks = this.store.listTasks({ missionId });
      const reviewTask = missionTasks.find((t) => t.state === "review" && Boolean(t.reviewerAgentId));
      if (reviewTask && reviewTask.reviewerAgentId) {
        const reviewerWs = this.dispatchService.defaultWorkspaceForWorker(reviewTask.reviewerAgentId) ?? reviewTask.workspace;
        if (!reviewerWs) {
          this.store.updateTask(reviewTask.id, {
            state: "blocked",
            blockedReason: `Reviewer '${reviewTask.reviewerAgentId}' has no workspace for dispatch.`,
            updatedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
          this.recordAudit("task", reviewTask.id, "task.blocked", "Missing reviewer workspace during mission loop.");
          stepsExecuted++;
          continue;
        }
        reviewRunSeq++;
        const reviewPrompt = [
          `Independent review requested for task '${reviewTask.title}' (${reviewTask.id}).`,
          `Mission: ${mission.title}`,
          `Assignee: ${reviewTask.assigneeAgentId ?? "-"}`,
          reviewTask.description ? `Instructions:
${reviewTask.description}` : "",
          reviewTask.resultSummary ? `Worker result summary:
${reviewTask.resultSummary}` : "",
          `Inspect the work and submit your independent review via task_review (taskId="${reviewTask.id}", decision="accept"|"request_changes"|"block", note="...").`
        ].filter(Boolean).join("\n\n");
        const { record } = await this.dispatchService.dispatch({
          idempotencyKey: `mission-${missionId}-review-${reviewTask.id}-${reviewRunSeq}`,
          workerId: reviewTask.reviewerAgentId,
          taskTitle: `Review: ${reviewTask.title}`,
          prompt: reviewPrompt,
          workspace: reviewerWs,
          taskId: reviewTask.id,
          signal: options?.signal
        });
        stepsExecuted++;
        this.recordAudit("mission", missionId, "mission.run.review_handoff", `task=${reviewTask.id} outcome=${record.state}`);
        const updatedReviewTask = this.store.getTask(reviewTask.id);
        if (updatedReviewTask?.state === "review") {
          if (record.state === "stopped" || record.state === "failed" || record.state === "uncertain") {
            this.store.updateTask(reviewTask.id, {
              state: "blocked",
              blockedReason: record.errorText ?? `Reviewer dispatch settled as ${record.state}.`,
              updatedAt: (/* @__PURE__ */ new Date()).toISOString()
            });
          } else {
            break;
          }
        }
        continue;
      }
      const taskById = new Map(missionTasks.map((t) => [t.id, t]));
      const runnable = missionTasks.find((t) => {
        if (t.state !== "ready" && !(t.state === "planned" && t.assigneeAgentId && t.reviewerAgentId)) return false;
        if (t.attemptCount >= t.maxRetries + 1) return false;
        if (t.dependsOnTaskId) {
          const dep = taskById.get(t.dependsOnTaskId) ?? this.store.getTask(t.dependsOnTaskId);
          if (!dep || dep.state !== "done") return false;
        }
        return true;
      });
      if (runnable) {
        await this.startTask(runnable.id, void 0, options?.signal);
        stepsExecuted++;
        this.recordAudit("mission", missionId, "mission.run.task_step", `task=${runnable.id}`);
        continue;
      }
      const allDone = missionTasks.length > 0 && missionTasks.every((t) => t.state === "done");
      if (!allDone && missionTasks.length >= mission.maxTasks) {
        this.updateMission(missionId, {
          state: "blocked",
          summary: `Mission reached maxTasks (${mission.maxTasks}) with unfinished tasks.`
        });
        break;
      }
      managerRunSeq++;
      const digest = missionTasks.map((t) => `- [${t.state}] ${t.title} (${t.id}) assignee=${t.assigneeAgentId ?? "-"} dep=${t.dependsOnTaskId ?? "-"}`).join("\n");
      const managerPrompt = [
        `You are the manager for mission '${mission.title}' (${mission.id}).`,
        `Goal: ${mission.goal}`,
        mission.acceptanceCriteria ? `Acceptance criteria: ${mission.acceptanceCriteria}` : "",
        `Task budget: ${missionTasks.length}/${mission.maxTasks} tasks created.`,
        digest ? `Current tasks:
${digest}` : "No tasks created yet.",
        allDone ? `All tasks are 'done'. Call mission_update(missionId="${mission.id}", state="completed", summary="...") with a concise final summary.` : `Create bounded next tasks with task_create (setting missionId="${mission.id}", assigneeAgent, reviewerAgent != assigneeAgent) or update/finalize the mission with mission_update.`
      ].filter(Boolean).join("\n\n");
      const { record: mgrRecord } = await this.dispatchService.dispatch({
        idempotencyKey: `mission-${missionId}-mgr-${managerRunSeq}`,
        workerId: managerId,
        taskTitle: `Mission Manager: ${mission.title}`,
        prompt: managerPrompt,
        workspace: managerWorkspace,
        signal: options?.signal
      });
      const mgrTokens = Math.max(1, Math.ceil((managerPrompt.length + (mgrRecord.resultText?.length ?? 0)) / 4));
      this.store.addAgentUsage(mission.organizationId, managerId, mgrTokens, 0);
      this.store.addMissionUsage(mission.id, mgrTokens);
      stepsExecuted++;
      this.recordAudit("mission", missionId, "mission.run.manager_step", `seq=${managerRunSeq} outcome=${mgrRecord.state}`);
      const afterMgr = this.store.getMission(missionId);
      if (!afterMgr || afterMgr.state !== "active") break;
      if (mgrRecord.state !== "completed") {
        this.updateMission(missionId, {
          state: "blocked",
          summary: mgrRecord.errorText ?? `Manager dispatch settled as ${mgrRecord.state}.`
        });
        break;
      }
      const tasksAfter = this.store.listTasks({ missionId });
      const hasNewWork = tasksAfter.some((t) => t.state === "ready" || t.state === "review" || t.state === "planned" && t.assigneeAgentId && t.reviewerAgentId);
      if (!hasNewWork) {
        if (tasksAfter.length > 0 && tasksAfter.every((t) => t.state === "done")) {
          this.updateMission(missionId, {
            state: "completed",
            summary: mgrRecord.resultText?.slice(0, 2e3) ?? "All mission tasks completed."
          });
        }
        break;
      }
    }
    const finalMission = this.store.getMission(missionId);
    this.recordAudit("mission", missionId, "mission.run.settled", `state=${finalMission.state} steps=${stepsExecuted}`);
    return {
      mission: finalMission,
      stepsExecuted,
      tasks: this.store.listTasks({ missionId })
    };
  }
  exportSnapshot() {
    return this.store.exportSnapshot();
  }
  restoreSnapshot(snapshot, actorOverride) {
    const result = this.store.restoreSnapshot(snapshot);
    this.store.insertAuditEvent("system", "snapshot", actorOverride ?? this.actor, "snapshot.restored", JSON.stringify(result.restored));
    return result;
  }
  resolveDispatch(dispatchId, resolution, note, actorOverride) {
    const record = this.store.resolveUncertainDispatch(dispatchId, resolution, note, actorOverride ?? this.actor);
    this.store.insertAuditEvent("dispatch", dispatchId, actorOverride ?? this.actor, `dispatch.resolved.${resolution}`, note ?? null);
    return record;
  }
  getDiagnostics(organizationId) {
    const allDispatches = this.store.listDispatches();
    const tasks = this.store.listTasks(organizationId ? { organizationId } : void 0);
    const activeDispatchIds = new Set(
      allDispatches.filter((d) => d.state === "dispatching" || d.state === "running").map((d) => d.id)
    );
    const orphanedRunningTasks = tasks.filter((t) => {
      if (t.state !== "running") return false;
      const taskDispatches = this.store.listDispatchesByTask(t.id);
      return !taskDispatches.some((d) => activeDispatchIds.has(d.id));
    });
    const organizations = this.store.listOrganizations();
    const departmentsCount = organizationId ? this.store.listDepartments(organizationId).length : organizations.reduce((sum, org) => sum + this.store.listDepartments(org.id).length, 0);
    return {
      schemaVersion: this.store.getSchemaVersion(),
      dataDir: this.store.dataDir,
      counts: {
        organizations: organizations.length,
        departments: departmentsCount,
        memberships: this.store.listMemberships(void 0, organizationId).length,
        projects: this.store.listProjects(organizationId).length,
        missions: this.store.listMissions(organizationId ? { organizationId } : void 0).length,
        tasks: tasks.length,
        dispatches: allDispatches.length
      },
      activeDispatches: allDispatches.filter((d) => d.state === "dispatching" || d.state === "running"),
      uncertainDispatches: allDispatches.filter((d) => d.state === "uncertain"),
      blockedTasks: tasks.filter((t) => t.state === "blocked"),
      orphanedRunningTasks
    };
  }
  // --- approval gates -------------------------------------------------------------
  ensureApproved(organizationId, entityType, entityId, action, defaultTitle) {
    const existing = this.store.listApprovals({ organizationId, entityType, entityId }).filter((a) => a.action === action);
    if (existing.some((a) => a.state === "approved")) return;
    const rejected = existing.find((a) => a.state === "rejected");
    if (rejected) {
      throw new Error(`Approval rejected (${rejected.id}): ${rejected.decisionNote ?? "no note"}`);
    }
    let pending = existing.find((a) => a.state === "pending");
    if (!pending) {
      pending = this.requestApproval({
        organizationId,
        entityType,
        entityId,
        action,
        title: defaultTitle
      });
    }
    throw new Error(`Approval required before '${action}' (approvalId=${pending.id}).`);
  }
  requestApproval(input) {
    const org = this.store.getOrganization(input.organizationId);
    if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
    const title = input.title.trim();
    if (!title) throw new Error("Approval title must not be empty.");
    const approval = {
      id: randomUUID2(),
      organizationId: input.organizationId,
      entityType: input.entityType.trim(),
      entityId: input.entityId.trim(),
      action: input.action.trim(),
      title,
      details: input.details?.trim() || null,
      requestedBy: input.requestedBy?.trim() || this.actor,
      requiredApprover: input.requiredApprover?.trim() || null,
      state: "pending",
      decisionNote: null,
      decidedBy: null,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      decidedAt: null
    };
    this.store.insertApproval(approval);
    this.recordAudit("approval", approval.id, "approval.requested", `${approval.entityType}:${approval.entityId} action=${approval.action}`);
    return approval;
  }
  listApprovals(filters) {
    return this.store.listApprovals(filters);
  }
  decideApproval(approvalId, decision, note, actorOverride) {
    if (decision !== "approved" && decision !== "rejected") {
      throw new Error("Decision must be 'approved' or 'rejected'.");
    }
    const existing = this.store.getApproval(approvalId);
    if (!existing) throw new Error(`Unknown approval '${approvalId}'.`);
    if (existing.state !== "pending") {
      throw new Error(`Approval '${approvalId}' is already '${existing.state}'.`);
    }
    const decidedBy = actorOverride?.trim() || this.actor;
    if (existing.requiredApprover && existing.requiredApprover !== decidedBy) {
      throw new Error(`Approval '${approvalId}' requires '${existing.requiredApprover}', got '${decidedBy}'.`);
    }
    const decidedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.store.updateApproval(approvalId, {
      state: decision,
      decisionNote: note?.trim() || null,
      decidedBy,
      decidedAt
    });
    this.store.insertAuditEvent("approval", approvalId, decidedBy, `approval.${decision}`, note ?? null);
    return this.store.getApproval(approvalId);
  }
  // --- budgets --------------------------------------------------------------------
  checkBudgets(organizationId, agentId, missionId) {
    if (agentId) {
      const ab = this.store.getAgentBudget(organizationId, agentId);
      if (ab && ab.maxTokens !== null && ab.usedTokens >= ab.maxTokens) {
        const override = this.store.listApprovals({ organizationId, entityType: "agent", entityId: agentId, state: "approved" }).some((a) => a.action === "budget_override");
        if (!override) {
          throw new Error(`Agent '${agentId}' exceeded token budget (${ab.usedTokens}/${ab.maxTokens}).`);
        }
      }
    }
    if (missionId) {
      const mission = this.store.getMission(missionId);
      if (mission && mission.budgetTokens !== null && mission.usedTokens >= mission.budgetTokens) {
        const override = this.store.listApprovals({ organizationId, entityType: "mission", entityId: missionId, state: "approved" }).some((a) => a.action === "budget_override");
        if (!override) {
          throw new Error(`Mission '${mission.title}' exceeded token budget (${mission.usedTokens}/${mission.budgetTokens}).`);
        }
      }
    }
  }
  setAgentBudget(organizationId, agentId, maxTokens) {
    const org = this.store.getOrganization(organizationId);
    if (!org) throw new Error(`Unknown organization '${organizationId}'.`);
    const trimmedAgent = agentId.trim();
    if (!trimmedAgent) throw new Error("Agent id must not be empty.");
    if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
      throw new Error("maxTokens must be a positive integer or null.");
    }
    const budget = this.store.upsertAgentBudget(organizationId, trimmedAgent, maxTokens);
    this.recordAudit("organization", organizationId, "budget.updated", `agent=${trimmedAgent} maxTokens=${maxTokens ?? "unlimited"}`);
    return budget;
  }
  getAgentBudget(organizationId, agentId) {
    return this.store.getAgentBudget(organizationId, agentId);
  }
  listAgentBudgets(organizationId) {
    return this.store.listAgentBudgets(organizationId);
  }
  recordUsage(organizationId, agentId, tokens, costCents = 0, missionId) {
    this.store.addAgentUsage(organizationId, agentId, tokens, costCents);
    if (missionId) this.store.addMissionUsage(missionId, tokens);
    this.recordAudit("organization", organizationId, "usage.recorded", `agent=${agentId} tokens=${tokens} costCents=${costCents}`);
  }
  // --- recurring routines ---------------------------------------------------------
  createRoutine(input) {
    const org = this.store.getOrganization(input.organizationId);
    if (!org) throw new Error(`Unknown organization '${input.organizationId}'.`);
    if (org.state === "archived") throw new Error(`Organization '${org.name}' is archived.`);
    const title = input.title.trim();
    const prompt = input.prompt.trim();
    const assignee = input.assigneeAgentId.trim();
    const reviewer = input.reviewerAgentId.trim();
    if (!title) throw new Error("Routine title must not be empty.");
    if (!prompt) throw new Error("Routine prompt must not be empty.");
    if (!assignee || !reviewer) throw new Error("Routine requires both assigneeAgentId and reviewerAgentId.");
    if (assignee === reviewer) throw new Error("Routine reviewer must differ from assignee.");
    if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 1) {
      throw new Error("intervalMinutes must be an integer >= 1.");
    }
    const now = /* @__PURE__ */ new Date();
    const enabled = input.enabled ?? true;
    const nextRunAt = enabled ? new Date(now.getTime() + input.intervalMinutes * 6e4).toISOString() : null;
    const routine = {
      id: randomUUID2(),
      organizationId: input.organizationId,
      departmentId: input.departmentId?.trim() || null,
      projectId: input.projectId?.trim() || null,
      title,
      prompt,
      assigneeAgentId: assignee,
      reviewerAgentId: reviewer,
      intervalMinutes: input.intervalMinutes,
      enabled,
      lastRunAt: null,
      nextRunAt,
      lastTaskId: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString()
    };
    this.store.insertRoutine(routine);
    this.recordAudit("organization", input.organizationId, "routine.created", `routine=${routine.id} title=${title}`);
    return routine;
  }
  listRoutines(organizationId) {
    return this.store.listRoutines(organizationId);
  }
  updateRoutine(id, fields) {
    const existing = this.store.getRoutine(id);
    if (!existing) throw new Error(`Unknown routine '${id}'.`);
    const assignee = fields.assigneeAgentId?.trim() || existing.assigneeAgentId;
    const reviewer = fields.reviewerAgentId?.trim() || existing.reviewerAgentId;
    if (assignee === reviewer) throw new Error("Routine reviewer must differ from assignee.");
    if (fields.intervalMinutes !== void 0 && (!Number.isInteger(fields.intervalMinutes) || fields.intervalMinutes < 1)) {
      throw new Error("intervalMinutes must be an integer >= 1.");
    }
    const interval = fields.intervalMinutes ?? existing.intervalMinutes;
    const enabled = fields.enabled ?? existing.enabled;
    const now = /* @__PURE__ */ new Date();
    const nextRunAt = enabled ? existing.nextRunAt && fields.enabled === void 0 && fields.intervalMinutes === void 0 ? existing.nextRunAt : new Date(now.getTime() + interval * 6e4).toISOString() : null;
    this.store.updateRoutine(id, {
      ...fields,
      assigneeAgentId: assignee,
      reviewerAgentId: reviewer,
      intervalMinutes: interval,
      enabled,
      nextRunAt,
      updatedAt: now.toISOString()
    });
    return this.store.getRoutine(id);
  }
  deleteRoutine(id) {
    const existing = this.store.getRoutine(id);
    if (!existing) throw new Error(`Unknown routine '${id}'.`);
    this.store.deleteRoutine(id);
    this.recordAudit("organization", existing.organizationId, "routine.deleted", `routine=${id}`);
  }
  async runRoutine(id, startImmediately = true) {
    const routine = this.store.getRoutine(id);
    if (!routine) throw new Error(`Unknown routine '${id}'.`);
    const task = this.createTask({
      organizationId: routine.organizationId,
      projectId: routine.projectId ?? void 0,
      title: `[Routine] ${routine.title}`,
      description: routine.prompt,
      assigneeAgentId: routine.assigneeAgentId,
      reviewerAgentId: routine.reviewerAgentId
    });
    const now = /* @__PURE__ */ new Date();
    const nextRunAt = routine.enabled ? new Date(now.getTime() + routine.intervalMinutes * 6e4).toISOString() : null;
    this.store.updateRoutine(id, {
      lastRunAt: now.toISOString(),
      nextRunAt,
      lastTaskId: task.id,
      updatedAt: now.toISOString()
    });
    this.recordAudit("organization", routine.organizationId, "routine.triggered", `routine=${id} task=${task.id}`);
    if (startImmediately && this.dispatchService) {
      await this.startTask(task.id, routine.prompt);
    }
    return { routine: this.store.getRoutine(id), task: this.store.getTask(task.id) };
  }
  async tickDueRoutines(nowIso = (/* @__PURE__ */ new Date()).toISOString()) {
    const due = this.store.listRoutines().filter((r) => r.enabled && r.nextRunAt !== null && r.nextRunAt <= nowIso);
    const triggered = [];
    for (const r of due) {
      try {
        await this.runRoutine(r.id, true);
        triggered.push(r.id);
      } catch (error) {
        this.recordAudit("organization", r.organizationId, "routine.error", `routine=${r.id} ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return triggered;
  }
  recordAudit(entityType, entityId, action, details) {
    this.store.insertAuditEvent(entityType, entityId, this.actor, action, details);
  }
};

// src/runtime/worker-launch-driver.ts
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync as readFileSync2, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path4 from "node:path";
var STDERR_CAP = 16 * 1024;
var KILL_GRACE_MS = 5e3;
var WorkerLaunchDriver = class {
  name = "worker-launch";
  identityScope = "worker-agent (operator-configured, unverified)";
  async dispatch(request) {
    const template = request.config?.["commandTemplate"];
    if (typeof template !== "string" || template.trim() === "") {
      return {
        outcome: "failed",
        errorText: "No operator-provided worker launch configuration (config.commandTemplate) for worker '" + request.workerId + "'. Worker-identity execution is not natively available yet; see docs/m0-integration.md.",
        identityScope: this.identityScope
      };
    }
    if (request.signal.aborted) {
      return { outcome: "stopped", identityScope: this.identityScope };
    }
    const workDir = mkdtempSync(path4.join(tmpdir(), "pithagoras-org-"));
    const promptFile = path4.join(workDir, "prompt.txt");
    const sessionFile = path4.join(workDir, "session-ref.txt");
    writeFileSync(promptFile, request.prompt, "utf8");
    try {
      return await this.runChild({
        template,
        workspace: request.workspace,
        dispatchId: request.dispatchId,
        promptFile,
        sessionFile,
        signal: request.signal,
        identityScope: this.identityScope
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  runChild(options) {
    const { template, workspace, dispatchId, promptFile, sessionFile, signal, identityScope } = options;
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", template], {
        cwd: workspace,
        detached: true,
        env: {
          ...process.env,
          PITHAGORAS_ORG_DISPATCH_ID: dispatchId,
          PITHAGORAS_ORG_PROMPT_FILE: promptFile,
          PITHAGORAS_ORG_SESSION_FILE: sessionFile
        }
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let killed = false;
      let killTimer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const killGroup = (signal2) => {
        const pid = child.pid;
        try {
          if (pid !== void 0) process.kill(-pid, signal2);
          else child.kill(signal2);
        } catch {
        }
      };
      const onAbort = () => {
        killGroup("SIGTERM");
        killed = true;
        killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (chunk) => {
        if (stdout.length < STDERR_CAP * 4) stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < STDERR_CAP) stderr += chunk.toString();
      });
      child.on(
        "error",
        (error) => finish({ outcome: "failed", errorText: String(error), identityScope })
      );
      child.on("close", (code) => {
        let sessionRef;
        try {
          sessionRef = readFileSync2(sessionFile, "utf8").trim() || void 0;
        } catch {
          sessionRef = void 0;
        }
        if (killed || signal.aborted) {
          finish({
            outcome: "stopped",
            sessionRef,
            errorText: stderr.trim() || void 0,
            identityScope
          });
        } else if (code === 0) {
          finish({
            outcome: "completed",
            sessionRef,
            resultText: stdout.trim() || void 0,
            identityScope
          });
        } else {
          finish({
            outcome: "failed",
            sessionRef,
            errorText: `Worker process exited with code ${code}.${stderr.trim() ? ` stderr: ${stderr.trim().slice(0, 500)}` : ""}`,
            identityScope
          });
        }
      });
    });
  }
};

// src/runtime/portal-chats-driver.ts
var WORKER_CHAT_TITLE_PREFIX = "org-task ";
var PortalChatsDriver = class {
  name = "portal-chats";
  identityScope = "worker-agent (portal sandbox)";
  portal;
  /** dispatchId -> native chat id, for in-process stop and inspection. */
  chats = /* @__PURE__ */ new Map();
  constructor(portal) {
    this.portal = portal;
  }
  async dispatch(request) {
    if (request.signal.aborted) {
      return { outcome: "stopped", identityScope: this.identityScope };
    }
    const folder = this.resolveWorkerFolder(request);
    if (!folder) {
      return {
        outcome: "failed",
        errorText: `No agent folder for worker '${request.workerId}'. Provide config.agentFolder (a path from portal.folders.list()) or name an existing agent home.`,
        identityScope: this.identityScope
      };
    }
    let chatId;
    try {
      const chat = this.portal.chats.start({
        folder: folder.path,
        title: `${WORKER_CHAT_TITLE_PREFIX}${request.dispatchId.slice(0, 8)}`
      });
      chatId = chat.id;
    } catch (error) {
      return {
        outcome: "failed",
        errorText: `Could not start a worker chat: ${error instanceof Error ? error.message : String(error)}`,
        identityScope: this.identityScope
      };
    }
    this.chats.set(request.dispatchId, chatId);
    request.onStarted?.({ sessionRef: chatId });
    const owner = this.portal.chats.owner(chatId);
    if (!owner || owner.path !== folder.path) {
      void this.portal.chats.abort(chatId).catch(() => {
      });
      return {
        outcome: "failed",
        sessionRef: chatId,
        errorText: "Identity check failed: the started chat is not owned by the worker's agent folder.",
        identityScope: this.identityScope
      };
    }
    const onAbort = () => {
      void this.portal.chats.abort(chatId).catch(() => {
      });
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const effectivePrompt = request.workspace && request.workspace !== folder.path ? `Project workspace: ${request.workspace}

${request.prompt}` : request.prompt;
      const run = await this.portal.chats.prompt(chatId, effectivePrompt);
      if (request.signal.aborted) {
        return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
      }
      if (run.status === "done") {
        return {
          outcome: "completed",
          sessionRef: chatId,
          resultText: run.answer || void 0,
          identityScope: this.identityScope
        };
      }
      if (run.status === "stopped") {
        return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
      }
      return {
        outcome: "failed",
        sessionRef: chatId,
        errorText: run.error || "Worker run ended with an error.",
        identityScope: this.identityScope
      };
    } catch (error) {
      if (request.signal.aborted) {
        return { outcome: "stopped", sessionRef: chatId, identityScope: this.identityScope };
      }
      return {
        outcome: "failed",
        sessionRef: chatId,
        errorText: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        identityScope: this.identityScope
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
  inspect(sessionRef) {
    try {
      return this.portal.chats.lastAnswer(sessionRef);
    } catch {
      return void 0;
    }
  }
  /** Resolve the worker's agent folder from the registry config or agent name. */
  resolveWorkerFolder(request) {
    const configured = request.config?.["agentFolder"];
    const folders = this.portal.folders.list();
    if (typeof configured === "string" && configured !== "") {
      const match = folders.find((folder) => folder.path === configured);
      if (match) return match;
    }
    return folders.find((folder) => folder.kind === "agent" && folder.name === request.workerId);
  }
};

// src/pi-tools.ts
var READ_ONLY_TOOLS = /* @__PURE__ */ new Set([
  "org_status",
  "org_list",
  "org_my_context",
  "dept_list",
  "membership_list",
  "project_list",
  "project_member_list",
  "mission_list",
  "task_list",
  "task_detail",
  "approval_list",
  "budget_list",
  "routine_list"
]);
function text(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function registerOrgTools(pi, services, libs, options = {}) {
  const { store, workspaceService, dispatchService } = services;
  const { Type, defineTool } = libs;
  const register = (tool) => {
    if (options.readOnly && !READ_ONLY_TOOLS.has(tool.name)) return;
    pi.registerTool(tool);
  };
  register(
    defineTool({
      name: "org_dispatch",
      label: "Org dispatch",
      description: "Dispatch one bounded task to a registered worker. Persists intent first, records the native session reference and the real outcome. Worker must exist in the extension data directory workers.json.",
      parameters: Type.Object({
        idempotencyKey: Type.String({ description: "Stable key making repeat submissions idempotent" }),
        workerId: Type.String({ description: "Registered worker id" }),
        taskTitle: Type.String({ description: "Short task title" }),
        prompt: Type.String({ description: "Bounded task prompt" }),
        workspace: Type.Optional(
          Type.String({
            description: "Optional workspace selection; must equal or live inside the worker's configured workspace boundary. It can never widen the boundary."
          })
        )
      }),
      async execute(_toolCallId, params, signal) {
        const { record, created } = await dispatchService.dispatch({
          idempotencyKey: params.idempotencyKey,
          workerId: params.workerId,
          taskTitle: params.taskTitle,
          prompt: params.prompt,
          workspace: params.workspace,
          signal
        });
        return {
          content: [
            {
              type: "text",
              text: text({
                status: created ? "dispatched" : "duplicate-of-existing",
                id: record.id,
                state: record.state,
                workerId: record.workerId,
                driver: record.driver,
                identityScope: record.identityScope,
                sessionRef: record.sessionRef,
                resultText: record.resultText,
                errorText: record.errorText
              })
            }
          ],
          details: record
        };
      }
    })
  );
  const orgStatusParams = Type.Object({
    dispatchId: Type.Optional(Type.String({ description: "Inspect a single dispatch" }))
  });
  register(
    defineTool({
      name: "org_status",
      label: "Org status",
      description: "List recorded dispatches, or inspect one dispatch including its event history.",
      parameters: orgStatusParams,
      async execute(_toolCallId, params) {
        if (params.dispatchId) {
          const record = dispatchService.getDispatch(params.dispatchId);
          if (!record) {
            return {
              content: [{ type: "text", text: `Unknown dispatch '${params.dispatchId}'.` }],
              details: { record: null, events: [], records: null },
              isError: true
            };
          }
          const events = store.listEvents(record.id);
          return { content: [{ type: "text", text: text({ record, events }) }], details: { record, events, records: null } };
        }
        const records = dispatchService.listDispatches();
        return { content: [{ type: "text", text: text(records) }], details: { record: null, events: [], records } };
      }
    })
  );
  register(
    defineTool({
      name: "org_stop",
      label: "Org stop",
      description: "Request a verified stop of a running dispatch. No new work is dispatched after the stop intent.",
      parameters: Type.Object({
        dispatchId: Type.String({ description: "Dispatch to stop" })
      }),
      async execute(_toolCallId, params) {
        const stopped = await dispatchService.stop(params.dispatchId);
        const record = stopped ? await dispatchService.waitUntilSettled(params.dispatchId, 1e4) : dispatchService.getDispatch(params.dispatchId);
        return {
          content: [
            {
              type: "text",
              text: text({
                stopRequested: stopped,
                state: record?.state ?? "unknown",
                sessionRef: record?.sessionRef ?? null
              })
            }
          ],
          details: { stopped, record }
        };
      }
    })
  );
  register(
    defineTool({
      name: "org_create",
      label: "Org create",
      description: "Create an organization with a unique name and optional description.",
      parameters: Type.Object({
        name: Type.String({ description: "Unique organization name" }),
        description: Type.Optional(Type.String({ description: "What this organization does" }))
      }),
      async execute(_toolCallId, params) {
        const org = workspaceService.createOrganization(params.name, params.description);
        return { content: [{ type: "text", text: text(org) }], details: org };
      }
    })
  );
  register(
    defineTool({
      name: "org_list",
      label: "Org list",
      description: "List all organizations.",
      parameters: Type.Object({}),
      async execute() {
        const organizations = workspaceService.listOrganizations();
        return { content: [{ type: "text", text: text(organizations) }], details: { organizations } };
      }
    })
  );
  register(
    defineTool({
      name: "org_update",
      label: "Org update",
      description: "Update an organization's name, description, or lifecycle state (active|archived).",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Organization id" }),
        name: Type.Optional(Type.String({ description: "New unique name" })),
        description: Type.Optional(Type.String({ description: "New description" })),
        state: Type.Optional(Type.String({ description: "New state: active|archived" }))
      }),
      async execute(_toolCallId, params) {
        const org = workspaceService.updateOrganization(params.organizationId, {
          name: params.name,
          description: params.description,
          state: params.state
        });
        return { content: [{ type: "text", text: text(org) }], details: org };
      }
    })
  );
  register(
    defineTool({
      name: "dept_create",
      label: "Dept create",
      description: "Create a department inside an organization. managerAgent references an existing agent id; membership is not granted by it. parentDepartmentId nests the department under another department of the same organization (no cycles).",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Owning organization id" }),
        name: Type.String({ description: "Department name (unique per organization)" }),
        purpose: Type.Optional(Type.String({ description: "Department purpose" })),
        managerAgent: Type.Optional(Type.String({ description: "Existing agent id as department manager" })),
        parentDepartmentId: Type.Optional(Type.String({ description: "Parent department id (same organization; cycles rejected)" }))
      }),
      async execute(_toolCallId, params) {
        const department = workspaceService.createDepartment(
          params.organizationId,
          params.name,
          params.purpose,
          params.managerAgent,
          params.parentDepartmentId
        );
        return { content: [{ type: "text", text: text(department) }], details: department };
      }
    })
  );
  register(
    defineTool({
      name: "dept_update",
      label: "Dept update",
      description: "Update a department's name, purpose, manager agent, parent department, or state (active|archived).",
      parameters: Type.Object({
        departmentId: Type.String({ description: "Department id" }),
        name: Type.Optional(Type.String({ description: "New department name" })),
        purpose: Type.Optional(Type.String({ description: "New purpose" })),
        managerAgent: Type.Optional(Type.String({ description: "Manager agent id (empty string clears)" })),
        parentDepartmentId: Type.Optional(Type.String({ description: "New parent department id (empty string clears; same organization, no cycles)" })),
        state: Type.Optional(Type.String({ description: "active|archived" }))
      }),
      async execute(_toolCallId, params) {
        const department = workspaceService.updateDepartment(params.departmentId, {
          name: params.name,
          purpose: params.purpose,
          managerAgentId: params.managerAgent,
          parentDepartmentId: params.parentDepartmentId,
          state: params.state
        });
        return { content: [{ type: "text", text: text(department) }], details: department };
      }
    })
  );
  register(
    defineTool({
      name: "dept_list",
      label: "Dept list",
      description: "List departments of an organization.",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Organization id" })
      }),
      async execute(_toolCallId, params) {
        const departments = workspaceService.listDepartments(params.organizationId);
        return { content: [{ type: "text", text: text(departments) }], details: { departments } };
      }
    })
  );
  register(
    defineTool({
      name: "membership_add",
      label: "Membership add",
      description: "Assign an existing agent to a department or directly to an organization (organization-level membership, e.g. staff/exec; departmentId then omitted, organizationId required). Optional role, role description, and reporting line (reportsTo must be a member of the same organization; no self-reporting, no cycles). Membership grants organizational membership only, not filesystem or infrastructure permissions. One membership per agent per organization.",
      parameters: Type.Object({
        agentId: Type.String({ description: "Existing agent id" }),
        departmentId: Type.Optional(Type.String({ description: "Department id (omit for an organization-level membership)" })),
        organizationId: Type.Optional(Type.String({ description: "Organization id (required when departmentId is omitted)" })),
        role: Type.Optional(Type.String({ description: "Role title" })),
        description: Type.Optional(Type.String({ description: "Responsibilities / role description" })),
        reportsTo: Type.Optional(Type.String({ description: "Agent id this agent reports to (same organization)" }))
      }),
      async execute(_toolCallId, params) {
        const membership = workspaceService.addMembership(params.agentId, params.departmentId, params.role, params.description, {
          organizationId: params.organizationId,
          reportsToAgentId: params.reportsTo
        });
        return { content: [{ type: "text", text: text(membership) }], details: membership };
      }
    })
  );
  register(
    defineTool({
      name: "membership_update",
      label: "Membership update",
      description: "Update an agent membership: role, role description, reporting line (reportsTo), or department assignment (departmentId: another department of the same organization, or empty string to move to organization level).",
      parameters: Type.Object({
        membershipId: Type.String({ description: "Membership id" }),
        role: Type.Optional(Type.String({ description: "Role title" })),
        description: Type.Optional(Type.String({ description: "Role description / responsibilities" })),
        reportsTo: Type.Optional(Type.String({ description: "Agent id this agent reports to (empty string clears)" })),
        departmentId: Type.Optional(Type.String({ description: "New department id, or empty string for organization level" }))
      }),
      async execute(_toolCallId, params) {
        const membership = workspaceService.updateMembership(params.membershipId, {
          role: params.role,
          description: params.description,
          reportsToAgentId: params.reportsTo,
          departmentId: params.departmentId
        });
        return { content: [{ type: "text", text: text(membership) }], details: membership };
      }
    })
  );
  register(
    defineTool({
      name: "membership_remove",
      label: "Membership remove",
      description: "Remove an agent membership from a department.",
      parameters: Type.Object({
        membershipId: Type.String({ description: "Membership id" })
      }),
      async execute(_toolCallId, params) {
        workspaceService.removeMembership(params.membershipId);
        return { content: [{ type: "text", text: text({ removed: params.membershipId }) }], details: { removed: params.membershipId } };
      }
    })
  );
  register(
    defineTool({
      name: "membership_list",
      label: "Membership list",
      description: "List agent memberships, optionally filtered by department.",
      parameters: Type.Object({
        departmentId: Type.Optional(Type.String({ description: "Filter by department" }))
      }),
      async execute(_toolCallId, params) {
        const memberships = workspaceService.listMemberships(params.departmentId);
        return { content: [{ type: "text", text: text(memberships) }], details: { memberships } };
      }
    })
  );
  register(
    defineTool({
      name: "project_create",
      label: "Project create",
      description: "Create a project in an organization with a responsible department from the same organization. workspaceRef must be an existing absolute directory when provided.",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Owning organization id" }),
        name: Type.String({ description: "Project name (unique per organization)" }),
        departmentId: Type.String({ description: "Responsible department id (same organization)" }),
        workspaceRef: Type.Optional(Type.String({ description: "Existing absolute workspace directory" })),
        description: Type.Optional(Type.String({ description: "Project summary / scope" }))
      }),
      async execute(_toolCallId, params) {
        const project = workspaceService.createProject(
          params.organizationId,
          params.name,
          params.departmentId,
          params.workspaceRef,
          params.description
        );
        return { content: [{ type: "text", text: text(project) }], details: project };
      }
    })
  );
  register(
    defineTool({
      name: "project_update",
      label: "Project update",
      description: "Update a project's name, description, responsible department, workspace directory, or state (active|archived).",
      parameters: Type.Object({
        projectId: Type.String({ description: "Project id" }),
        name: Type.Optional(Type.String({ description: "Project name" })),
        description: Type.Optional(Type.String({ description: "Project description" })),
        departmentId: Type.Optional(Type.String({ description: "Responsible department id" })),
        workspaceRef: Type.Optional(Type.String({ description: "Existing absolute workspace directory" })),
        state: Type.Optional(Type.String({ description: "active|archived" }))
      }),
      async execute(_toolCallId, params) {
        const project = workspaceService.updateProject(params.projectId, {
          name: params.name,
          description: params.description,
          responsibleDepartmentId: params.departmentId,
          workspaceRef: params.workspaceRef,
          state: params.state
        });
        return { content: [{ type: "text", text: text(project) }], details: project };
      }
    })
  );
  register(
    defineTool({
      name: "project_list",
      label: "Project list",
      description: "List projects, optionally filtered by organization.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String({ description: "Filter by organization" }))
      }),
      async execute(_toolCallId, params) {
        const projects = workspaceService.listProjects(params.organizationId);
        return { content: [{ type: "text", text: text(projects) }], details: { projects } };
      }
    })
  );
  register(
    defineTool({
      name: "project_member_add",
      label: "Project member add",
      description: "Assign an organization member agent to a project with an optional project role and description.",
      parameters: Type.Object({
        projectId: Type.String({ description: "Project id" }),
        agentId: Type.String({ description: "Existing agent id (must belong to the project's organization)" }),
        role: Type.Optional(Type.String({ description: "Project role" })),
        description: Type.Optional(Type.String({ description: "Project responsibilities" }))
      }),
      async execute(_toolCallId, params) {
        const membership = workspaceService.addProjectMembership(params.projectId, params.agentId, params.role, params.description);
        return { content: [{ type: "text", text: text(membership) }], details: membership };
      }
    })
  );
  register(
    defineTool({
      name: "project_member_list",
      label: "Project member list",
      description: "List agents assigned to a project (or all project assignments).",
      parameters: Type.Object({
        projectId: Type.Optional(Type.String({ description: "Filter by project id" }))
      }),
      async execute(_toolCallId, params) {
        const memberships = workspaceService.listProjectMemberships(params.projectId);
        return { content: [{ type: "text", text: text(memberships) }], details: { memberships } };
      }
    })
  );
  register(
    defineTool({
      name: "project_member_remove",
      label: "Project member remove",
      description: "Remove an agent assignment from a project.",
      parameters: Type.Object({
        projectMembershipId: Type.String({ description: "Project membership id" })
      }),
      async execute(_toolCallId, params) {
        workspaceService.removeProjectMembership(params.projectMembershipId);
        return {
          content: [{ type: "text", text: text({ removed: params.projectMembershipId }) }],
          details: { removed: params.projectMembershipId }
        };
      }
    })
  );
  register(
    defineTool({
      name: "mission_create",
      label: "Mission create",
      description: "Create a mission / goal for an organization, department, or project with optional acceptance criteria and manager agent.",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Owning organization id" }),
        departmentId: Type.Optional(Type.String({ description: "Responsible department id" })),
        projectId: Type.Optional(Type.String({ description: "Target project id" })),
        title: Type.String({ description: "Short mission title" }),
        goal: Type.String({ description: "Concrete goal statement" }),
        acceptanceCriteria: Type.Optional(Type.String({ description: "Acceptance criteria" })),
        managerAgent: Type.Optional(Type.String({ description: "Manager agent id (defaults to department manager)" })),
        maxTasks: Type.Optional(Type.Number({ description: "Max tasks allowed in autonomous loop (1-50, default 10)" })),
        maxRetries: Type.Optional(Type.Number({ description: "Default max retries per task (0-10, default 2)" })),
        requireApproval: Type.Optional(Type.Boolean({ description: "Require approval gate before running mission" })),
        budgetTokens: Type.Optional(Type.Number({ description: "Optional token budget cap for this mission" }))
      }),
      async execute(_toolCallId, params) {
        const mission = workspaceService.createMission({
          organizationId: params.organizationId,
          departmentId: params.departmentId,
          projectId: params.projectId,
          title: params.title,
          goal: params.goal,
          acceptanceCriteria: params.acceptanceCriteria,
          managerAgentId: params.managerAgent,
          maxTasks: params.maxTasks,
          maxRetries: params.maxRetries,
          requireApproval: params.requireApproval,
          budgetTokens: params.budgetTokens
        });
        return { content: [{ type: "text", text: text(mission) }], details: mission };
      }
    })
  );
  register(
    defineTool({
      name: "mission_list",
      label: "Mission list",
      description: "List missions / goals, optionally filtered by organization, department, project, or state.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String({ description: "Filter by organization" })),
        departmentId: Type.Optional(Type.String({ description: "Filter by department" })),
        projectId: Type.Optional(Type.String({ description: "Filter by project" })),
        state: Type.Optional(Type.String({ description: "active|paused|blocked|completed|stopped" }))
      }),
      async execute(_toolCallId, params) {
        const missions = workspaceService.listMissions({
          organizationId: params.organizationId,
          departmentId: params.departmentId,
          projectId: params.projectId,
          state: params.state
        });
        return { content: [{ type: "text", text: text(missions) }], details: { missions } };
      }
    })
  );
  register(
    defineTool({
      name: "mission_update",
      label: "Mission update",
      description: "Update a mission's title, goal, acceptance criteria, manager, or lifecycle state (active|paused|blocked|completed|stopped).",
      parameters: Type.Object({
        missionId: Type.String({ description: "Mission id" }),
        title: Type.Optional(Type.String({ description: "New title" })),
        goal: Type.Optional(Type.String({ description: "New goal" })),
        acceptanceCriteria: Type.Optional(Type.String({ description: "New acceptance criteria" })),
        managerAgent: Type.Optional(Type.String({ description: "Manager agent id" })),
        state: Type.Optional(Type.String({ description: "active|paused|blocked|completed|stopped" })),
        maxTasks: Type.Optional(Type.Number({ description: "Max tasks allowed in autonomous loop (1-50)" })),
        maxRetries: Type.Optional(Type.Number({ description: "Default max retries per task (0-10)" })),
        summary: Type.Optional(Type.String({ description: "Final or status summary" }))
      }),
      async execute(_toolCallId, params) {
        const mission = workspaceService.updateMission(params.missionId, {
          title: params.title,
          goal: params.goal,
          acceptanceCriteria: params.acceptanceCriteria,
          managerAgentId: params.managerAgent,
          state: params.state,
          maxTasks: params.maxTasks,
          maxRetries: params.maxRetries,
          summary: params.summary
        });
        return { content: [{ type: "text", text: text(mission) }], details: mission };
      }
    })
  );
  register(
    defineTool({
      name: "mission_run",
      label: "Mission run",
      description: "Run the bounded autonomous manager loop for an active mission: dispatches independent reviewers for review tasks, starts ready tasks in dependency order, and wakes the manager agent.",
      parameters: Type.Object({
        missionId: Type.String({ description: "Mission id" }),
        maxSteps: Type.Optional(Type.Number({ description: "Optional step cap for this run" }))
      }),
      async execute(_toolCallId, params, signal) {
        const result = await workspaceService.runMission(params.missionId, {
          maxSteps: params.maxSteps,
          signal
        });
        return { content: [{ type: "text", text: text(result) }], details: result };
      }
    })
  );
  register(
    defineTool({
      name: "org_my_context",
      label: "Org context",
      description: "Inspect an agent's organizational context: departments (role, responsibilities, manager, teammates), assigned projects, active missions, and open/review tasks. Defaults to the current chat's agent.",
      parameters: Type.Object({
        agentId: Type.Optional(Type.String({ description: "Agent id to inspect (defaults to the current chat's agent)" }))
      }),
      async execute(_toolCallId, params) {
        const resolvedAgent = params.agentId?.trim() || options.trustedAgent?.();
        if (!resolvedAgent) {
          return {
            content: [{ type: "text", text: "Pass agentId explicitly when calling from a non-agent chat." }],
            details: void 0,
            isError: true
          };
        }
        const ctx = workspaceService.getAgentContext(resolvedAgent);
        return { content: [{ type: "text", text: text(ctx) }], details: ctx };
      }
    })
  );
  register(
    defineTool({
      name: "task_create",
      label: "Task create",
      description: "Create a bounded task. reviewerAgent must differ from assigneeAgent (independent review). Tasks start in state 'planned'.",
      parameters: Type.Object({
        organizationId: Type.String({ description: "Owning organization id" }),
        projectId: Type.Optional(Type.String({ description: "Project id within the same organization" })),
        missionId: Type.Optional(Type.String({ description: "Mission id within the same organization" })),
        title: Type.String({ description: "Task title" }),
        description: Type.Optional(Type.String({ description: "Task description / work package content" })),
        assigneeAgent: Type.Optional(Type.String({ description: "Assigned existing agent id (must be a registered worker to start)" })),
        reviewerAgent: Type.Optional(Type.String({ description: "Reviewing existing agent id (must differ from assignee)" })),
        workspace: Type.Optional(Type.String({ description: "Existing workspace directory; must live inside the project workspace when set" })),
        dependsOnTaskId: Type.Optional(Type.String({ description: "Optional task id that must be 'done' before this task can start" })),
        maxRetries: Type.Optional(Type.Number({ description: "Max retries allowed (0-10, default from mission or 2)" })),
        requireApproval: Type.Optional(Type.Boolean({ description: "Require approval gate before starting task" }))
      }),
      async execute(_toolCallId, params) {
        const task = workspaceService.createTask({
          organizationId: params.organizationId,
          projectId: params.projectId,
          missionId: params.missionId,
          title: params.title,
          description: params.description,
          assigneeAgentId: params.assigneeAgent,
          reviewerAgentId: params.reviewerAgent,
          workspace: params.workspace,
          dependsOnTaskId: params.dependsOnTaskId,
          maxRetries: params.maxRetries,
          requireApproval: params.requireApproval
        });
        return { content: [{ type: "text", text: text(task) }], details: task };
      }
    })
  );
  register(
    defineTool({
      name: "task_assign",
      label: "Task assign",
      description: "Assign or update a task's assignee, reviewer, project, mission, or workspace after creation. Allowed while the task is planned, ready, or blocked. Reviewer must differ from assignee.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id" }),
        assigneeAgent: Type.Optional(Type.String({ description: "New assignee agent id" })),
        reviewerAgent: Type.Optional(Type.String({ description: "New reviewer agent id" })),
        projectId: Type.Optional(Type.String({ description: "Project id" })),
        missionId: Type.Optional(Type.String({ description: "Mission id" })),
        workspace: Type.Optional(Type.String({ description: "New workspace directory" })),
        dependsOnTaskId: Type.Optional(Type.String({ description: "Dependency task id (or empty string to clear)" })),
        maxRetries: Type.Optional(Type.Number({ description: "Max retries allowed (0-10)" }))
      }),
      async execute(_toolCallId, params) {
        const task = workspaceService.assignTask(params.taskId, {
          assigneeAgentId: params.assigneeAgent,
          reviewerAgentId: params.reviewerAgent,
          projectId: params.projectId,
          missionId: params.missionId,
          workspace: params.workspace,
          dependsOnTaskId: params.dependsOnTaskId,
          maxRetries: params.maxRetries
        });
        return { content: [{ type: "text", text: text(task) }], details: task };
      }
    })
  );
  register(
    defineTool({
      name: "task_list",
      label: "Task list",
      description: "List tasks, optionally filtered by organization, project, mission, and state.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String({ description: "Filter by organization" })),
        projectId: Type.Optional(Type.String({ description: "Filter by project" })),
        missionId: Type.Optional(Type.String({ description: "Filter by mission" })),
        state: Type.Optional(Type.String({ description: "Filter by state: planned|ready|running|review|done|blocked|cancelled" }))
      }),
      async execute(_toolCallId, params) {
        const tasks = workspaceService.listTasks({
          organizationId: params.organizationId,
          projectId: params.projectId,
          missionId: params.missionId,
          state: params.state
        });
        return { content: [{ type: "text", text: text(tasks) }], details: { tasks } };
      }
    })
  );
  const taskDetailParams = Type.Object({
    taskId: Type.String({ description: "Task id" })
  });
  register(
    defineTool({
      name: "task_detail",
      label: "Task detail",
      description: "Show one task with its reviews, linked dispatches (native session references), and audit history.",
      parameters: taskDetailParams,
      async execute(_toolCallId, params) {
        const task = workspaceService.getTask(params.taskId);
        if (!task) {
          return {
            content: [{ type: "text", text: `Unknown task '${params.taskId}'.` }],
            details: { task: null, nextRequiredAction: null, reviews: [], dispatches: [], audit: [] },
            isError: true
          };
        }
        const detail = {
          task,
          nextRequiredAction: workspaceService.nextRequiredAction(task),
          reviews: workspaceService.listTaskReviews(task.id),
          dispatches: store.listDispatchesByTask(task.id),
          audit: workspaceService.listAudit("task", task.id)
        };
        return { content: [{ type: "text", text: text(detail) }], details: detail };
      }
    })
  );
  register(
    defineTool({
      name: "task_start",
      label: "Task start",
      description: "Start a ready/planned task: dispatches it through the native runtime, records the session reference and outcome, and moves it to review (or blocked on failure/stop). Requires assignee, reviewer, and workspace. Cancelled tasks never start.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id" }),
        prompt: Type.Optional(Type.String({ description: "Override prompt for this execution" }))
      }),
      async execute(_toolCallId, params, signal) {
        const result = await workspaceService.startTask(params.taskId, params.prompt, signal);
        return { content: [{ type: "text", text: text(result) }], details: result };
      }
    })
  );
  const taskReviewParams = Type.Object({
    taskId: Type.String({ description: "Task id" }),
    reviewerAgent: Type.String({ description: "Reviewer agent id (must match the task's assigned reviewer)" }),
    decision: Type.String({ description: "accept | request_changes | block" }),
    note: Type.Optional(Type.String({ description: "Review note" }))
  });
  register(
    defineTool({
      name: "task_review",
      label: "Task review",
      description: "Submit an independent review decision for a task in review state. reviewerAgent must be the task's assigned reviewer and differ from the assignee. accept -> done, request_changes -> ready, block -> blocked.",
      parameters: taskReviewParams,
      async execute(_toolCallId, params) {
        const decision = params.decision;
        if (!["accept", "request_changes", "block"].includes(decision)) {
          return {
            content: [{ type: "text", text: `Invalid decision '${params.decision}'.` }],
            details: { review: null },
            isError: true
          };
        }
        let reviewer = params.reviewerAgent;
        if (options.trustedAgent) {
          const trusted = options.trustedAgent();
          if (!trusted) {
            return {
              content: [
                {
                  type: "text",
                  text: "Review refused: the calling agent's identity cannot be determined. Submit the review from the reviewer agent's own chat or from the Organization page."
                }
              ],
              details: { review: null },
              isError: true
            };
          }
          if (reviewer.trim() !== trusted) {
            return {
              content: [
                {
                  type: "text",
                  text: `Review refused: this chat runs as agent '${trusted}'; reviewerAgent must be that agent, not '${reviewer}'.`
                }
              ],
              details: { review: null },
              isError: true
            };
          }
          reviewer = trusted;
        }
        const review = workspaceService.submitReview(params.taskId, reviewer, decision, params.note);
        return { content: [{ type: "text", text: text(review) }], details: { review } };
      }
    })
  );
  register(
    defineTool({
      name: "task_transition",
      label: "Task transition",
      description: "Manually transition a task to a manual-safe state (ready, blocked, cancelled). Reaching running/review/done requires the verified paths task_start/task_review; those manual transitions are rejected server-side.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id" }),
        to: Type.String({ description: "Target state: planned|ready|running|review|done|blocked|cancelled" }),
        reason: Type.Optional(Type.String({ description: "Reason, required context for blocked" }))
      }),
      async execute(_toolCallId, params) {
        const task = workspaceService.transitionTask(params.taskId, params.to, params.reason);
        return { content: [{ type: "text", text: text(task) }], details: task };
      }
    })
  );
  register(
    defineTool({
      name: "task_delete",
      label: "Task delete",
      description: "Delete a non-running task. Active executions must be stopped first.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Task id" })
      }),
      async execute(_toolCallId, params) {
        workspaceService.deleteTask(params.taskId);
        return { content: [{ type: "text", text: text({ deleted: params.taskId }) }], details: { deleted: params.taskId } };
      }
    })
  );
  register(
    defineTool({
      name: "approval_request",
      label: "Approval request",
      description: "Create an approval gate request for a critical action on a task, mission, or agent.",
      parameters: Type.Object({
        organizationId: Type.String(),
        entityType: Type.String(),
        entityId: Type.String(),
        action: Type.String(),
        title: Type.String(),
        details: Type.Optional(Type.String()),
        requiredApprover: Type.Optional(Type.String())
      }),
      async execute(_toolCallId, params) {
        const approval = workspaceService.requestApproval({
          organizationId: params.organizationId,
          entityType: params.entityType,
          entityId: params.entityId,
          action: params.action,
          title: params.title,
          details: params.details,
          requiredApprover: params.requiredApprover
        });
        return { content: [{ type: "text", text: text(approval) }], details: approval };
      }
    })
  );
  register(
    defineTool({
      name: "approval_list",
      label: "Approval list",
      description: "List approval gate requests for an organization.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String()),
        state: Type.Optional(Type.String({ description: "pending|approved|rejected" }))
      }),
      async execute(_toolCallId, params) {
        const approvals = workspaceService.listApprovals({
          organizationId: params.organizationId,
          state: params.state
        });
        return { content: [{ type: "text", text: text(approvals) }], details: { approvals } };
      }
    })
  );
  register(
    defineTool({
      name: "approval_decide",
      label: "Approval decide",
      description: "Approve or reject a pending approval gate request.",
      parameters: Type.Object({
        approvalId: Type.String(),
        decision: Type.String({ description: "approved|rejected" }),
        note: Type.Optional(Type.String())
      }),
      async execute(_toolCallId, params) {
        const approval = workspaceService.decideApproval(
          params.approvalId,
          params.decision,
          params.note,
          options.trustedAgent?.()
        );
        return { content: [{ type: "text", text: text(approval) }], details: approval };
      }
    })
  );
  register(
    defineTool({
      name: "budget_set",
      label: "Budget set",
      description: "Set or clear an agent's token budget within an organization.",
      parameters: Type.Object({
        organizationId: Type.String(),
        agentId: Type.String(),
        maxTokens: Type.Union([Type.Number(), Type.Null()])
      }),
      async execute(_toolCallId, params) {
        const budget = workspaceService.setAgentBudget(params.organizationId, params.agentId, params.maxTokens);
        return { content: [{ type: "text", text: text(budget) }], details: budget };
      }
    })
  );
  register(
    defineTool({
      name: "budget_list",
      label: "Budget list",
      description: "List agent token/cost budgets for an organization.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String())
      }),
      async execute(_toolCallId, params) {
        const budgets = workspaceService.listAgentBudgets(params.organizationId);
        return { content: [{ type: "text", text: text(budgets) }], details: { budgets } };
      }
    })
  );
  register(
    defineTool({
      name: "routine_create",
      label: "Routine create",
      description: "Create a recurring routine that periodically creates and runs a bounded task.",
      parameters: Type.Object({
        organizationId: Type.String(),
        title: Type.String(),
        prompt: Type.String(),
        assigneeAgent: Type.String(),
        reviewerAgent: Type.String(),
        intervalMinutes: Type.Number(),
        projectId: Type.Optional(Type.String()),
        departmentId: Type.Optional(Type.String())
      }),
      async execute(_toolCallId, params) {
        const routine = workspaceService.createRoutine({
          organizationId: params.organizationId,
          title: params.title,
          prompt: params.prompt,
          assigneeAgentId: params.assigneeAgent,
          reviewerAgentId: params.reviewerAgent,
          intervalMinutes: params.intervalMinutes,
          projectId: params.projectId,
          departmentId: params.departmentId
        });
        return { content: [{ type: "text", text: text(routine) }], details: routine };
      }
    })
  );
  register(
    defineTool({
      name: "routine_list",
      label: "Routine list",
      description: "List recurring routines for an organization.",
      parameters: Type.Object({
        organizationId: Type.Optional(Type.String())
      }),
      async execute(_toolCallId, params) {
        const routines = workspaceService.listRoutines(params.organizationId);
        return { content: [{ type: "text", text: text(routines) }], details: { routines } };
      }
    })
  );
  register(
    defineTool({
      name: "routine_run",
      label: "Routine run",
      description: "Trigger a recurring routine immediately.",
      parameters: Type.Object({
        routineId: Type.String()
      }),
      async execute(_toolCallId, params) {
        const result = await workspaceService.runRoutine(params.routineId, true);
        return { content: [{ type: "text", text: text(result) }], details: result };
      }
    })
  );
}

// src/server.ts
function server_default(portal) {
  const dataDir = portal.dataDir();
  const store = new OrgStore(dataDir);
  store.setWorkerProvider(() => {
    const allFolders = portal.folders.list();
    const projectRoots = allFolders.filter((folder) => folder.kind === "project").map((folder) => folder.path);
    return allFolders.filter((folder) => folder.kind === "agent").map((folder) => ({
      id: folder.name,
      driver: "portal-chats",
      workspace: folder.path,
      allowedWorkspaces: projectRoots,
      config: { agentFolder: folder.path }
    }));
  });
  const portalChatsDriver = new PortalChatsDriver(portal);
  const service = new DispatchService({
    store,
    // The in-process "sdk" driver is deliberately not registered here: it runs
    // in the portal's own identity, which is not worker identity.
    drivers: [new WorkerLaunchDriver(), portalChatsDriver],
    actor: `portal:${portal.extension}/os-user:${process.env["USER"] ?? "unknown"}`
  });
  const workspaceService = new WorkspaceService({ store, actor: service.actorLabel(), dispatchService: service });
  const reconciledDispatches = service.reconcileOnStartup();
  const reconciledTasks = workspaceService.reconcileTasksOnStartup();
  if (reconciledDispatches.length > 0 || reconciledTasks.length > 0) {
    portal.log(
      `restart reconciliation: ${reconciledDispatches.length} dispatch(es) uncertain, ${reconciledTasks.length} task(s) blocked`
    );
  }
  let libsPromise;
  const loadLibs = () => {
    libsPromise ??= Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent")]).then(
      ([ai, agent]) => ({ Type: ai.Type, defineTool: agent.defineTool })
    );
    return libsPromise;
  };
  portal.chats.extend(async (pi, chat) => {
    const libs = await loadLibs().catch((error) => {
      portal.log(`organization tools unavailable: ${errorMessage(error)}`);
      throw error;
    });
    const workerChat = chat.title.startsWith(WORKER_CHAT_TITLE_PREFIX);
    registerOrgTools(pi, { store, workspaceService, dispatchService: service }, libs, {
      readOnly: workerChat,
      // Review identity comes from the portal runtime (whose chat this is),
      // never from a model-supplied name. Only an agent's own home counts.
      trustedAgent: () => {
        const owner = portal.chats.owner(chat.id);
        return owner && owner.kind === "agent" ? owner.name : void 0;
      }
    });
  });
  const router = portal.router;
  const json = portal.http.json();
  router.get("/portal-resources", (_req, res) => {
    const folders = portal.folders.list();
    const agents = folders.filter((folder) => folder.kind === "agent" && folder.name.trim() !== "").map((folder) => ({
      id: folder.name.trim(),
      name: folder.name.trim(),
      path: folder.path,
      home: Boolean(folder.home),
      newChats: Boolean(folder.newChats)
    }));
    const projectFolders = folders.filter((folder) => folder.kind === "project").map((folder) => ({
      name: folder.name,
      path: folder.path
    }));
    res.json({ agents, projectFolders });
  });
  router.get("/agents/:agentId/context", (req, res) => {
    res.json(workspaceService.getAgentContext(String(req.params.agentId)));
  });
  router.post("/agents/:agentId/chat", json, (req, res) => {
    try {
      const agentId = String(req.params.agentId ?? "").trim();
      if (!agentId) {
        res.status(400).json({ error: "Agent id is required." });
        return;
      }
      const folder = portal.folders.list().find((entry) => entry.kind === "agent" && entry.name === agentId);
      if (!folder) {
        res.status(404).json({ error: `Agent '${agentId}' has no home folder in the portal.` });
        return;
      }
      const title = typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title.trim() : `Direct: ${agentId}`;
      const chat = portal.chats.start({ folder: folder.path, title });
      const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
      if (message) {
        void portal.chats.prompt(chat.id, message).catch((error) => {
          portal.log(`direct agent chat prompt failed (${chat.id}): ${errorMessage(error)}`);
        });
      }
      res.json({ chatId: chat.id, workspace: folder.path });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/agents/:agentId/quick-task", json, (req, res) => {
    try {
      const agentId = String(req.params.agentId ?? "").trim();
      const organizationId = String(req.body?.organizationId ?? "").trim();
      const title = String(req.body?.title ?? "").trim();
      const description = typeof req.body?.description === "string" ? req.body.description.trim() : void 0;
      const projectId = typeof req.body?.projectId === "string" && req.body.projectId.trim() ? req.body.projectId.trim() : void 0;
      const reviewerAgent = typeof req.body?.reviewerAgent === "string" && req.body.reviewerAgent.trim() ? req.body.reviewerAgent.trim() : void 0;
      const startNow = req.body?.startNow !== false;
      if (!agentId) {
        res.status(400).json({ error: "Agent id is required." });
        return;
      }
      if (!organizationId) {
        res.status(400).json({ error: "organizationId is required." });
        return;
      }
      const task = workspaceService.createTask({
        organizationId,
        projectId,
        title: title || `Task for ${agentId}`,
        description,
        assigneeAgentId: agentId,
        reviewerAgentId: reviewerAgent
      });
      let started = false;
      if (startNow && task.assigneeAgentId && task.reviewerAgentId) {
        started = true;
        void workspaceService.startTask(task.id).catch((error) => {
          portal.log(`quick-task start failed (${task.id}): ${errorMessage(error)}`);
        });
      }
      res.json({ task, started });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/workspaces", (_req, res) => {
    const folders = portal.folders.list().map((folder) => {
      let chats = [];
      try {
        chats = portal.chats.inFolder(folder.path).map((chat) => ({ id: chat.id, title: chat.title, status: chat.status }));
      } catch {
        chats = [];
      }
      return {
        name: folder.name,
        path: folder.path,
        kind: folder.kind,
        home: Boolean(folder.home),
        newChats: Boolean(folder.newChats),
        chats
      };
    });
    res.json({ folders });
  });
  router.post("/workspaces/order", json, (req, res) => {
    try {
      const organizationId = String(req.body?.organizationId ?? "");
      const order = req.body?.order;
      if (!Array.isArray(order) || !order.every((entry) => typeof entry === "string")) {
        res.status(400).json({ error: "order must be an array of folder paths." });
        return;
      }
      if (!workspaceService.getOrganization(organizationId)) {
        res.status(404).json({ error: "Unknown organization." });
        return;
      }
      store.setFolderOrder(organizationId, order);
      res.json({ saved: order.length });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/workspaces/order", (req, res) => {
    const organizationId = String(req.query.organizationId ?? "");
    res.json({ order: store.getFolderOrder(organizationId) });
  });
  router.get("/organizations", (_req, res) => {
    res.json({ organizations: workspaceService.listOrganizations() });
  });
  router.get("/organizations/:id/audit", (req, res) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 150;
      res.json({ events: workspaceService.listOrganizationAudit(String(req.params.id), Number.isFinite(limit) ? limit : 150) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/organizations/:id/overview", (req, res) => {
    const orgId = String(req.params.id);
    const organization = workspaceService.getOrganization(orgId);
    if (!organization) {
      res.status(404).json({ error: "Unknown organization." });
      return;
    }
    const departments = workspaceService.listDepartments(orgId);
    const memberships = workspaceService.listOrganizationMemberships(orgId);
    const projects = workspaceService.listProjects(orgId);
    const projectMemberships = workspaceService.listOrganizationProjectMemberships(orgId);
    const missions = workspaceService.listMissions({ organizationId: orgId });
    const tasks = workspaceService.listTasks({ organizationId: orgId });
    const taskIds = new Set(tasks.map((task) => task.id));
    const dispatches = service.listDispatches().filter((dispatch) => dispatch.taskId && taskIds.has(dispatch.taskId));
    const approvals = workspaceService.listApprovals({ organizationId: orgId });
    const agentBudgets = workspaceService.listAgentBudgets(orgId);
    const routines = workspaceService.listRoutines(orgId);
    res.json({
      organization,
      departments,
      memberships,
      projects,
      projectMemberships,
      missions,
      tasks,
      dispatches,
      approvals,
      agentBudgets,
      routines
    });
  });
  router.post("/organizations", json, (req, res) => {
    try {
      const org = workspaceService.createOrganization(String(req.body?.name ?? ""), req.body?.description);
      res.json({ organization: org });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/organizations/:id", json, (req, res) => {
    try {
      const body = requireBody(req.body);
      const org = workspaceService.updateOrganization(String(req.params.id), {
        name: body.name,
        description: body.description,
        state: body.state
      });
      res.json({ organization: org });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/organizations/:id/departments", (req, res) => {
    res.json({ departments: workspaceService.listDepartments(String(req.params.id)) });
  });
  router.post("/organizations/:id/departments", json, (req, res) => {
    try {
      const department = workspaceService.createDepartment(
        String(req.params.id),
        String(req.body?.name ?? ""),
        req.body?.purpose,
        req.body?.managerAgent,
        req.body?.parentDepartmentId
      );
      res.json({ department });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/departments/:id", json, (req, res) => {
    try {
      const body = requireBody(req.body);
      const department = workspaceService.updateDepartment(String(req.params.id), {
        name: body.name,
        purpose: body.purpose,
        managerAgentId: body.managerAgent,
        parentDepartmentId: body.parentDepartmentId,
        state: body.state
      });
      res.json({ department });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/departments/:id", (req, res) => {
    try {
      workspaceService.deleteDepartment(String(req.params.id));
      res.json({ deleted: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/departments/:id/members", (req, res) => {
    res.json({ memberships: workspaceService.listMemberships(String(req.params.id)) });
  });
  router.post("/departments/:id/members", json, (req, res) => {
    try {
      const membership = workspaceService.addMembership(
        String(req.body?.agentId ?? ""),
        String(req.params.id),
        req.body?.role,
        req.body?.description,
        { reportsToAgentId: req.body?.reportsToAgent }
      );
      res.json({ membership });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/organizations/:id/members", json, (req, res) => {
    try {
      const membership = workspaceService.addMembership(
        String(req.body?.agentId ?? ""),
        null,
        req.body?.role,
        req.body?.description,
        { organizationId: String(req.params.id), reportsToAgentId: req.body?.reportsToAgent }
      );
      res.json({ membership });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/memberships/:id", json, (req, res) => {
    try {
      const membership = workspaceService.updateMembership(String(req.params.id), {
        role: req.body?.role,
        description: req.body?.description,
        reportsToAgentId: req.body?.reportsToAgent,
        departmentId: req.body?.departmentId
      });
      res.json({ membership });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/memberships/:id", (req, res) => {
    try {
      workspaceService.removeMembership(String(req.params.id));
      res.json({ removed: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/projects", (req, res) => {
    res.json({ projects: workspaceService.listProjects(req.query.organizationId ? String(req.query.organizationId) : void 0) });
  });
  router.post("/projects", json, (req, res) => {
    try {
      const project = workspaceService.createProject(
        String(req.body?.organizationId ?? ""),
        String(req.body?.name ?? ""),
        String(req.body?.departmentId ?? ""),
        req.body?.workspaceRef,
        req.body?.description
      );
      res.json({ project });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/projects/:id", json, (req, res) => {
    try {
      const body = requireBody(req.body);
      const project = workspaceService.updateProject(String(req.params.id), {
        name: body.name,
        description: body.description,
        responsibleDepartmentId: body.departmentId,
        workspaceRef: body.workspaceRef,
        state: body.state
      });
      res.json({ project });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/projects/:id", (req, res) => {
    try {
      workspaceService.deleteProject(String(req.params.id));
      res.json({ deleted: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/projects/:id/members", (req, res) => {
    res.json({ memberships: workspaceService.listProjectMemberships(String(req.params.id)) });
  });
  router.post("/projects/:id/members", json, (req, res) => {
    try {
      const membership = workspaceService.addProjectMembership(
        String(req.params.id),
        String(req.body?.agentId ?? ""),
        req.body?.role,
        req.body?.description
      );
      res.json({ membership });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/project-memberships/:id", json, (req, res) => {
    try {
      const membership = workspaceService.updateProjectMembership(String(req.params.id), {
        role: req.body?.role,
        description: req.body?.description
      });
      res.json({ membership });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/project-memberships/:id", (req, res) => {
    try {
      workspaceService.removeProjectMembership(String(req.params.id));
      res.json({ removed: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/missions", (req, res) => {
    res.json({
      missions: workspaceService.listMissions({
        organizationId: req.query.organizationId ? String(req.query.organizationId) : void 0,
        departmentId: req.query.departmentId ? String(req.query.departmentId) : void 0,
        projectId: req.query.projectId ? String(req.query.projectId) : void 0,
        state: req.query.state ? String(req.query.state) : void 0
      })
    });
  });
  router.post("/missions", json, (req, res) => {
    try {
      const mission = workspaceService.createMission({
        organizationId: String(req.body?.organizationId ?? ""),
        departmentId: req.body?.departmentId,
        projectId: req.body?.projectId,
        title: String(req.body?.title ?? ""),
        goal: String(req.body?.goal ?? ""),
        acceptanceCriteria: req.body?.acceptanceCriteria,
        managerAgentId: req.body?.managerAgent,
        maxTasks: typeof req.body?.maxTasks === "number" ? req.body.maxTasks : void 0,
        maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : void 0,
        requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : void 0,
        budgetTokens: typeof req.body?.budgetTokens === "number" ? req.body.budgetTokens : void 0
      });
      res.json({ mission });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/missions/:id", json, (req, res) => {
    try {
      const body = requireBody(req.body);
      const mission = workspaceService.updateMission(String(req.params.id), {
        title: body.title,
        goal: body.goal,
        acceptanceCriteria: body.acceptanceCriteria,
        departmentId: body.departmentId,
        projectId: body.projectId,
        managerAgentId: body.managerAgent,
        state: body.state,
        maxTasks: typeof body.maxTasks === "number" ? body.maxTasks : void 0,
        maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : void 0,
        summary: body.summary,
        requireApproval: typeof body.requireApproval === "boolean" ? body.requireApproval : void 0,
        budgetTokens: body.budgetTokens === null ? null : typeof body.budgetTokens === "number" ? body.budgetTokens : void 0
      });
      res.json({ mission });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/missions/:id/run", json, async (req, res) => {
    try {
      const maxSteps = typeof req.body?.maxSteps === "number" ? req.body.maxSteps : void 0;
      const result = await workspaceService.runMission(String(req.params.id), { maxSteps });
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/missions/:id", (req, res) => {
    try {
      workspaceService.deleteMission(String(req.params.id));
      res.json({ deleted: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/tasks", (req, res) => {
    res.json({
      tasks: workspaceService.listTasks({
        organizationId: req.query.organizationId ? String(req.query.organizationId) : void 0,
        projectId: req.query.projectId ? String(req.query.projectId) : void 0,
        missionId: req.query.missionId ? String(req.query.missionId) : void 0,
        state: req.query.state ? String(req.query.state) : void 0
      })
    });
  });
  router.post("/tasks", json, (req, res) => {
    try {
      const task = workspaceService.createTask({
        organizationId: String(req.body?.organizationId ?? ""),
        projectId: req.body?.projectId,
        missionId: req.body?.missionId,
        title: String(req.body?.title ?? ""),
        description: req.body?.description,
        assigneeAgentId: req.body?.assigneeAgent,
        reviewerAgentId: req.body?.reviewerAgent,
        workspace: req.body?.workspace,
        dependsOnTaskId: req.body?.dependsOnTaskId,
        maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : void 0,
        requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : void 0
      });
      res.json({ task });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/tasks/:id", (req, res) => {
    const task = workspaceService.getTask(String(req.params.id));
    if (!task) {
      res.status(404).json({ error: "Unknown task." });
      return;
    }
    res.json({
      task,
      nextRequiredAction: workspaceService.nextRequiredAction(task),
      reviews: workspaceService.listTaskReviews(task.id),
      dispatches: store.listDispatchesByTask(task.id),
      audit: workspaceService.listAudit("task", task.id)
    });
  });
  router.post("/tasks/:id/assign", json, (req, res) => {
    try {
      const task = workspaceService.assignTask(String(req.params.id), {
        assigneeAgentId: req.body?.assigneeAgent,
        reviewerAgentId: req.body?.reviewerAgent,
        projectId: req.body?.projectId,
        missionId: req.body?.missionId,
        workspace: req.body?.workspace,
        dependsOnTaskId: req.body?.dependsOnTaskId,
        maxRetries: typeof req.body?.maxRetries === "number" ? req.body.maxRetries : void 0,
        requireApproval: typeof req.body?.requireApproval === "boolean" ? req.body.requireApproval : void 0
      });
      res.json({ task });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/tasks/:id/start", json, async (req, res) => {
    try {
      const result = await workspaceService.startTask(String(req.params.id), req.body?.prompt);
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/tasks/:id/review", json, (req, res) => {
    try {
      const decision = String(req.body?.decision ?? "");
      if (!["accept", "request_changes", "block"].includes(decision)) {
        res.status(400).json({ error: "Invalid decision." });
        return;
      }
      const review = workspaceService.submitReview(
        String(req.params.id),
        String(req.body?.reviewerAgent ?? ""),
        decision,
        req.body?.note
      );
      res.json({ review });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/tasks/:id/transition", json, (req, res) => {
    try {
      const task = workspaceService.transitionTask(
        String(req.params.id),
        String(req.body?.to ?? ""),
        req.body?.reason
      );
      res.json({ task });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/tasks/:id", (req, res) => {
    try {
      workspaceService.deleteTask(String(req.params.id));
      res.json({ deleted: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/dispatches", (_req, res) => {
    res.json({ dispatches: service.listDispatches() });
  });
  router.get("/dispatches/:id", (req, res) => {
    const record = service.getDispatch(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "Unknown dispatch." });
      return;
    }
    res.json({ dispatch: record });
  });
  router.post("/dispatches/:id/stop", async (req, res) => {
    try {
      const stopped = await service.stop(String(req.params.id));
      const record = stopped ? await service.waitUntilSettled(String(req.params.id), 1e4) : service.getDispatch(String(req.params.id));
      res.json({ stopRequested: stopped, dispatch: record ?? null });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/dispatches/:id/resolve", json, (req, res) => {
    try {
      const resolution = String(req.body?.resolution ?? "");
      if (resolution !== "failed" && resolution !== "stopped") {
        res.status(400).json({ error: "resolution must be 'failed' or 'stopped'." });
        return;
      }
      const actor = portal.http.person?.(req)?.name;
      const dispatch = workspaceService.resolveDispatch(String(req.params.id), resolution, req.body?.note, actor);
      res.json({ dispatch });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/export", (_req, res) => {
    res.json(workspaceService.exportSnapshot());
  });
  router.post("/restore", json, (req, res) => {
    try {
      const actor = portal.http.person?.(req)?.name;
      const result = workspaceService.restoreSnapshot(req.body, actor);
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/diagnostics", (req, res) => {
    const orgId = req.query.organizationId ? String(req.query.organizationId) : void 0;
    res.json(workspaceService.getDiagnostics(orgId));
  });
  router.get("/organizations/:id/approvals", (req, res) => {
    const state = req.query.state ? String(req.query.state) : void 0;
    res.json({ approvals: workspaceService.listApprovals({ organizationId: String(req.params.id), state }) });
  });
  router.post("/organizations/:id/approvals", json, (req, res) => {
    try {
      const actor = portal.http.person?.(req)?.name;
      const approval = workspaceService.requestApproval({
        organizationId: String(req.params.id),
        entityType: String(req.body?.entityType ?? "custom"),
        entityId: String(req.body?.entityId ?? "manual"),
        action: String(req.body?.action ?? "manual_gate"),
        title: String(req.body?.title ?? ""),
        details: req.body?.details,
        requiredApprover: req.body?.requiredApprover,
        requestedBy: actor
      });
      res.json({ approval });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/approvals/:id/decide", json, (req, res) => {
    try {
      const actor = portal.http.person?.(req)?.name;
      const decision = String(req.body?.decision ?? "");
      const approval = workspaceService.decideApproval(String(req.params.id), decision, req.body?.note, actor);
      res.json({ approval });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/organizations/:id/budgets", (req, res) => {
    res.json({ budgets: workspaceService.listAgentBudgets(String(req.params.id)) });
  });
  router.post("/organizations/:id/budgets", json, (req, res) => {
    try {
      const maxTokens = req.body?.maxTokens === null || req.body?.maxTokens === "" ? null : Number(req.body?.maxTokens);
      const budget = workspaceService.setAgentBudget(String(req.params.id), String(req.body?.agentId ?? ""), maxTokens);
      res.json({ budget });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.get("/organizations/:id/routines", (req, res) => {
    res.json({ routines: workspaceService.listRoutines(String(req.params.id)) });
  });
  router.post("/organizations/:id/routines", json, (req, res) => {
    try {
      const routine = workspaceService.createRoutine({
        organizationId: String(req.params.id),
        departmentId: req.body?.departmentId,
        projectId: req.body?.projectId,
        title: String(req.body?.title ?? ""),
        prompt: String(req.body?.prompt ?? ""),
        assigneeAgentId: String(req.body?.assigneeAgentId ?? ""),
        reviewerAgentId: String(req.body?.reviewerAgentId ?? ""),
        intervalMinutes: Number(req.body?.intervalMinutes ?? 60),
        enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : true
      });
      res.json({ routine });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.patch("/routines/:id", json, (req, res) => {
    try {
      const body = requireBody(req.body);
      const routine = workspaceService.updateRoutine(String(req.params.id), {
        title: body.title,
        prompt: body.prompt,
        assigneeAgentId: body.assigneeAgentId,
        reviewerAgentId: body.reviewerAgentId,
        intervalMinutes: typeof body.intervalMinutes === "number" ? body.intervalMinutes : void 0,
        enabled: typeof body.enabled === "boolean" ? body.enabled : void 0
      });
      res.json({ routine });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.delete("/routines/:id", (req, res) => {
    try {
      workspaceService.deleteRoutine(String(req.params.id));
      res.json({ deleted: String(req.params.id) });
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  router.post("/routines/:id/run", async (req, res) => {
    try {
      const result = await workspaceService.runRoutine(String(req.params.id), true);
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });
  const routineTimer = setInterval(() => {
    void workspaceService.tickDueRoutines();
  }, 6e4);
  routineTimer.unref();
  portal.log(`pithagoras-org server half started (dataDir=${dataDir})`);
}
function requireBody(body) {
  if (!body || typeof body !== "object") {
    throw new Error("Missing or invalid JSON request body.");
  }
  return body;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
export {
  server_default as default
};
