# JavaScript, TypeScript, Node, and Playwright Playbook

Read this reference when auditing JS/TS/Node or Playwright repositories.

## Token Efficiency (Noise Reduction)

- **Package managers and ANSI output**:
  - Use silent script invocation (`npm run -s`, `pnpm -s`, `yarn --silent`) and `NO_COLOR=1` in agent/quiet targets to drop runner banners and color escape sequences.
  - Do not rely on `CI=true` alone as a watch-mode override: an explicit `jest --watch` script can still watch under `CI=true`, while Vitest already defaults to single-run mode in non-TTY shells unless `--watch` is forced. `CI=true` can also widen logs or disable local caches; verify each tool's actual behavior.
- **Test runners**:
  - **Vitest**: prefer `vitest run --reporter=dot --bail=1` (or `--silent=passed-only` if supported by the installed Vitest version).
  - **Jest**: prefer `jest --watchAll=false --silent --bail=1`; disable `--coverage` in the fast inner-loop script (keep coverage in `test:ci`) so coverage tables do not flood stdout on single-file runs.
  - **Node built-in runner**: put runner options before file paths — `node --test --test-reporter=dot --test-name-pattern="..." path/to/file.test.mjs`.
  - **Playwright Test**: use `--reporter=dot` or `--reporter=line`, `--max-failures=1`, `--grep`, headless mode by default, and a unique per-run output directory outside the checkout (`playwright test --output "$(mktemp -d "${approved_tmpdir%/}/pw-results.XXXXXX")"`) because Playwright cleans its `--output` directory on each run.
- **Bundlers and linters**:
  - **Webpack**: set `stats: "errors-warnings"` or `--stats errors-only` to eliminate large asset tables.
  - **Vite**: pass `--logLevel warn --clearScreen false`.
  - **Next.js**: set `NEXT_TELEMETRY_DISABLED=1`; avoid full `next build` in inner loops when `tsc --noEmit` plus targeted tests verify the edit.
  - **ESLint**: pass `--quiet` to suppress warning floods while reporting errors, and pair with `--fix` for fast mechanical cleanup.

## Build and Test Speed

- **Targeted execution**:
  - Expose and document single-file, test-name (`-t`), and changed-only runs (`vitest run --changed`, `jest --onlyChanged` / `--findRelatedTests <files>`, `pnpm --filter <pkg>`).
- **TypeScript compilation**:
  - Enable `"incremental": true` with an explicit `tsBuildInfoFile` (gitignored).
  - In multi-package workspaces, use project references (`"composite": true` + `tsc -b`) instead of typechecking the full workspace on every change.
  - Evaluate `"skipLibCheck": true` carefully: it skips checking **all** `.d.ts` files, including project-owned declaration files. Never enable it in a shared CI `tsconfig` without preserving a full declaration typecheck in CI (for example, keep a separate fast inner-loop `tsconfig` while CI runs full checks).
  - Run `tsc --noEmit` in the inner loop rather than full production minification/bundling.
- **Transforms, linters, and monorepo caching**:
  - Flag slow `ts-jest` or Babel test transforms; propose `@swc/jest` or Vitest as a medium/structural upgrade.
  - Enable `eslint --cache` (with a gitignored cache path). Consider Biome or Oxlint as a structural option when ESLint + Prettier takes tens of seconds.
  - In monorepos using Turborepo or Nx, leverage local task caching and `--affected` / `--filter=...[origin/main]` targets.
- **Import graph bloat**:
  - Flag broad barrel files (`index.ts` re-exporting entire subtrees) when unit tests pull in heavy modules and slow startup.

## Common Agentic Traps

- **Watch mode by default**: scripts like `"test": "vitest"` or `"test": "jest --watch"` can hang interactive or mismatched shells. Always provide and verify an explicit one-shot command (`vitest run`, `jest --watchAll=false`) rather than inferring termination from `CI=true`.
- **Heavy `pretest` hooks**: `pretest` scripts that trigger full builds or codegen before every single-file test run kill inner-loop speed. Split codegen/build into explicit targets.
- **Tracked lockfiles and snapshots in search**: exclude `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `*.snap`, and `dist/` in `.rgignore` (see `references/wrappers-and-context.md`).
