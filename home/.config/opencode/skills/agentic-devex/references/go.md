# Go Playbook

Read this reference when auditing Go repositories.

## Token Efficiency (Noise Reduction)

- **Avoid `-v` by default**:
  - Standard `go test ./...` is naturally token-efficient: it prints one concise line per package on pass and automatically prints full test logs only when a test fails.
  - Flag `Makefile` or CI-copied commands that hardcode `go test -v ./...` as the local dev command; passing `-v` dumps every subtest and `t.Log` line even when everything passes.
- **Fail fast**:
  - Pass `-failfast` in inner-loop commands so the first broken assertion stops execution instead of emitting cascading failure output.
- **Concise linter output**:
  - Use compact, color-free diagnostics (`golangci-lint run --color=never` or line-number output) and scope to changed code (`--new-from-rev=HEAD`) during rapid iteration.

## Build and Test Speed

- **Preserve Go's build and test cache**:
  - Flag global `-count=1` in default local test scripts: `-count=1` disables Go's package test cache and forces every unchanged package to rerun. Reserve `-count=1` for flake hunting.
- **Targeted execution and compile-only checks**:
  - Run single packages and tests: `go test ./internal/pkg -run '^TestSpecific$'`.
  - For compile-only verification of package and test code without executing repository code (`init()` or `TestMain`), use `go test -c -o "$approved_tmpdir/pkg.test" ./internal/pkg` (removing the temp binary afterward, subject to dependency/cache preflight). Do **not** treat `go test -run='^$'` as compile-only — it still executes package initializers and `TestMain`.
  - Use `go vet ./internal/pkg` separately for fast static analysis (it does not verify linking of the test binary).
- **Test-tier separation**:
  - Separate slow DB/network/integration tests with either:
    - `if testing.Short() { t.Skip("...") }` — note these tests still run under plain `go test ./...`, so document `go test -short ./...` as the fast inner-loop command; or
    - build tags (`//go:build integration`) — excludes slow suites from plain `go test ./...` by default while keeping `go test -tags=integration ./...` for full verification.
- **Race detector scoping**:
  - `-race` increases compile time, binary size, and runtime memory. Keep `-race` in full verification / CI or targeted concurrency packages rather than every quick inner-loop edit.
- **Parallelism**:
  - Mark independent unit tests with `t.Parallel()` and avoid unnecessary sleeps in favor of channels, fake clocks, or bounded polling helpers.

## Common Agentic Traps

- Exposing only `make test` backed by `go test -v -race -count=1 ./...`, turning a sub-second, 5-line check into a multi-second, multi-thousand-line output dump.
- Running full-tree `golangci-lint run ./...` on every small change instead of scoping to edited packages or `--new-from-rev=HEAD`.
