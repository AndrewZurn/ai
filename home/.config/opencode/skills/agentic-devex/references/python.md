# Python Playbook

Read this reference when auditing Python repositories.

## Token Efficiency (Noise Reduction)

- **pytest output**:
  - Prefer `pytest -q --tb=short --no-header` (or `--tb=line` when triaging many failures at once) and `-x` / `--maxfail=1` for fail-fast loops.
  - Keep default stdout capture enabled (avoid `-s` or `-vv` in default scripts) so passing tests do not emit logs.
  - Scope noisy third-party deprecation warnings via `filterwarnings` in `pyproject.toml` rather than globally hiding all warnings in CI.
- **Coverage table noise**:
  - Check `pyproject.toml` / `pytest.ini` `addopts` for unconditional `--cov` flags: running coverage on every single-file test slows execution and prints large coverage tables to stdout. Move coverage to CI or a dedicated `test-cov` target (or document `--no-cov` for inner loops).
- **Framework and runner noise**:
  - Disable verbose ORM SQL logging (`echo=False` in test settings) and cap `--log-cli-level=WARNING`.
  - Pass `-q` to wrapper runners (`uv run -q`) in developer scripts where banner chatter appears. Note for read-only audits: bare `uv run` can auto-sync or download packages, so require `--offline --no-sync` (and check cache/bytecode writes such as `PYTHONDONTWRITEBYTECODE=1` and pytest `-o cache_dir="$approved_tmpdir/pytest-cache"`) before running it during baseline measurement.

## Build and Test Speed

- **Targeted and stateful test loops**:
  - Document exact single-file and single-test invocation: `pytest path/to/test_mod.py::test_case`, `-k "expr"`, and marker filtering (`-m "not slow and not integration"`).
  - Highlight `--lf` (runs **only** previously failing tests when failures are cached) versus `--ff` (runs previously failing tests first, then continues with the remaining suite) for fast fix-verify cycles.
- **Collection speed**:
  - Configure `testpaths` and `norecursedirs` in `pyproject.toml` so pytest does not scan `.venv`, `node_modules`, `dist`, `build`, or large data directories on startup.
- **Parallelism and fixture scoping**:
  - Consider `pytest-xdist` (`pytest -n auto --dist loadscope`) when unit suites are CPU-bound and properly isolated.
  - Audit heavy DB, HTTP client, or app fixtures scoped to `function`: promote them to `module` or `session` scope paired with per-test transaction rollback where safe.
- **Fast linting, formatting, and typechecking**:
  - Recommend `ruff check` (or `ruff check --fix` for autofix) and `ruff format` (writes files directly; use `ruff format --check` for read-only formatting verification) when legacy `flake8` + `isort` + `black` chains add multi-second latency. During read-only audits, pass `--no-cache` (or `--cache-dir "$approved_tmpdir/ruff-cache"`) to `ruff check` and `ruff format --check` so Ruff does not create `.ruff_cache` in the checkout.
  - For typechecking, preserve `.mypy_cache` and consider `dmypy` (mypy daemon), `pyright`, or `ty` when cold typechecks dominate iteration time.
  - Where environment resolution is slow, `uv` can be proposed as a medium/structural upgrade without forcing immediate team migration.

## Common Agentic Traps

- Running bare `pytest` across the entire repository when changing one module, especially when slow integration tests lack markers.
- Tests mutating global env vars, current working directory, or shared SQLite files, which prevents safe parallel runs and causes flaky reruns.
