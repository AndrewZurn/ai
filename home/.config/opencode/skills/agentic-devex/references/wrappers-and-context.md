# Wrappers, Search Hygiene, and Agent Context Patterns

Read this reference when proposing opt-in quiet wrappers, search-ignore rules, headless shell defaults, or `AGENTS.md` command templates.

## 1. Quiet-on-Success / Fail-Loudly Wrapper Pattern

When a tool cannot be made quiet through native flags alone, propose a thin opt-in wrapper script or task-runner target (leaving existing human and CI commands intact).

Required invariants:

- Validate arguments before creating any temporary file (require both a label and a command so an empty command can never silently report `PASS`).
- Preserve the exact exit code of the wrapped command (never mask failures with `|| true`, broken pipes, or post-run reporting/cleanup errors under `set -e` — including closed stdout/stderr).
- Disable ANSI color/progress noise (`NO_COLOR=1`) and write full output to a portable `mktemp` path (trailing `XXXXXX` for macOS/BSD and GNU compatibility) inside an explicitly approved temporary directory, verified after path resolution to lie outside the repository checkout.
- On success (`exit 0`): print a single status line with elapsed time and remove the temp log.
- On failure (`exit != 0`): print status, exit code, elapsed time, the saved full-log path, and a failure excerpt capped by **both** line count and byte count (to prevent multi-megabyte minified or carriage-return lines from flooding context), emitting a truncation notice whenever emitted bytes are fewer than total log bytes.

Minimal Bash shape to adapt:

```bash
#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -lt 2 ]]; then
  printf "Usage: %s <label> <command> [args...]\n" "${0##*/}" >&2
  exit 2
fi

label="$1"
shift

# Require an explicitly approved temporary directory outside the checkout.
tmp_root="${AGENT_CHECK_TMPDIR:-}"
if [[ -z "$tmp_root" || ! -d "$tmp_root" ]]; then
  printf "Set AGENT_CHECK_TMPDIR to an approved temporary directory outside the checkout\n" >&2
  exit 2
fi

tmp_real=$(cd "$tmp_root" && pwd -P)
checkout_dir=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
checkout_real=$(cd "$checkout_dir" && pwd -P)
if [[ "$tmp_real" == "$checkout_real" || "$tmp_real" == "$checkout_real"/* ]]; then
  printf "Refusing temporary directory inside checkout: %s\n" "$tmp_real" >&2
  exit 2
fi

max_lines=80
max_bytes=8192
log_file=$(mktemp "${tmp_real%/}/agent-check.XXXXXX")
start_ts=$(date +%s)

set +e
NO_COLOR=1 PAGER=cat "$@" >"$log_file" 2>&1
status=$?
set -e

elapsed=$(( $(date +%s) - start_ts ))

(
  if [[ "$status" -eq 0 ]]; then
    rm -f "$log_file" || true
    printf "PASS %s (%ss)\n" "$label" "$elapsed"
  else
    {
      printf "FAIL %s (exit %s, %ss) — full log: %s\n" "$label" "$status" "$elapsed" "$log_file"
      total_bytes=$(wc -c <"$log_file" | tr -d '[:space:]')
      emitted_bytes=$(tail -n "$max_lines" "$log_file" | tail -c "$max_bytes" | wc -c | tr -d '[:space:]')
      if [[ "$emitted_bytes" -lt "$total_bytes" ]]; then
        printf "[truncated: showing last %s of %s bytes (capped at %s lines / %s bytes)]\n" \
          "$emitted_bytes" "$total_bytes" "$max_lines" "$max_bytes"
      fi
      tail -n "$max_lines" "$log_file" | tail -c "$max_bytes"
      printf "\n"
    } >&2 || printf "FAIL %s (exit %s, %ss) — unable to format excerpt; inspect %s\n" \
      "$label" "$status" "$elapsed" "$log_file" >&2
  fi
) || true

exit "$status"
```

## 2. Search and Context Ignore Hygiene (`.rgignore` / `.ignore`)

`.gitignore` hides untracked artifacts, but many noisy, high-token files are **tracked in Git** (lockfiles, snapshots, generated SDKs/clients, minified bundles, vendored assets, large JSON/SQL fixtures).

- Propose a repository `.rgignore` (or `.ignore`) to keep tracked low-signal files out of routine grep/glob searches without untracking them in Git:

```gitignore
# Lockfiles
package-lock.json
pnpm-lock.yaml
yarn.lock
Cargo.lock
uv.lock
poetry.lock

# Generated and snapshot artifacts
**/*.min.js
**/*.min.css
**/*.map
**/__snapshots__/**
**/generated/**
```

- Document any excluded generated paths in one line inside `AGENTS.md` so agents still know where generated code lives when intentionally inspecting it.

## 3. Concise `AGENTS.md` Inner-Loop Command Block

Keep root `AGENTS.md` short so every turn stays token-light; link out to deeper subsystem docs instead of pasting full runbooks at the root. Include a compact, exact command table covering five slots:

```markdown
## Fast Iteration Commands

- Compile / typecheck: `<fast compile or typecheck command>`
- Single test: `<exact single-file or single-test command>`
- Lint + autofix: `<fast lint/format autofix command>`
- Fast check (inner loop): `<fail-fast unit + typecheck + lint command>`
- Full verification (CI parity): `<complete build + all suites command>`
```

Mark any environment prerequisite (JDK version, Node version, local container/service) directly beside the command that needs it.

## 4. Non-Interactive and Headless Shell Defaults

Check for and eliminate common shell hangs in agentic loops:

- Set `PAGER=cat`, `GIT_PAGER=cat`, and `NO_COLOR=1` in automation/check targets so diffs, logs, and CLI help never open `less`.
- Replace interactive confirmation prompts with explicit non-interactive flags (`--yes`, `--batch-mode`, `--non-interactive`) in scripted dev targets.
- For local dev servers used during integration or browser verification: bind ephemeral ports (`0`) or dedicated test ports, expose a bounded readiness check (timeout + retry cap), write logs to temp files, and provide a clean stop command so background servers do not hang or leak across runs.
