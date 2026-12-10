---
name: agentic-devex
description: Audit a repository and propose concrete options to reduce noisy build/test token usage, speed up build and test iteration loops, and remove agentic workflow friction. Use when asked to optimize a codebase for faster, lower-token agentic development. Do not use for routine feature work or general code reviews.
---

# Agentic DevEx Audit

Review a codebase to identify what wastes tokens, slows down build and test feedback loops, or adds friction to iterative agentic development. Present prioritized, concrete options so the operator can choose which improvements to apply.

## Default Mode and Guardrails

- **Default to read-only auditing**: inspect the repository, measure baselines when permitted, and propose options with trade-offs. Do not edit files, install packages, or alter build configs unless the user explicitly selects options and requests implementation.
- **Evidence over generic advice**: ground every recommendation in observed configs, scripts, source layout, or measured command runs. Label metrics explicitly as `Measured` or `Inferred`.
- **Respect execution policies and checkout cleanliness**: follow repository and harness command rules. Never download packages, trigger environment syncs, run unapproved package runners, call external or production services, run interactive prompts, or mutate the repository checkout (tracked, untracked, or ignored files) during an audit.
- **Preserve CI and human ergonomics**: never recommend deleting meaningful tests, weakening type/security checks, or hiding real errors. Favor opt-in quiet/agent targets, caching, test-tier separation, and concise stdout paired with saved full logs on failure.
- **Skip non-issues**: if builds and tests already finish in a few seconds with concise output, state that clearly instead of manufacturing churn.

## Workflow

### 1. Fast Reconnaissance

Inspect economically without reading the whole repository:

1. Read repository instructions (`AGENTS.md`, `CLAUDE.md`, build/test sections of `README.md`), task runners (`Makefile`, `Justfile`, `package.json`, `Taskfile`, `scripts/`), build and test configs, ignore files (`.gitignore`, `.ignore`, `.rgignore`), and CI workflows.
2. Sample directory layout, largest files, generated/vendored/snapshot paths, and representative unit versus integration test files.
3. Load **only** the reference playbook(s) that match the detected repository stack:
   - JavaScript, TypeScript, Node, Playwright: [references/js-ts.md](references/js-ts.md)
   - Java, Kotlin, Gradle, Maven, Spring Boot: [references/jvm.md](references/jvm.md)
   - Python, pytest, ruff, mypy/pyright, uv: [references/python.md](references/python.md)
   - Go: [references/go.md](references/go.md)
   - Rust / Cargo: [references/rust.md](references/rust.md)
   - Quiet wrappers, `.rgignore`, headless defaults, or `AGENTS.md` command templates: [references/wrappers-and-context.md](references/wrappers-and-context.md)

### 2. Baseline Measurement (When Permitted and Safe)

When local dependencies are already present and running non-mutating local commands is permitted, measure representative inner-loop commands (fast build or compile check, typecheck, lint, unit suite, and single-test run if supported).

- **Preflight for downloads and side effects**: before running any command, check whether it can download packages, auto-sync environments (for example, bare `uv run` or Gradle/Cargo network resolution), or write into the checkout (including ignored/untracked files such as `.pytest_cache`, `__pycache__`, `build/`, `target/`, coverage files, or test reports). Only run commands whose side effects can be ruled out or redirected cleanly to an approved temporary directory outside the checkout; otherwise skip execution and use static inspection.
- **Do not flood the audit context**: redirect combined stdout and stderr to a temporary log file in an approved OS temporary directory outside the repository checkout.
- Record for each command:
  - exit status (do not compare wall-clock speed of a failed or zero-test run against a passing inner loop),
  - wall-clock time (note cold versus warm runs when daemons or build caches apply),
  - line count (`wc -l`), byte count (`wc -c`), and approximate token cost (`~bytes / 4`),
  - primary noise sources from brief head/tail/pattern samples (ANSI escapes, spinners, passing-test lists, framework banners, bundler tables, warning floods).
- Clean up temporary audit logs afterward unless needed for follow-up inspection.
- Never run `clean`, destructive resets, package installs, or commands that hang on watch modes or dev servers. If execution is unavailable, unsafe, or disallowed, rely on static inspection and mark all figures `Inferred (not measured)`.

### 3. Audit Across Three Pillars

#### Pillar 1 — Token Efficiency (Build, Test, and Context Signal-to-Noise)

- **CLI, build, and test noise**: progress bars, carriage-return spinners, ANSI color codes, verbose passing-test logs, dependency banners, bundler asset tables, framework startup logs, repeated deprecation warnings, and oversized stack traces burying the root assertion.
- **Quiet-on-success / failure-first execution**: quiet/dot/failure-only reporters, fail-fast flags (`--bail`, `-x`, `-failfast`), and thin wrappers that emit concise failure excerpts plus a full-log path.
- **Search and context hygiene**: tracked generated code, lockfiles, snapshots, coverage artifacts, or vendored directories leaking into grep/glob searches (missing `.rgignore` / `.ignore`); giant monolithic files forcing large reads; long root `AGENTS.md` files that should split deep docs into linked files.

#### Pillar 2 — Build and Test Speed (Tight Inner Feedback Loops)

- **Targeted execution**: missing or undocumented single-test-file, single-test-case, single-module/package, compile-only, and changed/affected-only commands.
- **Incremental builds and caching**: compiler incremental modes, build and configuration caches, daemons, avoiding `clean` or full packaging/bundling during edit-test cycles, and low-risk faster linters, transforms, or runners.
- **Test pyramid and runtime bottlenecks**: fast unit tests coupled to slow integration/DB/container/browser tests, repeated app/context/container startups, fixed `sleep()` waits instead of virtual time or polling, and missing safe parallel execution.

#### Pillar 3 — Agentic Loop Ergonomics and Velocity

- **Zero-guesswork command discovery**: concise `AGENTS.md` or task-runner commands for compile/typecheck, single test, lint/autofix, fast check, and full CI parity so agents do not spend turns discovering commands.
- **Shift-left fast verification gate**: one fast, fail-fast inner-loop check (format/lint -> typecheck -> fast unit/affected tests) with clear exit codes before full suites.
- **Non-interactive and headless safety**: watch-by-default traps, TTY prompts, pagers (`PAGER=cat`), hanging dev servers lacking readiness checks or ephemeral ports, and tests requiring live network or undocumented environment variables.
- **Autofixers, determinism, and debugging speed**: one-command format/lint autofix (`--fix`), deterministic seeds/clocks, one-command codegen with drift checks, isolated browser/test artifact directories outside the repo, and clean module boundaries that keep edits localized.

## Output Format

Present the audit in four sections:

### 1. Baseline Summary

- Detected stack, build/test tooling, and what is already working well.
- Baseline table:

| Command | Source | Exit | Wall Time | Output Lines | Bytes | Est. Tokens | Primary Bottleneck |
| ------- | ------ | ---- | --------- | ------------ | ----- | ----------- | ------------------ |

Use `Measured` or `Inferred` in `Source`. Exclude failed or zero-test runs from successful-loop speed comparisons and call out those failures explicitly.

### 2. Prioritized Options Matrix

| Option | Pillar | Recommendation | Effort | Token Savings | Speedup | Risk | Confidence | Rationale |
| ------ | ------ | -------------- | ------ | ------------- | ------- | ---- | ---------- | --------- |

Score meanings:

- `Pillar`: `Tokens`, `Speed`, or `Workflow`
- `Recommendation`, `Effort`, `Risk`, `Confidence`: `High`, `Medium`, or `Low`
- `Token Savings`, `Speedup`: `High`, `Medium`, `Low`, or `None`

### 3. Concrete Options

Group options into **Quick Wins**, **Medium Investments**, and **Larger Structural Changes**. For each option, specify:

- **Files/config affected**
- **Concrete change or command snippet**
- **Expected impact**
- **Trade-offs and guardrails** (how human debugging and CI guarantees remain intact)
- **Verification** (how to measure before/after time and output volume)

### 4. Recommended Starting Bundle

Highlight the 2–4 highest-leverage quick wins to apply first, then ask the user which options to implement or turn into a detailed plan.
