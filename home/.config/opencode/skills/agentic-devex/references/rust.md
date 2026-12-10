# Rust Playbook

Read this reference when auditing Rust / Cargo repositories.

## Token Efficiency (Noise Reduction)

- **Quiet compilation and test execution**:
  - Use `cargo check -q` and `cargo test -q -- --quiet` to suppress dependency compile progress bars and verbose passing-test lists.
  - Pass `--message-format=short` to `cargo check` and `cargo clippy` when triaging multiple errors: single-line `file:line:col: error` diagnostics use a fraction of the tokens of full multi-line span art (fall back to default format only when a borrow-checker explanation needs full spans).
- **Clean test failure output**:
  - Recommend `cargo-nextest` (optional tool) for compact progress and clean, non-interleaved per-test failure output.
- **Log and backtrace defaults**:
  - Flag test configs that set `RUST_LOG=debug` or `RUST_BACKTRACE=full` unconditionally; huge traces drown out assertions. Keep `RUST_BACKTRACE=1` (or unset) and enable verbose tracing per test only when debugging.

## Build and Test Speed

- **Typecheck before linking**:
  - Use `cargo check --tests` (scoped with `-p <crate>`) for fast compile feedback on both library and test code without paying full codegen and linker cost.
- **Targeted execution**:
  - Scope commands to the edited crate and test: `cargo test -q -p <crate> <test_name> -- --exact` instead of `--workspace --all-targets --all-features`.
  - Scope `cargo clippy -q -p <crate> --tests` during inner loops; reserve workspace-wide clippy and `cargo doc` for full verification.
- **Dev-profile and linker optimization** (`.cargo/config.toml` and `Cargo.toml`):
  - Recommend fast linkers (`lld` or `mold` on Linux; native `ld_prime` on modern macOS).
  - Reduce debuginfo generation in dev builds (`[profile.dev] debug = "line-tables-only"` and `[profile.dev.package."*"] debug = 0`) to cut link time and artifact size while preserving readable stack traces.
  - For tests that call slow compute/crypto/image dependencies, consider `[profile.dev.package.<heavy-dep>] opt-level = 2` so tests run fast without slowing debug builds of local code.
  - Recommend `sccache` for shared compilation caching across branches or worktrees.
- **Workspace modularity** (structural option):
  - Splitting a large monolithic crate into focused workspace crates keeps rebuilds localized to small leaf crates; isolate heavy proc-macro or codegen crates so they compile once.

## Common Agentic Traps

- Running `cargo test --workspace --all-features` on every edit, triggering unrelated crate rebuilds and feature-matrix recompilation (which also invalidates Cargo's fingerprint cache when alternating feature sets).
- Leaving heavy integration tests in `tests/` as many separate top-level `.rs` files: Cargo links a separate test binary for every file under `tests/`. Grouping integration tests into one or a few harness binaries cuts link time substantially.
