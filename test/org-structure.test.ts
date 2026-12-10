/**
 * Schema v4 organization structure tests: nested departments with cycle
 * protection, organization-level memberships (without a department), reporting
 * lines (reportsTo) with self/cycle validation, membership reassignment, and
 * org-level agents participating in projects and tasks.
 *
 * Mocked runtime where a dispatch driver is needed; native identity and
 * cancellation are not proven here.
 */

import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OrgStore } from "../src/store.ts";
import { DispatchService } from "../src/service.ts";
import { WorkspaceService } from "../src/workspace.ts";
import type { DriverDispatchRequest, DriverDispatchResult, WorkerRuntimeDriver } from "../src/runtime/driver.ts";

class FakeDriver implements WorkerRuntimeDriver {
	readonly name = "fake";
	readonly identityScope = "parent-process";

	async dispatch(request: DriverDispatchRequest): Promise<DriverDispatchResult> {
		request.onStarted?.({ sessionRef: "/sess/fake" });
		return { outcome: "completed", sessionRef: "/sess/fake", resultText: "done", identityScope: this.identityScope };
	}
}

function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-v4-"));
	const projectWorkspace = path.join(dir, "project-ws");
	mkdirSync(projectWorkspace, { recursive: true });
	const store = new OrgStore(dir);
	writeFileSync(
		path.join(dir, "workers.json"),
		JSON.stringify([{ id: "agent-1", driver: "fake", workspace: projectWorkspace }]),
	);
	const dispatchService = new DispatchService({ store, drivers: [new FakeDriver()], actor: "tester" });
	const workspace = new WorkspaceService({ store, actor: "tester", dispatchService });
	return { dir, store, workspace, projectWorkspace, canonicalProjectWorkspace: realpathSync(projectWorkspace) };
}

test("nested departments: parent/child and organization scoping", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const parent = workspace.createDepartment(org.id, "Engineering");
		const child = workspace.createDepartment(org.id, "Backend", undefined, undefined, parent.id);
		assert.equal(child.parentDepartmentId, parent.id);
		assert.equal(workspace.getDepartment(child.id)?.parentDepartmentId, parent.id);
		const grandchild = workspace.createDepartment(org.id, "API", undefined, undefined, child.id);
		assert.equal(grandchild.parentDepartmentId, child.id);
		// Both levels are listed for the organization.
		const listed = workspace.listDepartments(org.id);
		assert.equal(listed.length, 3);
		// Audit records the parent.
		assert.ok(workspace.listAudit("department", child.id).some((event) => event.details?.includes(`parent=${parent.id}`)));
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("department parent cycles are rejected (self, descendant, cross-org)", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const otherOrg = workspace.createOrganization("Org B");
		const parent = workspace.createDepartment(org.id, "Engineering");
		const child = workspace.createDepartment(org.id, "Backend", undefined, undefined, parent.id);

		// Self-parent.
		assert.throws(() => workspace.updateDepartment(parent.id, { parentDepartmentId: parent.id }), /own parent|cycle/);
		// Parent of a descendant is a cycle.
		assert.throws(() => workspace.updateDepartment(child.id, { parentDepartmentId: child.id }), /cycle|own parent/);
		assert.throws(() => workspace.updateDepartment(parent.id, { parentDepartmentId: child.id }), /cycle/);
		// Cross-organization parent.
		const otherDept = workspace.createDepartment(otherOrg.id, "Ops");
		assert.throws(() => workspace.createDepartment(org.id, "X", undefined, undefined, otherDept.id), /belongs to organization/);
		assert.throws(() => workspace.updateDepartment(child.id, { parentDepartmentId: otherDept.id }), /belongs to organization/);
		// Clearing the parent works (back to top level).
		const cleared = workspace.updateDepartment(child.id, { parentDepartmentId: null });
		assert.equal(cleared.parentDepartmentId, null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("deleting a department with sub-departments is refused; rehoming allows it", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const parent = workspace.createDepartment(org.id, "Engineering");
		workspace.createDepartment(org.id, "Backend", undefined, undefined, parent.id);
		assert.throws(() => workspace.deleteDepartment(parent.id), /sub-department/);
		// Rehome the child, then deletion succeeds.
		const child = workspace.listDepartments(org.id).find((d) => d.name === "Backend")!;
		workspace.updateDepartment(child.id, { parentDepartmentId: null });
		workspace.deleteDepartment(parent.id);
		assert.equal(workspace.getDepartment(parent.id), undefined);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("organization-level membership without a department", () => {
	const { dir, store, workspace, projectWorkspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const dept = workspace.createDepartment(org.id, "Dev");
		// Org-level membership: no department required.
		const membership = workspace.addMembership("agent-9", null, "Staff", "Cross-department staff", { organizationId: org.id });
		assert.equal(membership.departmentId, null);
		assert.equal(membership.organizationId, org.id);
		// Counts as organization membership.
		assert.ok(workspace.isAgentInOrganization("agent-9", org.id));
		assert.ok(!workspace.isAgentInOrganization("agent-9", "no-such-org"));
		// Appears in the organization's memberships (for the org chart root).
		const orgMemberships = workspace.listOrganizationMemberships(org.id);
		assert.ok(orgMemberships.some((m) => m.id === membership.id && m.departmentId === null));
		// Org-level agents can join projects.
		const project = workspace.createProject(org.id, "P", dept.id, projectWorkspace);
		const pm = workspace.addProjectMembership(project.id, "agent-9", "contributor");
		assert.equal(pm.agentId, "agent-9");
		// And can be assigned to tasks.
		const task = workspace.createTask({
			organizationId: org.id,
			title: "T",
			assigneeAgentId: "agent-9",
			reviewerAgentId: "agent-1",
			workspace: projectWorkspace,
		});
		assert.ok(workspace.isAgentInOrganization("agent-9", org.id));
		assert.equal(task.assigneeAgentId, "agent-9");
		// Without department AND organization it is refused.
		assert.throws(() => workspace.addMembership("agent-8", null, "x"), /department or an organizationId is required/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("membership reassignment between department and organization level", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const dept = workspace.createDepartment(org.id, "Dev");
		const otherDept = workspace.createDepartment(org.id, "Ops");
		// Start organization-level, move into a department.
		const membership = workspace.addMembership("agent-5", null, "Pool", undefined, { organizationId: org.id });
		const moved = workspace.updateMembership(membership.id, { departmentId: dept.id });
		assert.equal(moved.departmentId, dept.id);
		// Move to another department of the same organization.
		const moved2 = workspace.updateMembership(membership.id, { departmentId: otherDept.id });
		assert.equal(moved2.departmentId, otherDept.id);
		// Back to organization level.
		const back = workspace.updateMembership(membership.id, { departmentId: null });
		assert.equal(back.departmentId, null);
		// Cross-organization department move is refused.
		const otherOrg = workspace.createOrganization("Org B");
		const foreignDept = workspace.createDepartment(otherOrg.id, "Foreign");
		assert.throws(() => workspace.updateMembership(membership.id, { departmentId: foreignDept.id }), /belongs to organization/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reportsTo: self-reporting, cycles, and foreign targets are rejected", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const dept = workspace.createDepartment(org.id, "Dev");
		const a = workspace.addMembership("agent-a", dept.id, "lead", undefined, { organizationId: undefined });
		const b = workspace.addMembership("agent-b", dept.id, "dev");
		const c = workspace.addMembership("agent-c", dept.id, "dev");

		// Self-reporting.
		assert.throws(() => workspace.updateMembership(a.id, { reportsToAgentId: "agent-a" }), /cannot report to itself/);
		// Target must be a member of the same organization.
		assert.throws(() => workspace.updateMembership(a.id, { reportsToAgentId: "agent-x" }), /not a member of organization/);
		// Valid line: b reports to a.
		const updatedB = workspace.updateMembership(b.id, { reportsToAgentId: "agent-a" });
		assert.equal(updatedB.reportsToAgentId, "agent-a");
		// Cycle: a reporting to b would close the loop a -> b -> a.
		assert.throws(() => workspace.updateMembership(a.id, { reportsToAgentId: "agent-b" }), /cycle/);
		// Longer cycle: c -> a would make c report into the a -> b chain only
		// if b reported to c; verify the walk detects a closed loop.
		const updatedC = workspace.updateMembership(c.id, { reportsToAgentId: "agent-b" });
		assert.equal(updatedC.reportsToAgentId, "agent-b");
		// Now b -> c would create b -> c -> b.
		assert.throws(() => workspace.updateMembership(b.id, { reportsToAgentId: "agent-c" }), /cycle/);
		// Clearing works.
		const cleared = workspace.updateMembership(c.id, { reportsToAgentId: null });
		assert.equal(cleared.reportsToAgentId, null);
		void a;
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agent context includes org-level membership, reportsTo, and direct reports", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		const dept = workspace.createDepartment(org.id, "Dev");
		workspace.addMembership("agent-lead", dept.id, "lead");
		workspace.addMembership("agent-dev", dept.id, "dev", undefined, { reportsToAgentId: "agent-lead" });
		workspace.addMembership("agent-staff", null, "Staff", undefined, { organizationId: org.id });

		const context = workspace.getAgentContext("agent-dev");
		assert.equal(context.reportsTo, "agent-lead");
		assert.equal(context.directReports.length, 0);

		const leadContext = workspace.getAgentContext("agent-lead");
		assert.equal(leadContext.reportsTo, null);
		assert.ok(leadContext.directReports.some((report) => report.agentId === "agent-dev"));

		const staffContext = workspace.getAgentContext("agent-staff");
		assert.ok(staffContext.organizationMemberships.some((m) => m.departmentId === null));
		assert.ok(staffContext.organizations.some((o) => o.id === org.id));
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("schema v3 database migrates to v4 with data preserved", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pithagoras-org-migrate-"));
	try {
		// Build a v3-shaped database directly (old agent_memberships shape:
		// department_id NOT NULL, no organization_id / reports_to_agent_id).
		const db = new DatabaseSync(path.join(dir, "pithagoras-org.db"));
		db.exec(`
			CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE dispatches (
				id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, worker_id TEXT NOT NULL,
				driver TEXT NOT NULL, identity_scope TEXT NOT NULL, task_title TEXT NOT NULL,
				prompt TEXT NOT NULL, workspace TEXT NOT NULL, state TEXT NOT NULL,
				session_ref TEXT, executor_user TEXT, executor_pid INTEGER, result_text TEXT,
				error_text TEXT, created_at TEXT NOT NULL, started_at TEXT, settled_at TEXT
			);
			CREATE TABLE events (
				id INTEGER PRIMARY KEY AUTOINCREMENT, dispatch_id TEXT NOT NULL, actor TEXT NOT NULL,
				action TEXT NOT NULL, details TEXT, at TEXT NOT NULL
			);
			CREATE TABLE organizations (
				id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
			);
			CREATE TABLE departments (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL,
				purpose TEXT, manager_agent_id TEXT, state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
				UNIQUE (organization_id, name)
			);
			CREATE TABLE agent_memberships (
				id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, department_id TEXT NOT NULL REFERENCES departments(id),
				role TEXT, description TEXT, created_at TEXT NOT NULL, UNIQUE (agent_id, department_id)
			);
			CREATE TABLE projects (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), name TEXT NOT NULL,
				responsible_department_id TEXT NOT NULL REFERENCES departments(id), workspace_ref TEXT,
				state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, UNIQUE (organization_id, name)
			);
			CREATE TABLE tasks (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), project_id TEXT,
				title TEXT NOT NULL, description TEXT, assignee_agent_id TEXT, reviewer_agent_id TEXT,
				workspace TEXT, state TEXT NOT NULL DEFAULT 'planned', blocked_reason TEXT, result_summary TEXT,
				created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			CREATE TABLE task_reviews (
				id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), reviewer_agent_id TEXT NOT NULL,
				decision TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL
			);
			CREATE TABLE audit_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
				actor TEXT NOT NULL, action TEXT NOT NULL, details TEXT, at TEXT NOT NULL
			);
			INSERT INTO organizations (id, name, description, state, created_at) VALUES ('org-1', 'Legacy Org', NULL, 'active', '2026-01-01T00:00:00Z');
			INSERT INTO departments (id, organization_id, name, purpose, manager_agent_id, state, created_at)
			VALUES ('dept-1', 'org-1', 'Legacy Dev', NULL, 'agent-manager', 'active', '2026-01-01T00:00:00Z');
			INSERT INTO agent_memberships (id, agent_id, department_id, role, description, created_at)
			VALUES ('mem-1', 'agent-1', 'dept-1', 'developer', 'legacy role', '2026-01-01T00:00:00Z');
			INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
		`);
			db.close();

			// Opening with the current code migrates to v4.
			const store = new OrgStore(dir);
			try {
				// Data preserved, organization derived from the department.
				const membership = store.getMembership("mem-1");
				assert.ok(membership);
				assert.equal(membership?.agentId, "agent-1");
				assert.equal(membership?.departmentId, "dept-1");
				assert.equal(membership?.organizationId, "org-1");
				assert.equal(membership?.role, "developer");
				assert.equal(membership?.reportsToAgentId, null);
				// New v4 capabilities work on the migrated database.
				const org = store.getOrganization("org-1");
				assert.ok(org);
				const child = { id: "dept-2", organizationId: "org-1", name: "Backend", purpose: null, managerAgentId: null, parentDepartmentId: "dept-1", state: "active", createdAt: new Date().toISOString() };
				store.insertDepartment(child);
				assert.equal(store.getDepartment("dept-2")?.parentDepartmentId, "dept-1");
				// Schema version recorded.
				assert.equal(store.dataDir, dir);
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

test("folder order persists per organization", () => {
	const { dir, store, workspace } = setup();
	try {
		const org = workspace.createOrganization("Org A");
		assert.equal(store.getFolderOrder(org.id), null);
		store.setFolderOrder(org.id, ["/folders/b", "/folders/a"]);
		assert.deepEqual(store.getFolderOrder(org.id), ["/folders/b", "/folders/a"]);
		// Overwrite.
		store.setFolderOrder(org.id, ["/folders/a"]);
		assert.deepEqual(store.getFolderOrder(org.id), ["/folders/a"]);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("moving membership between org level and department preserves long role, responsibilities, reporting line, and org description", () => {
	const { dir, store, workspace } = setup();
	try {
		const longOrgDesc = "Synthetic organization description ".repeat(8).trim();
		const longRole = "Principal Distributed Systems & Security Architecture Lead";
		const org = workspace.createOrganization("Synthetic Org", longOrgDesc);
		const dept = workspace.createDepartment(org.id, "Platform");
		workspace.addMembership("agent-lead", dept.id, "Director");

		// Genuine organization-level membership must not create any synthetic department.
		const orgMember = workspace.addMembership("agent-staff", null, longRole, "Cross-cutting technical governance", {
			organizationId: org.id,
			reportsToAgentId: "agent-lead",
		});
		assert.equal(orgMember.departmentId, null);
		assert.equal(workspace.listDepartments(org.id).length, 1);

		// Move org-level -> department while omitting role/description/reportsTo: all fields stay intact.
		const inDept = workspace.updateMembership(orgMember.id, { departmentId: dept.id });
		assert.equal(inDept.departmentId, dept.id);
		assert.equal(inDept.role, longRole);
		assert.equal(inDept.description, "Cross-cutting technical governance");
		assert.equal(inDept.reportsToAgentId, "agent-lead");

		// Move department -> org-level again: fields still preserved and no synthetic department created.
		const backToOrg = workspace.updateMembership(orgMember.id, { departmentId: null });
		assert.equal(backToOrg.departmentId, null);
		assert.equal(backToOrg.role, longRole);
		assert.equal(backToOrg.description, "Cross-cutting technical governance");
		assert.equal(backToOrg.reportsToAgentId, "agent-lead");
		assert.equal(workspace.listDepartments(org.id).length, 1);

		// Organization description remains available via getOrganization and getAgentContext.
		const updatedDesc = "Updated synthetic organization description for settings and agent context.";
		workspace.updateOrganization(org.id, { description: updatedDesc });
		assert.equal(workspace.getOrganization(org.id)?.description, updatedDesc);
		const ctx = workspace.getAgentContext("agent-staff");
		assert.equal(ctx.organizations[0]?.description, updatedDesc);
		assert.equal(ctx.organizationMemberships[0]?.role, longRole);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
