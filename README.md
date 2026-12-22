# AI workspace

This repository is a central location for all AI-related work, including
tooling, apps, integrations, and experiments. It will grow over time as new
projects are added.

## Tooling

This section covers the current tooling that manages AI configuration files
under your `$HOME` directory using symlinks. Additional sections will be added
as more tooling, apps, and integrations land in this repo.

### Layout

The `home/` directory mirrors `$HOME` paths. For example:

- `home/.config/opencode/skills` maps to `$HOME/.config/opencode/skills`

### Manage links

1. Add paths to `scripts/links.txt` (relative to `home/`).
2. Ensure the files/directories exist under `home/`.
3. Run the link script:

```bash
./scripts/link-home.sh
```

This script backs up existing paths under `.link-backups/` and creates symlinks.

Backups use a unique timestamped directory and preserve paths relative to `$HOME`,
so files with the same basename do not overwrite one another.
`scripts/retired-links.txt` lists obsolete links: the script backs them up only
when they point to this checkout. Other files and symlinks at retired paths are
left untouched.

### OpenCode 2

Use one saved profile per machine. Shared instructions, agent templates, commands,
skills, plugins, and `cli.json` stay under `home/.config/opencode/`. Model choices
belong in profiles. Setup generates local agent Markdown files with those models
in frontmatter; shared templates contain only prompts, permissions, and other
model-neutral options.

#### Set up a machine

Prerequisites: Bash, Node.js 22 or newer, and OpenCode 2.2.3 or newer installed as
`opencode2`. Setup does not install packages or download scripts.

From the checkout:

```bash
./scripts/link-home.sh
export PATH="$HOME/.local/bin:$PATH"
oc2 --list-profiles
oc2 --setup work       # Work machine
# oc2 --setup personal  # Personal machine
oc2 --profile-status
oc2
```

Keep `$HOME/.local/bin` in your shell's `PATH`. Before linking, the equivalent
setup command is `./home/.local/bin/oc2 --setup work`.

The environment-variable form is also supported:

```bash
OPENCODE_PROFILE=personal oc2 --setup
```

If both an argument and `OPENCODE_PROFILE` are set, they must agree. The variable
only selects setup; it never switches profiles during a normal launch.
The setup commands exit without launching OpenCode.

`oc2` manages only `~/.config/opencode/`. Unset a legacy `XDG_CONFIG_HOME` override
before setup or launch. This includes overrides inherited from the removed
`opencode-v2` and `opencode2-v2` wrappers. Do not create another isolated config tree.

Setup combines `config/opencode/common.json` with the selected
`config/opencode/profiles/<name>.json`. It writes:

- `~/.config/opencode/opencode.jsonc`: the generated OpenCode config.
- `~/.config/opencode/oc2-profile.json`: the selected profile and launcher settings.
- `~/.config/opencode/agents/*.md`: local regular files rendered from the shared
  templates, with the selected profile's model in each file. An agent without
  its own profile assignment uses the profile's root model.

These generated paths must not be linked into the repository or committed.
The link script no longer manages the `agents` directory. Setup migrates an old
directory symlink without writing through it, and backs up existing configuration,
the entire old agents directory or symlink, and a conflicting legacy
`opencode.json` under `.link-backups/opencode-profile-*`. Unrelated local agents
are preserved; previously generated agents whose templates were removed remain
only in the backup. Failed replacements restore the previous files and directory.
Repeating unchanged setup does not rewrite files or create another backup.
Directory-link migration rebases relative custom-agent symlinks to their original
locations. Across filesystems, setup keeps a complete copy before moving the
original aside locally; a cleanup failure reports the leftover path and retains
the complete copy instead of deleting it.

Normal launches check that the saved config still matches its source profile.
After changing or pulling profile settings, run `oc2 --setup <name>` again.
Edit the source profiles and agent templates, not generated files. A missing
profile, invalid input, or stale generated config or agent stops the launcher
rather than selecting another profile.
The general link/check scripts manage shared symlinks only; use
`oc2 --profile-status` to check the generated config and agent files.

After setup, use `/connect` to sign in to the required providers and `/models` to
check the available model IDs. Credentials stay in the local OpenCode credential
store. Setup validates JSON structure, required agent models, model-reference
syntax, and provider restrictions; it does not authenticate or check subscription
entitlements, live model availability, or the complete OpenCode schema.

#### Included profiles and restrictions

| Profile | Defaults | Allowed providers |
| --- | --- | --- |
| `personal` | Current Go build/plan models; Go reviewer | `opencode-go`, `mlx`, `local-llama`, `ollama`, `lmstudio`, `vllm` |
| `work` | GPT-6.2 Astra/Sol; GPT-6 Luna build/test | `openai`, `github-copilot` |
| `work-copilot-only` | Copilot GPT-6.3 Astra; Gemini 4 Neon build; Claude Opus 5.6 test | `github-copilot` |

Work uses GPT-6.2 Astra for `plan`, `orchestrator`, and `adversarial-reviewer`.
GPT-6.2 Sol is the default and serves `ui-design-reviewer` and
`specification-reviewer`. `build`, `builder`, and `test-engineer` retain
GPT-6 Luna. Existing reasoning levels are unchanged.

All profiles enable local [Playwright MCP](https://github.com/microsoft/playwright-mcp)
servers through `npx -y @playwright/mcp@latest --headless`. OpenCode starts them
automatically after the selected profile is regenerated with `oc2 --setup <name>`.
This can download the package on first use; setup itself does not install or start it.
The `playwright` server uses a separate persistent browser profile, not your
regular browser session. The `ui-browser` server adds `--isolated` for independent
UI-specialist checks while the test engineer uses `playwright` in parallel.
Both servers use separate `--output-dir` paths under
`{env:HOME}/.cache/opencode/browser-evidence/`, with a subdirectory named for each
server. OpenCode expands `HOME` on each machine, without requiring a shared
system directory or elevated permissions. Screenshots without an explicit
filename stay outside the project checkout.
Use `/mcps` to check their connections.

Work keeps the Snyk (`synk`), Lucid, and Datadog MCP servers disabled and blocks the Go usage plugin.
`work-copilot-only` restricts provider use to `github-copilot` only, mirrors the
work MCP and CA settings, and blocks both the Go and OpenAI usage plugins.
These profiles configure default Copilot model IDs, so connect the Copilot
account and confirm available model IDs and variants with `/models` before use.
Personal retains the local provider settings. Existing sessions can retain their
selected model; profile defaults do not reset those selections.

Every profile needs an explicit `allowed_providers` list. Setup appends a
`provider.use` deny-all rule followed by exact allows. Project configuration
cannot lift this global restriction. An unavailable model can fall back only
within the permitted providers, not to a personal provider on a work machine.
Higher-authority system or organization policies still apply. Provider policies
are not a network sandbox for tools/plugins, an account/organization restriction,
or protection for a separately selected remote server. Use approved work accounts
and enforce remote-server policy on that server.

The optional `launcher.ca_file` setting belongs to both work profiles. `oc2` sets
`NODE_EXTRA_CA_CERTS` only when that file exists and the caller has not set a value.
It does not set a corporate CA on a personal machine. This affects the launched
client and newly inherited child processes, not an already-running server.
If the shared server also needs the CA, configure its environment separately with
the documented OpenCode service commands. Those commands stop the server, so do
not run them as an automatic setup step.

Setup does not sign in, change service settings, or restart the service. OpenCode
reloads configuration changes; use `/reload` if a full config reload is needed.
Machine-specific `service.json` and Herdr-generated files stay with their owning
tools. `oc2-restart-service` remains an explicit, separate service helper.

#### Kotlin and Java language servers (staged, not active)

**OpenCode V2.4.3 does not run language servers, expose LSP tools, or return LSP
diagnostics.** It accepts and preserves `lsp` settings only. See the
[V2 migration guide](https://opencode.ai/docs/migrate-v1/#supported-fields-without-direct-native-equivalents)
and [upstream LSP port task](https://github.com/anomalyco/opencode/issues/38528).
Use each project's compiler, typecheck, or lint commands until runtime support
is available. Reloading config or restarting the service does not add support.

All profiles inherit staged settings from `config/opencode/common.json`:

- `kotlin-ls`: runs `kotlin-lsp --stdio` for `.kt` and `.kts`, using the official
  [JetBrains Kotlin LSP](https://github.com/Kotlin/kotlin-lsp), based on IntelliJ.
- `jdtls`: runs `jdtls` for `.java`, using
  [Eclipse JDT LS](https://github.com/eclipse-jdtls/eclipse.jdt.ls).
  Java files use a separate server; this setup does not assume Kotlin LSP
  provides Java diagnostics.

Install the executables on each macOS machine that will use the settings:

```bash
brew install JetBrains/utils/kotlin-lsp jdtls
kotlin-lsp --version
kotlin-lsp --help
jdtls --help
oc2 --setup <saved-profile>
oc2 --profile-status
```

Installation is separate from profile setup and can download large packages
and upgrade Homebrew dependencies, including OpenJDK. JDT LS needs Java 21+
and Python 3; the Homebrew launcher uses its OpenJDK unless `JAVA_HOME` is set.
Ensure both commands are on the OpenCode **server's** `PATH`, not only the
terminal client's. Kotlin LSP is alpha software; check its current EULA and
license requirements before use. Do not store license keys in this repository.

These are configuration/launcher checks, not end-to-end diagnostics tests.
When native V2 LSP support ships, recheck its configuration and lifecycle
requirements, then verify diagnostics in real Gradle/Maven projects before
treating the integration as active.

#### Preview a local web app on another device

From the app's OpenCode project location, run `/preview` or `/preview /settings`.
Open the returned HTTPS URL on a device connected to the tailnet. This mode
requires connected Tailscale with HTTPS Serve enabled. To test from a device
on the same Wi-Fi without Tailscale, run `/preview --lan /settings` and open the
returned HTTP URL. If the machine has several LAN addresses, provide
`--lan-ip <address>` with `--lan`.

Use `/preview stop` from the same location when finished. The preview runs
independently of the OpenCode turn and uses a separate Tailscale port.

#### Add a profile

1. Copy `config/opencode/profiles/personal.json` to a new `<name>.json`.
   Names use lowercase letters/digits and single hyphens, such as `travel` or
   `work-laptop`. Profile discovery requires no script changes.
2. Set `description` and a non-empty, unique `allowed_providers` list of exact IDs.
3. Under `config`, set the root `model` and the models for `build`, `plan`,
   `orchestrator`, `builder`, and every reviewer in
   `home/.config/opencode/plugins/swarm/workflow.json`, including specialists.
   Additional agents and commands can set models too.
   Every explicit model must use an allowed provider. Confirm IDs and variants
   with `/models`; do not guess them.
4. Add provider/MCP settings under `config`, and an optional absolute
   `launcher.ca_file` path. Keep private hostnames, credentials, and tokens out
   of Git. Use environment references for secrets, supplied to the server.
5. Run the tests below, then `oc2 --setup <name>` and `oc2 --profile-status`.

The profile envelope accepts only `description`, `allowed_providers`, `launcher`,
and `config`. Files use strict JSON, not JSONC. Objects merge by key; arrays and
scalars replace the common value. Provider-boundary rules are appended last and
cannot be weakened by rules in `config`. Omitted optional settings inherit from
the common file; keep machine-specific settings out of that file.

For future agents: keep prompts and permissions shared, keep model assignments
in profiles, and never restore generated-config or agents-directory symlinks in
`scripts/links.txt`. Agent templates currently use flat, lowercase/hyphenated
filenames and path-derived IDs; do not add `model` or `name` frontmatter fields.
When adding profile features, update this section and the profile tests.

#### Mandatory review swarm

The opt-in `orchestrator` uses a local server plugin to dispatch a `builder`,
then mandatory and description-selected specialist reviewers through a configurable
dependency graph. Ready reviewers run in parallel; by default specification
review runs once per candidate after the other participating reviewers finish.
`home/.config/opencode/plugins/swarm/workflow.json` lists reviewer IDs with a
`required` flag, a nonempty `description`, and an optional `after` list of reviewer
IDs. Dependencies must save reports and finish their turns, not necessarily approve.
Skipped specialists do not block dependents. Unknown references, self-dependencies,
duplicates and cycles are rejected. Downstream reviewers can read dependency
evidence without taking ownership of peer findings. Defaults keep
`adversarial-reviewer`, `test-engineer`, and
`specification-reviewer` mandatory; `ui-design-reviewer` is a specialist.
After each builder handoff, the orchestrator reads every specialist description,
assesses the full task and actual changes, and records an invoke/skip decision
with a reason. Once selected, a specialist remains required through repair
rounds. Every mandatory and selected reviewer must approve the same candidate,
except when triage dismisses its remaining minor or nit findings (see below).
Both browser reviewers use independent Playwright MCP servers for web UI work;
non-web UI uses platform-appropriate checks.
The test engineer can run allowlisted local checks, all `sed`/`printf` calls,
project `scripts/*` scripts directly or through Bash/sh/Zsh, temporary Node/Python
probes, and loopback test servers without repeated approval. Unknown commands,
installs/downloads, every `npx` command, destructive actions, production access,
and real credentials still need permission. Permanent source/test edits remain
denied, and test commands must not change candidate files.
The builder records UI scope and evidence; reviewers check that classification.
Findings first return to the orchestrator for mandatory fix/dismiss triage.
It dismisses nitpicks and edge cases with no realistic trigger. Dismissal closes a
minor or nit finding immediately. If none remain open, the run goes to reporting
without another round, provided that the reviews are complete and still current and
no reviewer requested other changes. If one report contains both findings and other
requests in prose, the orchestrator must identify those requests; the controller
cannot detect them. Only a finding's owner can verify its fix or accept
dismissal of a blocker or major finding. The builder must follow triage decisions.

The controller can retry failed builder/reviewer executions before submission.
`maxSubagentRetries` in the swarm plugin options defaults to `3`, shared across
the whole run; `0` disables retries. The saved budget survives reload/resume.
Explicit cancellation and ambiguous interruptions never trigger a relaunch.
Retries preserve the original turn deadline; status shows usage and history
records each attempt. See the plugin README's **Automatic subagent retries**.
Newly enrolled runs also allow one **report-only continuation per reviewer per
candidate** when a reviewer turn succeeds without submitting `swarm_report`
(for example, after reaching its model-step limit). It keeps the same session,
candidate, round, and original deadline, and permits only status, ledger reads,
and report submission from evidence already collected. It does not use the
failed-execution retry budget or infer approval. Missing required evidence
prevents approval; a repairable gap can still go to triage. A failed or
reportless continuation requires intervention. Existing runs do not gain this
allowance on reload or resume. Status and history identify recovery.
To add a reviewer, add its agent definition with a nonempty description, a model
assignment in each profile, and a workflow entry with a nonempty `description`.
No controller-code or orchestrator-allowlist edit is needed.
Use `/reload` after workflow edits; active/resumed runs retain their saved
configuration and workflow descriptions.
After all required reviews pass, the orchestrator generates a self-contained HTML
summary in `<repository-root>/.swarms/`. The plugin automatically opens it in
the browser and records its path in `htmlReport`.
An orchestrator-written executive summary provides a 2–3 minute brief: outcome,
a short story for each review round, a summary and finding bullets per reviewer,
grouped findings, verification, risks, and next actions. Full evidence stays below;
summary prose is capped at 600 words.

After regenerating your selected profile, start from a Git checkout's canonical
root and use `/swarm --plan docs/plan.md [task and acceptance criteria]`.
The plan file is required. The orchestrator reviews it and asks targeted
questions before any builder starts. Answers are recorded without editing the
plan; implementation starts automatically once the plan is clear.
The plugin reads and authorizes the plan file once at enrollment, then uses its
saved text/hash throughout execution, recovery and resume. Source-file changes
do not refresh requirements. To adopt a revised plan, cancel an unfinished run
and explicitly start a new `/swarm --plan <path>` run.
Use `/swarm-status`, `/swarm-resume`, and `/swarm-cancel` to inspect or control
the run. In the terminal, click the status strip above the prompt or use
`/swarm-panel` to see live review progress, agent sessions, requests, and the
final report. See [Swarm Command](home/.config/opencode/plugins/swarm/README.md#swarm-command).

Use `/swarm-resume [clarification]` in the root session. An idle, stopped run
resumes directly. If sessions need to stop or their inboxes need verification,
the TUI asks before stopping workers and discarding undelivered messages.
Wait for pending sends and leave the sessions idle until recovery finishes.
Resume keeps the remaining review rounds or renews the full allowance at the
limit. Retrying only the final report needs no new rounds. Clarification text,
files, and skills go to plan review before work restarts. `/swarm-continue`
now points to `/swarm-resume`; `/swarm-interrupt` still pauses without resuming.

Status, resume, and handoffs reuse compact views of one durable ledger;
agents retrieve full requirements and evidence in bounded `swarm_context` pages.
The complete audit ledger and integrity manifests stay out of chat.
After implementation starts and before completion, new user input blocks
the run until resumed so changed requirements cannot retain old approvals.
On a blocked run, `/swarm-resume <clarification>` records the text as an updated
requirement and returns to the orchestrator for plan review before work restarts.
After `APPROVED`, ordinary messages leave the completed run unchanged; start a
new `/swarm --plan <path>` for follow-up work. Use `oc2-swarms verify <run-id>`
to check the current checkout against the approved candidate. A match, change,
or verification failure leaves the recorded approval intact.
The default agent remains Plan and ordinary Build behavior is unchanged.

Shared swarm options are set in `config/opencode/common.json`, in the
`plugins` entry for `./plugins/swarm`:

```json
{
  "package": "./plugins/swarm",
  "options": {
    "maxRounds": 8,
    "timeoutMinutes": 180,
    "operationTimeoutSeconds": 300,
    "candidateIgnore": ["**/.playwright-mcp/**", "**/test-results/**", "**/build/**"]
  }
}
```

All profiles use **3 hours per dispatched agent turn** (elapsed time, not
inactivity) and **300 seconds per controller operation**, including permission
approval waits. The local plugin path resolves beside the generated
`~/.config/opencode/opencode.jsonc`. Edit the shared source, then run
`oc2 --setup <saved-profile>`; use `/reload` if needed. Existing saved turn
deadlines do not change. After a deadline block, `/swarm-resume` creates a new
turn with the configured limit; it does not extend the old turn.
A profile can replace `config.plugins`, but arrays replace the entire shared
array, so include the swarm entry and its options to retain these settings.
The plugin's fallback limits without options remain 30 minutes and 60 seconds;
`maxRounds` is explicitly set to eight candidate rounds.

The example abbreviates the full `candidateIgnore` list in the shared file.
Defaults exclude **untracked** Playwright/test output and common Node/TypeScript,
Gradle/Java/Kotlin, Python, Go, and Rust build/cache artifacts from candidate checks.
Tracked files, reviewed paths, and the pinned plan remain protected.
Each run saves its list at enrollment; config edits apply only to new runs,
not an existing blocked run on resume. Use `[]` for no extra exclusions.
See [artifact patterns and safety rules](home/.config/opencode/plugins/swarm/README.md#ignore-generated-candidate-artifacts)
before adding paths; untracked source under an excluded path is not protected.

For operator recovery without an agent, use the terminal utility:

```sh
oc2-swarms list
oc2-swarms list --all
oc2-swarms web
oc2-swarms web --lan
oc2-swarms inspect <run-or-session-id>
oc2-swarms recheck <run-or-session-id>
oc2-swarms interrupt <run-or-session-id>
oc2-swarms resume <run-or-session-id>
oc2-swarms cancel <run-or-session-id>
oc2-swarms help interrupt
```

`oc2-swarms web` opens **Swarm Command** on <http://127.0.0.1:43117>.
To open it from another device on the same local network, run `oc2-swarms web --lan`
(add `--lan-ip <IPv4>` if the machine has several private LAN addresses, and optional
`--username <name>`). LAN mode binds only to the selected RFC1918 private IPv4
address and always requires a username and password via an in-app sign-in popup.
Credentials come from `--username` (or `OPENCODE_SWARMS_WEB_USER`) and an interactive
hidden terminal password prompt (or `OPENCODE_SWARMS_WEB_PASSWORD`). All telemetry,
live events, and operator controls stay blocked until sign-in sets both an `HttpOnly`,
`SameSite=Strict` session cookie and an origin-scoped session proof (`X-Swarm-Session`),
preventing other HTTP services on the same LAN IP (such as `/preview --lan` apps) from
reusing the cookie. Use **Sign out** in the header to lock the browser session and revoke
it on the server. LAN mode uses plain HTTP on the local network; use it only on a trusted LAN.
Leave the command running while you watch; Ctrl+C stops the monitor. Filter the
fleet by **Needs attention**, **In progress**, or **Finished**. Previously
approved and cancelled runs archived by later launches in the same loaded
checkout remain visible under **Finished** as read-only history (and in
`oc2-swarms list --all`). Select **Tracked runs** to show the full fleet. Open
a run to see its agent orbit.

Choose **New swarm** on the fleet overview and select an OpenCode project.
The dialog defaults to the current branch of its main checkout. On a clean,
available branch, select a plan, add optional instructions, and choose **Start
swarm**. The picker searches `plans/` and its subfolders for `.md` and
`.markdown` files, skips symlinks, and groups duplicate project records.
**Refresh** rescans the projects and files.

Run concurrent swarms in separate Git worktrees. Select an existing worktree
or choose **New worktree…** in the same dialog, enter a new branch name, check
the source branch and commit, and choose **Create worktree**. The new checkout
starts at the displayed commit. Uncommitted files (including plans) stay in
the source checkout. Select a plan in the new checkout to launch. Worktrees
remain under `~/.local/share/oc2-swarms/worktrees/` for review and merging.
Creation, merging and removal are never automatic.

Each checkout can have one swarm at a time. Active or blocked runs, pending
stops and uncommitted changes prevent a direct web launch there. Git-ignored
files and untracked generated swarm reports are excluded. If a finished run
has a saved stop failure, **Start swarm** first verifies idle sessions and empty
inboxes. A failed check leaves the run intact. The fleet shows unconfirmed
stops under **Needs attention**. To verify a finished run before committing
its changes, open the run and choose **Recheck stop…**.

Each launch checks which project OpenCode assigns to the selected checkout.
The dashboard verifies the new session's project ID and directory before it
starts plan review. If prompted, select **Review permission**. Closing
the dialog leaves the launch in progress; reopen **New swarm**, select the
project, and choose **Check launch** to return to a pending request. After
enrollment the dashboard opens the new run. When upgrading, restart the
`oc2-swarms web` command with your usual options and refresh the browser.
Use `/reload` in OpenCode if the plugin has not picked up the new launch format.

On an **Approved** run with a completed report, choose **Commit…** to commit
its changes. Check the branch and file list, edit the suggested
message, then select **Commit all changes**. This creates a local Git commit
of the current working files, including staged and unstaged edits, deletions,
new files, and changes that predate the swarm. Untracked files ignored by Git
or the run and generated swarm reports stay out. The dashboard
does not push. It checks the approved candidate again before committing and
shows the short commit ID on success. If the checkout or branch changes while
the dialog is open, reopen it to review the current state. This action requires
Git 2.36 or later and stops if a commit hook changes the staged contents.

Select the plan filename beneath the run title to read the original Markdown in a
dialog. For older plugins, the viewer labels the local checkout copy instead.
Select an agent to see its recent messages and tool calls below the orbit.
Tool entries summarize shell commands, read ranges, search patterns, and files changed by patches.
Open **Agent outputs** to switch between reviewer reports and the builder handoff,
read findings and requested changes, and see which stage is working now.
The activity feed refreshes every three seconds and shows the newest work first.
The inspector shows elapsed time, model, input/output tokens, and tool calls.
Usage and tool counts cover the latest eight assistant steps within the assignment.
Select a waiting agent to trace dependencies. Select a signal to highlight
its agent; use **Only this agent** to filter the log. **Changes requested**,
**Blocked**, and **HTML report ready** signals are highlighted; select a review
signal to open that round's findings popup, or select **HTML report ready** (or
the **Approved report** path beneath the progress bar) to view the verified HTML
completion report in a sandboxed viewer. Browse with **Older**, **Newer**, or
the arrow keys. **Return to latest** resumes following the newest 12 signals. A
run URL can be bookmarked while that run is available.
Select a pending permission to inspect its resources and choose **Allow once**,
**Allow always**, or **Deny**. **Allow always** saves the tool's proposed patterns
for the project; the dialog lists those patterns before you choose. Select a
question to send an answer to the owning session. Forms
that require an external interaction must be completed in OpenCode. Run controls
include **Interrupt**, **Cancel run**, and **Resume** with optional context.
**Send prompt** steers the root orchestrator even while a run is active.
Choose **Ask a side question** to keep the requirements unchanged, or
**Update requirements** to submit new instructions. After implementation starts,
new requirements invalidate the current candidate and block the run until resumed.
The orchestrator's work feed is selected after sending.
Each opens a confirmation dialog. An incomplete stop must be confirmed before
resume; cancellation ends that run and keeps its code and history.
It retains the last confirmed view during a disconnect and respects the
browser's reduced-motion setting. It uses the existing CLI service connection;
the browser needs no service credentials or additional packages.

`--help`, `help <command>` and `<command> --help` explain each subcommand,
examples, options and exit codes without connecting to OpenCode.
Listing/inspection do not start model turns. If an `APPROVED` or `CANCELLED` run blocks new
enrollment, `list --all` shows the `recheck` command even when `ACTIVE` is zero.
Leave the sessions idle and run `oc2-swarms recheck <run-id>`. It confirms
empty inboxes and clears the saved stop failures while keeping the outcome
and any report. It never interrupts sessions or discards input. After confirmation,
retry `/swarm --plan <path>`.

Interrupt blocks the run, cancels queued input, and stops its root and
descendants; resume continues a blocked run.
`list` includes a per-participant `MODELS` summary (`agent: provider/model#variant`).
`inspect` and `list --json` include each participant's live `agent` and
`model` (`providerID`, `id`, and optional `variant`) in `sessions`.
An explicit session selection takes precedence (`modelSource: "session"`).
When unset, the latest assistant message supplies the model actually used
(`modelSource: "latest-assistant"`), not a guessed profile default.
This fallback makes one newest-first, assistant-only message request per session.
If neither source supplies a model, it is `unknown` (`null` in JSON).
A failed session or message lookup is
`unavailable`, adds `modelError` in JSON, and returns exit code 2 without hiding
the saved swarm state.
Cancel preserves code/history but requires an explicit new swarm afterward.
`start` aliases resume; `kill` aliases cancel, never session deletion or shared
server termination. Incomplete stops keep a durable operator fence; retry
interrupt/cancel before resuming or starting another run.
`--json`, `--directory <checkout>` and `--timeout-seconds <n>` support scripts.
Exit codes: 0 confirmed, 1 failed/invalid, 2 incomplete or unavailable.
Run discovery covers the current service's loaded checkouts and active swarm
sessions, including archived finished runs in those loaded checkouts through the
web monitor, `list --all`, and `inspect`. Unloaded checkouts and other
independent servers are not searched.
If the plugin is unavailable, `interrupt <root-session-id>` can use native
session controls and reports exit 2 because ledger state is unconfirmed.
The utility uses the installed `opencode2` CLI for service discovery and
authentication; `OPENCODE_SWARMS_BIN` selects another compatible executable.
It needs a running service and never deletes the database or installs packages.
Its implementation and tests are in `scripts/opencode/`.

See [the Swarm plugin guide](home/.config/opencode/plugins/swarm/README.md)
for test-engineer responsibilities, recovery, permissions, and limitations.
The plugin enforces its approval state; it cannot veto a model's final prose
reply or block commits/merges outside the workflow.

#### Validate

These tests use temporary homes and require no downloads or provider requests:

```bash
node --test scripts/opencode-profile.test.mjs
node --test scripts/opencode/*.test.mjs
bash scripts/test-links.sh
node --test home/.config/opencode/plugins/go-usage/test/usage-core.test.js
node --test home/.config/opencode/plugins/openai-usage/test/*.test.js
node --test home/.config/opencode/plugins/swarm/test/*.test.js
```

### Import files and directories into home/

Use the import script to copy an external file or directory into `home/`
and automatically add the resulting path to `scripts/links.txt`.

```bash
# Import a directory (keeps the basename by default)
./scripts/import-home.sh ~/.gemini/skills .gemini

# Import a single file
./scripts/import-home.sh ~/.gemini/settings.json .gemini
```

Notes:
- The destination is under `home/` and defaults to appending the source
  basename when the target path does not already end with it.
- The script refuses to overwrite existing destinations.
- Do not import generated OpenCode profile files; edit profile source files instead.

### Check link status

```bash
./scripts/check-links.sh
```

This prints OK/missing/wrong-target statuses and exits non-zero if anything is off.
