/**
 * pithagoras-org browser half (Pithagoras portal extension).
 *
 * Organization-first workspace inspired by Paperclip, integrated natively into
 * Pithagoras via `@pithagoras/extension-api`:
 * - Visual Org Chart tree (Organization -> Departments -> Manager, Team & Roles -> Projects & Missions)
 * - Departments & Agent Roster (assign real Pithagoras agents with roles & responsibilities)
 * - Projects (responsible department, real Pithagoras workspace folders, assigned project team)
 * - Missions / Goals (per organization, department, or project with progress tracking)
 * - Tasks & Independent Reviews (contextualized inside projects & missions)
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { Portal } from "@pithagoras/extension-api";
import "./client.css";

interface PortalAgent {
	id: string;
	name: string;
	path: string;
	home: boolean;
	newChats: boolean;
}

interface PortalFolder {
	name: string;
	path: string;
}

interface PortalResources {
	agents: PortalAgent[];
	projectFolders: PortalFolder[];
}

interface Organization {
	id: string;
	name: string;
	description: string | null;
	state: string;
	createdAt: string;
}

interface Department {
	id: string;
	organizationId: string;
	name: string;
	purpose: string | null;
	managerAgentId: string | null;
	parentDepartmentId: string | null;
	state: string;
	createdAt: string;
}

interface Membership {
	id: string;
	agentId: string;
	/** Always set server-side; null only for legacy rows. */
	organizationId: string | null;
	/** Null for organization-level memberships (staff / exec / org pool). */
	departmentId: string | null;
	role: string | null;
	description: string | null;
	reportsToAgentId: string | null;
	createdAt: string;
}

interface WorkspaceFolder {
	name: string;
	path: string;
	kind: "agent" | "project" | "chat";
	home: boolean;
	newChats: boolean;
	chats: Array<{ id: string; title: string; status: string }>;
}

interface Project {
	id: string;
	organizationId: string;
	name: string;
	description: string | null;
	responsibleDepartmentId: string;
	workspaceRef: string | null;
	state: string;
	createdAt: string;
}

interface ProjectMembership {
	id: string;
	projectId: string;
	agentId: string;
	role: string | null;
	description: string | null;
	createdAt: string;
}

interface Mission {
	id: string;
	organizationId: string;
	departmentId: string | null;
	projectId: string | null;
	title: string;
	goal: string;
	acceptanceCriteria: string | null;
	managerAgentId: string | null;
	state: "active" | "paused" | "blocked" | "completed" | "stopped";
	maxTasks?: number;
	maxRetries?: number;
	summary?: string | null;
	requireApproval?: boolean;
	budgetTokens?: number | null;
	usedTokens?: number;
	createdAt: string;
	updatedAt: string;
}

interface Task {
	id: string;
	organizationId: string;
	projectId: string | null;
	missionId: string | null;
	title: string;
	description: string | null;
	state: string;
	assigneeAgentId: string | null;
	reviewerAgentId: string | null;
	workspace: string | null;
	blockedReason: string | null;
	resultSummary: string | null;
	dependsOnTaskId?: string | null;
	attemptCount?: number;
	maxRetries?: number;
	requireApproval?: boolean;
}

interface Approval {
	id: string;
	organizationId: string;
	entityType: string;
	entityId: string;
	action: string;
	title: string;
	details: string | null;
	requestedBy: string;
	requiredApprover: string | null;
	state: "pending" | "approved" | "rejected";
	decisionNote: string | null;
	decidedBy: string | null;
	createdAt: string;
	decidedAt: string | null;
}

interface AgentBudget {
	organizationId: string;
	agentId: string;
	maxTokens: number | null;
	usedTokens: number;
	usedCostCents: number;
	updatedAt: string;
}

interface Routine {
	id: string;
	organizationId: string;
	departmentId: string | null;
	projectId: string | null;
	title: string;
	prompt: string;
	assigneeAgentId: string;
	reviewerAgentId: string;
	intervalMinutes: number;
	enabled: boolean;
	lastRunAt: string | null;
	nextRunAt: string | null;
	lastTaskId: string | null;
	createdAt: string;
	updatedAt: string;
}

interface TaskReview {
	id: string;
	reviewerAgentId: string;
	decision: string;
	note: string | null;
	createdAt: string;
}

interface DispatchRecord {
	id: string;
	state: string;
	workerId: string;
	driver: string;
	identityScope: string;
	sessionRef: string | null;
	resultText: string | null;
	errorText: string | null;
	createdAt: string;
	startedAt: string | null;
	settledAt: string | null;
	taskId: string | null;
}

interface TaskDetail {
	task: Task;
	nextRequiredAction: string | null;
	reviews: TaskReview[];
	dispatches: DispatchRecord[];
	audit: Array<{ id: number; actor: string; action: string; details: string | null; at: string }>;
}

interface OrgOverview {
	organization: Organization;
	departments: Department[];
	memberships: Membership[];
	projects: Project[];
	projectMemberships: ProjectMembership[];
	missions: Mission[];
	tasks: Task[];
	dispatches: DispatchRecord[];
	approvals?: Approval[];
	agentBudgets?: AgentBudget[];
	routines?: Routine[];
}

interface AuditEvent {
	id: number;
	entityType: string;
	entityId: string;
	actor: string;
	action: string;
	details: string | null;
	at: string;
}

type ViewTab = "chart" | "departments" | "projects" | "missions" | "tasks" | "workspaces" | "inbox" | "activity";

const TASK_STATES = ["planned", "ready", "running", "review", "done", "blocked", "cancelled"] as const;
const MANUAL_TASK_STATES = ["ready", "blocked", "cancelled"] as const;
const MISSION_STATES = ["active", "paused", "blocked", "completed", "stopped"] as const;
const ROLE_PRESETS = ["Manager", "Lead Developer", "Developer", "Reviewer / QA", "Architect", "Researcher", "Operations"] as const;

function OrgNavIcon() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<rect x="8" y="2" width="8" height="5" rx="1.2" />
			<rect x="2" y="16" width="8" height="5" rx="1.2" />
			<rect x="14" y="16" width="8" height="5" rx="1.2" />
			<path d="M12 7v4.5M6 16v-4.5h12V16" />
		</svg>
	);
}

function usePortalData<T>(portal: Portal, path: string | null) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [tick, setTick] = useState(0);

	useEffect(() => {
		if (!path) {
			setData(null);
			return;
		}
		let cancelled = false;
		setLoading(true);
		portal.api
			.json<T>(portal.api.url(path))
			.then((payload) => {
				if (!cancelled) {
					setData(payload);
					setError(null);
					setLoading(false);
				}
			})
			.catch((err: unknown) => {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : String(err));
					setLoading(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [portal, path, tick]);

	const reload = useCallback(() => setTick((v) => v + 1), []);
	return { data, error, loading, reload };
}

/** True when `candidateId` is `rootId` itself or one of its descendants. */
function isDescendantOrSelf(departments: Department[], rootId: string, candidateId: string): boolean {
	if (rootId === candidateId) return true;
	const queue = [rootId];
	const seen = new Set<string>();
	while (queue.length > 0) {
		const current = queue.shift()!;
		if (seen.has(current)) continue;
		seen.add(current);
		for (const department of departments) {
			if (department.parentDepartmentId === current) {
				if (department.id === candidateId) return true;
				queue.push(department.id);
			}
		}
	}
	return false;
}

function agentInitials(name: string): string {
	const parts = name.replace(/[-_]/g, " ").trim().split(/\s+/);
	if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`;
	return name.slice(0, 2);
}

async function confirmDeletion(portal: Portal, title: string, message?: string): Promise<boolean> {
	if (!portal.ui.asksBeforeDeleting()) return true;
	return portal.ui.confirm({
		title,
		message,
		confirmLabel: "Delete",
		danger: true,
		deletes: true,
	});
}

export default function register(portal: Portal): void {
	portal.slots.register("nav.page", {
		id: "org",
		title: "Organization",
		icon: OrgNavIcon,
		order: 60,
		component: () => <OrganizationPage portal={portal} />,
	});
}

type ModalState =
	| null
	| { kind: "create-org" }
	| { kind: "edit-org"; org: Organization }
	| { kind: "create-dept"; preselectParentDeptId?: string }
	| { kind: "edit-dept"; dept: Department }
	| { kind: "add-dept-member"; dept: Department | null; orgLevel?: boolean; preselectAgentId?: string }
	| { kind: "edit-dept-member"; dept: Department | null; membership: Membership }
	| { kind: "create-project"; preselectDeptId?: string }
	| { kind: "edit-project"; project: Project }
	| { kind: "add-project-member"; project: Project }
	| { kind: "create-mission"; preselectDeptId?: string; preselectProjectId?: string }
	| { kind: "edit-mission"; mission: Mission }
	| { kind: "create-task"; preselectProjectId?: string; preselectMissionId?: string }
	| { kind: "agent-profile"; agentId: string }
	| { kind: "quick-task"; preselectAgentId?: string }
	| { kind: "create-routine" };

function OrganizationPage({ portal }: { portal: Portal }) {
	const { PageHeader, Stat, Segments, Select, Empty, ErrorBanner, CollapsibleSection } = portal.ui;

	const [selectedOrgId, setSelectedOrgId] = useState<string | null>(() => portal.ui.storage.local.get("pithagoras-org:activeOrg"));
	const [tab, setTab] = useState<ViewTab>("chart");
	const [modal, setModal] = useState<ModalState>(null);
	const [bannerError, setBannerError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	// Filters for tasks view
	const [taskProjectFilter, setTaskProjectFilter] = useState<string>("");
	const [taskMissionFilter, setTaskMissionFilter] = useState<string>("");
	const [taskStateFilter, setTaskStateFilter] = useState<string>("");
	const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
	const [dispatchesOpen, setDispatchesOpen] = useState(false);
	const [chartMode, setChartMode] = useState<"departments" | "reporting">("departments");
	const [missionViewMode, setMissionViewMode] = useState<"missions" | "routines">("missions");
	const [collapsedDepts, setCollapsedDepts] = useState<Set<string>>(() => new Set());

	const toggleDeptCollapse = useCallback((deptId: string) => {
		setCollapsedDepts((prev) => {
			const next = new Set(prev);
			if (next.has(deptId)) next.delete(deptId);
			else next.add(deptId);
			return next;
		});
	}, []);

	const resourcesQuery = usePortalData<PortalResources>(portal, "/portal-resources");
	const orgsQuery = usePortalData<{ organizations: Organization[] }>(portal, "/organizations");

	const orgs = orgsQuery.data?.organizations ?? [];
	const activeOrgId = useMemo(() => {
		if (selectedOrgId && orgs.some((o) => o.id === selectedOrgId)) return selectedOrgId;
		return orgs[0]?.id ?? null;
	}, [selectedOrgId, orgs]);

	useEffect(() => {
		if (activeOrgId) portal.ui.storage.local.set("pithagoras-org:activeOrg", activeOrgId);
	}, [portal, activeOrgId]);

	const overviewQuery = usePortalData<OrgOverview>(portal, activeOrgId ? `/organizations/${encodeURIComponent(activeOrgId)}/overview` : null);
	const taskDetailQuery = usePortalData<TaskDetail>(portal, selectedTaskId ? `/tasks/${encodeURIComponent(selectedTaskId)}` : null);
	const auditQuery = usePortalData<{ events: AuditEvent[] }>(portal, activeOrgId && tab === "activity" ? `/organizations/${encodeURIComponent(activeOrgId)}/audit` : null);
	const diagnosticsQuery = usePortalData<{
		schemaVersion: string;
		dataDir: string;
		counts: Record<string, number>;
		activeDispatches: DispatchRecord[];
		uncertainDispatches: DispatchRecord[];
		blockedTasks: Task[];
		orphanedRunningTasks: Task[];
	}>(portal, activeOrgId && tab === "inbox" ? `/diagnostics?organizationId=${encodeURIComponent(activeOrgId)}` : null);

	const reloadAll = useCallback(() => {
		orgsQuery.reload();
		resourcesQuery.reload();
		overviewQuery.reload();
		if (selectedTaskId) taskDetailQuery.reload();
		if (tab === "activity") auditQuery.reload();
		if (tab === "inbox") diagnosticsQuery.reload();
	}, [orgsQuery, resourcesQuery, overviewQuery, selectedTaskId, taskDetailQuery, tab, auditQuery, diagnosticsQuery]);

	const apiCall = useCallback(
		async <T = unknown>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<T | null> => {
			setBusy(true);
			try {
				// Note: portal.api.json already sets Content-Type: application/json;
				// passing a lowercase content-type header would duplicate it.
				const result = await portal.api.json<T>(portal.api.url(path), {
					method,
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				});
				setBannerError(null);
				return result;
			} catch (err: unknown) {
				const bodyMsg =
					typeof err === "object" && err !== null && "body" in err && typeof (err as { body?: { error?: string } }).body?.error === "string"
						? (err as { body: { error: string } }).body.error
						: err instanceof Error
							? err.message
							: String(err);
				setBannerError(bodyMsg);
				return null;
			} finally {
				setBusy(false);
			}
		},
		[portal],
	);

	const hostAgents = resourcesQuery.data?.agents ?? [];
	const hostProjectFolders = resourcesQuery.data?.projectFolders ?? [];
	const overview = overviewQuery.data;
	const departments = overview?.departments ?? [];
	const memberships = overview?.memberships ?? [];
	const projects = overview?.projects ?? [];
	const projectMemberships = overview?.projectMemberships ?? [];
	const missions = overview?.missions ?? [];
	const tasks = overview?.tasks ?? [];
	const dispatches = overview?.dispatches ?? [];
	const approvals = overview?.approvals ?? [];
	const agentBudgets = overview?.agentBudgets ?? [];
	const routines = overview?.routines ?? [];
	const pendingApprovals = useMemo(() => approvals.filter((a) => a.state === "pending"), [approvals]);

	// Unique agent IDs assigned anywhere in this organization (departments + managers)
	const orgAgentIds = useMemo(() => {
		const ids = new Set<string>();
		for (const m of memberships) ids.add(m.agentId);
		for (const d of departments) if (d.managerAgentId) ids.add(d.managerAgentId);
		return Array.from(ids).sort();
	}, [memberships, departments]);

	// All known agent options (host-discovered agents + any custom agent IDs already in DB)
	const allKnownAgentIds = useMemo(() => {
		const ids = new Set<string>(hostAgents.map((a) => a.id));
		for (const id of orgAgentIds) ids.add(id);
		return Array.from(ids).sort();
	}, [hostAgents, orgAgentIds]);

	const unassignedHostAgents = useMemo(() => {
		const assigned = new Set(orgAgentIds);
		return hostAgents.filter((agent) => !assigned.has(agent.id));
	}, [hostAgents, orgAgentIds]);

	const workspaceChoices = useMemo(() => {
		const items: Array<{ label: string; path: string }> = [];
		for (const pf of hostProjectFolders) items.push({ label: `Project: ${pf.name}`, path: pf.path });
		for (const ag of hostAgents) items.push({ label: `Agent home: ${ag.name}`, path: ag.path });
		return items;
	}, [hostProjectFolders, hostAgents]);

	const filteredTasks = useMemo(() => {
		return tasks.filter((t) => {
			if (taskProjectFilter && t.projectId !== taskProjectFilter) return false;
			if (taskMissionFilter && t.missionId !== taskMissionFilter) return false;
			if (taskStateFilter && t.state !== taskStateFilter) return false;
			return true;
		});
	}, [tasks, taskProjectFilter, taskMissionFilter, taskStateFilter]);

	// Organization-level memberships (staff / exec / org pool, no department).
	const orgLevelMemberships = useMemo(() => memberships.filter((m) => m.departmentId === null), [memberships]);

	// Root departments for the recursive org chart: departments without a
	// parent, plus orphans whose parent is gone (defensive).
	const rootDepartments = useMemo(() => {
		const ids = new Set(departments.map((d) => d.id));
		return departments.filter((d) => !d.parentDepartmentId || !ids.has(d.parentDepartmentId));
	}, [departments]);

	// Inbox / Decisions: everything waiting for input, review, or inspection.
	const inboxItems = useMemo(() => {
		const items: Array<{ kind: "review" | "blocked" | "uncertain"; id: string; label: string; state: string; detail: string | null; taskId?: string }> = [];
		for (const t of tasks) {
			if (t.state === "review") {
				items.push({ kind: "review", id: `task-${t.id}`, label: t.title, state: "review", detail: `Independent review by ${t.reviewerAgentId ?? "the assigned reviewer"}`, taskId: t.id });
			}
			if (t.state === "blocked") {
				items.push({ kind: "blocked", id: `task-${t.id}`, label: t.title, state: "blocked", detail: t.blockedReason, taskId: t.id });
			}
		}
		for (const d of dispatches) {
			if (d.state === "uncertain") {
				items.push({ kind: "uncertain", id: `dispatch-${d.id}`, label: `${d.workerId} (${d.driver})`, state: "uncertain", detail: d.errorText });
			}
		}
		return items;
	}, [tasks, dispatches]);

	// Live agent status for the org chart: an agent is busy while it has a
	// running task or an active dispatch; otherwise idle.
	const busyAgentIds = useMemo(() => {
		const ids = new Set<string>();
		for (const t of tasks) if (t.state === "running" && t.assigneeAgentId) ids.add(t.assigneeAgentId);
		for (const d of dispatches) if (d.state === "running" || d.state === "dispatching") ids.add(d.workerId);
		return ids;
	}, [tasks, dispatches]);

	const hasActiveExecution = useMemo(
		() => tasks.some((t) => t.state === "running") || dispatches.some((d) => d.state === "running" || d.state === "dispatching"),
		[tasks, dispatches],
	);

	useEffect(() => {
		if (!hasActiveExecution || !activeOrgId) return;
		const timer = setInterval(() => {
			overviewQuery.reload();
			if (selectedTaskId) taskDetailQuery.reload();
			if (tab === "activity") auditQuery.reload();
		}, 2500);
		return () => clearInterval(timer);
	}, [hasActiveExecution, activeOrgId, overviewQuery, selectedTaskId, taskDetailQuery, tab, auditQuery]);

	// Portal folders with their chats (Workspaces & Ordner + Open-Chat links).
	const workspacesQuery = usePortalData<{ folders: WorkspaceFolder[] }>(portal, activeOrgId ? "/workspaces" : null);
	const workspaceFolders = workspacesQuery.data?.folders ?? [];
	const agentChatIds = useMemo(() => {
		const map = new Map<string, string>();
		for (const folder of workspaceFolders) {
			if (folder.kind === "agent" && folder.chats.length > 0 && !map.has(folder.name)) {
				map.set(folder.name, folder.chats[0]!.id);
			}
		}
		return map;
	}, [workspaceFolders]);

	// Tasks view mode: master-detail list or status-column board.
	const [taskViewMode, setTaskViewMode] = useState<"list" | "kanban">(() =>
		portal.ui.storage.local.get("pithagoras-org:taskViewMode") === "kanban" ? "kanban" : "list",
	);
	useEffect(() => {
		portal.ui.storage.local.set("pithagoras-org:taskViewMode", taskViewMode);
	}, [portal, taskViewMode]);

	const activeOrg = overview?.organization ?? orgs.find((o) => o.id === activeOrgId) ?? null;

	return (
		<div className="porg-root">
			{/* Organization Switcher Bar */}
			<div className="porg-orgbar">
				<div className="porg-org-pills">
					{orgs.map((org) => (
						<button
							key={org.id}
							type="button"
							className={`porg-org-pill ${org.id === activeOrgId ? "is-active" : ""}`}
							onClick={() => {
								setSelectedOrgId(org.id);
								setSelectedTaskId(null);
							}}
						>
							<span>{org.name}</span>
							{org.state === "archived" && <span className="porg-state porg-state-archived">archived</span>}
						</button>
					))}
					<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "create-org" })}>
						+ New Organization
					</button>
				</div>
				<div className="porg-toolbar-actions">
					{hasActiveExecution && (
						<span className="porg-live-pill" title="Auto-refreshing every 2.5s while agents are active">
							<span className="porg-dot is-busy" />
							Live
						</span>
					)}
					{activeOrg && (
						<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "edit-org", org: activeOrg })}>
							Edit Organization
						</button>
					)}
					<button type="button" className="porg-btn porg-btn-sm" onClick={reloadAll}>
						Refresh
					</button>
				</div>
			</div>

			{(bannerError || orgsQuery.error || overviewQuery.error) && (
				<ErrorBanner onClose={() => setBannerError(null)}>
					{bannerError ?? orgsQuery.error ?? overviewQuery.error}
				</ErrorBanner>
			)}

			{!activeOrg ? (
				<div className="porg-card">
					<Empty>
						<div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "0.75rem", padding: "1rem" }}>
							<strong>No organization set up yet</strong>
							<span>
								Create an organization, structure it into departments with manager agents, assign your Pithagoras agents with roles, and link projects and missions.
							</span>
							<button type="button" className="porg-btn porg-btn-primary" onClick={() => setModal({ kind: "create-org" })}>
								Create First Organization
							</button>
						</div>
					</Empty>
				</div>
			) : (
				<>
					<PageHeader
						icon={<OrgNavIcon />}
						title={
							<span style={{ display: "inline-flex", alignItems: "center", gap: "0.55rem" }}>
								{activeOrg.name}
								<span className={`porg-state porg-state-${activeOrg.state}`}>{activeOrg.state}</span>
							</span>
						}
						description={
							activeOrg.description ||
							"Manage departments, assign existing Pithagoras agents with clear roles, organize project teams, and steer missions."
						}
						action={
							<div className="porg-toolbar-actions">
								<button type="button" className="porg-btn" onClick={() => setModal({ kind: "quick-task" })}>
									⚡ Ask Agent
								</button>
								<button type="button" className="porg-btn" onClick={() => setModal({ kind: "create-dept" })}>
									+ Department
								</button>
								<button
									type="button"
									className="porg-btn"
									onClick={() => setModal({ kind: "create-project" })}
									disabled={departments.length === 0}
									title={departments.length === 0 ? "Create a department first" : undefined}
								>
									+ Project
								</button>
								<button type="button" className="porg-btn porg-btn-primary" onClick={() => setModal({ kind: "create-mission" })}>
									+ Mission / Goal
								</button>
							</div>
						}
					>
						<Stat value={departments.length} label="Departments" />
						<Stat value={`${orgAgentIds.length} / ${allKnownAgentIds.length}`} label="Assigned Agents" />
						<Stat value={projects.length} label="Projects" />
						<Stat value={missions.filter((m) => m.state === "active").length} label="Active Missions" />
						<Stat value={tasks.filter((t) => t.state !== "done" && t.state !== "cancelled").length} label="Open Tasks" />
					</PageHeader>

					{/* Main Section Navigation */}
					<div className="porg-nav-row">
						<Segments<ViewTab>
							label="Workspace view"
							value={tab}
							onChange={setTab}
							options={[
								{ id: "chart", label: "Org Chart" },
								{ id: "departments", label: `Departments & Agents (${departments.length})` },
								{ id: "projects", label: `Projects (${projects.length})` },
								{ id: "missions", label: `Missions (${missions.length})` },
								{ id: "tasks", label: `Tasks (${tasks.length})` },
								{ id: "workspaces", label: "Workspaces & Ordner" },
								{ id: "inbox", label: `Inbox & Decisions (${inboxItems.length + pendingApprovals.length})` },
								{ id: "activity", label: "Activity" },
							]}
						/>
					</div>

					{/* 1. VISUAL ORG CHART VIEW */}
					{tab === "chart" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
							<div className="porg-card porg-tree-scroll">
								<div className="porg-card-head" style={{ marginBottom: "0.75rem" }}>
									<div className="porg-meta-line">
										<strong>Org Chart</strong>
									</div>
									<Segments<"departments" | "reporting">
										label="Chart view"
										value={chartMode}
										onChange={setChartMode}
										options={[
											{ id: "departments", label: "By Departments" },
											{ id: "reporting", label: "By Reporting Line" },
										]}
									/>
								</div>
								<div className="porg-tree">
									<div className="porg-tree-root">
										<p className="porg-tree-root-title">{activeOrg.name}</p>
										{activeOrg.description && <p className="porg-card-sub">{activeOrg.description}</p>}
										<div className="porg-meta-line" style={{ justifyContent: "center", marginTop: "0.45rem" }}>
											<span>{departments.length} departments</span>
											<span>·</span>
											<span>{orgAgentIds.length} agents</span>
											<span>·</span>
											<span>{projects.length} projects</span>
										</div>
									</div>

									{chartMode === "reporting" ? (
										orgAgentIds.length === 0 ? (
											<div style={{ marginTop: "1.25rem", textAlign: "center" }}>
												<p className="porg-card-sub">No agents assigned to {activeOrg.name} yet.</p>
											</div>
										) : (
											<ReportingTree
												orgAgentIds={orgAgentIds}
												departments={departments}
												memberships={memberships}
												busyAgentIds={busyAgentIds}
												onInspectAgent={(agentId) => setModal({ kind: "agent-profile", agentId })}
											/>
										)
									) : (
										<>
											{/* Organization-level agents (staff / exec / org pool) */}
											{orgLevelMemberships.length > 0 && (
												<>
													<div className="porg-tree-stem" />
													<div className="porg-org-pool">
														<div className="porg-card-head">
															<div>
																<h3 className="porg-card-title">
																	Organization Level (Staff / Exec / Pool)
																	<span className="porg-badge">{orgLevelMemberships.length}</span>
																</h3>
																<p className="porg-card-sub">
																	Directly assigned to {activeOrg.name} without a department.
																</p>
															</div>
															<button
																type="button"
																className="porg-btn porg-btn-sm"
																onClick={() => setModal({ kind: "add-dept-member", dept: null, orgLevel: true })}
															>
																+ Assign Agent
															</button>
														</div>
														<div className="porg-org-pool-grid">
															{orgLevelMemberships.map((member) => (
																<OrgAgentRow
																	key={member.id}
																	portal={portal}
																	member={member}
																	department={null}
																	compact
																	live={busyAgentIds.has(member.agentId)}
																	chatId={agentChatIds.get(member.agentId)}
																	onInspectAgent={(agentId) => setModal({ kind: "agent-profile", agentId })}
																	onEdit={() => setModal({ kind: "edit-dept-member", dept: null, membership: member })}
																	onRemove={async () => {
																		if (await apiCall(`/memberships/${encodeURIComponent(member.id)}`, "DELETE")) reloadAll();
																	}}
																	formBusy={busy}
																/>
															))}
														</div>
													</div>
												</>
											)}

											{departments.length === 0 && orgLevelMemberships.length === 0 ? (
												<div style={{ marginTop: "1.25rem", textAlign: "center" }}>
													<p className="porg-card-sub">No departments yet. Start by adding your first department (e.g. Engineering, Product, QA).</p>
													<button
														type="button"
														className="porg-btn porg-btn-primary"
														style={{ marginTop: "0.6rem" }}
														onClick={() => setModal({ kind: "create-dept" })}
													>
														+ Create First Department
													</button>
												</div>
											) : departments.length > 0 ? (
												<>
													<div className="porg-tree-stem" />
													<div className="porg-tree-children">
														{rootDepartments.map((dept) => (
															<DeptBranch
																key={dept.id}
																portal={portal}
																dept={dept}
																departments={departments}
																memberships={memberships}
																projects={projects}
																projectMemberships={projectMemberships}
																missions={missions}
																busyAgentIds={busyAgentIds}
																agentChatIds={agentChatIds}
																collapsedDepts={collapsedDepts}
																onToggleCollapse={toggleDeptCollapse}
																onInspectAgent={(agentId) => setModal({ kind: "agent-profile", agentId })}
																onNavigateTab={setTab}
																onAddSubDept={(parentDept) => setModal({ kind: "create-dept", preselectParentDeptId: parentDept.id })}
																onEditDept={(dept) => setModal({ kind: "edit-dept", dept })}
																onAddMember={(dept) => setModal({ kind: "add-dept-member", dept })}
																onEditMember={(dept, membership) => setModal({ kind: "edit-dept-member", dept, membership })}
																onRemoveMember={async (membership) => {
																	if (await apiCall(`/memberships/${encodeURIComponent(membership.id)}`, "DELETE")) reloadAll();
																}}
																busy={busy}
															/>
														))}
													</div>
												</>
											) : null}
										</>
									)}
								</div>
							</div>

							{/* Unassigned Pithagoras Host Agents quick-assign bar */}
							{unassignedHostAgents.length > 0 && departments.length > 0 && (
								<div className="porg-card">
									<div className="porg-card-head">
										<div>
											<h3 className="porg-card-title">
												Available Pithagoras Agents not yet in {activeOrg.name}
												<span className="porg-badge">{unassignedHostAgents.length}</span>
											</h3>
											<p className="porg-card-sub">
												These existing Pithagoras agents were discovered on your host. Click an agent to assign them to a department with a role.
											</p>
										</div>
									</div>
									<div className="porg-chip-list">
										{unassignedHostAgents.map((agent) => (
											<button
												key={agent.id}
												type="button"
												className="porg-chip-btn"
												onClick={() => setModal({ kind: "add-dept-member", dept: departments[0]!, preselectAgentId: agent.id })}
											>
												<span className="porg-avatar" style={{ width: "1.35rem", height: "1.35rem", fontSize: "0.68rem" }}>
													{agentInitials(agent.name)}
												</span>
												<strong>{agent.name}</strong>
												<span style={{ opacity: 0.65 }}>+ Assign</span>
											</button>
										))}
									</div>
								</div>
							)}
						</div>
					)}

					{/* 2. DEPARTMENTS & AGENTS VIEW */}
					{tab === "departments" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1.25rem" }}>
							<div className="porg-nav-row">
								<div>
									<h2 style={{ margin: 0, fontSize: "1.08rem" }}>Departments & Agent Assignments</h2>
									<p className="porg-card-sub">
										Define departments, appoint department managers, and assign Pithagoras agents with clear roles and responsibilities.
									</p>
								</div>
								<button type="button" className="porg-btn porg-btn-primary" onClick={() => setModal({ kind: "create-dept" })}>
									+ New Department
								</button>
							</div>

							{departments.length === 0 ? (
								<div className="porg-card">
									<Empty>No departments created yet.</Empty>
								</div>
							) : (
								<div className="porg-grid-2">
									{departments.map((dept) => {
										// Manager deduplication: the manager is shown once in the
										// manager box above; the roster excludes their row.
										const deptMembers = memberships.filter((m) => m.departmentId === dept.id && m.agentId !== dept.managerAgentId);
										const deptProjects = projects.filter((p) => p.responsibleDepartmentId === dept.id);
										return (
											<div key={dept.id} className={`porg-card ${dept.state === "archived" ? "is-archived" : ""}`}>
												<div className="porg-card-head">
													<div>
														<h3 className="porg-card-title">
															{dept.name}
															{dept.state === "archived" && <span className="porg-state porg-state-archived">archived</span>}
														</h3>
														<p className="porg-card-sub porg-clamp-2" title={dept.purpose || undefined}>
															{dept.purpose || "No department purpose set yet."}
														</p>
													</div>
													<div className="porg-row-actions">
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															onClick={() => setModal({ kind: "create-project", preselectDeptId: dept.id })}
														>
															+ Project
														</button>
														<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "edit-dept", dept })}>
															Edit
														</button>
													</div>
												</div>

												<div className={`porg-manager-box ${dept.managerAgentId ? "" : "is-empty"}`}>
													{dept.managerAgentId ? (
														<div className="porg-member-main">
															<span className="porg-avatar is-manager">{agentInitials(dept.managerAgentId)}</span>
															<div className="porg-member-info">
																<span className="porg-member-name">
																	{dept.managerAgentId}
																	<span className="porg-badge porg-badge-manager">Department Manager</span>
																</span>
															</div>
														</div>
													) : (
														<span className="porg-card-sub">No manager agent appointed</span>
													)}
													<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "edit-dept", dept })}>
														{dept.managerAgentId ? "Change" : "Appoint"}
													</button>
												</div>

												<div className="porg-meta-line" style={{ justifyContent: "space-between" }}>
													<strong>Team Members ({deptMembers.length})</strong>
													<button
														type="button"
														className="porg-btn porg-btn-sm porg-btn-primary"
														onClick={() => setModal({ kind: "add-dept-member", dept })}
													>
														+ Assign Agent
													</button>
												</div>

												{deptMembers.length === 0 ? (
													<p className="porg-card-sub">No agents assigned to this department yet.</p>
												) : (
													<div className="porg-roster">
														{deptMembers.map((member) => (
															<div key={member.id} className="porg-member-row">
																<div className="porg-member-main">
																	<span className="porg-avatar">{agentInitials(member.agentId)}</span>
																	<div className="porg-member-info">
																		<span className="porg-member-name">
																			{member.agentId}
																			{member.role && <span className="porg-badge porg-badge-accent">{member.role}</span>}
																			{dept.managerAgentId === member.agentId && (
																				<span className="porg-badge porg-badge-manager">Manager</span>
																			)}
																		</span>
																		{member.description && (
																			<span className="porg-member-desc porg-clamp-2" title={member.description}>
																				{member.description}
																			</span>
																		)}
																	</div>
																</div>
																<div className="porg-row-actions">
																	<button
																		type="button"
																		className="porg-btn porg-btn-sm"
																		onClick={() => setModal({ kind: "edit-dept-member", dept, membership: member })}
																	>
																		Role
																	</button>
																	<button
																		type="button"
																		className="porg-btn porg-btn-sm porg-btn-danger"
																		disabled={busy}
																		onClick={async () => {
																			const ok = await portal.ui.confirm({
																				title: `Remove ${member.agentId} from ${dept.name}?`,
																				message: "This only removes organizational department membership; the Pithagoras agent itself is untouched.",
																				confirmLabel: "Remove",
																				danger: true,
																			});
																			if (!ok) return;
																			if (await apiCall(`/memberships/${encodeURIComponent(member.id)}`, "DELETE")) {
																				reloadAll();
																			}
																		}}
																	>
																		Remove
																	</button>
																</div>
															</div>
														))}
													</div>
												)}

												<div className="porg-meta-line">
													<span>Responsible for {deptProjects.length} project(s)</span>
												</div>
											</div>
										);
									})}
								</div>
							)}

							{/* Host Agent Directory */}
							<div className="porg-card">
								<div className="porg-card-head">
									<div>
										<h3 className="porg-card-title">
											Pithagoras Agent Directory
											<span className="porg-badge">{hostAgents.length} discovered on host</span>
										</h3>
										<p className="porg-card-sub">
											Overview of all native Pithagoras agents and their current assignments in {activeOrg.name}.
										</p>
									</div>
								</div>
								{hostAgents.length === 0 ? (
									<p className="porg-card-sub">No host agent folders reported by the portal yet.</p>
								) : (
									<div className="porg-grid-3">
										{hostAgents.map((agent) => {
											const agentDepts = memberships
												.filter((m) => m.agentId === agent.id)
												.map((m) => ({
													dept: departments.find((d) => d.id === m.departmentId)?.name ?? m.departmentId,
													role: m.role,
												}));
											const managedDepts = departments.filter((d) => d.managerAgentId === agent.id);
											const agentProjs = projectMemberships
												.filter((pm) => pm.agentId === agent.id)
												.map((pm) => projects.find((p) => p.id === pm.projectId)?.name ?? pm.projectId);
											const openTasks = tasks.filter(
												(t) => (t.assigneeAgentId === agent.id || t.reviewerAgentId === agent.id) && t.state !== "done" && t.state !== "cancelled",
											);
											return (
												<div key={agent.id} className="porg-member-row" style={{ flexDirection: "column" }}>
													<div className="porg-member-main" style={{ width: "100%", justifyContent: "space-between" }}>
														<div style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}>
															<span className="porg-avatar">{agentInitials(agent.name)}</span>
															<div>
																<div className="porg-member-name">
																	{agent.name}
																	{agent.home && <span className="porg-badge">default</span>}
																</div>
																<div className="porg-mono porg-card-sub">{agent.path}</div>
															</div>
														</div>
														{departments.length > 0 && (
															<button
																type="button"
																className="porg-btn porg-btn-sm"
																onClick={() =>
																	setModal({ kind: "add-dept-member", dept: departments[0]!, preselectAgentId: agent.id })
																}
															>
																+ Dept
															</button>
														)}
													</div>
													<div className="porg-meta-line" style={{ marginTop: "0.35rem" }}>
														{managedDepts.map((d) => (
															<span key={d.id} className="porg-badge porg-badge-manager">
																Leads {d.name}
															</span>
														))}
														{agentDepts.map((ad, idx) => (
															<span key={idx} className="porg-badge porg-badge-accent">
																{ad.dept}
																{ad.role ? ` · ${ad.role}` : ""}
															</span>
														))}
														{agentProjs.map((pName, idx) => (
															<span key={idx} className="porg-badge">
																Project: {pName}
															</span>
														))}
														{managedDepts.length === 0 && agentDepts.length === 0 && (
															<span className="porg-card-sub">Unassigned in this org</span>
														)}
													</div>
													{openTasks.length > 0 && (
														<div className="porg-meta-line">
															<span>{openTasks.length} active/review task(s)</span>
														</div>
													)}
												</div>
											);
										})}
									</div>
								)}
							</div>

							<div className="porg-card">
								<div className="porg-card-head">
									<div>
										<h3 className="porg-card-title">
											Diagnostics, Recovery & Backup
											{diagnosticsQuery.data && <span className="porg-badge">schema v{diagnosticsQuery.data.schemaVersion}</span>}
										</h3>
										<p className="porg-card-sub">
											Inspect uncertain dispatches, export a full schema-versioned JSON backup, or restore from a snapshot.
										</p>
									</div>
									<div className="porg-row-actions">
										<button
											type="button"
											className="porg-btn porg-btn-sm"
											disabled={busy}
											onClick={async () => {
												const snapshot = await portal.api.json(portal.api.url("/export"));
												const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
												const url = URL.createObjectURL(blob);
												const a = document.createElement("a");
												a.href = url;
												a.download = `pithagoras-org-backup-${new Date().toISOString().slice(0, 10)}.json`;
												a.click();
												URL.revokeObjectURL(url);
											}}
										>
											Download JSON Backup
										</button>
										<label className="porg-btn porg-btn-sm" style={{ cursor: "pointer" }}>
											Restore JSON…
											<input
												type="file"
												accept="application/json,.json"
												style={{ display: "none" }}
												onChange={async (e) => {
													const file = e.target.files?.[0];
													e.target.value = "";
													if (!file) return;
													const text = await file.text();
													let parsed: unknown;
													try {
														parsed = JSON.parse(text);
													} catch {
														setBannerError("Selected file is not valid JSON.");
														return;
													}
													const ok = await portal.ui.confirm({
														title: "Restore organization workspace from backup?",
														message: "This replaces current organizations, departments, projects, missions, and tasks with the snapshot contents.",
														confirmLabel: "Restore",
														danger: true,
													});
													if (!ok) return;
													if (await apiCall("/restore", "POST", parsed)) {
														reloadAll();
													}
												}}
											/>
										</label>
									</div>
								</div>

								{diagnosticsQuery.data && (
									<div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
										<div className="porg-meta-line">
											<span>Active dispatches: <strong>{diagnosticsQuery.data.activeDispatches.length}</strong></span>
											<span>·</span>
											<span>Uncertain dispatches: <strong>{diagnosticsQuery.data.uncertainDispatches.length}</strong></span>
											<span>·</span>
											<span>Blocked tasks: <strong>{diagnosticsQuery.data.blockedTasks.length}</strong></span>
											<span>·</span>
											<span>Orphaned running tasks: <strong>{diagnosticsQuery.data.orphanedRunningTasks.length}</strong></span>
										</div>

										{diagnosticsQuery.data.uncertainDispatches.length > 0 && (
											<div className="porg-roster">
												{diagnosticsQuery.data.uncertainDispatches.map((d) => (
													<div key={d.id} className="porg-member-row">
														<div className="porg-member-info">
															<span className="porg-member-name">
																<span className="porg-state porg-state-blocked">uncertain</span>
																<strong>{d.workerId}</strong>
																<span className="porg-mono">{d.id}</span>
															</span>
															{d.errorText && <span className="porg-member-desc">{d.errorText}</span>}
														</div>
														<div className="porg-row-actions">
															<button
																type="button"
																className="porg-btn porg-btn-sm"
																disabled={busy}
																onClick={async () => {
																	await apiCall(`/dispatches/${encodeURIComponent(d.id)}/resolve`, "POST", {
																		resolution: "stopped",
																		note: "Resolved as stopped via diagnostics.",
																	});
																	reloadAll();
																}}
															>
																Mark Stopped
															</button>
															<button
																type="button"
																className="porg-btn porg-btn-sm porg-btn-danger"
																disabled={busy}
																onClick={async () => {
																	await apiCall(`/dispatches/${encodeURIComponent(d.id)}/resolve`, "POST", {
																		resolution: "failed",
																		note: "Resolved as failed via diagnostics.",
																	});
																	reloadAll();
																}}
															>
																Mark Failed
															</button>
														</div>
													</div>
												))}
											</div>
										)}
									</div>
								)}
							</div>
						</div>
					)}

					{/* 3. PROJECTS VIEW */}
					{tab === "projects" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
							<div className="porg-nav-row">
								<div>
									<h2 style={{ margin: 0, fontSize: "1.08rem" }}>Projects & Project Teams</h2>
									<p className="porg-card-sub">
										Each project belongs to a responsible department, links to a validated workspace directory, and has an assigned team of agents.
									</p>
								</div>
								<button
									type="button"
									className="porg-btn porg-btn-primary"
									disabled={departments.length === 0}
									onClick={() => setModal({ kind: "create-project" })}
								>
									+ New Project
								</button>
							</div>

							{projects.length === 0 ? (
								<div className="porg-card">
									<Empty>
										{departments.length === 0
											? "Create a department first, then add projects under it."
											: "No projects yet. Create a project to link a workspace folder and assign a project team."}
									</Empty>
								</div>
							) : (
								<div className="porg-grid-2">
									{projects.map((project) => {
										const dept = departments.find((d) => d.id === project.responsibleDepartmentId);
										const team = projectMemberships.filter((pm) => pm.projectId === project.id);
										const projTasks = tasks.filter((t) => t.projectId === project.id);
										const projMissions = missions.filter((m) => m.projectId === project.id);
										return (
											<div key={project.id} className={`porg-card ${project.state === "archived" ? "is-archived" : ""}`}>
												<div className="porg-card-head">
													<div>
														<h3 className="porg-card-title">
															{project.name}
															<span className="porg-badge porg-badge-accent">{dept?.name ?? "Department"}</span>
															{project.state === "archived" && <span className="porg-state porg-state-archived">archived</span>}
														</h3>
														{project.description && <p className="porg-card-sub">{project.description}</p>}
														<div className="porg-meta-line" style={{ marginTop: "0.3rem" }}>
															<span className="porg-mono">{project.workspaceRef ?? "No fixed workspace folder (uses worker home)"}</span>
														</div>
													</div>
													<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "edit-project", project })}>
														Edit
													</button>
												</div>

												<div className="porg-divider" />

												{/* Project Team Roster */}
												<div className="porg-meta-line" style={{ justifyContent: "space-between" }}>
													<strong>Assigned Project Agents ({team.length})</strong>
													<button
														type="button"
														className="porg-btn porg-btn-sm porg-btn-primary"
														onClick={() => setModal({ kind: "add-project-member", project })}
													>
														+ Assign Agent
													</button>
												</div>

												{team.length === 0 ? (
													<p className="porg-card-sub">No agents specifically assigned to this project yet.</p>
												) : (
													<div className="porg-roster">
														{team.map((pm) => (
															<div key={pm.id} className="porg-member-row">
																<div className="porg-member-main">
																	<span className="porg-avatar">{agentInitials(pm.agentId)}</span>
																	<div className="porg-member-info">
																		<span className="porg-member-name">
																			{pm.agentId}
																			{pm.role && <span className="porg-badge porg-badge-accent">{pm.role}</span>}
																		</span>
																		{pm.description && <span className="porg-member-desc">{pm.description}</span>}
																	</div>
																</div>
																<button
																	type="button"
																	className="porg-btn porg-btn-sm porg-btn-danger"
																	disabled={busy}
																	onClick={async () => {
																		if (await apiCall(`/project-memberships/${encodeURIComponent(pm.id)}`, "DELETE")) {
																			reloadAll();
																		}
																	}}
																>
																	Remove
																</button>
															</div>
														))}
													</div>
												)}

												<div className="porg-divider" />

												<div className="porg-nav-row">
													<div className="porg-meta-line">
														<button
															type="button"
															className="porg-chip-btn"
															onClick={() => {
																setTaskProjectFilter(project.id);
																setTab("tasks");
															}}
														>
															{projTasks.length} task(s)
														</button>
														<button type="button" className="porg-chip-btn" onClick={() => setTab("missions")}>
															{projMissions.length} mission(s)
														</button>
													</div>
													<div className="porg-row-actions">
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															onClick={() =>
																setModal({
																	kind: "create-mission",
																	preselectDeptId: project.responsibleDepartmentId,
																	preselectProjectId: project.id,
																})
															}
														>
															+ Mission
														</button>
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															onClick={() => setModal({ kind: "create-task", preselectProjectId: project.id })}
														>
															+ Task
														</button>
													</div>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>
					)}

					{/* 4. MISSIONS & GOALS + RECURRING ROUTINES VIEW */}
					{tab === "missions" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
							<div className="porg-nav-row">
								<div>
									<h2 style={{ margin: 0, fontSize: "1.08rem" }}>
										{missionViewMode === "missions" ? "Missions & Goals" : "Recurring Routines"}
									</h2>
									<p className="porg-card-sub">
										{missionViewMode === "missions"
											? "Set high-level goals, budgets, and approval gates for a department or project, and run with a manager agent."
											: "Scheduled recurring prompts that automatically create and run bounded tasks at fixed intervals."}
									</p>
								</div>
								<div className="porg-toolbar-actions">
									<Segments<"missions" | "routines">
										label="Missions view"
										value={missionViewMode}
										onChange={setMissionViewMode}
										options={[
											{ id: "missions", label: `Missions (${missions.length})` },
											{ id: "routines", label: `Routines (${routines.length})` },
										]}
									/>
									{missionViewMode === "missions" ? (
										<button type="button" className="porg-btn porg-btn-primary" onClick={() => setModal({ kind: "create-mission" })}>
											+ New Mission / Goal
										</button>
									) : (
										<button type="button" className="porg-btn porg-btn-primary" onClick={() => setModal({ kind: "create-routine" })}>
											+ New Routine
										</button>
									)}
								</div>
							</div>

							{missionViewMode === "routines" ? (
								routines.length === 0 ? (
									<div className="porg-card">
										<Empty>No recurring routines configured yet. Create one to run periodic checks or reports automatically.</Empty>
									</div>
								) : (
									<div className="porg-grid-2">
										{routines.map((rt) => (
											<div key={rt.id} className="porg-card">
												<div className="porg-card-head">
													<div>
														<h3 className="porg-card-title">
															🔁 {rt.title}
															<span className={`porg-state ${rt.enabled ? "porg-state-active" : "porg-state-paused"}`}>
																{rt.enabled ? "enabled" : "paused"}
															</span>
														</h3>
														<div className="porg-meta-line" style={{ marginTop: "0.25rem" }}>
															<span className="porg-badge">Every {rt.intervalMinutes}m</span>
															<span className="porg-badge porg-badge-accent">{rt.assigneeAgentId}</span>
															<span className="porg-badge">Reviewer: {rt.reviewerAgentId}</span>
														</div>
													</div>
													<div className="porg-row-actions">
														<button
															type="button"
															className="porg-btn porg-btn-sm porg-btn-primary"
															disabled={busy}
															onClick={async () => {
																await apiCall(`/routines/${encodeURIComponent(rt.id)}/run`, "POST", {});
																reloadAll();
															}}
														>
															▶ Run Now
														</button>
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															disabled={busy}
															onClick={async () => {
																await apiCall(`/routines/${encodeURIComponent(rt.id)}`, "PATCH", { enabled: !rt.enabled });
																reloadAll();
															}}
														>
															{rt.enabled ? "Pause" : "Enable"}
														</button>
														<button
															type="button"
															className="porg-btn porg-btn-sm porg-btn-danger"
															disabled={busy}
															onClick={async () => {
																if (await apiCall(`/routines/${encodeURIComponent(rt.id)}`, "DELETE")) reloadAll();
															}}
														>
															Delete
														</button>
													</div>
												</div>
												<p className="porg-card-sub" style={{ whiteSpace: "pre-wrap" }}>{rt.prompt}</p>
												<div className="porg-meta-line">
													<span>Last run: {rt.lastRunAt ?? "never"}</span>
													<span>·</span>
													<span>Next run: {rt.nextRunAt ?? "—"}</span>
												</div>
											</div>
										))}
									</div>
								)
							) : missions.length === 0 ? (
								<div className="porg-card">
									<Empty>No missions defined yet. Create a mission to group tasks around a concrete department or project goal.</Empty>
								</div>
							) : (
								<div className="porg-grid-2">
									{missions.map((mission) => {
										const dept = departments.find((d) => d.id === mission.departmentId);
										const project = projects.find((p) => p.id === mission.projectId);
										const missionTasks = tasks.filter((t) => t.missionId === mission.id);
										const doneCount = missionTasks.filter((t) => t.state === "done").length;
										const pct = missionTasks.length > 0 ? Math.round((doneCount / missionTasks.length) * 100) : 0;
										return (
											<div key={mission.id} className="porg-card">
												<div className="porg-card-head">
													<div>
														<h3 className="porg-card-title">
															🎯 {mission.title}
															<span className={`porg-state porg-state-${mission.state}`}>{mission.state}</span>
														</h3>
														<div className="porg-meta-line" style={{ marginTop: "0.25rem" }}>
															{dept && <span className="porg-badge">{dept.name}</span>}
															{project && <span className="porg-badge porg-badge-accent">Project: {project.name}</span>}
															{mission.managerAgentId && (
																<span className="porg-badge porg-badge-manager">Manager: {mission.managerAgentId}</span>
															)}
															{mission.requireApproval && <span className="porg-badge porg-badge-accent">Approval Gate</span>}
															{mission.budgetTokens != null && (
																<span className="porg-badge">
																	Tokens: {mission.usedTokens ?? 0} / {mission.budgetTokens}
																</span>
															)}
														</div>
													</div>
													<div className="porg-row-actions">
														{mission.state === "active" && (
															<button
																type="button"
																className="porg-btn porg-btn-sm porg-btn-primary"
																disabled={busy}
																onClick={async () => {
																	await apiCall(`/missions/${encodeURIComponent(mission.id)}/run`, "POST", {});
																	reloadAll();
																}}
															>
																▶ Run with Manager
															</button>
														)}
														<button type="button" className="porg-btn porg-btn-sm" onClick={() => setModal({ kind: "edit-mission", mission })}>
															Edit
														</button>
													</div>
												</div>

												<div>
													<strong style={{ fontSize: "0.82rem" }}>Goal</strong>
													<p className="porg-card-sub" style={{ whiteSpace: "pre-wrap" }}>
														{mission.goal}
													</p>
												</div>

												{mission.summary && (
													<div className="porg-result-box">
														<strong>Manager Summary:</strong> {mission.summary}
													</div>
												)}

												{mission.acceptanceCriteria && (
													<div>
														<strong style={{ fontSize: "0.82rem" }}>Acceptance Criteria</strong>
														<p className="porg-card-sub" style={{ whiteSpace: "pre-wrap" }}>
															{mission.acceptanceCriteria}
														</p>
													</div>
												)}

												<div>
													<div className="porg-meta-line" style={{ justifyContent: "space-between", marginBottom: "0.3rem" }}>
														<span>
															Progress: {doneCount} / {missionTasks.length} tasks done ({pct}%)
														</span>
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															onClick={() =>
																setModal({
																	kind: "create-task",
																	preselectProjectId: mission.projectId ?? undefined,
																	preselectMissionId: mission.id,
																})
															}
														>
															+ Add Task
														</button>
													</div>
													<div className="porg-progress">
														<div className="porg-progress-bar" style={{ width: `${pct}%` }} />
													</div>
												</div>

												{missionTasks.length > 0 && (
													<div className="porg-chip-list">
														{missionTasks.map((t) => (
															<button
																key={t.id}
																type="button"
																className="porg-chip-btn"
																onClick={() => {
																	setSelectedTaskId(t.id);
																	setTaskMissionFilter(mission.id);
																	setTab("tasks");
																}}
															>
																<span className={`porg-state porg-state-${t.state}`}>{t.state}</span>
																<span>{t.title}</span>
															</button>
														))}
													</div>
												)}
											</div>
										);
									})}
								</div>
							)}
						</div>
					)}

					{/* 5. TASKS VIEW */}
					{tab === "tasks" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
							<div className="porg-nav-row">
								<div className="porg-toolbar-actions">
									<Select<string>
										size="sm"
										aria-label="Filter by project"
										value={taskProjectFilter}
										onChange={setTaskProjectFilter}
										options={[
											{ value: "", label: "All projects" },
											...projects.map((p) => ({ value: p.id, label: `Project: ${p.name}` })),
										]}
									/>
									<Select<string>
										size="sm"
										aria-label="Filter by mission"
										value={taskMissionFilter}
										onChange={setTaskMissionFilter}
										options={[
											{ value: "", label: "All missions" },
											...missions.map((m) => ({ value: m.id, label: `Mission: ${m.title}` })),
										]}
									/>
									<Select<string>
										size="sm"
										aria-label="Filter by task state"
										value={taskStateFilter}
										onChange={setTaskStateFilter}
										options={[
											{ value: "", label: "All states" },
											...TASK_STATES.map((s) => ({ value: s, label: `State: ${s}` })),
										]}
									/>
									{(taskProjectFilter || taskMissionFilter || taskStateFilter) && (
										<button
											type="button"
											className="porg-btn porg-btn-sm"
											onClick={() => {
												setTaskProjectFilter("");
												setTaskMissionFilter("");
												setTaskStateFilter("");
											}}
										>
											Clear filters
										</button>
									)}
								</div>
								<button
									type="button"
									className="porg-btn porg-btn-primary"
									onClick={() =>
										setModal({
											kind: "create-task",
											preselectProjectId: taskProjectFilter || undefined,
											preselectMissionId: taskMissionFilter || undefined,
										})
									}
								>
									+ New Task
								</button>
							</div>

							<div className="porg-nav-row" style={{ justifyContent: "flex-end" }}>
								<Segments<"list" | "kanban">
									label="Task view"
									value={taskViewMode}
									onChange={setTaskViewMode}
									options={[
										{ id: "list", label: "List" },
										{ id: "kanban", label: "Board" },
									]}
								/>
							</div>

							<div className="porg-tasks-layout">
								{taskViewMode === "list" ? (
								<div className="porg-card">
									<h3 className="porg-card-title">Tasks ({filteredTasks.length})</h3>
									{filteredTasks.length === 0 ? (
										<Empty>No tasks match the current filter.</Empty>
									) : (
										<div className="porg-task-list">
											{filteredTasks.map((t) => {
												const proj = projects.find((p) => p.id === t.projectId);
												const mis = missions.find((m) => m.id === t.missionId);
												return (
													<div
														key={t.id}
														role="button"
														tabIndex={0}
														className={`porg-task-item ${t.id === selectedTaskId ? "is-selected" : ""}`}
														onClick={() => setSelectedTaskId(t.id)}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																setSelectedTaskId(t.id);
															}
														}}
													>
														<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem", width: "100%" }}>
															<strong style={{ fontSize: "0.9rem" }}>{t.title}</strong>
															<div className="porg-row-actions">
																<span className={`porg-state porg-state-${t.state}`}>{t.state}</span>
																{t.state !== "running" && (
																	<button
																		type="button"
																		className="porg-btn porg-btn-sm porg-btn-danger"
																		title="Delete task"
																		disabled={busy}
																		onClick={async (e) => {
																			e.stopPropagation();
																			const ok = await confirmDeletion(
																				portal,
																				`Delete task "${t.title}"?`,
																				"Reviews for this task will be removed; past dispatch records remain in the audit log.",
																			);
																			if (!ok) return;
																			if (await apiCall(`/tasks/${encodeURIComponent(t.id)}`, "DELETE")) {
																				if (selectedTaskId === t.id) setSelectedTaskId(null);
																				reloadAll();
																			}
																		}}
																	>
																		Delete
																	</button>
																)}
															</div>
														</div>
														<div className="porg-meta-line">
															{proj && <span>📁 {proj.name}</span>}
															{mis && <span>🎯 {mis.title}</span>}
															<span>Worker: {t.assigneeAgentId ?? "unassigned"}</span>
															<span>·</span>
															<span>Reviewer: {t.reviewerAgentId ?? "unassigned"}</span>
														</div>
													</div>
												);
											})}
										</div>
									)}
								</div>
								) : (
									<TaskBoard
										tasks={filteredTasks}
										projects={projects}
										missions={missions}
										selectedTaskId={selectedTaskId}
										onSelect={setSelectedTaskId}
									/>
								)}

								<div className="porg-card">
									{!selectedTaskId || !taskDetailQuery.data?.task ? (
										<Empty>Select a task on the left to assign agents, run it, or review its result.</Empty>
									) : (
										<TaskInspector
											portal={portal}
											detail={taskDetailQuery.data}
											orgAgentIds={orgAgentIds}
											projects={projects}
											projectMemberships={projectMemberships}
											missions={missions}
											workspaceChoices={workspaceChoices}
											apiCall={apiCall}
											onUpdated={reloadAll}
											onDeleted={() => {
												setSelectedTaskId(null);
												reloadAll();
											}}
											busy={busy}
										/>
									)}
								</div>
							</div>

							<CollapsibleSection
								title="Execution & Dispatch History"
								hint="Low-level native session dispatches across this organization"
								summary={`${dispatches.length} dispatch(es)`}
								open={dispatchesOpen}
								onToggle={() => setDispatchesOpen((v) => !v)}
							>
								{dispatches.length === 0 ? (
									<p className="porg-card-sub">No executions dispatched yet.</p>
								) : (
									<div className="porg-roster">
										{dispatches.map((d) => (
											<div key={d.id} className="porg-member-row">
												<div className="porg-member-info">
													<span className="porg-member-name">
														<span className={`porg-state porg-state-${d.state}`}>{d.state}</span>
														<strong>{d.workerId}</strong>
														<span className="porg-badge">{d.driver}</span>
														<span className="porg-card-sub">({d.identityScope})</span>
													</span>
													{d.errorText && <span className="porg-member-desc" style={{ color: "rgb(var(--danger, 230 95 90))" }}>{d.errorText}</span>}
												</div>
												<div className="porg-row-actions">
													{d.sessionRef && d.driver === "portal-chats" && (
														<button
															type="button"
															className="porg-btn porg-btn-sm"
															onClick={() => portal.navigate(`/s/${encodeURIComponent(d.sessionRef!)}`)}
														>
															Open Chat
														</button>
													)}
													{(d.state === "running" || d.state === "dispatching") && (
														<button
															type="button"
															className="porg-btn porg-btn-sm porg-btn-danger"
															onClick={async () => {
																await apiCall(`/dispatches/${encodeURIComponent(d.id)}/stop`, "POST", {});
																reloadAll();
															}}
														>
															Stop
														</button>
													)}
												</div>
											</div>
										))}
									</div>
								)}
							</CollapsibleSection>
						</div>
					)}

					{/* 6. INBOX & DECISIONS */}
					{tab === "inbox" && (
						<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
							{/* Approval Gates */}
							<div className="porg-card">
								<div className="porg-card-head">
									<div>
										<h3 className="porg-card-title">
											Approval Gates
											<span className="porg-badge">{pendingApprovals.length}</span>
										</h3>
										<p className="porg-card-sub">
											Pending approvals before gated tasks, missions, or budget overrides can run.
										</p>
									</div>
								</div>
								{pendingApprovals.length === 0 ? (
									<p className="porg-card-sub">No pending approval gates.</p>
								) : (
									<div className="porg-roster">
										{pendingApprovals.map((ap) => (
											<div key={ap.id} className="porg-member-row">
												<div className="porg-member-info">
													<span className="porg-member-name">
														<span className="porg-state porg-state-review">{ap.action}</span>
														<strong>{ap.title}</strong>
														<span className="porg-badge">{ap.entityType}</span>
														<span className="porg-card-sub">requested by {ap.requestedBy}</span>
													</span>
													{ap.details && <span className="porg-member-desc">{ap.details}</span>}
												</div>
												<div className="porg-row-actions">
													<button
														type="button"
														className="porg-btn porg-btn-sm porg-btn-primary"
														disabled={busy}
														onClick={async () => {
															await apiCall(`/approvals/${encodeURIComponent(ap.id)}/decide`, "POST", { decision: "approved" });
															reloadAll();
														}}
													>
														Approve
													</button>
													<button
														type="button"
														className="porg-btn porg-btn-sm porg-btn-danger"
														disabled={busy}
														onClick={async () => {
															await apiCall(`/approvals/${encodeURIComponent(ap.id)}/decide`, "POST", { decision: "rejected" });
															reloadAll();
														}}
													>
														Reject
													</button>
												</div>
											</div>
										))}
									</div>
								)}
							</div>

							<div className="porg-card">
								<div className="porg-card-head">
									<div>
										<h3 className="porg-card-title">
											Inbox & Decisions
											<span className="porg-badge">{inboxItems.length}</span>
										</h3>
										<p className="porg-card-sub">
											Everything waiting for input or review: tasks in review, blocked tasks, and uncertain dispatches that need inspection.
										</p>
									</div>
								</div>
								{inboxItems.length === 0 ? (
									<Empty>Nothing is waiting. No tasks in review, no blocked tasks, no uncertain dispatches.</Empty>
								) : (
									<div className="porg-roster">
										{inboxItems.map((item) => (
											<div key={item.id} className="porg-member-row">
												<div className="porg-member-main">
													<span className={`porg-state porg-state-${item.state}`}>{item.kind}</span>
													<div className="porg-member-info">
														<span className="porg-member-name">{item.label}</span>
														{item.detail && <span className="porg-member-desc">{item.detail}</span>}
													</div>
												</div>
												{item.taskId && (
													<button
														type="button"
														className="porg-btn porg-btn-sm"
														onClick={() => {
															setSelectedTaskId(item.taskId!);
															setTab("tasks");
														}}
													>
														Open Task
													</button>
												)}
											</div>
										))}
									</div>
								)}
							</div>

							<div className="porg-card">
								<div className="porg-card-head">
									<div>
										<h3 className="porg-card-title">
											Diagnostics, Recovery & Backup
											{diagnosticsQuery.data && <span className="porg-badge">schema v{diagnosticsQuery.data.schemaVersion}</span>}
										</h3>
										<p className="porg-card-sub">
											Inspect uncertain dispatches, export a full schema-versioned JSON backup, or restore from a snapshot.
										</p>
									</div>
									<div className="porg-row-actions">
										<button
											type="button"
											className="porg-btn porg-btn-sm"
											disabled={busy}
											onClick={async () => {
												const snapshot = await portal.api.json(portal.api.url("/export"));
												const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
												const url = URL.createObjectURL(blob);
												const a = document.createElement("a");
												a.href = url;
												a.download = `pithagoras-org-backup-${new Date().toISOString().slice(0, 10)}.json`;
												a.click();
												URL.revokeObjectURL(url);
											}}
										>
											Download JSON Backup
										</button>
										<label className="porg-btn porg-btn-sm" style={{ cursor: "pointer" }}>
											Restore JSON…
											<input
												type="file"
												accept="application/json,.json"
												style={{ display: "none" }}
												onChange={async (e) => {
													const file = e.target.files?.[0];
													e.target.value = "";
													if (!file) return;
													const text = await file.text();
													let parsed: unknown;
													try {
														parsed = JSON.parse(text);
													} catch {
														setBannerError("Selected file is not valid JSON.");
														return;
													}
													const ok = await portal.ui.confirm({
														title: "Restore organization workspace from backup?",
														message: "This replaces current organizations, departments, projects, missions, and tasks with the snapshot contents.",
														confirmLabel: "Restore",
														danger: true,
													});
													if (!ok) return;
													if (await apiCall("/restore", "POST", parsed)) {
														reloadAll();
													}
												}}
											/>
										</label>
									</div>
								</div>

								{diagnosticsQuery.data && (
									<div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
										<div className="porg-meta-line">
											<span>Active dispatches: <strong>{diagnosticsQuery.data.activeDispatches.length}</strong></span>
											<span>·</span>
											<span>Uncertain dispatches: <strong>{diagnosticsQuery.data.uncertainDispatches.length}</strong></span>
											<span>·</span>
											<span>Blocked tasks: <strong>{diagnosticsQuery.data.blockedTasks.length}</strong></span>
											<span>·</span>
											<span>Orphaned running tasks: <strong>{diagnosticsQuery.data.orphanedRunningTasks.length}</strong></span>
										</div>

										{diagnosticsQuery.data.uncertainDispatches.length > 0 && (
											<div className="porg-roster">
												{diagnosticsQuery.data.uncertainDispatches.map((d) => (
													<div key={d.id} className="porg-member-row">
														<div className="porg-member-info">
															<span className="porg-member-name">
																<span className="porg-state porg-state-blocked">uncertain</span>
																<strong>{d.workerId}</strong>
																<span className="porg-mono">{d.id}</span>
															</span>
															{d.errorText && <span className="porg-member-desc">{d.errorText}</span>}
														</div>
														<div className="porg-row-actions">
															<button
																type="button"
																className="porg-btn porg-btn-sm"
																disabled={busy}
																onClick={async () => {
																	await apiCall(`/dispatches/${encodeURIComponent(d.id)}/resolve`, "POST", {
																		resolution: "stopped",
																		note: "Resolved as stopped via diagnostics.",
																	});
																	reloadAll();
																}}
															>
																Mark Stopped
															</button>
															<button
																type="button"
																className="porg-btn porg-btn-sm porg-btn-danger"
																disabled={busy}
																onClick={async () => {
																	await apiCall(`/dispatches/${encodeURIComponent(d.id)}/resolve`, "POST", {
																		resolution: "failed",
																		note: "Resolved as failed via diagnostics.",
																	});
																	reloadAll();
																}}
															>
																Mark Failed
															</button>
														</div>
													</div>
												))}
											</div>
										)}
									</div>
								)}
							</div>
						</div>
					)}

					{/* 7. WORKSPACES & ORDNER */}
					{tab === "workspaces" && (
						<WorkspacesView
							portal={portal}
							activeOrg={activeOrg!}
							orgs={orgs}
							folders={workspaceFolders}
							departments={departments}
							memberships={memberships}
							projects={projects}
							busy={busy}
							onSaved={reloadAll}
							apiCall={apiCall}
						/>
					)}

					{/* 8. ORG-WIDE ACTIVITY FEED */}
					{tab === "activity" && (
						<div className="porg-card">
							<div className="porg-card-head">
								<div>
									<h3 className="porg-card-title">
										Organization Activity
										<span className="porg-badge">{auditQuery.data?.events.length ?? 0}</span>
									</h3>
									<p className="porg-card-sub">
										Chronological audit feed across organizations, departments, projects, missions, tasks, and dispatches.
									</p>
								</div>
								<button type="button" className="porg-btn porg-btn-sm" onClick={() => auditQuery.reload()}>
									Refresh
								</button>
							</div>
							{(auditQuery.data?.events.length ?? 0) === 0 ? (
								<Empty>No activity recorded yet for {activeOrg.name}.</Empty>
							) : (
								<div className="porg-roster">
									{auditQuery.data!.events.map((ev) => (
										<div key={ev.id} className="porg-member-row">
											<div className="porg-member-info">
												<span className="porg-member-name">
													<span className="porg-badge">{ev.entityType}</span>
													<strong>{ev.action}</strong>
													<span className="porg-card-sub">by {ev.actor}</span>
													<span className="porg-mono">{ev.entityId}</span>
												</span>
												{ev.details && <span className="porg-member-desc">{ev.details}</span>}
											</div>
											<span className="porg-card-sub" style={{ whiteSpace: "nowrap" }}>
												{ev.at}
											</span>
										</div>
									))}
								</div>
							)}
						</div>
					)}
				</>
			)}

			{/* MODALS */}
			{modal && (
				<OrgModals
					portal={portal}
					modal={modal}
					activeOrg={activeOrg}
					departments={departments}
					memberships={memberships}
					projects={projects}
					projectMemberships={projectMemberships}
					missions={missions}
					tasks={tasks}
					agentBudgets={agentBudgets}
					allKnownAgentIds={allKnownAgentIds}
					orgAgentIds={orgAgentIds}
					workspaceChoices={workspaceChoices}
					agentChatIds={agentChatIds}
					onOpenModal={setModal}
					busy={busy}
					apiCall={apiCall}
					onClose={() => setModal(null)}
					onSaved={(newOrgId) => {
						setModal(null);
						if (newOrgId) setSelectedOrgId(newOrgId);
						reloadAll();
					}}
					onReload={reloadAll}
				/>
			)}
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* Org chart components                                                       */
/* -------------------------------------------------------------------------- */

/**
 * One agent row in the org chart / roster. The department manager is rendered
 * once only: callers filter the manager out of the team roster, and any extra
 * role the manager holds is shown as a badge on the manager card instead.
 * Shows the live status (idle / busy on a task or dispatch), the reporting
 * line, and an Open Chat link when the portal has a chat for the agent.
 */
function OrgAgentRow({
	portal,
	member,
	department,
	compact,
	live,
	chatId,
	onInspectAgent,
	onEdit,
	onRemove,
	formBusy,
}: {
	portal: Portal;
	member: Membership;
	department: Department | null;
	/** When true (Org Chart), hides Open Chat / Role / Remove buttons; click name to open Agent Profile. */
	compact?: boolean;
	/** True while the agent works on a task or dispatch (live status). */
	live: boolean;
	chatId: string | undefined;
	onInspectAgent?: (agentId: string) => void;
	onEdit: () => void;
	onRemove: () => void;
	/** True while a form/mutation is in flight. */
	formBusy: boolean;
}) {
	const isManager = department !== null && department.managerAgentId === member.agentId;
	const managerRole = department?.managerAgentId === member.agentId ? member.role : null;
	return (
		<div className="porg-member-row">
			<div className="porg-member-main">
				<button
					type="button"
					className="porg-agent-link"
					onClick={() => onInspectAgent?.(member.agentId)}
					title={`Inspect ${member.agentId}`}
				>
					<span className={`porg-avatar ${isManager ? "is-manager" : ""}`}>{agentInitials(member.agentId)}</span>
				</button>
				<div className="porg-member-info">
					<span className="porg-member-name">
						<span className={`porg-dot ${live ? "is-busy" : ""}`} title={live ? "Working on a task or dispatch" : "Idle"} />
						<button type="button" className="porg-agent-link" onClick={() => onInspectAgent?.(member.agentId)}>
							{member.agentId}
						</button>
						{isManager && <span className="porg-badge porg-badge-manager">Manager</span>}
						{!isManager && member.role && <span className="porg-badge porg-badge-accent">{member.role}</span>}
						{isManager && managerRole && managerRole !== "Manager" && <span className="porg-badge porg-badge-accent">{managerRole}</span>}
						{member.reportsToAgentId && <span className="porg-badge" title="Reporting line">→ {member.reportsToAgentId}</span>}
						{department === null && <span className="porg-badge">org level</span>}
					</span>
					{!compact && member.description && (
						<span className="porg-member-desc porg-clamp-2" title={member.description}>
							{member.description}
						</span>
					)}
				</div>
			</div>
			{!compact && (
				<div className="porg-row-actions">
					{chatId && (
						<button type="button" className="porg-btn porg-btn-sm" onClick={() => portal.navigate(`/s/${encodeURIComponent(chatId)}`)}>
							Open Chat
						</button>
					)}
					<button type="button" className="porg-btn porg-btn-sm" onClick={onEdit}>
						Role
					</button>
					<button
						type="button"
						className="porg-btn porg-btn-sm porg-btn-danger"
						disabled={formBusy}
						onClick={async () => {
							const ok = await portal.ui.confirm({
								title: `Remove ${member.agentId} from the organization?`,
								message: "This only removes the organizational membership; the Pithagoras agent itself is untouched.",
								confirmLabel: "Remove",
								danger: true,
							});
							if (ok) onRemove();
						}}
					>
						Remove
					</button>
				</div>
			)}
		</div>
	);
}

/**
 * One department node of the org chart, rendered recursively in a horizontal
 * tree layout: the department card at the top, and any sub-departments side by
 * side underneath connected by tree lines.
 */
function DeptBranch({
	portal,
	dept,
	departments,
	memberships,
	projects,
	projectMemberships,
	missions,
	busyAgentIds,
	agentChatIds,
	collapsedDepts,
	onToggleCollapse,
	onInspectAgent,
	onNavigateTab,
	onAddSubDept,
	onEditDept,
	onAddMember,
	onEditMember,
	onRemoveMember,
	busy,
}: {
	portal: Portal;
	dept: Department;
	departments: Department[];
	memberships: Membership[];
	projects: Project[];
	projectMemberships: ProjectMembership[];
	missions: Mission[];
	busyAgentIds: Set<string>;
	agentChatIds: Map<string, string>;
	collapsedDepts: Set<string>;
	onToggleCollapse: (deptId: string) => void;
	onInspectAgent: (agentId: string) => void;
	onNavigateTab: (tab: ViewTab) => void;
	onAddSubDept: (parentDept: Department) => void;
	onEditDept: (dept: Department) => void;
	onAddMember: (dept: Department) => void;
	onEditMember: (dept: Department, member: Membership) => void;
	onRemoveMember: (membership: Membership) => void;
	busy: boolean;
}) {
	// Manager deduplication: the manager is shown once in the manager box; the
	// team roster excludes the manager's membership row.
	const deptMembers = memberships.filter((m) => m.departmentId === dept.id && m.agentId !== dept.managerAgentId);
	const managerMembership = memberships.find((m) => m.departmentId === dept.id && m.agentId === dept.managerAgentId);
	const deptProjects = projects.filter((p) => p.responsibleDepartmentId === dept.id);
	const deptMissions = missions.filter((m) => m.departmentId === dept.id && m.state === "active");
	const children = departments.filter((d) => d.parentDepartmentId === dept.id);
	const isCollapsed = collapsedDepts.has(dept.id);

	return (
		<div className="porg-tree-node">
			<div className={`porg-dept-card ${dept.state === "archived" ? "is-archived" : ""}`}>
				<div className="porg-card-head">
					<div>
						<h3 className="porg-card-title">
							{children.length > 0 && (
								<button
									type="button"
									className="porg-btn porg-btn-sm"
									title={isCollapsed ? "Expand sub-departments" : "Collapse sub-departments"}
									onClick={() => onToggleCollapse(dept.id)}
								>
									{isCollapsed ? `▸ ${children.length}` : "▾"}
								</button>
							)}
							{dept.name}
							{dept.state === "archived" && <span className="porg-state porg-state-archived">archived</span>}
						</h3>
						{dept.purpose && (
							<p className="porg-card-sub porg-clamp-2" title={dept.purpose}>
								{dept.purpose}
							</p>
						)}
					</div>
					<div className="porg-row-actions">
						<button type="button" className="porg-btn porg-btn-sm" title="Add sub-department" onClick={() => onAddSubDept(dept)}>
							+ Sub
						</button>
						<button type="button" className="porg-btn porg-btn-sm" onClick={() => onEditDept(dept)}>
							Edit
						</button>
					</div>
				</div>

				{/* Department Manager (shown once; roster excludes the manager) */}
				<div className={`porg-manager-box ${dept.managerAgentId ? "" : "is-empty"}`}>
					{dept.managerAgentId ? (
						<div className="porg-member-main">
							<button type="button" className="porg-agent-link" onClick={() => onInspectAgent(dept.managerAgentId!)}>
								<span className="porg-avatar is-manager">{agentInitials(dept.managerAgentId)}</span>
							</button>
							<div className="porg-member-info">
								<span className="porg-member-name">
									<span
										className={`porg-dot ${busyAgentIds.has(dept.managerAgentId) ? "is-busy" : ""}`}
										title={busyAgentIds.has(dept.managerAgentId) ? "Busy" : "Idle"}
									/>
									<button type="button" className="porg-agent-link" onClick={() => onInspectAgent(dept.managerAgentId!)}>
										{dept.managerAgentId}
									</button>
									<span className="porg-badge porg-badge-manager">Manager</span>
									{managerMembership?.role && managerMembership.role !== "Manager" && (
										<span className="porg-badge porg-badge-accent">{managerMembership.role}</span>
									)}
									{managerMembership?.reportsToAgentId && (
										<span className="porg-badge" title="Reporting line">→ {managerMembership.reportsToAgentId}</span>
									)}
								</span>
							</div>
						</div>
					) : (
						<span className="porg-card-sub">No manager assigned</span>
					)}
					{!dept.managerAgentId && (
						<div className="porg-row-actions">
							<button type="button" className="porg-btn porg-btn-sm" onClick={() => onEditDept(dept)}>
								Set
							</button>
						</div>
					)}
				</div>

				{/* Team Roster (manager excluded — shown once above) */}
				<div className="porg-roster">
					{deptMembers.map((member) => (
						<OrgAgentRow
							key={member.id}
							portal={portal}
							member={member}
							department={dept}
							compact
							live={busyAgentIds.has(member.agentId)}
							chatId={agentChatIds.get(member.agentId)}
							onInspectAgent={onInspectAgent}
							onEdit={() => onEditMember(dept, member)}
							onRemove={() => onRemoveMember(member)}
							formBusy={busy}
						/>
					))}
					<button type="button" className="porg-btn porg-btn-sm" onClick={() => onAddMember(dept)}>
						+ Assign Agent
					</button>
				</div>

				{/* Projects & Missions under this department */}
				{(deptProjects.length > 0 || deptMissions.length > 0) && <div className="porg-divider" />}
				{deptProjects.length > 0 && (
					<div>
						<div className="porg-meta-line" style={{ marginBottom: "0.3rem" }}>
							<strong>Projects ({deptProjects.length})</strong>
						</div>
						<div className="porg-chip-list">
							{deptProjects.map((proj) => {
								const teamCount = projectMemberships.filter((pm) => pm.projectId === proj.id).length;
								return (
									<button key={proj.id} type="button" className="porg-chip-btn" onClick={() => onNavigateTab("projects")}>
										<span>{proj.name}</span>
										<span className="porg-badge">{teamCount}</span>
									</button>
								);
							})}
						</div>
					</div>
				)}
				{deptMissions.length > 0 && (
					<div>
						<div className="porg-meta-line" style={{ marginBottom: "0.3rem" }}>
							<strong>Goals ({deptMissions.length})</strong>
						</div>
						<div className="porg-chip-list">
							{deptMissions.map((m) => (
								<button key={m.id} type="button" className="porg-chip-btn" onClick={() => onNavigateTab("missions")}>
									🎯 {m.title}
								</button>
							))}
						</div>
					</div>
				)}
			</div>

			{/* Sub-departments laid out side-by-side underneath */}
			{children.length > 0 && !isCollapsed && (
				<>
					<div className="porg-tree-stem" />
					<div className="porg-tree-children">
						{children.map((child) => (
							<DeptBranch
								key={child.id}
								portal={portal}
								dept={child}
								departments={departments}
								memberships={memberships}
								projects={projects}
								projectMemberships={projectMemberships}
								missions={missions}
								busyAgentIds={busyAgentIds}
								agentChatIds={agentChatIds}
								collapsedDepts={collapsedDepts}
								onToggleCollapse={onToggleCollapse}
								onInspectAgent={onInspectAgent}
								onNavigateTab={onNavigateTab}
								onAddSubDept={onAddSubDept}
								onEditDept={onEditDept}
								onAddMember={onAddMember}
								onEditMember={onEditMember}
								onRemoveMember={onRemoveMember}
								busy={busy}
							/>
						))}
					</div>
				</>
			)}
		</div>
	);
}

function ReportingTree({
	orgAgentIds,
	departments,
	memberships,
	busyAgentIds,
	onInspectAgent,
}: {
	orgAgentIds: string[];
	departments: Department[];
	memberships: Membership[];
	busyAgentIds: Set<string>;
	onInspectAgent: (agentId: string) => void;
}) {
	const orgSet = new Set(orgAgentIds);
	const deptById = new Map(departments.map((d) => [d.id, d]));

	// Build parent pointer per agent (first membership with a reportsToAgentId inside org).
	const reportsTo = new Map<string, string>();
	for (const m of memberships) {
		if (m.reportsToAgentId && m.reportsToAgentId !== m.agentId && orgSet.has(m.reportsToAgentId) && !reportsTo.has(m.agentId)) {
			reportsTo.set(m.agentId, m.reportsToAgentId);
		}
	}

	const roots = orgAgentIds.filter((id) => !reportsTo.has(id));
	const childrenOf = (managerId: string) => orgAgentIds.filter((id) => reportsTo.get(id) === managerId);

	const renderAgentNode = (agentId: string, visited: Set<string>) => {
		if (visited.has(agentId)) return null;
		const nextVisited = new Set(visited);
		nextVisited.add(agentId);
		const agentMemberships = memberships.filter((m) => m.agentId === agentId);
		const managedDepts = departments.filter((d) => d.managerAgentId === agentId);
		const roles = Array.from(new Set(agentMemberships.map((m) => m.role).filter(Boolean))) as string[];
		const deptNames = Array.from(
			new Set(
				[
					...managedDepts.map((d) => d.name),
					...agentMemberships.map((m) => (m.departmentId ? deptById.get(m.departmentId)?.name : "Org Level")).filter(Boolean),
				] as string[],
			),
		);
		const reports = childrenOf(agentId);

		return (
			<div key={agentId} className="porg-tree-node">
				<button type="button" className="porg-report-card" onClick={() => onInspectAgent(agentId)}>
					<div className="porg-member-main">
						<span className={`porg-avatar ${managedDepts.length > 0 ? "is-manager" : ""}`}>{agentInitials(agentId)}</span>
						<div className="porg-member-info">
							<span className="porg-member-name">
								<span className={`porg-dot ${busyAgentIds.has(agentId) ? "is-busy" : ""}`} />
								<strong>{agentId}</strong>
							</span>
							<div className="porg-meta-line">
								{managedDepts.length > 0 && <span className="porg-badge porg-badge-manager">Manager</span>}
								{roles.map((r) => (
									<span key={r} className="porg-badge porg-badge-accent">{r}</span>
								))}
								{deptNames.map((dn) => (
									<span key={dn} className="porg-badge">{dn}</span>
								))}
							</div>
						</div>
					</div>
				</button>
				{reports.length > 0 && (
					<>
						<div className="porg-tree-stem" />
						<div className="porg-tree-children">
							{reports.map((childId) => renderAgentNode(childId, nextVisited))}
						</div>
					</>
				)}
			</div>
		);
	};

	return (
		<>
			<div className="porg-tree-stem" />
			<div className="porg-tree-children">
				{roots.map((rootId) => renderAgentNode(rootId, new Set()))}
			</div>
		</>
	);
}

/* -------------------------------------------------------------------------- */
/* Task board (kanban alternative to the master-detail list)                 */
/* -------------------------------------------------------------------------- */

const BOARD_COLUMNS: readonly string[] = ["planned", "ready", "running", "review", "blocked", "done", "cancelled"];

function TaskBoard({
	tasks,
	projects,
	missions,
	selectedTaskId,
	onSelect,
}: {
	tasks: Task[];
	projects: Project[];
	missions: Mission[];
	selectedTaskId: string | null;
	onSelect: (taskId: string) => void;
}) {
	return (
		<div className="porg-card" style={{ overflowX: "auto" }}>
			<h3 className="porg-card-title">Task Board ({tasks.length})</h3>
			<div className="porg-board">
				{BOARD_COLUMNS.map((state) => {
					const columnTasks = tasks.filter((t) => t.state === state);
					return (
						<div key={state} className="porg-board-col">
							<div className="porg-meta-line" style={{ justifyContent: "space-between", marginBottom: "0.15rem" }}>
								<span className={`porg-state porg-state-${state}`}>{state}</span>
								<span className="porg-badge">{columnTasks.length}</span>
							</div>
							{columnTasks.map((t) => {
								const proj = projects.find((p) => p.id === t.projectId);
								const mis = missions.find((m) => m.id === t.missionId);
								return (
									<button
										key={t.id}
										type="button"
										className={`porg-board-card ${t.id === selectedTaskId ? "is-selected" : ""}`}
										onClick={() => onSelect(t.id)}
									>
										<strong style={{ fontSize: "0.86rem" }}>{t.title}</strong>
										<span className="porg-card-sub" style={{ fontSize: "0.74rem", marginTop: 0 }}>
											{proj ? `📁 ${proj.name}` : ""} {mis ? `🎯 ${mis.title}` : ""}
											{t.assigneeAgentId ? ` · ${t.assigneeAgentId}` : ""}
										</span>
									</button>
								);
							})}
							{columnTasks.length === 0 && <p className="porg-card-sub" style={{ fontSize: "0.75rem" }}>—</p>}
						</div>
					);
				})}
			</div>
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* Workspaces & Ordner view                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Groups the portal's agent and project folders by organization/department,
 * with a saved display order (per organization, stored server-side in the
 * extension's own store) and Open Chat links. The portal's left sidebar offers
 * no extension slot to regroup or reorder its host folder list, so this view
 * is the extension's own ordering surface (see docs for the minimal upstream
 * proposal).
 */
function WorkspacesView({
	portal,
	activeOrg,
	orgs,
	folders,
	departments,
	memberships,
	projects,
	busy,
	onSaved,
	apiCall,
}: {
	portal: Portal;
	activeOrg: Organization;
	orgs: Organization[];
	folders: WorkspaceFolder[];
	departments: Department[];
	memberships: Membership[];
	projects: Project[];
	busy: boolean;
	onSaved: () => void;
	apiCall: <T = unknown>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown) => Promise<T | null>;
}) {
	const [savedOrder, setSavedOrder] = useState<string[] | null>(null);
	const [draftOrder, setDraftOrder] = useState<string[] | null>(null);

	useEffect(() => {
		let cancelled = false;
		portal.api
			.json<{ order: string[] | null }>(portal.api.url(`/workspaces/order?organizationId=${encodeURIComponent(activeOrg.id)}`))
			.then((payload) => {
				if (!cancelled) setSavedOrder(payload.order ?? null);
			})
			.catch(() => {
				if (!cancelled) setSavedOrder(null);
			});
		return () => {
			cancelled = true;
		};
	}, [portal, activeOrg.id]);

	// Effective order: saved order first (filtered to existing folders), then
	// the remaining folders alphabetically.
	const orderedFolders = useMemo(() => {
		const order = draftOrder ?? savedOrder;
		const byPath = new Map(folders.map((f) => [f.path, f]));
		const result: WorkspaceFolder[] = [];
		if (order) {
			for (const path of order) {
				const folder = byPath.get(path);
				if (folder) {
					result.push(folder);
					byPath.delete(path);
				}
			}
		}
		const rest = Array.from(byPath.values()).sort((a, b) => a.name.localeCompare(b.name));
		return [...result, ...rest];
	}, [folders, savedOrder, draftOrder]);

	// Group folders by organization (agent memberships / project workspace refs).
	const groups = useMemo(() => {
		const orgByName = new Map<string, string>();
		for (const membership of memberships) {
			if (membership.organizationId) orgByName.set(membership.agentId, membership.organizationId);
		}
		const projectOrgByPath = new Map<string, string>();
		for (const project of projects) {
			if (project.workspaceRef) projectOrgByPath.set(project.workspaceRef, project.organizationId);
		}
		const groups = new Map<string, WorkspaceFolder[]>();
		for (const folder of orderedFolders) {
			let organizationId: string | null = null;
			if (folder.kind === "agent") organizationId = orgByName.get(folder.name) ?? null;
			else if (folder.kind === "project") organizationId = projectOrgByPath.get(folder.path) ?? null;
			const key = organizationId ?? "unassigned";
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key)!.push(folder);
		}
		return groups;
	}, [orderedFolders, memberships, projects]);

	const move = (path: string, direction: -1 | 1): void => {
		const order = (draftOrder ?? savedOrder ?? orderedFolders.map((f) => f.path)).slice();
		const index = order.indexOf(path);
		const target = index + direction;
		if (index === -1 || target < 0 || target >= order.length) return;
		const [moved] = order.splice(index, 1);
		order.splice(target, 0, moved);
		setDraftOrder(order);
	};

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
			<div className="porg-card">
				<div className="porg-card-head">
					<div>
						<h3 className="porg-card-title">Workspaces & Ordner</h3>
						<p className="porg-card-sub">
							All agent and project folders reported by the portal, grouped by organization and department, with a saved display order. The portal's own sidebar cannot be regrouped by extensions; this view is the ordering surface.
						</p>
					</div>
					<div className="porg-row-actions">
						{draftOrder && (
							<button
								type="button"
								className="porg-btn porg-btn-sm porg-btn-primary"
								disabled={busy}
								onClick={async () => {
									const res = await apiCall("/workspaces/order", "POST", { organizationId: activeOrg.id, order: draftOrder });
									if (res) {
										setSavedOrder(draftOrder);
										setDraftOrder(null);
										onSaved();
									}
								}}
							>
								Save order
							</button>
						)}
						{draftOrder && (
							<button type="button" className="porg-btn porg-btn-sm" onClick={() => setDraftOrder(null)}>
								Reset
							</button>
						)}
					</div>
				</div>
			</div>

			{Array.from(groups.entries()).map(([organizationKey, groupFolders]) => {
				const organizationName =
					organizationKey === "unassigned" ? "Unassigned folders" : (orgs.find((o) => o.id === organizationKey)?.name ?? `Organization ${organizationKey.slice(0, 8)}`);
				return (
					<div key={organizationKey} style={{ marginTop: "0.75rem" }}>
						<div className="porg-meta-line" style={{ marginBottom: "0.35rem" }}>
							<strong>{organizationName}</strong>
							<span className="porg-badge">{groupFolders.length} folders</span>
						</div>
						<div className="porg-roster">
							{groupFolders.map((folder) => {
								const dept =
									folder.kind === "agent"
										? departments.find((d) => memberships.some((m) => m.departmentId === d.id && m.agentId === folder.name))?.name
										: null;
								return (
									<div key={folder.path} className="porg-member-row">
										<div className="porg-member-main">
											<span className="porg-avatar">{folder.kind === "agent" ? agentInitials(folder.name) : "📁"}</span>
											<div className="porg-member-info">
												<span className="porg-member-name">
													{folder.name}
													<span className="porg-badge">{folder.kind}</span>
													{folder.home && <span className="porg-badge">default</span>}
													{dept && <span className="porg-badge porg-badge-accent">{dept}</span>}
													{folder.chats.length > 0 && <span className="porg-badge">{folder.chats.length} chat(s)</span>}
												</span>
												<span className="porg-mono porg-member-desc">{folder.path}</span>
											</div>
										</div>
										<div className="porg-row-actions">
											<button type="button" className="porg-btn porg-btn-sm" title="Move up" onClick={() => move(folder.path, -1)}>
												↑
											</button>
											<button type="button" className="porg-btn porg-btn-sm" title="Move down" onClick={() => move(folder.path, 1)}>
												↓
											</button>
											{folder.chats.slice(0, 3).map((chat) => (
												<button
													key={chat.id}
													type="button"
													className="porg-btn porg-btn-sm"
													onClick={() => portal.navigate(`/s/${encodeURIComponent(chat.id)}`)}
												>
													Open: {chat.title || chat.id.slice(0, 8)}
												</button>
											))}
										</div>
									</div>
								);
							})}
						</div>
					</div>
				);
			})}
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* Task Inspector                                                             */
/* -------------------------------------------------------------------------- */

function TaskInspector({
	portal,
	detail,
	orgAgentIds,
	projects,
	projectMemberships,
	missions,
	workspaceChoices,
	apiCall,
	onUpdated,
	onDeleted,
	busy,
}: {
	portal: Portal;
	detail: TaskDetail;
	orgAgentIds: string[];
	projects: Project[];
	projectMemberships: ProjectMembership[];
	missions: Mission[];
	workspaceChoices: Array<{ label: string; path: string }>;
	apiCall: <T = unknown>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown) => Promise<T | null>;
	onUpdated: () => void;
	onDeleted: () => void;
	busy: boolean;
}) {
	const { Select } = portal.ui;
	const { task, nextRequiredAction, reviews, dispatches } = detail;

	const [assignee, setAssignee] = useState(task.assigneeAgentId ?? "");
	const [reviewer, setReviewer] = useState(task.reviewerAgentId ?? "");
	const [projectId, setProjectId] = useState(task.projectId ?? "");
	const [missionId, setMissionId] = useState(task.missionId ?? "");
	const [workspace, setWorkspace] = useState(task.workspace ?? "");
	const [customWorkspaceMode, setCustomWorkspaceMode] = useState(false);
	const [promptOverride, setPromptOverride] = useState("");
	const [reviewDecision, setReviewDecision] = useState<"accept" | "request_changes" | "block">("accept");
	const [reviewNote, setReviewNote] = useState("");
	const [transitionTo, setTransitionTo] = useState<string>("ready");
	const [transitionReason, setTransitionReason] = useState("");

	useEffect(() => {
		setAssignee(task.assigneeAgentId ?? "");
		setReviewer(task.reviewerAgentId ?? "");
		setProjectId(task.projectId ?? "");
		setMissionId(task.missionId ?? "");
		setWorkspace(task.workspace ?? "");
		setCustomWorkspaceMode(Boolean(task.workspace && !workspaceChoices.some((w) => w.path === task.workspace)));
	}, [task.id, task.assigneeAgentId, task.reviewerAgentId, task.projectId, task.missionId, task.workspace, workspaceChoices]);

	// Prefer project-assigned agents at top of dropdown when a project is selected
	const candidateAgents = useMemo(() => {
		if (!projectId) return orgAgentIds;
		const projAgents = projectMemberships.filter((pm) => pm.projectId === projectId).map((pm) => pm.agentId);
		const rest = orgAgentIds.filter((id) => !projAgents.includes(id));
		return [...projAgents, ...rest];
	}, [projectId, projectMemberships, orgAgentIds]);

	const canReassign = task.state === "planned" || task.state === "ready" || task.state === "blocked";
	const canStart = (task.state === "planned" || task.state === "ready") && Boolean(task.assigneeAgentId && task.reviewerAgentId);

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
			<div className="porg-card-head">
				<div>
					<h3 className="porg-card-title">
						{task.title}
						<span className={`porg-state porg-state-${task.state}`}>{task.state}</span>
					</h3>
					{task.description && (
						<p className="porg-card-sub" style={{ whiteSpace: "pre-wrap" }}>
							{task.description}
						</p>
					)}
				</div>
				<button
					type="button"
					className="porg-btn porg-btn-sm porg-btn-danger"
					disabled={busy || task.state === "running"}
					title={task.state === "running" ? "Stop the running task before deleting it" : "Delete task"}
					onClick={async () => {
						const ok = await confirmDeletion(
							portal,
							`Delete task "${task.title}"?`,
							"Reviews for this task will be removed; past dispatch records remain in the audit log.",
						);
						if (!ok) return;
						if (await apiCall(`/tasks/${encodeURIComponent(task.id)}`, "DELETE")) {
							onDeleted();
						}
					}}
				>
					Delete Task
				</button>
			</div>

			{task.blockedReason && (
				<div className="porg-badge porg-badge-warn" style={{ whiteSpace: "normal", padding: "0.45rem 0.65rem", borderRadius: "0.5rem" }}>
					Blocked: {task.blockedReason}
				</div>
			)}

			{nextRequiredAction && (
				<div className="porg-meta-line">
					<strong>Next step:</strong> <span>{nextRequiredAction}</span>
				</div>
			)}

			{orgAgentIds.length < 2 && (
				<div className="porg-badge porg-badge-warn" style={{ whiteSpace: "normal", padding: "0.45rem 0.65rem", borderRadius: "0.5rem" }}>
					Tip: Assign at least 2 agents to a department first (one worker + one independent reviewer) to run tasks.
				</div>
			)}

			{/* Assignment Section */}
			{canReassign && (
				<form
					className="porg-member-row"
					style={{ flexDirection: "column", gap: "0.6rem" }}
					onSubmit={async (e) => {
						e.preventDefault();
						if (
							await apiCall(`/tasks/${encodeURIComponent(task.id)}/assign`, "POST", {
								assigneeAgent: assignee || null,
								reviewerAgent: reviewer || null,
								projectId: projectId || null,
								missionId: missionId || null,
								workspace: workspace || null,
							})
						) {
							onUpdated();
						}
					}}
				>
					<strong style={{ fontSize: "0.85rem" }}>Assignment & Context</strong>
					<div className="porg-form-row">
						<div>
							<label className="porg-meta-line" style={{ marginBottom: "0.25rem" }}>Worker Agent (Assignee)</label>
							<Select<string>
								value={assignee}
								onChange={(next) => {
									setAssignee(next);
									if (next && reviewer === next) setReviewer("");
								}}
								options={[
									{ value: "", label: "— Select worker —" },
									...candidateAgents.map((id) => ({ value: id, label: id })),
								]}
							/>
						</div>
						<div>
							<label className="porg-meta-line" style={{ marginBottom: "0.25rem" }}>Independent Reviewer (≠ Worker)</label>
							<Select<string>
								value={reviewer}
								onChange={setReviewer}
								options={[
									{ value: "", label: "— Select reviewer —" },
									...candidateAgents.filter((id) => id !== assignee).map((id) => ({ value: id, label: id })),
								]}
							/>
						</div>
					</div>
					<div className="porg-form-row">
						<div>
							<label className="porg-meta-line" style={{ marginBottom: "0.25rem" }}>Project</label>
							<Select<string>
								value={projectId}
								onChange={(nextProjId) => {
									setProjectId(nextProjId);
									const proj = projects.find((p) => p.id === nextProjId);
									if (proj?.workspaceRef) {
										setWorkspace(proj.workspaceRef);
										setCustomWorkspaceMode(!workspaceChoices.some((w) => w.path === proj.workspaceRef));
									}
								}}
								options={[
									{ value: "", label: "— No project —" },
									...projects.map((p) => ({ value: p.id, label: p.name })),
								]}
							/>
						</div>
						<div>
							<label className="porg-meta-line" style={{ marginBottom: "0.25rem" }}>Mission / Goal</label>
							<Select<string>
								value={missionId}
								onChange={setMissionId}
								options={[
									{ value: "", label: "— No mission —" },
									...missions.map((m) => ({ value: m.id, label: m.title })),
								]}
							/>
						</div>
					</div>
					<div>
						<label className="porg-meta-line" style={{ marginBottom: "0.25rem" }}>Workspace (optional; defaults to project or worker home)</label>
						<Select<string>
							value={customWorkspaceMode ? "__custom__" : workspace}
							onChange={(val) => {
								if (val === "__custom__") {
									setCustomWorkspaceMode(true);
								} else {
									setCustomWorkspaceMode(false);
									setWorkspace(val);
								}
							}}
							options={[
								{ value: "", label: "Default (project workspace or worker home)" },
								...workspaceChoices.map((w) => ({ value: w.path, label: w.label, hint: w.path, text: `${w.label} ${w.path}` })),
								{ value: "__custom__", label: "Custom directory path..." },
							]}
						/>
						{customWorkspaceMode && (
							<input
								className="porg-input"
								style={{ marginTop: "0.4rem" }}
								value={workspace}
								onChange={(e) => setWorkspace(e.target.value)}
								placeholder="/absolute/path/to/workspace"
							/>
						)}
					</div>
					<div>
						<button type="submit" className="porg-btn porg-btn-sm porg-btn-primary" disabled={busy}>
							Save Assignment
						</button>
					</div>
				</form>
			)}

			{/* Start Execution */}
			{(task.state === "planned" || task.state === "ready") && (
				<form
					className="porg-member-row"
					style={{ flexDirection: "column", gap: "0.5rem" }}
					onSubmit={async (e) => {
						e.preventDefault();
						if (
							await apiCall(`/tasks/${encodeURIComponent(task.id)}/start`, "POST", {
								prompt: promptOverride.trim() || undefined,
							})
						) {
							setPromptOverride("");
							onUpdated();
						}
					}}
				>
					<strong style={{ fontSize: "0.85rem" }}>Dispatch to Worker ({task.assigneeAgentId ?? "assign first"})</strong>
					<input
						className="porg-input"
						value={promptOverride}
						onChange={(e) => setPromptOverride(e.target.value)}
						placeholder="Optional instructions override (defaults to task description)"
					/>
					<div>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={!canStart || busy}>
							{busy ? "Running..." : "▶ Start Task"}
						</button>
					</div>
				</form>
			)}

			{/* Latest Result */}
			{task.resultSummary && (
				<div>
					<strong style={{ fontSize: "0.85rem" }}>Worker Result</strong>
					<div className="porg-result-box" style={{ marginTop: "0.3rem" }}>
						{task.resultSummary}
					</div>
				</div>
			)}

			{/* Independent Review Form */}
			{task.state === "review" && (
				<form
					className="porg-member-row"
					style={{ flexDirection: "column", gap: "0.5rem" }}
					onSubmit={async (e) => {
						e.preventDefault();
						if (
							await apiCall(`/tasks/${encodeURIComponent(task.id)}/review`, "POST", {
								reviewerAgent: task.reviewerAgentId ?? "",
								decision: reviewDecision,
								note: reviewNote.trim() || undefined,
							})
						) {
							setReviewNote("");
							onUpdated();
						}
					}}
				>
					<strong style={{ fontSize: "0.85rem" }}>Independent Review (Reviewer: {task.reviewerAgentId})</strong>
					<div className="porg-form-row">
						<Select<"accept" | "request_changes" | "block">
							value={reviewDecision}
							onChange={setReviewDecision}
							options={[
								{ value: "accept", label: "Accept (→ done)" },
								{ value: "request_changes", label: "Request changes (→ ready)" },
								{ value: "block", label: "Block (→ blocked)" },
							]}
						/>
						<input className="porg-input" value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder="Review note / feedback" />
					</div>
					<div>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={busy}>
							Submit Review
						</button>
					</div>
				</form>
			)}

			{/* Linked Sessions */}
			{dispatches.length > 0 && (
				<div>
					<strong style={{ fontSize: "0.85rem" }}>Linked Native Sessions ({dispatches.length})</strong>
					<div className="porg-roster" style={{ marginTop: "0.35rem" }}>
						{dispatches.map((d) => (
							<div key={d.id} className="porg-member-row">
								<div className="porg-member-info">
									<span className="porg-member-name">
										<span className={`porg-state porg-state-${d.state}`}>{d.state}</span>
										<span>{d.workerId}</span>
										{d.sessionRef && <span className="porg-mono porg-card-sub">{d.sessionRef}</span>}
									</span>
									{d.errorText && <span className="porg-member-desc">{d.errorText}</span>}
								</div>
								<div className="porg-row-actions">
									{d.sessionRef && d.driver === "portal-chats" && (
										<button
											type="button"
											className="porg-btn porg-btn-sm"
											onClick={() => portal.navigate(`/s/${encodeURIComponent(d.sessionRef!)}`)}
										>
											Open Chat
										</button>
									)}
									{(d.state === "running" || d.state === "dispatching") && (
										<button
											type="button"
											className="porg-btn porg-btn-sm porg-btn-danger"
											onClick={async () => {
												await apiCall(`/dispatches/${encodeURIComponent(d.id)}/stop`, "POST", {});
												onUpdated();
											}}
										>
											Stop
										</button>
									)}
								</div>
							</div>
						))}
					</div>
				</div>
			)}

			{/* Reviews History */}
			{reviews.length > 0 && (
				<div>
					<strong style={{ fontSize: "0.85rem" }}>Reviews ({reviews.length})</strong>
					<div className="porg-roster" style={{ marginTop: "0.35rem" }}>
						{reviews.map((r) => (
							<div key={r.id} className="porg-member-row">
								<div className="porg-member-info">
									<span className="porg-member-name">
										<strong>{r.reviewerAgentId}</strong>
										<span className="porg-badge">{r.decision}</span>
									</span>
									{r.note && <span className="porg-member-desc">{r.note}</span>}
								</div>
							</div>
						))}
					</div>
				</div>
			)}

			{/* Manual-safe State Change */}
			{task.state !== "done" && task.state !== "cancelled" && (
				<form
					className="porg-meta-line"
					onSubmit={async (e) => {
						e.preventDefault();
						if (
							await apiCall(`/tasks/${encodeURIComponent(task.id)}/transition`, "POST", {
								to: transitionTo,
								reason: transitionReason.trim() || undefined,
							})
						) {
							setTransitionReason("");
							onUpdated();
						}
					}}
				>
					<span>State action:</span>
					<Select<string>
						size="sm"
						value={transitionTo}
						onChange={setTransitionTo}
						options={MANUAL_TASK_STATES.map((s) => ({ value: s, label: s }))}
					/>
					<input
						className="porg-input"
						style={{ width: "12rem" }}
						value={transitionReason}
						onChange={(e) => setTransitionReason(e.target.value)}
						placeholder="Reason (optional)"
					/>
					<button type="submit" className="porg-btn porg-btn-sm" disabled={busy}>
						Apply
					</button>
				</form>
			)}
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* Modals for Orgs, Departments, Agent Memberships, Projects, Missions, Tasks */
/* -------------------------------------------------------------------------- */

function OrgModals({
	portal,
	modal,
	activeOrg,
	departments,
	memberships,
	projects,
	projectMemberships,
	missions,
	tasks,
	agentBudgets,
	allKnownAgentIds,
	orgAgentIds,
	workspaceChoices,
	agentChatIds,
	onOpenModal,
	busy,
	apiCall,
	onClose,
	onSaved,
	onReload,
}: {
	portal: Portal;
	modal: Exclude<ModalState, null>;
	activeOrg: Organization | null;
	departments: Department[];
	memberships: Membership[];
	projects: Project[];
	projectMemberships: ProjectMembership[];
	missions: Mission[];
	tasks: Task[];
	agentBudgets: AgentBudget[];
	allKnownAgentIds: string[];
	orgAgentIds: string[];
	workspaceChoices: Array<{ label: string; path: string }>;
	agentChatIds: Map<string, string>;
	onOpenModal: (next: ModalState) => void;
	busy: boolean;
	apiCall: <T = unknown>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown) => Promise<T | null>;
	onClose: () => void;
	onSaved: (newOrgId?: string) => void;
	onReload: () => void;
}) {
	const { Modal, Field, Select, Segments } = portal.ui;

	// Shared form state initialized per modal kind
	const [name, setName] = useState(() => {
		if (modal.kind === "edit-org") return modal.org.name;
		if (modal.kind === "edit-dept") return modal.dept.name;
		if (modal.kind === "edit-project") return modal.project.name;
		if (modal.kind === "edit-mission") return modal.mission.title;
		return "";
	});
	const [description, setDescription] = useState(() => {
		if (modal.kind === "edit-org") return modal.org.description ?? "";
		if (modal.kind === "edit-dept") return modal.dept.purpose ?? "";
		if (modal.kind === "edit-dept-member") return modal.membership.description ?? "";
		if (modal.kind === "edit-project") return modal.project.description ?? "";
		if (modal.kind === "edit-mission") return modal.mission.goal;
		return "";
	});
	const [criteria, setCriteria] = useState(() => (modal.kind === "edit-mission" ? modal.mission.acceptanceCriteria ?? "" : ""));
	const [stateVal, setStateVal] = useState<string>(() => {
		if (modal.kind === "edit-org") return modal.org.state;
		if (modal.kind === "edit-dept") return modal.dept.state;
		if (modal.kind === "edit-project") return modal.project.state;
		if (modal.kind === "edit-mission") return modal.mission.state;
		return "active";
	});
	const [deptId, setDeptId] = useState<string>(() => {
		if (modal.kind === "add-dept-member") return modal.dept?.id ?? "";
		if (modal.kind === "edit-dept-member") return modal.membership.departmentId ?? "";
		if (modal.kind === "create-project") return modal.preselectDeptId ?? departments[0]?.id ?? "";
		if (modal.kind === "edit-project") return modal.project.responsibleDepartmentId;
		if (modal.kind === "create-mission") return modal.preselectDeptId ?? departments[0]?.id ?? "";
		if (modal.kind === "edit-mission") return modal.mission.departmentId ?? "";
		return departments[0]?.id ?? "";
	});
	const [projectId, setProjectId] = useState<string>(() => {
		if (modal.kind === "create-mission") return modal.preselectProjectId ?? "";
		if (modal.kind === "edit-mission") return modal.mission.projectId ?? "";
		if (modal.kind === "create-task") return modal.preselectProjectId ?? "";
		return "";
	});
	const [missionId, setMissionId] = useState<string>(() => (modal.kind === "create-task" ? modal.preselectMissionId ?? "" : ""));
	const [agentId, setAgentId] = useState<string>(() => {
		if (modal.kind === "edit-dept") return modal.dept.managerAgentId ?? "";
		if (modal.kind === "add-dept-member") return modal.preselectAgentId ?? "";
		if (modal.kind === "edit-mission") return modal.mission.managerAgentId ?? "";
		if (modal.kind === "quick-task") return modal.preselectAgentId ?? orgAgentIds[0] ?? allKnownAgentIds[0] ?? "";
		return "";
	});
	const [quickTaskMode, setQuickTaskMode] = useState<"task" | "chat">("task");
	const [startNow, setStartNow] = useState(true);
	const [maxTasksVal, setMaxTasksVal] = useState<string>(() =>
		modal.kind === "edit-mission" && modal.mission.maxTasks !== undefined ? String(modal.mission.maxTasks) : "10",
	);
	const [maxRetriesVal, setMaxRetriesVal] = useState<string>(() =>
		modal.kind === "edit-mission" && modal.mission.maxRetries !== undefined ? String(modal.mission.maxRetries) : "2",
	);
	const [dependsOnTaskId, setDependsOnTaskId] = useState<string>("");
	const [requireApprovalVal, setRequireApprovalVal] = useState<boolean>(() =>
		modal.kind === "edit-mission" ? Boolean(modal.mission.requireApproval) : false,
	);
	const [budgetTokensVal, setBudgetTokensVal] = useState<string>(() =>
		modal.kind === "edit-mission" && modal.mission.budgetTokens != null ? String(modal.mission.budgetTokens) : "",
	);
	const [intervalMinutesVal, setIntervalMinutesVal] = useState<string>("60");
	const [reviewerId, setReviewerId] = useState<string>("");
	const [role, setRole] = useState<string>(() => (modal.kind === "edit-dept-member" ? modal.membership.role ?? "" : ""));
	const [reportsTo, setReportsTo] = useState<string>(() =>
		modal.kind === "edit-dept-member" ? modal.membership.reportsToAgentId ?? "" : "",
	);
	const [parentDeptId, setParentDeptId] = useState<string>(() => {
		if (modal.kind === "edit-dept") return modal.dept.parentDepartmentId ?? "";
		if (modal.kind === "create-dept") return modal.preselectParentDeptId ?? "";
		return "";
	});
	const [workspaceRef, setWorkspaceRef] = useState<string>(() => (modal.kind === "edit-project" ? modal.project.workspaceRef ?? "" : ""));
	const [customProjectWs, setCustomProjectWs] = useState<boolean>(() =>
		modal.kind === "edit-project" ? Boolean(modal.project.workspaceRef && !workspaceChoices.some((w) => w.path === modal.project.workspaceRef)) : false,
	);
	const [alsoAddMember, setAlsoAddMember] = useState(true);

	if (modal.kind === "create-org" || modal.kind === "edit-org") {
		const isEdit = modal.kind === "edit-org";
		return (
			<Modal title={isEdit ? `Edit ${modal.org.name}` : "New Organization"} onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim()) return;
						if (isEdit) {
							const res = await apiCall(`/organizations/${encodeURIComponent(modal.org.id)}`, "PATCH", {
								name: name.trim(),
								description: description.trim() || null,
								state: stateVal,
							});
							if (res) onSaved();
						} else {
							const res = await apiCall<{ organization: Organization }>("/organizations", "POST", {
								name: name.trim(),
								description: description.trim() || undefined,
							});
							if (res) onSaved(res.organization.id);
						}
					}}
				>
					<Field label="Organization Name">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Acme Studio" autoFocus required />
					</Field>
					<Field label="Description / Purpose">
						<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this organization builds and operates" />
					</Field>
					<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
						<Field label="Lifecycle State">
							<Select<string>
								value={stateVal}
								onChange={setStateVal}
								options={[
									{ value: "active", label: "active" },
									{ value: "archived", label: "archived" },
								]}
							/>
						</Field>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !name.trim()}>
							{isEdit ? "Save Changes" : "Create Organization"}
						</button>
					</div>
				</form>
			</Modal>
		);
	}

	if (!activeOrg) return null;

	if (modal.kind === "create-dept" || modal.kind === "edit-dept") {
		const isEdit = modal.kind === "edit-dept";
		return (
			<Modal title={isEdit ? `Edit Department: ${modal.dept.name}` : `New Department in ${activeOrg.name}`} onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim()) return;
						if (isEdit) {
							const res = await apiCall(`/departments/${encodeURIComponent(modal.dept.id)}`, "PATCH", {
								name: name.trim(),
								purpose: description.trim() || null,
								managerAgent: agentId.trim() || null,
								parentDepartmentId: parentDeptId || null,
								state: stateVal,
							});
							if (res) {
								if (alsoAddMember && agentId.trim() && !memberships.some((m) => m.departmentId === modal.dept.id && m.agentId === agentId.trim())) {
									await apiCall(`/departments/${encodeURIComponent(modal.dept.id)}/members`, "POST", {
										agentId: agentId.trim(),
										role: "Manager",
									});
								}
								onSaved();
							}
						} else {
							const res = await apiCall<{ department: Department }>(`/organizations/${encodeURIComponent(activeOrg.id)}/departments`, "POST", {
								name: name.trim(),
								purpose: description.trim() || undefined,
								managerAgent: agentId.trim() || undefined,
								parentDepartmentId: parentDeptId || undefined,
							});
							if (res) {
								if (alsoAddMember && agentId.trim()) {
									await apiCall(`/departments/${encodeURIComponent(res.department.id)}/members`, "POST", {
										agentId: agentId.trim(),
										role: "Manager",
									});
								}
								onSaved();
							}
						}
					}}
				>
					<Field label="Department Name">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Engineering, Product, QA" autoFocus required />
					</Field>
					<Field label="Purpose / Charter">
						<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Responsibilities of this department" />
					</Field>
					<Field label="Department Manager (Pithagoras Agent)" hint="Select an existing Pithagoras agent to lead this department">
						{allKnownAgentIds.length > 0 ? (
							<Select<string>
								value={agentId}
								onChange={setAgentId}
								options={[
									{ value: "", label: "— No manager yet —" },
									...allKnownAgentIds.map((id) => ({ value: id, label: id })),
								]}
							/>
						) : (
							<input
								className="porg-input"
								value={agentId}
								onChange={(e) => setAgentId(e.target.value)}
								placeholder="Agent name (optional)"
							/>
						)}
					</Field>
					{agentId.trim() !== "" && (
						<label className="porg-meta-line" style={{ cursor: "pointer" }}>
							<input type="checkbox" checked={alsoAddMember} onChange={(e) => setAlsoAddMember(e.target.checked)} />
							<span>Also list {agentId.trim()} in this department&apos;s team roster</span>
						</label>
					)}
					<Field label="Parent Department" hint="Nest this department under another department of the same organization (optional; cycles are rejected)">
						<Select<string>
							value={parentDeptId}
							onChange={setParentDeptId}
							options={[
								{ value: "", label: "— Top level —" },
								// While editing, the department itself and its own
								// descendants cannot be its parent (cycle guard).
								...departments
									.filter((d) => !(isEdit && isDescendantOrSelf(departments, modal.dept.id, d.id)))
									.map((d) => ({ value: d.id, label: d.name })),
							]}
						/>
					</Field>
					<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
						<Field label="State">
							<Select<string>
								value={stateVal}
								onChange={setStateVal}
								options={[
									{ value: "active", label: "active" },
									{ value: "archived", label: "archived" },
								]}
							/>
						</Field>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "space-between" }}>
						<div>
							<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
								<button
									type="button"
									className="porg-btn porg-btn-danger"
									disabled={busy}
									onClick={async () => {
										const ok = await confirmDeletion(
											portal,
											`Delete department "${modal.dept.name}"?`,
											"Memberships in this department will be removed. Reassign or delete owned projects first.",
										);
										if (!ok) return;
										if (await apiCall(`/departments/${encodeURIComponent(modal.dept.id)}`, "DELETE")) {
											onSaved();
										}
									}}
								>
									Delete Department
								</button>
							)}
						</div>
						<div className="porg-row-actions">
							<button type="button" className="porg-btn" onClick={onClose}>
								Cancel
							</button>
							<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !name.trim()}>
								{isEdit ? "Save Department" : "Create Department"}
							</button>
						</div>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "add-dept-member" || modal.kind === "edit-dept-member") {
		const isEdit = modal.kind === "edit-dept-member";
		// Department target: "" means organization level (no department). deptId
		// is initialized from the membership when editing.
		const effectiveDeptId = deptId;
		const targetDept = effectiveDeptId ? (departments.find((d) => d.id === effectiveDeptId) ?? null) : null;
		// One membership per agent per organization: candidates exclude agents
		// already in this organization.
		const existingInOrg = new Set(memberships.map((m) => m.agentId));
		const selectableAgents = allKnownAgentIds.filter((id) => !existingInOrg.has(id));
		const reportsToCandidates = orgAgentIds.filter((id) => !(isEdit && modal.membership.agentId === id));

		return (
			<Modal
				title={isEdit
					? `Edit Role: ${modal.membership.agentId}`
					: targetDept
						? `Assign Agent to Department`
						: `Assign Agent to Organization`}
				subtitle={`Organization: ${activeOrg.name}`}
				onClose={onClose}
			>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (isEdit) {
							const res = await apiCall(`/memberships/${encodeURIComponent(modal.membership.id)}`, "PATCH", {
								role: role.trim() || null,
								description: description.trim() || null,
								reportsToAgent: reportsTo.trim() || null,
								departmentId: effectiveDeptId || null,
							});
							if (res) onSaved();
						} else {
							if (!agentId.trim()) return;
							const res = effectiveDeptId
								? await apiCall(`/departments/${encodeURIComponent(effectiveDeptId)}/members`, "POST", {
										agentId: agentId.trim(),
										role: role.trim() || undefined,
										description: description.trim() || undefined,
										reportsToAgent: reportsTo.trim() || undefined,
									})
								: await apiCall(`/organizations/${encodeURIComponent(activeOrg.id)}/members`, "POST", {
										agentId: agentId.trim(),
										role: role.trim() || undefined,
										description: description.trim() || undefined,
										reportsToAgent: reportsTo.trim() || undefined,
									});
							if (res) onSaved();
						}
					}}
				>
					{!isEdit && (
						<>
							<Field label="Department" hint="Leave at organization level to assign the agent directly to the organization (staff / exec / org pool)">
								<Select<string>
									value={effectiveDeptId}
									onChange={(nextDept) => {
										setDeptId(nextDept);
										setAgentId("");
									}}
									options={[
										{ value: "", label: "— Organization level (no department) —" },
										...departments.map((d) => ({ value: d.id, label: d.name })),
									]}
								/>
							</Field>
							<Field label="Pithagoras Agent" hint="Pick from discovered host agents or type an existing agent name">
								{selectableAgents.length > 0 ? (
									<Select<string>
										value={agentId}
										onChange={setAgentId}
										placeholder="— Select agent —"
										options={selectableAgents.map((id) => ({ value: id, label: id }))}
									/>
								) : (
									<input className="porg-input" value={agentId} onChange={(e) => setAgentId(e.target.value)} placeholder="Agent id" required />
								)}
							</Field>
						</>
					)}
					<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
						<Field label="Department Assignment" hint="Move the membership to another department of this organization, or to organization level">
							<Select<string>
								value={effectiveDeptId}
								onChange={(nextDept) => setDeptId(nextDept)}
								options={[
									{ value: "", label: "— Organization level (no department) —" },
									...departments.map((d) => ({ value: d.id, label: d.name })),
								]}
							/>
						</Field>
					)}
					<Field label="Role Title">
						<input className="porg-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="e.g. Backend Developer, QA Reviewer" />
						<div className="porg-chip-list" style={{ marginTop: "0.35rem" }}>
							{ROLE_PRESETS.map((preset) => (
								<button key={preset} type="button" className="porg-chip-btn" onClick={() => setRole(preset)}>
									{preset}
								</button>
							))}
						</div>
					</Field>
					<Field label="Reports To" hint="Which agent this agent reports to (same organization; no self-reporting, no cycles)">
						<Select<string>
							value={reportsTo}
							onChange={setReportsTo}
							options={[
								{ value: "", label: "— No reporting line —" },
								...reportsToCandidates.map((id) => ({ value: id, label: id })),
							]}
						/>
					</Field>
					<Field label="Responsibilities / Role Description" hint="Visible in the Org Chart and returned to the agent via org_my_context">
						<textarea
							className="porg-textarea"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="What this agent is responsible for in this organization"
						/>
					</Field>
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || (!isEdit && !agentId.trim())}>
							{isEdit ? "Save Role" : "Assign Agent"}
						</button>
					</div>
				</form>
			</Modal>
		);
	}


	if (modal.kind === "create-project" || modal.kind === "edit-project") {
		const isEdit = modal.kind === "edit-project";
		return (
			<Modal title={isEdit ? `Edit Project: ${modal.project.name}` : `New Project in ${activeOrg.name}`} onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim() || !deptId) return;
						if (isEdit) {
							const res = await apiCall(`/projects/${encodeURIComponent(modal.project.id)}`, "PATCH", {
								name: name.trim(),
								description: description.trim() || null,
								departmentId: deptId,
								workspaceRef: workspaceRef.trim() || null,
								state: stateVal,
							});
							if (res) onSaved();
						} else {
							const res = await apiCall("/projects", "POST", {
								organizationId: activeOrg.id,
								name: name.trim(),
								description: description.trim() || undefined,
								departmentId: deptId,
								workspaceRef: workspaceRef.trim() || undefined,
							});
							if (res) onSaved();
						}
					}}
				>
					<Field label="Project Name">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Web Portal, Core API" autoFocus required />
					</Field>
					<Field label="Responsible Department">
						<Select<string>
							value={deptId}
							onChange={setDeptId}
							options={departments.map((d) => ({ value: d.id, label: d.name }))}
						/>
					</Field>
					<Field label="Project Description">
						<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Scope and goals of this project" />
					</Field>
					<Field label="Workspace Directory" hint="Pick an existing Pithagoras project folder or leave empty">
						<Select<string>
							value={customProjectWs ? "__custom__" : workspaceRef}
							onChange={(val) => {
								if (val === "__custom__") {
									setCustomProjectWs(true);
								} else {
									setCustomProjectWs(false);
									setWorkspaceRef(val);
								}
							}}
							options={[
								{ value: "", label: "— No fixed folder —" },
								...workspaceChoices.map((w) => ({ value: w.path, label: w.label, hint: w.path, text: `${w.label} ${w.path}` })),
								{ value: "__custom__", label: "Custom path..." },
							]}
						/>
						{customProjectWs && (
							<input
								className="porg-input"
								style={{ marginTop: "0.4rem" }}
								value={workspaceRef}
								onChange={(e) => setWorkspaceRef(e.target.value)}
								placeholder="/absolute/path/to/workspace"
							/>
						)}
					</Field>
					<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
						<Field label="State">
							<Select<string>
								value={stateVal}
								onChange={setStateVal}
								options={[
									{ value: "active", label: "active" },
									{ value: "archived", label: "archived" },
								]}
							/>
						</Field>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "space-between" }}>
						<div>
							<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
								<button
									type="button"
									className="porg-btn porg-btn-danger"
									disabled={busy}
									onClick={async () => {
										const ok = await confirmDeletion(
											portal,
											`Delete project "${modal.project.name}"?`,
											"Project agent assignments will be removed and tasks/missions unlinked from this project.",
										);
										if (!ok) return;
										if (await apiCall(`/projects/${encodeURIComponent(modal.project.id)}`, "DELETE")) {
											onSaved();
										}
									}}
								>
									Delete Project
								</button>
							)}
						</div>
						<div className="porg-row-actions">
							<button type="button" className="porg-btn" onClick={onClose}>
								Cancel
							</button>
							<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !name.trim() || !deptId}>
								{isEdit ? "Save Project" : "Create Project"}
							</button>
						</div>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "add-project-member") {
		const alreadyInProject = new Set(projectMemberships.filter((pm) => pm.projectId === modal.project.id).map((pm) => pm.agentId));
		const availableOrgAgents = orgAgentIds.filter((id) => !alreadyInProject.has(id));
		return (
			<Modal title={`Assign Agent to Project: ${modal.project.name}`} onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!agentId) return;
						const res = await apiCall(`/projects/${encodeURIComponent(modal.project.id)}/members`, "POST", {
							agentId,
							role: role.trim() || undefined,
							description: description.trim() || undefined,
						});
						if (res) onSaved();
					}}
				>
					{orgAgentIds.length === 0 ? (
						<p className="porg-card-sub">
							Assign agents to a department in {activeOrg.name} first; project team members are drawn from the organization&apos;s members.
						</p>
					) : (
						<>
							<Field label="Organization Member Agent">
								<Select<string>
									value={agentId}
									onChange={setAgentId}
									placeholder="— Select agent —"
									options={availableOrgAgents.map((id) => ({ value: id, label: id }))}
								/>
							</Field>
							<Field label="Project Role">
								<input className="porg-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="e.g. Tech Lead, Implementer, Reviewer" />
								<div className="porg-chip-list" style={{ marginTop: "0.35rem" }}>
									{ROLE_PRESETS.map((preset) => (
										<button key={preset} type="button" className="porg-chip-btn" onClick={() => setRole(preset)}>
											{preset}
										</button>
									))}
								</div>
							</Field>
							<Field label="Project Responsibilities">
								<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Focus area on this project" />
							</Field>
						</>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !agentId}>
							Assign to Project
						</button>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "create-mission" || modal.kind === "edit-mission") {
		const isEdit = modal.kind === "edit-mission";
		return (
			<Modal title={isEdit ? `Edit Mission: ${modal.mission.title}` : `New Mission / Goal`} wide onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim() || !description.trim()) return;
						if (isEdit) {
							const parsedBudget = budgetTokensVal.trim() === "" ? null : Number.parseInt(budgetTokensVal, 10);
							const res = await apiCall(`/missions/${encodeURIComponent(modal.mission.id)}`, "PATCH", {
								title: name.trim(),
								goal: description.trim(),
								acceptanceCriteria: criteria.trim() || null,
								departmentId: deptId || null,
								projectId: projectId || null,
								managerAgent: agentId || null,
								state: stateVal,
								maxTasks: Number.parseInt(maxTasksVal, 10) || undefined,
								maxRetries: Number.isNaN(Number.parseInt(maxRetriesVal, 10)) ? undefined : Number.parseInt(maxRetriesVal, 10),
								requireApproval: requireApprovalVal,
								budgetTokens: parsedBudget,
							});
							if (res) onSaved();
						} else {
							const parsedBudget = budgetTokensVal.trim() === "" ? undefined : Number.parseInt(budgetTokensVal, 10);
							const res = await apiCall("/missions", "POST", {
								organizationId: activeOrg.id,
								departmentId: deptId || undefined,
								projectId: projectId || undefined,
								title: name.trim(),
								goal: description.trim(),
								acceptanceCriteria: criteria.trim() || undefined,
								managerAgent: agentId || undefined,
								maxTasks: Number.parseInt(maxTasksVal, 10) || undefined,
								maxRetries: Number.isNaN(Number.parseInt(maxRetriesVal, 10)) ? undefined : Number.parseInt(maxRetriesVal, 10),
								requireApproval: requireApprovalVal,
								budgetTokens: parsedBudget,
							});
							if (res) onSaved();
						}
					}}
				>
					<Field label="Mission Title">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Ship v1 Authentication Flow" autoFocus required />
					</Field>
					<div className="porg-form-row">
						<Field label="Responsible Department">
							<Select<string>
								value={deptId}
								onChange={(dId) => {
									setDeptId(dId);
									const d = departments.find((dept) => dept.id === dId);
									if (d?.managerAgentId && !agentId) setAgentId(d.managerAgentId);
								}}
								options={[
									{ value: "", label: "— Organization-wide —" },
									...departments.map((d) => ({ value: d.id, label: d.name })),
								]}
							/>
						</Field>
						<Field label="Target Project (optional)">
							<Select<string>
								value={projectId}
								onChange={setProjectId}
								options={[
									{ value: "", label: "— No specific project —" },
									...projects.map((p) => ({ value: p.id, label: p.name })),
								]}
							/>
						</Field>
					</div>
					<Field label="Responsible Manager Agent" hint="Defaults to the selected department's manager when left empty">
						<Select<string>
							value={agentId}
							onChange={setAgentId}
							options={[
								{ value: "", label: "— Default (Department Manager) —" },
								...orgAgentIds.map((id) => ({ value: id, label: id })),
							]}
						/>
					</Field>
					<Field label="Goal Statement">
						<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Concrete outcome to achieve and boundaries to respect" required />
					</Field>
					<Field label="Acceptance Criteria (optional)">
						<textarea className="porg-textarea" value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder="Measurable conditions for marking this mission complete" />
					</Field>
					<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
						<Field label="Mission State">
							<Select<string>
								value={stateVal}
								onChange={setStateVal}
								options={MISSION_STATES.map((s) => ({ value: s, label: s }))}
							/>
						</Field>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "space-between" }}>
						<div>
							<div className="porg-form-row">
						<Field label="Max Tasks (1-50)">
							<input className="porg-input" type="number" min={1} max={50} value={maxTasksVal} onChange={(e) => setMaxTasksVal(e.target.value)} />
						</Field>
						<Field label="Max Retries per Task (0-10)">
							<input className="porg-input" type="number" min={0} max={10} value={maxRetriesVal} onChange={(e) => setMaxRetriesVal(e.target.value)} />
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Token Budget (optional)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={budgetTokensVal}
								onChange={(e) => setBudgetTokensVal(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<Field label="Approval Gate">
							<label className="porg-meta-line" style={{ cursor: "pointer", paddingTop: "0.45rem" }}>
								<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
								<span>Require approval before running</span>
							</label>
						</Field>
					</div>
					{isEdit && (
								<button
									type="button"
									className="porg-btn porg-btn-danger"
									disabled={busy}
									onClick={async () => {
										const ok = await confirmDeletion(
											portal,
											`Delete mission "${modal.mission.title}"?`,
											"Tasks linked to this mission will be kept and unlinked from the mission.",
										);
										if (!ok) return;
										if (await apiCall(`/missions/${encodeURIComponent(modal.mission.id)}`, "DELETE")) {
											onSaved();
										}
									}}
								>
									Delete Mission
								</button>
							)}
						</div>
						<div className="porg-row-actions">
							<button type="button" className="porg-btn" onClick={onClose}>
								Cancel
							</button>
							<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !name.trim() || !description.trim()}>
								{isEdit ? "Save Mission" : "Create Mission"}
							</button>
						</div>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "create-task") {
		return (
			<Modal title="New Task" wide onClose={onClose}>
				<form
					className="porg-form-stack"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim()) return;
						const res = await apiCall("/tasks", "POST", {
							organizationId: activeOrg.id,
							projectId: projectId || undefined,
							missionId: missionId || undefined,
							title: name.trim(),
							description: description.trim() || undefined,
							assigneeAgent: agentId || undefined,
							reviewerAgent: reviewerId || undefined,
							dependsOnTaskId: dependsOnTaskId || undefined,
							requireApproval: requireApprovalVal,
						});
						if (res) onSaved();
					}}
				>
					<Field label="Task Title">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Short bounded work package title" autoFocus required />
					</Field>
					<div className="porg-form-row">
						<Field label="Project">
							<Select<string>
								value={projectId}
								onChange={setProjectId}
								options={[
									{ value: "", label: "— No project —" },
									...projects.map((p) => ({ value: p.id, label: p.name })),
								]}
							/>
						</Field>
						<Field label="Mission / Goal">
							<Select<string>
								value={missionId}
								onChange={setMissionId}
								options={[
									{ value: "", label: "— No mission —" },
									...missions.map((m) => ({ value: m.id, label: m.title })),
								]}
							/>
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Worker Agent (Assignee)">
							<Select<string>
								value={agentId}
								onChange={(next) => {
									setAgentId(next);
									if (next && reviewerId === next) setReviewerId("");
								}}
								options={[
									{ value: "", label: "— Assign later —" },
									...orgAgentIds.map((id) => ({ value: id, label: id })),
								]}
							/>
						</Field>
						<Field label="Independent Reviewer (≠ Worker)">
							<Select<string>
								value={reviewerId}
								onChange={setReviewerId}
								options={[
									{ value: "", label: "— Assign later —" },
									...orgAgentIds.filter((id) => id !== agentId).map((id) => ({ value: id, label: id })),
								]}
							/>
						</Field>
					</div>
					<Field label="Depends On Task (optional)">
						<Select<string>
							value={dependsOnTaskId}
							onChange={setDependsOnTaskId}
							options={[
								{ value: "", label: "— No dependency —" },
								...tasks.map((t) => ({ value: t.id, label: `${t.title} (${t.state})` })),
							]}
						/>
					</Field>
					<Field label="Work Package Instructions / Description">
						<textarea className="porg-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Clear instructions, boundaries, and expected deliverables for the assigned agent" />
					</Field>
					<label className="porg-meta-line" style={{ cursor: "pointer" }}>
						<input type="checkbox" checked={requireApprovalVal} onChange={(e) => setRequireApprovalVal(e.target.checked)} />
						<span>Require approval gate before starting</span>
					</label>
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button type="submit" className="porg-btn porg-btn-primary" disabled={busy || !name.trim()}>
							Create Task
						</button>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "agent-profile" && activeOrg) {
		return (
			<AgentProfileModal
				portal={portal}
				agentId={modal.agentId}
				activeOrg={activeOrg}
				departments={departments}
				memberships={memberships}
				projects={projects}
				projectMemberships={projectMemberships}
				agentBudgets={agentBudgets}
				agentChatIds={agentChatIds}
				busy={busy}
				apiCall={apiCall}
				onEditMembership={(dept, membership) => onOpenModal({ kind: "edit-dept-member", dept, membership })}
				onOpenQuickTask={() => onOpenModal({ kind: "quick-task", preselectAgentId: modal.agentId })}
				onReload={onReload}
				onClose={onClose}
			/>
		);
	}

	if (modal.kind === "create-routine" && activeOrg) {
		return (
			<Modal onClose={onClose} title="New Recurring Routine">
				<form
					className="porg-form"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!name.trim() || !description.trim() || !agentId || !reviewerId) return;
						const res = await apiCall(`/organizations/${encodeURIComponent(activeOrg.id)}/routines`, "POST", {
							title: name.trim(),
							prompt: description.trim(),
							assigneeAgentId: agentId,
							reviewerAgentId: reviewerId,
							projectId: projectId || undefined,
							intervalMinutes: Number.parseInt(intervalMinutesVal, 10) || 60,
						});
						if (res) onSaved();
					}}
				>
					<Field label="Routine Title">
						<input className="porg-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Daily status digest" autoFocus required />
					</Field>
					<div className="porg-form-row">
						<Field label="Assignee Agent">
							<Select<string>
								value={agentId}
								onChange={(next) => {
									setAgentId(next);
									if (next && reviewerId === next) setReviewerId("");
								}}
								options={[
									{ value: "", label: "— Select agent —" },
									...orgAgentIds.map((id) => ({ value: id, label: id })),
								]}
							/>
						</Field>
						<Field label="Reviewer Agent (≠ Assignee)">
							<Select<string>
								value={reviewerId}
								onChange={setReviewerId}
								options={[
									{ value: "", label: "— Select reviewer —" },
									...orgAgentIds.filter((id) => id !== agentId).map((id) => ({ value: id, label: id })),
								]}
							/>
						</Field>
					</div>
					<div className="porg-form-row">
						<Field label="Interval (minutes)">
							<input
								className="porg-input"
								type="number"
								min={1}
								value={intervalMinutesVal}
								onChange={(e) => setIntervalMinutesVal(e.target.value)}
								required
							/>
						</Field>
						<Field label="Project (optional)">
							<Select<string>
								value={projectId}
								onChange={setProjectId}
								options={[
									{ value: "", label: "— No project —" },
									...projects.map((p) => ({ value: p.id, label: p.name })),
								]}
							/>
						</Field>
					</div>
					<Field label="Prompt">
						<textarea
							className="porg-textarea"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="Instructions executed on each scheduled run"
							required
						/>
					</Field>
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button
							type="submit"
							className="porg-btn porg-btn-primary"
							disabled={busy || !name.trim() || !description.trim() || !agentId || !reviewerId}
						>
							Create Routine
						</button>
					</div>
				</form>
			</Modal>
		);
	}

	if (modal.kind === "quick-task" && activeOrg) {
		return (
			<Modal onClose={onClose} title="⚡ Ask Agent / Quick Task">
				<form
					className="porg-form"
					onSubmit={async (e) => {
						e.preventDefault();
						if (!agentId) return;
						if (quickTaskMode === "chat") {
							const res = await apiCall<{ chatId?: string; id?: string }>(`/agents/${encodeURIComponent(agentId)}/chat`, "POST", {
								title: name.trim() || undefined,
								prompt: description.trim() || undefined,
							});
							const chatId = res?.chatId ?? res?.id;
							if (chatId) {
								onClose();
								portal.navigate(`/s/${encodeURIComponent(chatId)}`);
							} else if (res) {
								onSaved();
							}
							return;
						}
						if (!name.trim()) return;
						const res = await apiCall(`/agents/${encodeURIComponent(agentId)}/quick-task`, "POST", {
							organizationId: activeOrg.id,
							title: name.trim(),
							description: description.trim() || undefined,
							projectId: projectId || undefined,
							reviewerAgentId: reviewerId || undefined,
							startImmediately: startNow,
						});
						if (res) onSaved();
					}}
				>
					<div style={{ marginBottom: "0.25rem" }}>
						<Segments<"task" | "chat">
							label="Dispatch mode"
							value={quickTaskMode}
							onChange={setQuickTaskMode}
							options={[
								{ id: "task", label: "Tracked Task (no Mission)" },
								{ id: "chat", label: "Direct Agent Chat" },
							]}
						/>
					</div>
					<Field label="Target Agent">
						<Select<string>
							value={agentId}
							onChange={(next) => {
								setAgentId(next);
								if (next && reviewerId === next) setReviewerId("");
							}}
							options={allKnownAgentIds.map((id) => ({ value: id, label: id }))}
						/>
					</Field>
					<Field label={quickTaskMode === "chat" ? "Chat Title (optional)" : "Task Title"}>
						<input
							className="porg-input"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder={quickTaskMode === "chat" ? "e.g. Quick sync with agent" : "Short bounded task title"}
							required={quickTaskMode === "task"}
							autoFocus
						/>
					</Field>
					<Field label={quickTaskMode === "chat" ? "Initial Prompt (optional)" : "Instructions / Prompt"}>
						<textarea
							className="porg-textarea"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="What should the agent do?"
						/>
					</Field>
					{quickTaskMode === "task" && (
						<>
							<div className="porg-form-row">
								<Field label="Project (optional)">
									<Select<string>
										value={projectId}
										onChange={setProjectId}
										options={[
											{ value: "", label: "— No project —" },
											...projects.map((p) => ({ value: p.id, label: p.name })),
										]}
									/>
								</Field>
								<Field label="Reviewer (optional, ≠ Agent)">
									<Select<string>
										value={reviewerId}
										onChange={setReviewerId}
										options={[
											{ value: "", label: "— Assign later —" },
											...orgAgentIds.filter((id) => id !== agentId).map((id) => ({ value: id, label: id })),
										]}
									/>
								</Field>
							</div>
							<label className="porg-meta-line" style={{ cursor: "pointer" }}>
								<input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} />
								<span>Start agent execution immediately</span>
							</label>
						</>
					)}
					<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="porg-btn" onClick={onClose}>
							Cancel
						</button>
						<button
							type="submit"
							className="porg-btn porg-btn-primary"
							disabled={busy || !agentId || (quickTaskMode === "task" && !name.trim())}
						>
							{quickTaskMode === "chat" ? "Open Chat" : startNow ? "Create & Run Task" : "Create Task"}
						</button>
					</div>
				</form>
			</Modal>
		);
	}

	return null;
}

function AgentProfileModal({
	portal,
	agentId,
	activeOrg,
	departments,
	memberships,
	projects,
	projectMemberships,
	agentBudgets,
	agentChatIds,
	busy,
	apiCall,
	onEditMembership,
	onOpenQuickTask,
	onReload,
	onClose,
}: {
	portal: Portal;
	agentId: string;
	activeOrg: Organization;
	departments: Department[];
	memberships: Membership[];
	projects: Project[];
	projectMemberships: ProjectMembership[];
	agentBudgets: AgentBudget[];
	agentChatIds: Map<string, string>;
	busy: boolean;
	apiCall: <T = unknown>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown) => Promise<T | null>;
	onEditMembership: (dept: Department | null, membership: Membership) => void;
	onOpenQuickTask: () => void;
	onReload: () => void;
	onClose: () => void;
}) {
	const { Modal, Field } = portal.ui;
	const contextQuery = usePortalData<Record<string, unknown>>(portal, `/agents/${encodeURIComponent(agentId)}/context`);
	const budget = agentBudgets.find((b) => b.agentId === agentId);
	const [budgetInput, setBudgetInput] = useState<string>(() => (budget?.maxTokens != null ? String(budget.maxTokens) : ""));

	const agentMemberships = memberships.filter((m) => m.agentId === agentId);
	const managedDepts = departments.filter((d) => d.managerAgentId === agentId);
	const directReports = Array.from(
		new Set(memberships.filter((m) => m.reportsToAgentId === agentId).map((m) => m.agentId)),
	);
	const agentProjects = projects.filter((p) => projectMemberships.some((pm) => pm.projectId === p.id && pm.agentId === agentId));
	const deptById = new Map(departments.map((d) => [d.id, d]));
	const existingChatId = agentChatIds.get(agentId);

	return (
		<Modal onClose={onClose} title={`Agent Profile — ${agentId}`}>
			<div className="porg-form" style={{ gap: "0.9rem" }}>
				<div className="porg-member-main">
					<span className={`porg-avatar ${managedDepts.length > 0 ? "is-manager" : ""}`}>{agentInitials(agentId)}</span>
					<div className="porg-member-info">
						<span className="porg-member-name">
							<strong>{agentId}</strong>
							{managedDepts.length > 0 && <span className="porg-badge porg-badge-manager">Manager</span>}
						</span>
						<span className="porg-card-sub">Organization: {activeOrg.name}</span>
					</div>
				</div>

				<div>
					<strong style={{ fontSize: "0.85rem" }}>Department & Org Roles</strong>
					{agentMemberships.length === 0 && managedDepts.length === 0 ? (
						<p className="porg-card-sub">Not currently assigned to a department in {activeOrg.name}.</p>
					) : (
						<div className="porg-roster" style={{ marginTop: "0.35rem" }}>
							{managedDepts.map((d) => (
								<div key={`mgr-${d.id}`} className="porg-member-row">
									<span className="porg-member-name">
										<span className="porg-badge porg-badge-manager">Manager</span>
										<strong>{d.name}</strong>
									</span>
								</div>
							))}
							{agentMemberships.map((m) => {
								const dept = m.departmentId ? deptById.get(m.departmentId) ?? null : null;
								return (
									<div key={m.id} className="porg-member-row">
										<div className="porg-member-info">
											<span className="porg-member-name">
												<strong>{dept ? dept.name : "Organization Level"}</strong>
												{m.role && <span className="porg-badge porg-badge-accent">{m.role}</span>}
												{m.reportsToAgentId && <span className="porg-badge">→ {m.reportsToAgentId}</span>}
											</span>
											{m.description && <span className="porg-member-desc">{m.description}</span>}
										</div>
										<div className="porg-row-actions">
											<button type="button" className="porg-btn porg-btn-sm" onClick={() => onEditMembership(dept, m)}>
												Role
											</button>
											<button
												type="button"
												className="porg-btn porg-btn-sm porg-btn-danger"
												disabled={busy}
												onClick={async () => {
													const ok = await portal.ui.confirm({
														title: `Remove ${agentId} from ${dept ? dept.name : activeOrg.name}?`,
														message: "This only removes the organizational membership; the Pithagoras agent itself is untouched.",
														confirmLabel: "Remove",
														danger: true,
													});
													if (!ok) return;
													if (await apiCall(`/memberships/${encodeURIComponent(m.id)}`, "DELETE")) {
														onReload();
													}
												}}
											>
												Remove
											</button>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>

				{/* Token Budget */}
				<form
					className="porg-meta-line"
					style={{ justifyContent: "space-between", padding: "0.5rem 0.65rem", border: "1px solid rgb(var(--line, 128 128 128) / 0.25)", borderRadius: "0.5rem" }}
					onSubmit={async (e) => {
						e.preventDefault();
						const maxTokens = budgetInput.trim() === "" ? null : Number.parseInt(budgetInput, 10);
						if (await apiCall(`/organizations/${encodeURIComponent(activeOrg.id)}/budgets`, "POST", { agentId, maxTokens })) {
							onReload();
						}
					}}
				>
					<div>
						<strong style={{ fontSize: "0.82rem" }}>Token Budget</strong>
						<div className="porg-card-sub">
							Used: {budget?.usedTokens ?? 0} {budget?.maxTokens != null ? `/ ${budget.maxTokens}` : "(unlimited)"}
						</div>
					</div>
					<div className="porg-row-actions">
						<Field label="">
							<input
								className="porg-input"
								style={{ width: "8rem" }}
								type="number"
								min={1}
								value={budgetInput}
								onChange={(e) => setBudgetInput(e.target.value)}
								placeholder="Unlimited"
							/>
						</Field>
						<button type="submit" className="porg-btn porg-btn-sm" disabled={busy}>
							Save Budget
						</button>
					</div>
				</form>

				{directReports.length > 0 && (
					<div>
						<strong style={{ fontSize: "0.85rem" }}>Direct Reports ({directReports.length})</strong>
						<div className="porg-chip-list" style={{ marginTop: "0.35rem" }}>
							{directReports.map((rep) => (
								<span key={rep} className="porg-badge">{rep}</span>
							))}
						</div>
					</div>
				)}

				{agentProjects.length > 0 && (
					<div>
						<strong style={{ fontSize: "0.85rem" }}>Projects ({agentProjects.length})</strong>
						<div className="porg-chip-list" style={{ marginTop: "0.35rem" }}>
							{agentProjects.map((p) => (
								<span key={p.id} className="porg-badge">{p.name}</span>
							))}
						</div>
					</div>
				)}

				<div>
					<strong style={{ fontSize: "0.85rem" }}>org_my_context Preview</strong>
					<pre className="porg-result-box" style={{ marginTop: "0.35rem" }}>
						{contextQuery.loading
							? "Loading context…"
							: contextQuery.error
								? `Error: ${contextQuery.error}`
								: JSON.stringify(contextQuery.data ?? {}, null, 2)}
					</pre>
				</div>

				<div className="porg-row-actions" style={{ justifyContent: "flex-end" }}>
					<button type="button" className="porg-btn" onClick={onClose}>
						Close
					</button>
					{existingChatId ? (
						<button
							type="button"
							className="porg-btn"
							onClick={() => {
								onClose();
								portal.navigate(`/s/${encodeURIComponent(existingChatId)}`);
							}}
						>
							Open Chat
						</button>
					) : (
						<button
							type="button"
							className="porg-btn"
							disabled={busy}
							onClick={async () => {
								const res = await apiCall<{ chatId?: string; id?: string }>(`/agents/${encodeURIComponent(agentId)}/chat`, "POST", {});
								const chatId = res?.chatId ?? res?.id;
								if (chatId) {
									onClose();
									portal.navigate(`/s/${encodeURIComponent(chatId)}`);
								}
							}}
						>
							Start Chat
						</button>
					)}
					<button type="button" className="porg-btn porg-btn-primary" onClick={onOpenQuickTask}>
						⚡ Send Task / Message
					</button>
				</div>
			</div>
		</Modal>
	);
}
