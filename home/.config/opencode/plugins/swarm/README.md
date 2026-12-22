# Swarm

A local OpenCode V2 server plugin (`opencode-swarm`, plugin ID `swarm`).
An `orchestrator` agent coordinates a
`builder` child and three baseline independent reviewers:

- `adversarial-reviewer`: defects, regressions, security, and unnecessary complexity.
- `test-engineer`: test quality, useful additions/edits/deletions, and independent
  exploratory testing with reproducible evidence, including Playwright MCP for
  web UI changes.
- `specification-reviewer`: requirement-to-implementation-and-test traceability.

The orchestrator reads specialist descriptions to decide which expertise the
task and actual changes need. The default specialist, `ui-design-reviewer`,
reviews rendered design, usability, accessibility, and responsive layouts.
The saved `after` dependency graph controls dispatch. Ready reviewers run in
parallel; by default specification review follows all other participating reviewers.
Browser reviewers use separate Playwright MCP servers to avoid shared state.

The orchestrator owns finding triage: fix or dismiss, with reasons.
The builder is the only permanent source/test writer and must follow that
triage. Reviewers own findings, fix verification, and dismissal of `blocker` and
`major` findings. The orchestrator can dismiss `minor` and `nit` findings itself.
Plugin code owns dispatch and state.
After reviews pass, the orchestrator produces an HTML summary through the
plugin. The file is saved in `<repository-root>/.swarms/` and automatically
opened in the web browser.

## Swarm Command

Click the swarm strip above the prompt or enter `/swarm-panel`. The terminal
panel follows the run in the current session. It shows enrollment time, plan
path, review round, findings, and retries. Both the panel and the strip show
an activity wave during open-ended work. During review, the filled portion
counts reports for the **current candidate**, including requests for changes.
The bar turns yellow for input, red for a blocker, shimmering green on approval,
and dim on cancellation. With animations disabled, the bar stays still.

- Select a graph row with ↑/↓. Enter or click opens its native agent session.
  A dotted branch means the session has not spawned. Select a waiting reviewer
  to highlight its outstanding dependencies. Use `/swarm-panel` in a child
  session and select the orchestrator to return to the root.
- Role signatures are stable visual cues; names identify agents. Runtimes are
  per assignment. Unknown timestamps in older runs appear as `—`.
- The timestamped **Signal Log** follows the latest 12 signals. Use the
  mouse wheel or ↑/↓ inside the log to browse the full run. New events keep
  your place while you read. Home selects the first signal; End or **Latest ↓**
  returns to live updates. Tab switches between the graph and log without
  losing your place. Enter opens the selected signal's agent session.
- **Yellow / INPUT NEEDED:** open the question or permission request and
  respond in the owning session. **Red / BLOCKED:** read the recorded reason
  and recovery guidance. Both sides of the frame scan together; red takes
  precedence, and any pending requests stay accessible.
  At the review-round limit, `/swarm-resume` renews the full allowance.
  An unchanged, already approved
  candidate with a pending report request can retry reporting with `/swarm-resume`.
- After approval, **Open report ↗** reopens the recorded HTML file in a browser
  on the server machine. Green highlights scan up and down both sides of the
  expanded deck. The deck also shows the report path.

Set `animations: false` in `cli.json` for static borders and instant progress
updates. The swarm plugin options also accept `animations: false` and
`plainGlyphs: true`. Press Escape to close the deck.

## Use

Requires OpenCode V2's current server plugin API (`Plugin.define`, transforms,
hooks, storage, and idempotent session creation/prompt admission).
Developed against the V2 documentation with OpenCode 2.4.1 installed. Automated
integration tests use a scripted API double; a live provider-backed run is a
separate validation step.

From this repository, apply the normal links and regenerate your saved profile
if necessary. No new packages are required:

```sh
./scripts/link-home.sh
oc2 --setup work
# Or: oc2 --setup personal
```

Shared agent/plugin directories are already in `scripts/links.txt`. Do not add
generated config files. OpenCode reloads definitions after changes; `/reload`
forces a full reload without a service restart.

The former plugin ID was `review-gate`. The new `swarm` ID has a separate
plugin-storage namespace; old run records are not automatically migrated.
Cancel active runs before upgrading, and explicitly start new runs afterward.
Do not treat an old run as resumed or approved by the renamed plugin.

Start OpenCode at the **canonical root of the Git checkout** to avoid competing
location-scoped controllers:

```text
/swarm --plan docs/plan.md Implement <task>. Acceptance criteria: <criteria>.
```

The command selects `orchestrator` for that session, captures the original user
conversation and command attachments, persists the task and complete plan text,
and dispatches the orchestrator for plan review. The plan path is required,
relative to the repository root or absolute; quote paths containing spaces.
The plan must be a readable nonempty UTF-8 text file no larger than 1 MiB.
Plan identity hashes the original bytes, not normalized text. The plan file is
read and authorized once, at enrollment, under the orchestrator's permissions.
All later work uses the saved snapshot; resume, reload, recovery and reporting
do not reopen or reauthorize the source file. Optional task details default to
"Implement the referenced plan."
New runs name the main session `Swarm: <task>` and child sessions `<role>: <task>`.
The short label comes from the task's first line, or the first Markdown heading
in the plan (then its filename) when task details are omitted. Labels are limited
to 80 characters. Main-session naming has a five-second limit and is attempted
once after durable enrollment;
recovery/resume and reused child sessions preserve later manual renames. A failed
or timed-out rename does not block the run; `swarm_status` exposes `titleError`.
Enrollment failures before a new run is created restore the session's previous
agent; failures after durable enrollment keep the orchestrator for recovery.
It also supplies standard orchestrator system instructions: plugin-owned
dispatch, mandatory approvals and owner-verified triage, HTML/browser completion,
final evidence, and safe status/resume controls. They are injected on every
orchestrator model turn, including after plugin reloads, not stored as permanent
chat instructions that could affect a later Build turn. The command adds only
a short run-specific startup notice and status/resume/cancel help to chat.
Supply the plan path, task, acceptance criteria, and task-specific constraints; there
is no need to repeat these workflow rules. They are not appended to the stored
task requirements. A clean first review may pass; a mandatory repair cycle or
unchanged-seed failure rule belongs only to an explicitly requested evaluation.
Alternatively, select or launch `orchestrator` as a subagent and give it a task; its `swarm_start` tool
requires both `task` and `plan` and enrolls it for plan review. Move a delegated orchestrator to its target Git checkout before
enrollment; its builder and reviewers inherit that location. The outer parent
does not gain permission to submit its candidates or approvals.
Enforcement begins at enrollment, not agent selection alone.

### Plan review before implementation

New runs start in `PLAN_REVIEW`. No builder or reviewer is dispatched until the
orchestrator reads the complete plan and calls `swarm_plan` with `decision: ready`.
It reviews scope, acceptance criteria, dependencies, constraints, risks and tests.
For ambiguity, it first records `decision: clarify` and targeted `questions`,
then uses the question tool to ask the user. `CLARIFYING` waits without a builder
or a human-answer deadline. `answers` records each pending question and its real
answer; incomplete, duplicate, stale or unauthorized submissions cannot start
work. Further clarification rounds are allowed.

Once clear, the orchestrator records its review summary and answers and the
plugin automatically releases the builder. The plan is not edited. Its pinned
path/content/hash and clarification history go to participants and the HTML
report. The snapshot stays pinned for the entire run, including when its source
is edited, removed, retargeted or becomes unreadable. To adopt revised plan text,
cancel an unfinished run and explicitly enroll a new `/swarm --plan <path>` run;
there is no implicit refresh. New preflight user input still invalidates the
review request, and changed user requirements require renewed plan review.
Preflight consumes no candidate rounds. Legacy runs with a saved snapshot reuse
it, including after old plan-read blockers; runs without one must be restarted.
Normal repository candidate checks remain unchanged: a plan file included in a
candidate is still protected as a repository file, not reloaded as requirements.

### Diagnose plan-read failures

Initial enrollment failures record a correlation ID, failure kind/stage,
authorization agent/action and plan path. The diagnostic records the root session,
requested/canonical paths, bounded error type/code/message/cause evidence, and
available current agent/session read rules captured **after** the failure.
Rules retain their order; snapshots retain at most 32 relevant rules per source
and explicitly report truncation. They do not replace the host's evaluator.

Failure kinds distinguish authorization, filesystem, validation, timeout,
cancellation/reload, and unknown failures. Cancellation or unload of the owning
transaction propagates without writing a false authorization blocker. A timeout
prevents enrollment and is labeled as a timeout, not a denial. Enrollment failures
save the latest diagnostic separately from any run and the `/swarm` command adds
a short explanatory notice without starting a model turn. Use
`/swarm-plan-diagnostic` in the failed enrollment's session to read its detailed
error, policy and hook evidence, including after reload and restoration of the
previous agent. Inspection checks the recorded session and its current location;
other sessions and moved sessions cannot read it. It does not enroll a run,
reauthorize a plan read, or wake a model. SDK permission errors
are rethrown unchanged. No failed read dispatches a builder or reviewer.

The diagnostic also notes whether the request reached the swarm permission hook
and the effect seen **at that hook's entry**. Explicit configured denies skip
hooks; later hooks and host policies can still change an observed allow/ask.
The documented plugin inspection API does not expose the winning rule, a final
hook trace, or saved-approval inspection. Attribution therefore remains
`unknown`; captured rules or a missing hook observation are not proof of a cause.
Inspect the recorded evidence and current host policy rather than changing file
permissions based only on `Permission denied: read`.

Diagnostics omit stacks, arbitrary error/configuration fields, and plan contents.
Common credential forms in text are redacted. Treat diagnostics as local private
data: free-form messages and paths still need inspection before sharing.
Inspection is best-effort and bounded; its failure does not replace the original
read error. Existing runs can still expose legacy `planReadFailure` summaries in
status and `PLAN_READ_FAILED` history events. They remain blocked until explicit
resume, which uses the saved plan without another read and clears the current
diagnostic while retaining history. Initial read authorization, candidate checks
and reviewer approvals remain enforced. Existing saved runs need no migration.

Run the provider-free unit/scripted suite with:

```sh
node --test home/.config/opencode/plugins/swarm/test/*.test.js
```

The opt-in real-permission test needs an already installed OpenCode V2 executable:

```sh
SWARM_PERMISSION_INTEGRATION=1 node --test home/.config/opencode/plugins/swarm/test/permission-integration.test.js
```

It creates temporary HOME/config/data directories, copies the local controller
into a fixture plugin, and starts/restarts only its own loopback servers. It
checks initial read authorization with real session policy and permission hooks,
then recovers/resumes a saved plan after deleting its source and denying reads.
Only model prompt admission is stubbed. There are no model calls, real
credentials, package installs, or shared-service
changes. `SWARM_OPENCODE_BIN` can select an installed executable. The normal
suite skips this test unless explicitly enabled.

The opt-in TUI smoke test also needs an installed V2 binary (`opencode2` by
default) and Python 3's standard-library PTY support:

```sh
SWARM_TUI_INTEGRATION=1 node --test home/.config/opencode/plugins/swarm/test/tui-integration.test.js
```

It loads the production TUI entrypoint in an isolated HOME/database and private
loopback service. Synthetic model metadata and a blocking context hook keep a
test-owned root busy without calling a model. The test types both slash commands,
verifies the clarification confirmation, declines both dialogs, and checks that
the busy root was not interrupted. A separate idle probe session verifies native
client response shapes and inbox/interrupt argument encoding. It uses no real
credentials, downloads, package installs, or shared-service changes.

```text
/swarm-status
/swarm-interrupt
/swarm-resume [requirement clarification]
/swarm-cancel
```

- Status rechecks active candidates and prints authoritative state. On a mismatch,
  it retains up to 20 path/type/mode/index/HEAD changes without storing file
  contents. Use `/swarm-status` for diagnostics; ordinary messages during
  active work remain requirement clarifications and can block the run. Status
  keeps the first
  cause for the current blocked episode separate from the latest reason; later
  prompts can update requirements without queuing duplicate block notifications.
  A missing notice is retried during recovery when the root session can accept it.
- **TUI recovery:** Run `/swarm-resume [requirement clarification]` from the
  swarm's root session, even if the orchestrator is busy. An idle, stopped run
  resumes without a dialog. When a stop needs confirmation, the TUI asks before
  stopping the root and descendants, discarding queued messages, and verifying
  empty inboxes. Cancel leaves the run blocked. Without a connected root TUI,
  `oc2-swarms resume <run-id> --request <request-id>` can complete that exact request, including its
  attachments, after checking the session tree. If a stop is needed, run
  `oc2-swarms interrupt <run-id>`, then repeat the original `/swarm-resume`
  with its clarification and attachments; none were applied before the stop.
  For example: `/swarm-resume Keep the existing output format and test empty input.`
  Text, file and skill attachments are applied only on resume. The former
  `/swarm-continue` command shows migration guidance without changing the run.
  `/swarm-interrupt` provides the stop-and-verify operation without continuing.
  Native recovery uses the TUI's connected service (including remote services)
  outside agent turns. It does not invoke a local shell or CLI.
  Partial stop failures leave the run fenced; they do not grant rounds or record
  the pending clarification. Retry after checking the reported stop errors.
  Confirmation and continuation consume the exact stop token under one workflow
  lock. A later pause invalidates an older continuation; a block ID alone cannot
  resume work. A durable stop revision also invalidates commands whose dialogs
  predate a later completed pause. Recovery waits for all interrupts, rechecks
  descendant membership, then verifies every session's idle state and empty
  inbox.
  Continuation rechecks root agent/location before each native mutation; switch
  back to Orchestrator before retrying if that identity changed.
  **Cooperative recovery contract:** do not submit input, cancel inbox items,
  switch agents, or start other work in the sessions while recovery runs.
  Wait for any existing manual prompt submission to finish before starting.
  The host cannot atomically fence external admissions or bind a native
  interrupt to an agent selection. Concurrent activity can invalidate empty
  inbox checks; an interrupt already in transit can stop newly selected work.
  Strict pre-enqueue tracking is intentionally
  absent because the host cannot reliably report every rejected or externally
  cancelled admission; retaining those IDs could permanently block recovery.
  Queue preemption matches the active run, stop revision, and (for blocked
  commands) the blocked episode, so the TUI can stop a stuck permission wait
  without letting an older dialog preempt newly resumed work.
  Unsettled server-side interrupts and ambiguous native mutation failures
  (including gateway errors) retain their leases. Retrying cannot clear an older
  uncertain attempt; use the explicit settled-attempt recovery described below.
  The client reserves a native-pass lease only after receiving its exact stop
  token (`beginStop`), so preemption before the control reply cannot orphan an
  unissued lease. Client and server require the same recovery protocol version
  **before control can change the run**. Reload both plugin parts and use the
  updated terminal utility; mixed versions fail without issuing native stops.
  A failed response *after* continuation can have committed the clarification;
  inspect `/swarm-status` before retrying. Keep clarification text for retries.
  `/reload` loads the updated server and TUI plugin; no profile change is needed.
- Resume preserves requirements, findings, and history. Open findings or
  changes-requested feedback return to orchestrator triage before the builder
  restarts. To add a clarification to a blocked run, include it in the command,
  for example `/swarm-resume Keep the existing output format.` The controller
  saves the clarification and its file and skill attachments, then returns to
  the orchestrator for plan review before work restarts. Resume does not bypass
  triage or required reviews. The round limit is a pause point, not a lifetime
  cap: explicitly resuming an exhausted run grants another full `maxRounds`
  allowance (eight by default). Candidate numbering, findings, and history
  continue unchanged. A resume before exhaustion keeps the remaining allowance;
  report-only recovery does not renew it. Participant stop checks still apply.
  New runs save their allowance at enrollment. Older runs without a saved
  allowance adopt the current plugin setting on their first exhausted resume,
  so an existing five-round run can continue without a new enrollment.
  Status exposes the cumulative `maxRounds` ceiling, `roundBudget` allowance,
  and `roundsRemaining`; history records each `ROUND_BUDGET_EXTENDED` event.
- Cancel stops participants and leaves the task incomplete.
- Start a message with `btw:` or `question:` for a side question, for example
  `btw: Why was this approach selected?`. Prefixes are case-insensitive and allow
  leading whitespace. In every phase these messages remain in chat and leave the
  plan, requirements, approvals, and workflow state unchanged. Their attached files
  and skills are not added to the run. They do not answer pending plan questions
  or request implementation changes; send those without a prefix. Existing
  blockers remain blocked, and the normal candidate checks continue until
  approval. The saved plan is not refreshed from disk.
- In `PLAN_REVIEW`/`CLARIFYING`, ordinary answers are recorded for the orchestrator
  and do not require resume. After implementation starts and before completion,
  new user prompts become clarifications and block the run,
  invalidating approvals. After clarifying requirements, use `/swarm-resume`.
  Even an unprefixed conversational status question during active work
  conservatively counts as new input; use `/swarm-status` instead.
  After `APPROVED`, ordinary messages leave the completed run, requirements,
  and report unchanged. Start a new
  `/swarm --plan <path>` for follow-up work. Use `oc2-swarms verify <run-id>` to
  compare the current checkout with the approved candidate.
  Unprefixed messages received before approval still invalidate the run if their
  handling waits for report generation to finish.
- Start a new `/swarm` explicitly after cancellation, approval, or a blocker if
  a new run/budget is needed. The old run is archived in plugin storage.

### Deadline admission and recovery roadmap

All queued prompts, including ordinary work and controller notices, are checked
against the current job, round, phase and deadline before admission, including
after asynchronous prerequisites and inside the runtime's deferred SDK callback.
Reviewer work must also match the candidate
and requirements. Recovery first reconciles an already admitted prompt by its
saved ID or dispatch-bound structured submission; a lost sent flag must not
cause another prompt submission or reject an on-time completion merely because
recovery runs later. Admission attempts and IDs are saved before sending, including
recovery-created notices. If a prior attempt has neither context nor submission
evidence, recovery blocks instead of assuming a context miss means non-admission.
Legacy outboxes without attempt state use this same conservative policy.
Unsent submissions must show their prompt ID in host context before they can
become durable admission evidence; a saved attempt reservation is not proof.
Host acceptance (`sent`) is not proof that queued input was consumed. The plugin
records `session.inbox.delivered` events by session and prompt ID so that
compaction can remove a prompt from context without losing proof of delivery.
Before session reuse, prompt consumption must be observed or the native inbox
must be confirmed clear. If an approved or cancelled run blocks new enrollment, use
`oc2-swarms recheck <run-id>` as described below. For unfinished runs,
uncertain root and child inboxes require explicit operator stop confirmation
before reuse, including when history inspection fails. The operator utility
does not inspect inboxes for confirmation until controller admissions settle,
but still attempts root and descendant execution interrupts while admissions
are pending. It then checks and clears all inboxes and acknowledges both root
and descendants. A fence
created with pending admissions requires a fresh operator retry and inspection;
a later idle state cannot validate an older inbox check. Each operator retry
issues a fresh confirmation token, so an old acknowledgement remains invalid
after a retry becomes ready. Each native stop pass also retains its own durable
fence until `finishStop` acknowledges that its requests have settled. Concurrent
retries cannot confirm or resume while an older native pass can still act.
There are at most 32 outstanding passes. A crashed client or uncertain transport
failure retains its fence; do not release it merely because time has elapsed.
An authenticated operator may use `finishStop` with the exact run/attempt ID and
`requestsSettled: true` only after verifying that the old native requests can no
longer act. This acknowledges that pass, not inbox clearance or permission to
resume; a fresh stop/inspection/confirmation is still required.
Idle execution alone
is not enough. Stop attempts still interrupt active children when history is
missing or unreadable; inbox uncertainty continues to prevent reuse.
Uncertain block notices stay
inactive and retain their episode ID across agent switches and recovery sweeps.
Rejection and blocking are saved together; obsolete notices are discarded before
session inspection. Shared candidate verification runs once per admission batch.
Candidate submission
rechecks the builder deadline after fingerprinting and legacy UI authorization.
Rejected queued work retains one fixed-field `DISPATCH_REJECTED` history event
per job (`deadline`, `obsolete`, `uncertain` or `unavailable`), without prompt
or source contents. Notice preparation cannot prevent peer cancellation and stop
attempts. Never-attempted notices need no admission-history lookup. Expired
block notices are not replaced with fresh allowances.
The initial block write includes a stop-pending marker; recovery finishes omitted
participant stop attempts before clearing it, without another block-history
snapshot. Retry and report-only continuations require their original sessions;
they cannot recreate an empty conversation after a session is removed.
Already acknowledged candidate/report submissions do not depend on an optional
history read. Consumption evidence is retained from history reads already needed
for completion and enqueue recovery. Unsent submissions still require positive
host evidence.

This is only the deadline-admission slice of the context/recovery work:

- **Resume allowance (not implemented here):** preserve remaining time across
  explicit resume; expired allowances require a recorded extension or a new run.
  Current explicit resume still creates fresh jobs and deadlines.
- **Context records:** authoritative current state with role-scoped immutable
  references and complete history access, not lossy summaries. Measure operational
  ledger input on sanitized replay; target at least a 50% reduction without losing
  current-state coverage.
- **Process reconciliation:** track owned processes and verify installed
  interruption behavior before changing cleanup. Idle sessions alone do not
  establish that their background processes stopped.
- **Command checkpoints:** bind reusable results to source, environment and
  runtime compatibility. Keep implemented findings distinct from owner-verified
  findings; builder evidence must not replace independent reviewer execution.
- **Investigation:** measure compaction/blocking durations, avoidable command
  repetition and unload triggers separately for builder and orchestrator.
  Compaction counts and accumulated response bytes alone do not establish cause.

These later slices must preserve independent reviews, owner decisions, approval
gates, fingerprints, durable retry reservations and audit history. Different
models, longer timeouts or disabled compaction are not substitutes.

Models remain in machine profiles. The builder's base system prompt,
instructions, and permissions derive from the resolved `build` agent.
Orchestrator and reviewer prompts remain model-neutral. The default primary
agent remains `plan`; ordinary Build sessions retain optional review behavior.

## Protocol

### Ignore generated candidate artifacts

Set `candidateIgnore` in the swarm plugin's `options` (not `workflow.json`):

```json
{
  "package": "./plugins/swarm",
  "options": {
    "maxRounds": 8,
    "timeoutMinutes": 180,
    "operationTimeoutSeconds": 300,
    "candidateIgnore": [
      "**/.playwright-mcp/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "**/build/**",
      "**/dist/**",
      "**/__pycache__/**"
    ]
  }
}
```

Matching **untracked** files are outside candidate identity: creating, changing,
or deleting them does not block reviews or revoke approval. Tracked files
(including staged additions), reviewed paths retained after approval, and the
separately pinned plan stay protected. HEAD/index checks do not change; staging
an excluded artifact during active review still blocks the run.

Patterns are case-sensitive, anchored to the repository root, and use `/`.
`*` matches within one path segment; `?` matches one non-`/` character.
`**` must be a complete segment and matches zero or more directories.
Thus `**/build/**` matches both `build/output` and `app/build/output`;
`build/` is shorthand for root-level `build/**`. Dot paths are included.
Use exact paths for individual files. Negation, braces, bracket expressions,
absolute paths, `.`/`..` segments and backslashes are rejected. The list permits
at most 256 patterns, each at most 512 characters. Missing options or `[]` mean
no extra exclusions; Git-ignored files remain excluded as before.

This repository's full shared list is in `config/opencode/common.json`. It
covers Playwright MCP/CLI output, browser reports, test results, coverage,
Node dependencies/package caches, TypeScript/framework build caches, Gradle/
Kotlin caches, `build`/`dist`/`out`/`target`, Python bytecode/test/type-check
caches and virtual environments, and conventional Go test binaries/coverage
and explicitly named `.gocache`/`.gomodcache` directories. Rust Cargo build,
incremental, and rustdoc output is covered by `**/target/**`; LLVM coverage
profiles use `**/*.profraw` and `**/*.profdata`.
It does not exclude tests, committed snapshots, lockfiles, project configuration,
Gradle wrapper files, or Go's `pkg/` source directory.
Rust source, `Cargo.toml`, `Cargo.lock`, `build.rs`, and `.cargo` configuration
also stay protected. Arbitrary Go executables,
custom artifact paths, and other unconventional outputs need explicit patterns
or existing Git-ignore rules; there is no file-content artifact detection.

Keep exclusions narrow: new untracked source inside a matching directory is
also outside review protection. Remove broad defaults such as `**/build/**`
in projects that use those names for source. This option does not edit
`.gitignore`, grant write permission, or allow reviewers to change source.

Each new run saves its ignore list at enrollment. The list is visible in
`swarm_context`'s `workflow` section and the HTML report. Reload, resume, and
later config edits cannot weaken an existing run's checks. Legacy runs without
a saved list keep an empty list. Invalid config prevents new enrollment but
does not disable status/recovery for saved runs. Start a new run to adopt changes;
`/swarm-resume` alone will not apply new exclusions to an already blocked run.

For shared defaults, edit `config/opencode/common.json`, run
`oc2 --setup <saved-profile>`, then `/reload` if needed. Alternatively, set
plugin options in project OpenCode configuration for project-specific paths.
Plugin arrays replace rather than append: retain the full plugin entry and any
other plugins/options you need. An explicit `candidateIgnore: []` disables the
extra exclusions for new runs.

### Configure reviewers

Edit `workflow.json` next to this README. The plugin directory is already linked
into `~/.config/opencode/plugins/swarm/`; no additional home symlink is needed.

```json
{
  "version": 1,
  "reviewers": {
    "adversarial-reviewer": {
      "required": true,
      "description": "Find defects, regressions, security risks, and unnecessary complexity."
    },
    "test-engineer": {
      "required": true,
      "description": "Check test coverage and independently verify behavior."
    },
    "specification-reviewer": {
      "required": true,
      "after": [
        "adversarial-reviewer",
        "test-engineer",
        "ui-design-reviewer"
      ],
      "description": "Verify that the implementation and its evidence satisfy every task requirement."
    },
    "ui-design-reviewer": {
      "required": false,
      "description": "Review web interface usability, visual design, and interaction quality."
    }
  }
}
```

- `required: true` always participates and cannot be skipped by the orchestrator.
- `required: false` is a specialist: the orchestrator reads its workflow
  `description` and records `invoke` or `skip`, with a task-specific reason.
  There are no path/keyword conditions in configuration.
- Optional `after` lists reviewer IDs whose reports and completed turns are needed
  before dispatch. Omitted or empty lists mean no dependencies. Ready reviewers
  run in parallel, once per candidate, regardless of JSON key order. A repaired
  candidate starts a new graph execution and needs fresh approvals.
- Dependencies require completion, not approval: `changes_requested` reports
  still reach downstream reviewers before triage. A `blocked` verdict, failed
  execution, deadline, or candidate invalidation still stops the run immediately.
- Skipped specialists are omitted from the graph and do not block dependents or
  become selected because another reviewer names them. Their dependencies are
  not inherited by their dependents.
- Downstream reviewers must read their participating dependency ancestors'
  recorded reports and evidence through `swarm_context` before submitting.
  They can also read those ancestors' findings, but only finding owners can
  verify fixes or accept dismissals. Unrelated peers' details remain isolated.
- All configured agents must exist and have a nonempty workflow `description`.
  These descriptions are stored with the configuration in the run. They provide scope
  and invocation criteria, not permission to override workflow policy.
- A selected specialist's approval becomes mandatory for every subsequent
  candidate, even after its findings close. Reassessment can add, not remove,
  specialists. Selection is model judgment; the controller validates the complete
  decision set, identity, and approval bookkeeping, not semantic relevance.
- Each candidate's reviewer list and selection reasons persist in status and HTML.
  New runs use configuration loaded by the plugin; `/reload` explicitly reloads
  external workflow edits. Active/resumed runs keep their enrolled configuration,
  descriptions and dependencies, even if new workflow edits are invalid. Invalid
  edits reject new enrollment without disabling status, recovery, or completion of saved runs.
  Older runs without this configuration retain legacy membership.
  Existing flat workflows remain parallel; adopting the new graph requires
  explicit new enrollment, not an ordinary resume of a blocked run.
- Strict JSON is required. Unknown fields, reserved/invalid agent IDs, and
  configurations without at least one mandatory reviewer are rejected. `after`
  must be an array of unique known reviewer IDs; self-dependencies and cycles
  (including cycles through optional reviewers) are rejected at enrollment.

To add a reviewer, create its shared agent definition, add a `reviewers` entry
with a clear `description` here, and assign its model in each machine profile.
Profile validation discovers configured reviewers; no code or explicit
orchestrator allowlist edit is needed. Run `oc2 --setup <profile>` after profile
edits. A deny-only hook restricts orchestrator dispatch to configured/enrolled
IDs; the plugin never adds dispatch grants or overrides deny/ask rules, including
blanket denials. Dispatch still requires user/session permission and allowed providers.
The manual-subagent guard also runs outside Git repositories, where the plugin
does not install controller tools; the global orchestrator cannot bypass it there.
Reviewers cannot edit; new reviewers receive the read-only Git shell guard.
The test engineer alone can run exploratory shell checks during active review.
Its agent allowlist preapproves routine local checks; unfamiliar commands ask.
The plugin preserves resolved allow/ask/deny decisions rather than forcing a
new approval for every check.

```text
PLAN_REVIEW ↔ CLARIFYING
    ↓ ready
BUILDING → HANDOFF → SELECTING → REVIEWING → REVIEW_HANDOFF → REPORTING → APPROVED
    ↑                                    │
    └──────────── TRIAGING ←──────────────┘
              failures → BLOCKED
          cancellation → CANCELLED
```

1. Builder calls `swarm_candidate` with summary, test evidence, `ui` classification
   and evidence (below), and one response per open finding, then stops.
2. After the builder finishes successfully, `SELECTING` asks the orchestrator to
   read every specialist description and assess the full plan, requirements, and
   actual changes. `swarm_select` takes `selectionRequest.id` as `request`,
   `candidate.id`, and `decisions`: exactly one `{ reviewer, action, reason }`
   per specialist. `action` is `invoke` or `skip`; mandatory reviewers must not
   appear. Missing, duplicate, stale, unauthorized or invalid decisions cannot
   release reviews. If there are no specialists, selection is unnecessary.
3. The plugin dispatches all mandatory and selected reviewers concurrently.
   Each reviewer calls `swarm_report`. A prose reply is not
   a report. Status exposes the complete `requiredReviewers` list.
4. After all required reports arrive and their reviewer turns finish, requested
   changes enter `TRIAGING`. The plugin supplies the full reports/findings to
  the orchestrator through `swarm_context` and pauses builder edits. Completion is correlated through
   a saved pre-dispatch idle-marker ID and a new durable idle marker, not
   timestamps alone. This survives compaction of the original prompt.
   A blocked reviewer blocks the entire run.
5. The orchestrator calls `swarm_triage` with the current request ID, candidate
   ID, summary, and exactly one `fix` or `dismiss` decision with a reason for
   every open finding. General feedback must be addressed in summary even when
   the decision list is empty. Triage is not approval.
   Minor and nit findings need a realistic trigger, concrete impact, and enough
   benefit to justify a fix. The orchestrator dismisses nitpicks and unreachable
   edge cases. This standard is prompt policy; the controller does not enforce it.
   `dismiss` closes a `minor` or `nit` finding immediately and records an owner
   decision with `by: "orchestrator"`. For `blocker` and `major` it is a proposal.
   If no findings remain open, every other required reviewer approved, all reviewer
   turns finished successfully, and the contents and requirements are unchanged
   since review, the run enters `REPORTING` without another round. A
   `changes_requested` report that did not raise or reject a dismissed finding
   still returns to the builder. The controller cannot detect extra prose requests
   in a report that also has dismissed findings; the orchestrator must check. At
   the round limit, triage runs only if all open
   findings are `minor` or `nit`; remaining work then blocks the run until resume.
6. The same builder session receives those decisions. Its candidate responses
   must match: `fixed` for `fix`, or `dismiss` for a proposed dismissal, with
   supporting implementation/verification evidence. The builder cannot switch
   actions. If an instruction cannot be followed safely, report a blocker.
7. Its owning reviewer independently records `resolved`, `dismissed`, or
   `rejected`. A rejected proposal returns to the orchestrator for fresh triage.
   Neither orchestrator nor builder can close `blocker` or `major` findings or
   override that reviewer on them.
8. Every required reviewer must report `approve` for the current candidate, with
   no open findings, before `REPORTING`. The only exception is step 5: a
   `changes_requested` report whose last open findings the orchestrator dismissed.
   The recorded verdict does not change, and the HTML report shows the dismissal.
9. The orchestrator reads the final ledger through `swarm_context` and calls `swarm_report_html` with
   `request` (`reportRequest.id`), `candidate` (`candidate.id`), `title`,
   `summary`, `executiveSummary`, and `limitations`. The plugin adds authoritative evidence and
   writes the HTML file. Only successful publication transitions to `APPROVED`.
   It then automatically attempts to open the file in the browser.

### Shared context and bounded messages

The durable plugin ledger is the single source for status, resume, participant
handoffs, detailed history, and HTML reporting. These views do not write a second
history or handoff file into the reviewed worktree. The existing HTML report
remains the human-readable file artifact.

`swarm_status`, `/swarm-status`, `/swarm-resume`, and `/swarm-cancel` return the
same compact status projection: current phase and candidate, request IDs,
reviewer progress, finding counts, bounded diagnostics, HTML path, next action,
and `contextRef`. Submission tools return small receipts, not the ledger.
Handoffs reuse that projection and add role/phase instructions. Repository-wide
file lists, per-file fingerprint manifests, outbox messages, and nested archival
snapshots are never included in these messages. The full integrity data and
audit evidence remain in storage and continue to protect approvals.

Read details on demand:

```json
{
  "run": "<contextRef.run>",
  "section": "requirements",
  "cursor": ""
}
```

`swarm_context` sections are:

- `requirements`: the full original user context, task, pinned plan, and real
  clarification answers.
- `candidate`: current candidate identity, full summary, evidence, UI scope,
  file count and reviewer selection; no repository fingerprint manifest.
- `workflow`: saved reviewer descriptions, dependencies and selection membership.
- `findings`: findings, builder responses, triage and owner decisions.
- `reports`: current review reports and complete verification evidence.
- `triage`: current request and decisions, including general feedback with no
  open findings.
- `history`: unique chronological review rounds and projected workflow events,
  without repeated candidate manifests.
- `reporting`: frozen narrative draft, publication errors and HTML result.
  After compaction/reload, a publication retry must reuse the unchanged draft.

Reviewers' findings, reports and historical reports include their own details
and those of participating dependency ancestors. Builder and orchestrator views
include all owners. This read access does not change finding decision ownership.

Each response contains consecutive JSON text in `text`, its `offset`, a
`reference` with run/requirements/candidate identities and the document SHA-256,
and `nextCursor`. Start with an empty cursor and follow `nextCursor` until
`null`; concatenate the text fragments to recover the section's JSON document.
Pages are at most 16,000 UTF-8 bytes of serialized response JSON, including
escaping and cursor metadata. Reviewer detail access follows the dependency
visibility rules above.

The reference is reusable after compaction or plugin reload. A cursor cannot
cross runs, sections, participant roles, changed requirements/candidates, or a
changed section. On a stale cursor, restart the section with an empty cursor;
use status to obtain the current run reference if necessary. Fresh reads always
use the authoritative ledger, not a transcript summary. Participants must read
complete current requirements before acting; they need not reread unchanged
text that is still fully present in active context. Omitted detail in compact
status is not evidence that the detail is absent.

Read-only context access does not grant edit rights, record approvals, change
finding ownership, or bypass candidate/plan checks. Resume routing, budgets,
permission policy, mandatory reviewers and final HTML requirements are unchanged.
Existing transcripts and already-admitted legacy outbox messages are not rewritten.

Every candidate creates a new round and clears prior approvals, even when the
orchestrator only proposes dismissals. Review sessions are reused. All required
reviewers must approve again after any permanent test or implementation change.
Once a specialist is selected, it remains required for subsequent repair
rounds. UI scope downgrades are rejected: `web` must remain `web`, and `non-web`
cannot become `none` (but can upgrade to `web`). This keeps the test engineer's
applicable UI checks required against each candidate, not just the design
reviewer's approval. Scope covers the full task, even for a non-UI repair.

### UI scope and browser evidence

Every `swarm_candidate` includes:

```json
{
  "ui": {
    "changes": "web",
    "evidence": "Changed /settings form states. Local URL: http://localhost:3000/settings. Startup: use the existing dev script with approval. Use synthetic settings data; no sign-in required."
  }
}
```

`changes` is `none`, `web`, or `non-web`. Evidence is required even for `none`.
Classify actual UI work across the task, including interaction, style, layout,
and user-visible state changes, not file extensions. For web work include a test
URL, startup instructions, and safe test data/access requirements. The test
engineer and specification reviewer independently check the classification.
This is an evidence-based declaration, not automatic source-code UI detection;
an incorrect classification must be reported and corrected through review.
Every configured specialist's availability and description are checked at
enrollment. Dispatch permission is checked only if selected.

For web UI, both browser reviewers must use Playwright MCP themselves against
the running test application. The test engineer checks behavior and failure
paths; the UI design reviewer checks rendered design and usability. Evidence
identifies URLs, viewports, states, interactions, expected/actual results,
screenshots or page snapshots, and limitations. Test engineers also inspect
console/network failures. Source checks and builder screenshots do not replace
independent browser checks. If the candidate prevents the app from starting,
request changes so the builder can fix it. If a required tool, app, or access
depends on a prerequisite another builder round cannot supply, report
`blocked`. Non-web UI uses platform-appropriate evidence and states why
Playwright does not apply.

The test engineer uses `playwright`; UI design uses the separate `ui-browser`
server. Both run with `--headless`. The `playwright` server uses a persistent
profile, and `ui-browser` uses `--isolated`. Cross-server use is denied. Regenerate
the saved machine profile to apply these settings. Setup does not run `npx`,
install packages, or start browsers. OpenCode can start configured MCP servers
afterward, which may download packages.
Additional browser specialists need their own independent browser server before
parallel browser work; a separate tab on an existing server is not isolation.

Use local or explicitly authorized test environments and synthetic data. Keep
screenshots/outputs in approved temporary directories outside the candidate.
The test engineer may start loopback test servers through allowed runtimes or
npm dev/start/preview scripts after inspecting them, and must stop its own
processes before submission. Other service startup, browser/dependency
installation, credentials, and destructive actions still need required permission.
The plugin does not auto-install tools,
start an app, or certify that prose evidence proves browser execution. Existing
Playwright MCP configuration and user restrictions remain unchanged.

`swarm_report` includes:

- Candidate ID; verdict (`approve`, `changes_requested`, or `blocked`).
- Summary and evidence, including test commands/results and limitations.
- New findings with unique kebab-case IDs, severity, kind, location, description,
  expected/actual behavior, reproduction, and recommendation.
- Decisions on prior findings, with their full `reviewer:local-id` and rationale.

Use `changes_requested` for defects, build failures, missing or failing required
tests, or missing verification the builder can address within the approved
scope. This includes findings with `blocker` severity. After review and
orchestrator triage, the controller dispatches a repair round within the saved
round limit. If review also depends on essential requirements, authorization,
tools, or infrastructure another builder round cannot supply, use `blocked`
instead. Name the prerequisite and include any repairable findings for triage
after resume. Missing required evidence prevents approval in both cases.

The tool input schema gives the exact fields. Reporter identity is taken from
the registered session ID and current agent, never from model-supplied identity.
Invalid submissions do not partially mutate the ledger.

`swarm_triage` is restricted to the registered orchestrator session:

```json
{
  "request": "<triageRequest.id from swarm_status>",
  "candidate": "<candidate.id from swarm_status>",
  "summary": "Assess the reports and explain the next actions",
  "decisions": [
    {
      "findingID": "test-engineer:example-finding",
      "action": "fix",
      "reason": "The reproduction contradicts the stated requirement"
    }
  ]
}
```

Missing, duplicate, unknown, closed, or stale finding/request IDs are rejected.
Every triage request has a fresh ID and content fingerprint, including after
resume, so an earlier decision cannot be replayed after changed requirements.
Triage history preserves the orchestrator's rationale separately from builder
evidence and reviewer acceptance/rejection. Rejected dismissals can be changed
to fixes at the next triage; the orchestrator cannot close `blocker` or `major`
findings itself.

## Automatic HTML display

This is part of normal future swarm completion, not a separate evaluation report.
The orchestrator supplies the narrative; the plugin renders the stored ledger
as a self-contained HTML document with:

- Run/candidate identity, summary, round counts, and final reviewer verdicts.
- A visible executive summary, written by the orchestrator from the full ledger,
  with a short story for every review round and a summary and finding bullets
  for each reviewer, including the final round.
- All findings, severities, owners, triage rationale, builder responses, rejected
  repairs/dismissals, and final owner verification.
- Final and earlier-round test/review evidence, original task, and limitations.

The summary leads with the outcome, key findings, verification, risks, and
next action. Use **On this page** (or **Jump to section** on narrow screens)
to go directly to the review rounds, findings, or test evidence.
Expand a finding to see the reproduction steps and the owner's verification.

### Executive summary contract

The executive summary is a 2–3 minute decision brief, not a copy of the review
transcripts. Aim for 400–550 words; simpler tasks can be shorter. The plugin
enforces a maximum of 600 prose words across these required tool fields:

- `summary`: 2–3 sentences on the requested outcome, what changed, and approval scope.
- `executiveSummary.rounds`: one entry per unique candidate, in chronological order,
  with `candidate` (exact ID), `summary` (two short storytelling sentences), and
  `reviewers`. Explain what happened and why it needed another round or passed.
- Each round's `reviewers`: one entry per reviewer in that candidate's saved
  `reviewers` list, in its recorded configuration order. Each entry has
  `reviewer` (exact role), `summary` (one concise line), and `findings` (a nonempty
  bullet array). Prefer 2–3 short bullets on that reviewer's findings, resolutions,
  dismissals, and verification; one explicit no-new-findings bullet can suffice.
  Missing reports are labeled separately from no new findings. Verdict labels
  come from the recorded ledger, not the authored narrative.
- `executiveSummary.findings`: grouped themes, resolved/dismissed totals, and
  consequential dismissal reasons. Overlapping reviewer findings are not necessarily
  separate implementation defects.
- `executiveSummary.verification`: strongest actual checks and results, with
  builder-reported evidence distinguished from independent reviewer execution.
- `limitations`: residual risks, untested areas, and scope exclusions.
- `executiveSummary.actions`: the user's next action/decision, or explicitly none
  within scope. Workflow approval does not establish deployment readiness.

Candidate IDs and reviewer role labels do not count toward the prose budget.
Raw commands, file paths, and exhaustive evidence belong in the detailed ledger below. Timings/costs are
included only when recorded. The renderer checks structure, round coverage,
order, per-round reviewer coverage, and length; it cannot certify the truth or
quality of agent-written prose.
Invalid summaries are rejected before freezing a draft, so the orchestrator can
correct them without another code-review round. The reporting tool now requires
`executiveSummary`; existing completed HTML files are not rewritten.

### Publication and recovery

Reports use `.swarms/<run-id>-<report-request-id>.html` at the canonical Git root.
Existing user files are not overwritten. Publication is atomic, files are
private (`0600`), and `.swarms` symlinks are rejected. Text is HTML-escaped;
there are no scripts, remote assets, or external dependencies. Reports can
contain task/code details: inspect them before sharing.

During active review, only **untracked** reports and temporary files with durable
controller provenance, matching filesystem identity, private permissions, and
matching content hashes are excluded from candidate fingerprints. After
`APPROVED`, explicit verification also excludes these unchanged artifacts after
staging or committing them. Artifacts already included in the reviewed candidate are never exempted
by this post-approval rule. A generated-looking filename alone does not establish
ownership. Changed/replaced artifacts and other `.swarms` contents remain
reviewed. Provenance persists across runs and plugin restarts, preventing
reporting from invalidating its own candidate.
Before checking an active candidate, recovery removes recorded temporary files whose
original filesystem identity and private permissions still match, including
empty/partial files left by an interrupted write. Tracked files, previously
approved paths, replaced files, and symlinks are preserved and remain subject
to fingerprint checks.
The plugin does not edit `.gitignore`. Reports are historical snapshots of
the reviewed candidate; check the current checkout with `oc2-swarms verify`.

On macOS, reports open in Safari so an HTML editor association cannot intercept
them. Linux uses `xdg-open`; Windows uses its file-URL handler. Browser launching
is attempted once per published report. If unavailable, it does not discard the
report or code approvals: `htmlReport.browser` contains the failure and the
orchestrator provides a manual-open path. A crash during launching is recorded
as `unknown` on recovery rather than opening duplicate tabs.

Write failures remain in `REPORTING` with `reportError`; retry the same frozen
narrative after fixing the error. After a reporting timeout, `/swarm-resume`
can retry reporting without another code-review round only if approvals,
candidate contents, and requirements are unchanged. New requirements or changed
code require fresh reviews. New runs require the HTML stage; previously
completed runs are not retroactively given reports.
Generation that finishes after its reporting deadline cannot approve the run
or open the browser. Retries refuse existing reports with permissions other
than `0600`, even when their contents match.

## Recovery and limits

### Automatic subagent retries

`maxSubagentRetries` is a nonnegative integer plugin option, default **3**.
It is one shared budget for builder and reviewer execution retries across the
whole run, not a separate allowance per participant or review round. Set **0**
to disable retries. Enrollment saves the limit and used count; configuration
changes, reloads, and `/swarm-resume` do not reset them. Older saved runs without
this setting keep their previous no-automatic-retry behavior.

The controller retries a `failed` child execution only before its candidate or
report submission. An `interrupted` child additionally needs a structured error
with status **408**, **429**, or **500–599**. Error types indicating abort,
cancellation, interruption, permission denial, or authentication never qualify;
other 4xx statuses do not qualify either. Unknown interruption causes, explicit
user/operator stops, root orchestrator failures, dispatch/admission errors,
missing builder submissions, deadlines, reviewer blockers, and candidate changes still
block rather than trigger retries.

Before retrying, the controller checks permissions and confirms that the child
is idle with no unsettled admission. Recovery rechecks these safeguards before
dispatching a saved retry. A retry prompt already present in the child history
is observed, not resent; unresolved admissions block until explicitly stopped.
It continues the same session with a new,
durably saved dispatch ID, retains partial edits and conversation context, and
keeps the original turn deadline. A retry does not replay the old prompt ID or
create a new candidate round. Other reviewers' reports remain intact and graph
dependencies still require submission plus successful turn completion. Once
the shared budget is exhausted, the next failure blocks for manual action.
Retries cannot guarantee exactly-once external side effects; the continuation
instructs the child to inspect existing work and not repeat those effects.

`/swarm-status` and `swarm_status` show `subagentRetries: { used, max }`.
Read `SUBAGENT_RETRY` events through the history context for role, original and
replacement dispatch IDs, attempt number, outcome, and bounded error evidence.

### Report-only reviewer recovery

New runs save a separate report-recovery allowance at enrollment. If a dispatched
reviewer becomes idle with outcome `succeeded` but has not submitted
`swarm_report`, the controller allows **one report-only continuation per reviewer
per candidate**. It uses execution state, not prose matching for a step-limit
message. Existing runs without this saved allowance keep their previous behavior;
reload and resume do not enable it retroactively.

The continuation uses the same reviewer session, candidate, requirements, round,
and original deadline. It also works in the final allowed review round. Other
reports remain intact; dependent reviewers still wait for a saved report **and**
successful turn completion. It does not spend `maxSubagentRetries`, and neither
that budget nor explicit resume grants another continuation for the same
reviewer/candidate.

The reviewer must use its existing conversation and ledger evidence to submit
its own verdict, findings, decisions, and limitations. Only `swarm_status`,
`swarm_context`, and `swarm_report` are available; execution hooks reject other
tools, including shell, browser, and Code Mode execution. No more exploratory
checks run. The controller never converts a prose summary to approval or submits
on the reviewer's behalf. Missing required evidence still prevents approval.

Before reservation and dispatch, the controller rechecks candidate integrity,
requirements, reviewer identity, dispatch permission, idle state, pending
admissions, and the deadline. Operator stops and cancellation remain authoritative.
Reservations and prompt IDs are durable: reload observes an already admitted
prompt instead of sending it twice. A failed, interrupted, late, or reportless
continuation blocks; it cannot fall back to an ordinary execution retry.

Status marks the participant `reportOnly: true` and explains that no operator
action is needed while recovery is active. The history context records
`REPORT_RECOVERY` with original/recovery dispatch IDs, `REPORT_RECOVERY_REPORT`
with the saved verdict, and `REPORT_RECOVERY_FINISHED` with execution outcome
and submission state when completion is observed. Ordinary block reasons and
saved reports retain the evidence when recovery cannot finish.

### Durable recovery

Durable plugin storage contains the active run, requirements, findings,
decisions, review reports, history, and dispatch outbox. Session and prompt IDs
are saved before dispatch and reused on admission recovery (execution retries
use new prompt IDs). Startup recovery reconciles
saved session outcomes; live events are an optimization, not the only record.
A 30-second recovery sweep checks deadlines and catches missed events.
Recovery starts **after plugin setup returns**; it cannot hold agent/plugin
activation while waiting for session admission. Events and timer ticks coalesce
into one active sweep plus at most one pending sweep. A failed event subscription
is retried on the next sweep.
Pending triage and HTML reporting use the durable outbox and per-turn deadline;
missing or late submissions block the run. An idle orchestrator turn is merely
waiting, not workflow completion. An all-approved clean review needs no triage
but still requires the orchestrator's HTML summary.
Failed participant interruptions are retained as `stopFailures`. Resume retries
stopping prior child turns and stays blocked until their stopped state is
confirmed. Candidate/report calls are bound to their dispatch when invoked, so
an old call queued behind resume cannot submit into the next builder turn.

Session/agent/permission requests, storage reads, and candidate fingerprints have
a **60-second operation deadline**, separate from the participant's turn deadline.
`operationTimeoutSeconds` (positive number) overrides it. This includes permission
approval waits: after a timeout, retry the operation and approve the new request.
SDK requests receive cancellation signals. Tool cancellation and plugin unload
abort those waits, and cancelled callbacks cannot write new controller state.
Authorized `/swarm-cancel` preempts an in-flight controller operation before
waiting for the queue; failed child stops remain visible in `stopFailures`.
Cancellation does not queue another orchestrator notification.

A timed-out prompt/create request that ignores cancellation remains tracked
across in-process reloads. A participant cannot be reused until that admission
settles and a new stop check succeeds. An uncertain root additionally requires
`oc2-swarms interrupt/cancel` to verify and acknowledge an empty native inbox;
idle execution alone cannot clear that fence through ordinary resume.
Recovery of an interrupted, idle
orchestrator blocks the run without waking it again; use `/swarm-resume`
explicitly. Resume acknowledges that interruption and retains the same review
and deadline safeguards. A normal successful orchestrator turn can still wait
for its builder/reviewers.

Cleanup does not wait for broken event sources or outstanding recovery requests.
Writes already in progress are awaited to prevent late storage commits from
overwriting newer state. This is not a watchdog for a blocked JavaScript event
loop, stalled storage write, or uninterruptible filesystem/report I/O. The
OpenCode service may still need an explicit restart for those failures; never
delete its database or session history to recover a run.

### Operator recovery without an agent

`oc2-swarms` is a terminal utility, linked by the normal home-link setup.
Before linking, use `node scripts/opencode/opencode-swarms.mjs --help` from this checkout.
It uses OpenCode's CLI discovery/authentication, not direct database access.

```sh
oc2-swarms list                         # Active and blocked runs
oc2-swarms list --all --json             # Include approved/cancelled records
oc2-swarms inspect <run-or-session-id>
oc2-swarms verify <run-or-session-id>     # Compare checkout with an approved candidate
oc2-swarms recheck <run-or-session-id>    # Verify a finished run's sessions and inboxes
oc2-swarms interrupt <run-or-session-id>  # Pause and stop execution
oc2-swarms resume <run-or-session-id>     # Explicitly continue a blocked run
oc2-swarms cancel <run-or-session-id>     # End the run; preserve history/code
oc2-swarms help interrupt                # Detailed, offline subcommand help
```

`start` aliases resume and `kill` aliases cancel. For new work, use
`/swarm --plan <path>` or **New swarm** in `oc2-swarms web`. The dashboard
defaults to the main checkout's current branch. It offers existing Git worktrees
and **New worktree…** in the launch dialog. Confirm a new branch name to create a
linked worktree under `~/.local/share/oc2-swarms/worktrees/` at the displayed
commit. Only committed files carry over. The picker reads `plans/` from the
selected checkout. Worktrees stay in place until the operator removes them.
Each worktree has separate enrollment, candidate, report and recovery state.
Web launches require a clean local branch with a commit. Untracked generated
reports and Git-ignored files do not block enrollment. When
multiple project IDs share a directory, the dashboard uses `/api/location`
at launch to resolve the current owner. It checks that the owner is registered
and that the fresh root session has the same project ID and directory.
It sends the selected checkout, branch, commit and file identities to `/swarm` in that
session. The plugin checks the opened file after permission approval and
rechecks the checkout before saving the run. Web launches use the usual
plan snapshot and review process. A launch can wait for permissions
before it appears in the fleet. The web command allows ten minutes for this
API call; the plugin's per-operation limits still apply. If confirmation is
lost, check the project and session before trying again.

**Commit…** in the web run controls is available on an approved run with a
matching HTML report and no pending stop. It previews all current changes,
including work from before the swarm, and suggests the run title as the commit
message. Confirmation creates a local commit on the displayed branch using
the checkout's Git identity, commit hooks, and signing settings. Mixed staged
and unstaged edits use the current working copy. Generated reports and
untracked files excluded by Git or `candidateIgnore` stay out. Staged reports
and staged edits with no net change in the working copy remain staged.
The operator does not push or change approvals. For a partial commit, use Git
outside the dashboard.

The plugin checks the approved contents, checkout, branch, HEAD, index, and
file list before committing. It builds the preview with a temporary index and
object directory. Confirmation stops if a commit hook changes the staged tree.
The original index stays intact on failure. Hooks can still edit working files.
Use Git 2.36 or later for `git hook run`. Resolve conflicts and finish any merge
or rebase first. Checkouts with `assume-unchanged` or `skip-worktree` entries
must use Git outside the dashboard. If the connection drops during a commit,
check Git history before trying again.

No bulk mutation is supported. Inspection is read-only
and does not acquire the workflow queue or add synthetic messages/model turns.
It shows run state, stop errors, participants and outstanding admissions, not
task prompts, requirements or source contents.
Verification is also read-only. It returns `matches` (exit 0), `changed`
(exit 1), or `unverified` (exit 2), and does not change the run or report.
Use `--timeout-seconds` to allow a slow checkout more time within the server's
configured operation limit.
`--help`, `help <command>` and `<command> --help` work without a running service
and include examples, options, safety details and exit codes.

If a new `/swarm` cannot confirm an `APPROVED` or `CANCELLED` run's sessions, use
`oc2-swarms list --all` to find the run ID. `ACTIVE` counts running sessions;
an idle session can still have an unconfirmed inbox. This can occur if a
delivery event was missed and compaction removed the prompt from context.
Leave the sessions idle and run `oc2-swarms recheck <run-id>`. The dashboard
also attempts this check on launch for saved stop failures. **Recheck stop…**
in the run controls works even when the checkout has uncommitted changes. The client checks
the root and all descendants for idle execution and empty inboxes. Missing
participants, a changed session tree, pending admissions, or an operator stop
prevent confirmation. The plugin checks the same finished run and stop revision
under its lock before saving confirmation. The command preserves the outcome and
any HTML report. It never sends interrupts or removes queued input. Retry
`/swarm --plan <path>` after confirmation.

Interrupt/cancel first persist a run-ID-bound operator fence. The CLI then
cancels queued inputs and interrupts the root plus its descendant sessions
through native session APIs. Confirmation clears the fence only after stop
checks pass. The CLI must also explicitly acknowledge its successful native
root-inbox inspection; ordinary workflow recovery cannot make that assertion.
The Promise plugin API does not expose inbox inspection, so this is an
authenticated operator acknowledgement, not proof against a hostile client.
An inbox-endpoint error never counts as proof that a session is absent.
Starting/resuming a run is blocked while confirmation is pending,
so a new run cannot reuse those sessions halfway through an operator stop.
A CLI crash, timeout, unsettled admission or partial failure keeps that fence:
inspect the errors, then explicitly retry interrupt/cancel. This includes
undelivered user input, not only plugin messages; history and code are not deleted.

The plugin registers authenticated `swarm-operator` RPC methods (`inspect`,
`verify`, `commitPreview`, `commit`, `recheck`, `control`, `confirm`) during setup without storage reads. Operator controls do not
depend on an agent turn. Cancel/interrupt preemption is bound to the exact saved
run ID; a stale caller cannot abort another run's enrollment. Inspection remains
available while the workflow queue is busy, unless the service or storage itself
is unavailable. Access follows the service's authentication boundary; it is an
operator surface, not an additional sandbox against other authenticated clients.

If the plugin is unavailable, `oc2-swarms interrupt <root-session-id>` has a
native-only fallback. It still stops the selected tree and cancels queued input,
but reports the ledger as unconfirmed. Cancel/resume do not silently fall back.
Discovery covers loaded canonical Git checkouts and active swarm sessions in
the current service, not unloaded history or independently hosted services.
Use `--directory <checkout>` with an exact target when discovery is unavailable.
`--timeout-seconds` defaults to 15 per API call; calls are bounded and independent
locations/participants are checked with at most four concurrent requests.
Exit codes are 0 (confirmed), 1 (failed/invalid), and 2 (incomplete/unavailable).
Resume returns 2 if dispatch returns the run to `BLOCKED`, even when participant
stop checks succeeded. Descendant pagination retains and checks each parent
filter; unrelated records abort the stop before native mutations.
No service restart, dependency installation, database edits, or session deletion
is performed. `OPENCODE_SWARMS_BIN` overrides the default `opencode2` executable.

Without plugin options, defaults are **eight candidate rounds per allowance**,
**three shared subagent retries per run**,
**30 minutes per dispatched turn**, and **60 seconds per controller operation**.
This repository's `config/opencode/common.json` configures both machine profiles
with **3 hours per dispatched turn** and **300 seconds per controller
operation**:

```json
{
  "package": "./plugins/swarm",
  "options": {
    "timeoutMinutes": 180,
    "operationTimeoutSeconds": 300,
    "maxSubagentRetries": 3
  }
}
```

This entry belongs in the shared config's `plugins` array. Its path resolves
beside the generated `~/.config/opencode/opencode.jsonc`. Edit the source, then
run `oc2 --setup <saved-profile>`; use `/reload` if needed. A profile's
`config.plugins` replaces the whole shared array, so retain the swarm entry
and its options when overriding it.

Turn limits measure elapsed time, not inactivity, and include waiting time.
Saved job deadlines do not change on reload. After a deadline block,
`/swarm-resume` creates a new turn with the configured limit rather than
extending the old turn.
Plugin options `maxRounds` (positive integer), `maxSubagentRetries` (nonnegative
integer), `timeoutMinutes` (positive number), and `operationTimeoutSeconds`
(positive number) override the fallback
limits for new runs/dispatches and controller operations. Explicitly resuming an
exhausted round allowance renews it; it does not reset the run's shared subagent
retry budget. Reload and automatic recovery never renew round allowances.
A limit, unavailable
agent, provider/permission failure, malformed or absent report, interruption,
or unverifiable candidate never counts as approval. Provider spend is not
metered by this plugin; the round/deadline limits bound workflow turns, not cost.

## Boundaries

- `APPROVED` is a **plugin-owned workflow outcome**, not OpenCode's session
  `succeeded` outcome. V2 does not document a final-reply veto hook. A model may
  still write premature completion text; it cannot turn that text into approval.
  The optional dashboard commit requires approval. The plugin does not prevent
  commits through other Git clients or enforce CI, merge, or deployment gates.
- Candidate identity hashes HEAD, index entries, and the contents/modes of
  tracked and non-ignored untracked files throughout the checkout, except
  untracked artifacts matching the run's enrolled `candidateIgnore`. Staged and
  unstaged changes are included. Submodules and special files fail closed.
  Symlinks are hashed as links, not as external target contents.
  Generated HTML artifacts use the narrow exception described above.
- From candidate submission through reporting, any HEAD, index, or candidate
  file change blocks the run.
  After `APPROVED`, verification is on demand. It compares file content, mode,
  type, and path; Git-only changes do not affect the result. Reviewed paths are
  checked even if subsequently untracked or ignored, and committing an approved
  deletion is allowed. Legacy candidates without per-file manifests still need
  a matching digest. Verification preserves the original candidate, reviewer
  evidence, and HTML.
- Candidate submissions retain content-free per-path fingerprints and HEAD/index
  identities. Invalidation records a bounded comparison for status and the block
  reason. It identifies observed changes, not which session or process caused
  them; a later cleanup does not remove the saved evidence.
- Ignored files, external dependencies, tools, environment variables, services,
  and external symlink targets are **outside** candidate identity. Make required
  specifications/tests tracked or non-ignored. This is not a reproducible build
  or a defense against a hostile process changing files between checks.
- Active candidates are rechecked on submissions, status, relevant
  filesystem/session events, and recovery sweeps.
- Run one controller per canonical checkout on one OpenCode service. This is
  not a distributed lock across independent servers. Other applications or
  ordinary Build sessions are not prevented from changing that checkout;
  detected changes block the managed run.
- Test-engineer shell permissions default to ask, with an allowlist for Git
  inspection, installed Node/Python, pytest, repository Bash test scripts,
  and npm test/check/lint/typecheck/build/dev/start/preview commands. Temporary
  probes and loopback test servers are preauthorized, not permanent edits.
  Unfamiliar commands, installs/downloads, every `npx` command, destructive actions,
  production access, and real credentials still require explicit permission.
  The plugin never changes a resolved allow/ask/deny for active test-engineer
  shell checks; stricter session rules remain effective. Build tools can write
  unignored metadata and invalidate the candidate. Inspect scripts and `.gitignore`
  first; keep outputs in approved temporary directories, existing Git-ignored
  paths, or enrolled untracked artifact exclusions.
  Do not change candidate files or ignore rules. Edit tools remain denied.
  Shell permissions are not an OS sandbox: allowed runtimes/scripts can write
  files, access credentials, or execute other commands. These uses are constrained
  by agent instructions, not shell isolation. Never use them to bypass approval.
  Candidate changes caused by tests still invalidate the review.
- The plugin preserves user session permission rules for children. It separately
  enforces the adversarial/specification/UI-design reviewers' read-only Git shell allowlist,
  even if a parent session allowed arbitrary shell commands. Managed diffs must
  use `git diff --no-ext-diff --no-textconv`; output redirection, write flags,
  and other commands are denied. Agent/global policies still apply.
  Plugin registrations and ordinary shell access are not a security boundary
  against malicious users or plugins.
- Switching the primary session back to Build releases workflow-only tool
  restrictions. Historical status remains readable.
- Original user context and attachments go to all participants using their
  configured providers. Existing profile provider allowlists are unchanged.
  Requirements and review evidence persist in OpenCode's local plugin storage.
- The plugin SDK exposes `session.context`, not the HTTP client's
  `session.message.list`. Enrollment captures available user context; if an
  earlier compaction removed important requirements, supply them explicitly in
  the new task before starting. Dispatched requirements then persist in storage.
- Prompt admission hooks may run more than once or precede failed admission.
  Clarifications are deduplicated by message ID; failed admission can
  conservatively leave the run blocked. No review is silently skipped.
- Reviewer judgment remains probabilistic. Determinism applies to required
  participants, legal state transitions, and approval bookkeeping.

## Validate

No downloads or provider requests:

```sh
node --test home/.config/opencode/plugins/swarm/test/*.test.js
node --test scripts/opencode-profile.test.mjs
node --test scripts/opencode/opencode-swarms.test.mjs
```

Tests cover workflow validation, complete description-based specialist selection,
mandatory enforcement, graph validation and dependency dispatch, flat-workflow
compatibility, dependency evidence visibility, custom reviewers, saved descriptions,
three/four-reviewer approval, UI-scope validation, independent browser routing,
UI finding ownership across
repair rounds, missing/denied UI reviewers, blocked UI checks, ownership and dismissal
negotiation, stale/forged/malformed reports, candidate changes, restart recovery,
retry-safe outbox delivery, blocked/missing reports, deadlines, cancellation,
permission failures, API registration, and real Git fingerprints.
Failure-injection tests also cover startup ordering, coalesced event storms,
event reconnection, hung SDK requests/interrupts, cancellation preemption,
unload with uncooperative work, shared reload queues, late admissions, stale
writes, and interrupted-orchestrator recovery.
HTML tests cover escaped content, private/atomic publication, output ownership,
fingerprint preservation, approval/role guards, retries, failures, and mocked
browser launches. Tests do not open browsers or create reports for users.

For a live smoke test, use a disposable Git checkout and a tiny no-UI task. Confirm
that the orchestrator records a specialist skip reason during SELECTING and the
adversarial/test reviewer children appear together afterward, no UI reviewer
appears, an allowlisted local test runs without a prompt, an unfamiliar command still
requires approval, an explicit deny remains denied, specification review starts
only after those reports and turns finish, and three approvals lead to
`REPORTING`. Repeat with web UI work in a disposable running test application:
confirm a specialist invoke reason and parallel independent Playwright checks by
the test engineer (`playwright`) and UI design (`ui-browser`), specification review
receives their completed evidence afterward, and all four approvals are required.
Confirm the orchestrator generates the HTML in `.swarms`, the browser opens, and status
then becomes `APPROVED` with `htmlReport.path`. Add a non-ignored source file and
confirm status stays `APPROVED` and `oc2-swarms verify` reports a change. Do not use
production data or a valuable dirty checkout for the first live run.
