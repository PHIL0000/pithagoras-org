# Agent instructions

## Scope and authority

Read README.md and ROADMAP.md before work. Build a native Pithagoras extension
for organizations, departments, projects, tasks, and agent orchestration.
Start with M0. Authorization for this extension does not authorize work on
unrelated projects or resuming unrelated background tasks.

Existing Pithagoras agents and their runtime identities are authoritative.
Organization membership is not permission to broaden their system access.
Use supported native extension/session APIs; do not create another external
runtime, task server, credential relay, or Paperclip bridge. Never directly
modify host database tables as an integration strategy.

The project scope permits incremental development and reversible implementation
choices within the assigned task. Record material choices and alternatives. Ask for decisions
on new costs, licenses, broader permissions, significant product changes, or
hard-to-reverse actions. Do useful independent work while a dependency is blocked.

## Bootstrap and execution

The assigned developer may implement the initial native execution proof itself
in its own checkout. Until native delegation has been implemented and verified,
do not claim an informational agent message starts an execution task. Do not
wait for nonexistent delegation tools instead of doing authorized local work.

Use existing sandboxed Bash/file tools for repository work. Keep dependencies
local to the checkout. Host installation, live core patches, changing isolation,
infrastructure changes, service exposure, and production deployment require
separate authorization. Prepare a concrete test package and integration steps
when an operator is needed; mocks do not satisfy the real-host M0 gate.

After native delegation works, use bounded assignments, actual task/run IDs,
independent review, and explicit acceptance evidence. The manager should schedule
useful successor tasks without needing the user to supply every work package.
Do not generate recurring no-op checks or cosmetic work to keep a mission alive.

## Repository workflow

The initial planning commit establishes main. Subsequent implementation uses
focused feature branches (`feature/`, `fix/`, or `codex/`) and reviewable commits.
Use Conventional Commits and describe actual validation and limitations in PRs.
The repository owner reviews/merges; do not merge, enable auto-merge, force-push, release, or
change repository permissions without explicit authorization. A manager's task
acceptance is not permission to merge a code PR.

Do not copy upstream source before exact license/dependency/provenance review.
Do not select a project license. Never commit credentials, private host details,
agent-home paths, private topology, raw chats, generated caches, or runtime data.
A public repository must contain generic documentation and fixtures only.

Technical documentation, source, comments, commits, and PR descriptions use
English. Use the user's preferred language in private communication. Identify
agent-authored work honestly without publishing private agent identities.

## Public-content privacy

Private conversation context is not permission to publish it. Do not copy or
derive examples from the user's real organization, department structure, agent
names, projects, infrastructure, or personal circumstances. Use generic terms
and deliberately synthetic fixtures instead. Do not publish personal names,
private account identities, domains, addresses, hostnames, network topology,
machine identifiers, local paths, raw chats, credentials, or deployment records.

Apply this rule to every file, fixture, screenshot, commit message and metadata,
branch, pull request, and issue. Check the complete staged diff before each push.
Keep operational evidence and real environment details only in private reports.
If earlier public history contains private information, stop publishing affected
history and report it privately; an ordinary follow-up commit does not remove
the earlier disclosure.

## Evidence and progress

Introduce only a build/test toolchain needed by real implementation. Report exact
commands and outcomes. Separate static inspection, unit tests, mocked runtime
checks, and real Pithagoras integration evidence. Test stop, restart, duplicate
dispatch, permissions, and ambiguous outcomes in addition to the happy path.

Keep a durable progress report in your own agent home with current branch and
revision, files/artifacts, observed checks, milestone state, blockers, and next
steps. Keep private operational details out of GitHub. Report meaningful
milestones and necessary decisions rather than narrating every command.
