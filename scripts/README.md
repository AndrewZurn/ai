# Repository scripts

Run the commands below from the repository root. For OpenCode configuration
and profile settings, see [OpenCode 2](../README.md#opencode-2).

## Manage links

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

## Import files and directories into home/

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

## Check link status

```bash
./scripts/check-links.sh
```

This prints OK/missing/wrong-target statuses and exits non-zero if anything is off.

## Find large files to review on macOS

Run `node scripts/find-cleanup-candidates.mjs` with Node.js 22+ for a read-only
report, largest files first. It checks Documents, Downloads, Trash, user caches,
user logs, Xcode DerivedData, and build artifacts under `~/dev`. By default,
files must be at least 10 MiB under `~/dev` or 100 MiB elsewhere, and their access and modification timestamps
must both be at least 90 days old.
Timestamps cannot prove a file is unused; review each path before removal.

To recursively list **every regular file of at least 250 MiB** in a directory:

```bash
node scripts/find-cleanup-candidates.mjs --all-files --min-mib 250 "$HOME/dev"
```

Replace `"$HOME/dev"` with any directory, or supply several. `--all-files`
includes hidden paths and dependencies, skips symbolic links, and applies no
age filter unless you supply `--days`. Results are sorted largest first.

To check only build candidates in `~/dev`, run `node scripts/find-cleanup-candidates.mjs --days 0 "$HOME/dev"`.
The scanner includes files of any type in known generated subdirectories such as
Gradle `build/tmp`, sbt `target/streams`, Xcode `build/XCBuildData`, and Next.js
`.next/cache`. In general output directories such as `build`, `dist`, or
`target`, it still requires an artifact suffix such as `.jar`, `.o`, or `.js.map`.
Dependency trees such as `node_modules` and Git metadata are skipped.
Use `--min-mib N` to override the size cutoff for all scanned locations.

To save the candidates as an interactive Bash script, use `--delete-script`
with the same filters:

```bash
node scripts/find-cleanup-candidates.mjs --delete-script > review-cleanup.sh
bash review-cleanup.sh
```

Generating the script does not delete anything. When you run it, it shows
one path at a time. Press **Enter** to permanently delete that file,
type **n** then Enter to skip it, or **q** then Enter to stop.
The old `--delete-commands` flag also outputs the interactive script.

Missing default directories are normal. If access is denied, the script
reports the skipped path on stderr and returns a nonzero status.

## Set up a machine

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

## Swarm operator utility

For operator recovery without an agent, use the terminal utility:

```sh
oc2-swarms list
oc2-swarms list --all
oc2-swarms web
oc2-swarms inspect <run-or-session-id>
oc2-swarms interrupt <run-or-session-id>
oc2-swarms resume <run-or-session-id>
oc2-swarms cancel <run-or-session-id>
oc2-swarms help interrupt
```

`oc2-swarms web` opens **Swarm Command** on <http://127.0.0.1:43117>.
Leave the command running while you watch; Ctrl+C stops the monitor. Filter the
fleet by **Needs attention**, **In progress**, or **Finished**. Select **Tracked
runs** to show the full fleet. Open a run to see its agent orbit.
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
its agent; use **Only this agent** to filter the log. Browse with **Older**,
**Newer**, or the arrow keys. **Return to latest** resumes following the
newest 12 signals. A run URL can be bookmarked while that run is available.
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
Listing/inspection do not start model turns. Interrupt blocks the run, cancels
queued input, and stops its root and descendants; resume continues a blocked run.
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
Discovery covers the current service's loaded checkouts and active swarm
sessions, not archived/unloaded history or other independent servers.
If the plugin is unavailable, `interrupt <root-session-id>` can use native
session controls and reports exit 2 because ledger state is unconfirmed.
The utility uses the installed `opencode2` CLI for service discovery and
authentication; `OPENCODE_SWARMS_BIN` selects another compatible executable.
It needs a running service and never deletes the database or installs packages.
Its implementation and tests are in `scripts/opencode/`.

## Validate

These tests use temporary homes and require no downloads or provider requests:

```bash
node --test scripts/opencode-profile.test.mjs
node --test scripts/opencode/*.test.mjs
bash scripts/test-links.sh
node --test scripts/find-cleanup-candidates.test.mjs
node --test home/.config/opencode/plugins/go-usage/test/usage-core.test.js
node --test home/.config/opencode/plugins/openai-usage/test/*.test.js
node --test home/.config/opencode/plugins/swarm/test/*.test.js
```
