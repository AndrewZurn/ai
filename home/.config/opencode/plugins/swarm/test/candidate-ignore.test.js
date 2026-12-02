import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { candidateIgnoreMatcher, validateCandidateIgnore } from "../lib/candidate-ignore.js";

test("candidate globs are anchored, include dot paths, and support root and nested output", () => {
  const matches = candidateIgnoreMatcher([
    "**/build/**", ".playwright-mcp/", "reports/*.html", "**/*.pyc", "result?.txt",
    "literal(+).txt",
  ]);
  for (const file of [
    "build/output.js", "app/build/classes/Test.class", ".playwright-mcp/screen.png",
    "reports/index.html", "module/__pycache__/code.pyc", "cache.pyc", "result1.txt",
    "literal(+).txt",
  ]) assert(matches(file), file);
  for (const file of [
    "builder/code.js", "src/building/file", "app/.playwright-mcp/screen.png",
    "reports/nested/index.html", "app/reports/index.html", "result12.txt", "literal.txt",
  ]) assert(!matches(file), file);
  assert(!candidateIgnoreMatcher()("build/output.js"));
});

test("candidate ignore validation rejects malformed, unsafe, and unsupported patterns", () => {
  for (const value of [
    null, "build/", {}, [null], [42], [""], [" build/"], ["/build/**"],
    ["../build/**"], ["a/../build"], ["./build"], ["a//build"], ["a\\build"],
    ["C:/build"], ["!build"], ["{build,dist}/**"], ["file[12]"], ["abc**"],
    ["**"], ["**/*"], ["*"], ["a\nb"], ["a".repeat(513)], Array(257).fill("build/"),
  ]) assert.throws(() => validateCandidateIgnore(value), /Invalid swarm candidateIgnore/,
    JSON.stringify(value));
  const original = ["build/", "**/*.pyc"];
  const saved = validateCandidateIgnore(original);
  original.push("dist/");
  assert.deepEqual(saved, ["build/", "**/*.pyc"]);
});

test("shared defaults cover build/test caches without excluding source or project inputs", async () => {
  const common = JSON.parse(await fs.readFile(
    new URL("../../../../../../config/opencode/common.json", import.meta.url), "utf8"));
  const matches = candidateIgnoreMatcher(common.plugins[0].options.candidateIgnore);
  for (const file of [
    ".playwright-mcp/screen.png", ".playwright-cli/page.yml", "playwright-report/index.html",
    "app/blob-report/results.zip", "test-results/.last-run.json",
    "web/node_modules/pkg/index.js", "web/.pnpm-store/cache", ".npm/_logs/log",
    "web/.next/server.js", "tsconfig.tsbuildinfo", "web/dist/index.js", "coverage/lcov.info",
    ".gradle/8/cache.bin", ".kotlin/session", "app/build/classes/Test.class",
    "out/production/Test.class", "src/main/App.class", "target/surefire-reports/test.xml",
    "src/__pycache__/code.pyc", ".pytest_cache/v/cache", ".mypy_cache/file",
    ".ruff_cache/file", ".tox/py/bin/python", ".nox/session/bin/python",
    ".venv/bin/python", "venv/bin/python", "pkg.egg-info/PKG-INFO",
    ".coverage", ".coverage.worker1", "htmlcov/index.html", "coverage.out",
    "server.test", ".gocache/hash", ".gomodcache/example/module.go",
    "target/debug/app", "crates/server/target/doc/server/index.html",
    "default_123.profraw", "coverage/merged.profdata", "crates/server/merged.profdata",
  ]) assert(matches(file), file);
  for (const file of [
    "src/main.ts", "src/main/kotlin/App.kt", "src/test/java/AppTest.java", "tests/test_app.py",
    "tests/example.spec.ts", "tests/__snapshots__/screen.png", "pkg/server/main.go",
    "go.mod", "go.sum", "build.gradle.kts", "settings.gradle", "gradle.properties",
    "gradle/wrapper/gradle-wrapper.jar", "package.json", "pnpm-lock.yaml", "package-lock.json",
    "pyproject.toml", "uv.lock", "playwright.config.ts", "tsconfig.json",
    "src/main.rs", "crates/server/src/lib.rs", "tests/integration.rs",
    "Cargo.toml", "Cargo.lock", "crates/server/Cargo.toml", "build.rs",
    ".cargo/config.toml", ".cargo/credentials.toml", "rust-toolchain.toml",
  ]) assert(!matches(file), file);
});
