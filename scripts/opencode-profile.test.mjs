import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc2-profile-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const configDir = path.join(home, ".config/opencode");
  for (const dir of ["scripts", "home/.local/bin", "config/opencode/profiles",
    "home/.config/opencode/plugins/swarm/lib"]) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
  }
  for (const file of [
    "scripts/opencode-profile.mjs",
    "home/.local/bin/oc2",
    "config/opencode/common.json",
    "config/opencode/profiles/personal.json",
    "config/opencode/profiles/work.json",
    "config/opencode/profiles/work-copilot-only.json",
    "home/.config/opencode/plugins/swarm/lib/workflow.js",
    "home/.config/opencode/plugins/swarm/workflow.json",
  ]) fs.copyFileSync(path.join(repoRoot, file), path.join(repo, file));
  fs.cpSync(path.join(repoRoot, "home/.config/opencode/agents"),
    path.join(repo, "home/.config/opencode/agents"), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const bin = path.join(home, ".local/bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(path.join(repo, "home/.local/bin/oc2"), path.join(bin, "oc2"));
  fs.writeFileSync(path.join(bin, "opencode2"), [
    "#!/usr/bin/env node",
    "console.log(JSON.stringify({args: process.argv.slice(2), ca: process.env.NODE_EXTRA_CA_CERTS ?? null}));",
    "process.exit(17);",
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const key of ["XDG_CONFIG_HOME", "OPENCODE_PROFILE", "NODE_EXTRA_CA_CERTS"]) delete env[key];
  const run = (args, overrides = {}) => spawnSync("bash", [path.join(bin, "oc2"), ...args], {
    env: { ...env, ...overrides }, encoding: "utf8",
  });
  const config = () => JSON.parse(fs.readFileSync(path.join(configDir, "opencode.jsonc"), "utf8"));
  const profileFile = name => path.join(repo, "config/opencode/profiles", `${name}.json`);
  const edit = (file, update) => {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    update(value);
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  return { root, repo, home, configDir, run, config, profileFile, edit };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function agentModel(text) {
  return JSON.parse(text.match(/^model: (.+)$/m)[1]);
}

function crossDeviceRenames(f, failInstall = false) {
  const preload = path.join(f.root, "cross-device.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (${failInstall} && source.endsWith(".tmp") && destination.endsWith("oc2-profile.json")) {
        throw Object.assign(new Error("simulated install failure"), { code: "EACCES" });
      }
      if (source.includes(".link-backups") !== destination.includes(".link-backups")) {
        throw Object.assign(new Error("simulated cross-device rename"), { code: "EXDEV" });
      }
      return rename(source, destination);
    };
  `);
  return { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
}

test("discovers added profiles without changes to scripts", t => {
  const f = fixture(t);
  fs.copyFileSync(f.profileFile("personal"), f.profileFile("travel"));
  const result = f.run(["--list-profiles"]);
  success(result);
  assert.match(result.stdout, /personal\t/);
  assert.match(result.stdout, /work\t/);
  assert.match(result.stdout, /work-copilot-only\t/);
  assert.match(result.stdout, /travel\t/);
  success(f.run(["--setup", "travel"]));
  assert.match(f.run(["--profile-status"]).stdout, /Profile: travel/);
});

test("work setup merges config and appends a closed provider allowlist", t => {
  const f = fixture(t);
  f.edit(path.join(f.repo, "config/opencode/common.json"), common => {
    common.agents = { build: { steps: 20 } };
    common.watcher = { ignore: ["common"] };
  });
  f.edit(f.profileFile("work"), profile => {
    profile.config.watcher = { ignore: ["work"] };
    profile.config.policies.push({ action: "provider.use", resource: "*", effect: "allow" });
  });
  success(f.run(["--setup", "work"]));
  const config = f.config();
  assert.equal(config.default_agent, "plan");
  assert.equal(config.update, "notify");
  assert.equal(config.agents.build.steps, 20);
  assert.match(config.agents.build.model, /^openai\//);
  const source = JSON.parse(fs.readFileSync(f.profileFile("work"), "utf8")).config;
  for (const agent of ["build", "plan", "orchestrator", "builder",
    "adversarial-reviewer", "test-engineer", "specification-reviewer", "ui-design-reviewer"]) {
    assert.equal(config.agents[agent].model, source.agents[agent].model);
  }
  assert.deepEqual(config.watcher.ignore, ["work"]);
  assert.deepEqual(config.policies.slice(-3), [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "openai", effect: "allow" },
    { action: "provider.use", resource: "github-copilot", effect: "allow" },
  ]);
  assert(config.policies.some(rule => rule.action === "plugin.use" && rule.effect === "deny" &&
    rule.resource === "*go-usage*"));
  assert.equal(config.providers, undefined);
  assert.deepEqual(Object.keys(config.mcp.servers).sort(), ["datadog", "lucid", "playwright", "synk", "ui-browser"]);
  for (const name of ["synk", "lucid", "datadog"]) {
    assert.equal(config.mcp.servers[name].disabled, true);
  }
  assert.equal(fs.statSync(path.join(f.configDir, "opencode.jsonc")).mode & 0o777, 0o600);
});

test("personal defaults use Go with local providers, without work settings", t => {
  const f = fixture(t);
  success(f.run(["--setup", "personal"]));
  const config = f.config();
  assert.equal(config.model, "opencode-go/glm-5.3");
  assert.equal(config.agents.build.model, "opencode-go/glm-5.3-flash");
  assert.match(config.agents["adversarial-reviewer"].model, /^opencode-go\//);
  assert.equal(config.agents.builder.model, config.agents.build.model);
  for (const agent of ["orchestrator", "test-engineer", "specification-reviewer", "ui-design-reviewer"]) {
    assert.match(config.agents[agent].model, /^opencode-go\//);
  }
  assert(config.providers.mlx);
  assert.deepEqual(Object.keys(config.mcp.servers), ["playwright", "ui-browser"]);
  const result = f.run(["path with spaces", "--flag", "*.ts"], { OPENCODE_PROFILE: "work" });
  assert.equal(result.status, 17);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ["path with spaces", "--flag", "*.ts"], ca: null,
  });
});

for (const profile of ["work", "work-copilot-only", "personal"]) {
  test(`${profile} inherits shared swarm deadlines and artifact exclusions`, t => {
    const f = fixture(t);
    success(f.run(["--setup", profile]));
    const shared = JSON.parse(fs.readFileSync(path.join(f.repo, "config/opencode/common.json"), "utf8"));
    assert.deepEqual(f.config().plugins, shared.plugins);
    const options = f.config().plugins[0].options;
    assert.equal(options.maxRounds, 8);
    assert.equal(options.timeoutMinutes, 180);
    assert.equal(options.operationTimeoutSeconds, 300);
    assert.equal(options.maxSubagentRetries, 3);
    assert(options.candidateIgnore.includes("**/test-results/**"));
    assert(options.candidateIgnore.includes("**/build/**"));
    assert.equal(path.resolve(f.configDir, f.config().plugins[0].package),
      path.join(f.configDir, "plugins/swarm"),
      "the local plugin path resolves beside the generated config, not the source profile");
    success(f.run(["--profile-status"]));
  });
}

test("profile plugin overrides replace the shared plugin array", t => {
  const f = fixture(t);
  const plugins = [{
    package: "./plugins/swarm",
    options: { timeoutMinutes: 90, operationTimeoutSeconds: 180 },
  }];
  f.edit(f.profileFile("work"), profile => { profile.config.plugins = plugins; });
  success(f.run(["--setup", "work"]));
  assert.deepEqual(f.config().plugins, plugins);
  success(f.run(["--profile-status"]));
});

test("work renders GPT-6.2 Astra and Sol assignments while retaining Luna models", t => {
  const f = fixture(t);
  const expected = {
    build: "openai/gpt-6-luna#max",
    plan: "openai/gpt-6.2-astra#xhigh",
    orchestrator: "openai/gpt-6.2-astra#high",
    builder: "openai/gpt-6-luna#max",
    "test-engineer": "openai/gpt-6-luna#max",
    "ui-design-reviewer": "openai/gpt-6.2-sol#medium",
    "specification-reviewer": "openai/gpt-6.2-sol#medium",
    "adversarial-reviewer": "openai/gpt-6.2-astra#xhigh",
  };
  const profile = JSON.parse(fs.readFileSync(f.profileFile("work"), "utf8"));
  success(f.run(["--setup", "work"]));
  assert.equal(profile.config.model, "openai/gpt-6.2-sol");
  assert.equal(f.config().model, "openai/gpt-6.2-sol");
  for (const [id, model] of Object.entries(expected)) {
    assert.equal(profile.config.agents[id].model, model, `${id}: work profile`);
    assert.equal(f.config().agents[id].model, model, `${id}: generated JSON`);
  }
  for (const file of fs.readdirSync(path.join(f.repo, "home/.config/opencode/agents"))) {
    const id = path.basename(file, ".md");
    const text = fs.readFileSync(path.join(f.configDir, "agents", file), "utf8");
    assert.equal(agentModel(text), expected[id] ?? "openai/gpt-6.2-sol",
      `${id}: generated Markdown`);
  }
});

test("work-copilot-only restricts provider use to github-copilot and renders Copilot agent models", t => {
  const f = fixture(t);
  const expected = {
    build: "github-copilot/gemini-4-neon#xhigh",
    plan: "github-copilot/gpt-6.3-astra#xhigh",
    orchestrator: "github-copilot/gpt-6.3-astra#high",
    builder: "github-copilot/gpt-6.3-astra#medium",
    "test-engineer": "github-copilot/claude-opus-5.6#medium",
    "ui-design-reviewer": "github-copilot/gpt-6.3-astra#medium",
    "specification-reviewer": "github-copilot/gpt-6.3-astra#high",
    "adversarial-reviewer": "github-copilot/gpt-6.3-astra#high",
  };
  const profile = JSON.parse(fs.readFileSync(f.profileFile("work-copilot-only"), "utf8"));
  assert.deepEqual(profile.allowed_providers, ["github-copilot"]);
  assert.equal(profile.launcher.ca_file, "/Library/Application Support/Netskope/STAgent/data/nscacert.pem");
  success(f.run(["--setup", "work-copilot-only"]));
  const config = f.config();
  assert.equal(config.model, "github-copilot/gpt-6.3-astra#high");
  for (const [id, model] of Object.entries(expected)) {
    assert.equal(profile.config.agents[id].model, model, `${id}: work-copilot-only profile`);
    assert.equal(config.agents[id].model, model, `${id}: generated JSON`);
  }
  for (const file of fs.readdirSync(path.join(f.repo, "home/.config/opencode/agents"))) {
    const id = path.basename(file, ".md");
    const text = fs.readFileSync(path.join(f.configDir, "agents", file), "utf8");
    assert.equal(agentModel(text), expected[id] ?? "github-copilot/gpt-6.3-astra#high",
      `${id}: generated Markdown`);
  }
  assert.deepEqual(config.policies.slice(-2), [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "github-copilot", effect: "allow" },
  ]);
  for (const plugin of ["*go-usage*", "*openai-usage*"]) {
    assert(config.policies.some(rule => rule.action === "plugin.use" && rule.effect === "deny" &&
      rule.resource === plugin), `missing deny rule for ${plugin}`);
  }
  assert.equal(config.providers, undefined);
  const workProfile = JSON.parse(fs.readFileSync(f.profileFile("work"), "utf8"));
  assert.deepEqual(profile.config.mcp, workProfile.config.mcp);
  assert.deepEqual(Object.keys(config.mcp.servers).sort(), ["datadog", "lucid", "playwright", "synk", "ui-browser"]);
  for (const name of ["synk", "lucid", "datadog"]) {
    assert.equal(config.mcp.servers[name].disabled, true);
  }
  success(f.run(["--profile-status"]));
  f.edit(f.profileFile("work-copilot-only"), p => {
    p.config.agents.plan.model = "openai/gpt-6.3-astra#xhigh";
  });
  assert.equal(f.run(["--setup", "work-copilot-only"]).status, 1);
});

test("link setup never relinks generated agent files", t => {
  const f = fixture(t);
  const links = fs.readFileSync(path.join(repoRoot, "scripts/links.txt"), "utf8")
    .split("\n").map(line => line.split("#")[0].trim());
  assert(!links.some(line => line === ".config/opencode/agents" ||
    line.startsWith(".config/opencode/agents/")));
  success(f.run(["--setup", "personal"]));
  for (const file of ["link-home.sh", "check-links.sh", "links.txt", "retired-links.txt"]) {
    fs.copyFileSync(path.join(repoRoot, "scripts", file), path.join(f.repo, "scripts", file));
  }
  const before = fs.readFileSync(path.join(f.configDir, "agents/test-engineer.md"), "utf8");
  const result = spawnSync("bash", [path.join(f.repo, "scripts/link-home.sh")], {
    env: { ...process.env, HOME: f.home }, encoding: "utf8",
  });
  success(result);
  assert(fs.lstatSync(path.join(f.configDir, "agents")).isDirectory());
  assert.equal(fs.readFileSync(path.join(f.configDir, "agents/test-engineer.md"), "utf8"), before);
  success(f.run(["--profile-status"]));
});

test("switching profiles generates regular agent files and preserves every template byte", t => {
  const f = fixture(t);
  const templates = path.join(f.repo, "home/.config/opencode/agents");
  const files = fs.readdirSync(templates);
  const original = files.map(file => fs.readFileSync(path.join(templates, file), "utf8"));
  fs.symlinkSync(templates, path.join(f.configDir, "agents"));
  for (const profile of ["work", "personal", "work"]) {
    success(f.run(["--setup", profile]));
    assert(fs.lstatSync(path.join(f.configDir, "agents")).isDirectory());
    const config = f.config();
    for (const [index, file] of files.entries()) {
      const target = path.join(f.configDir, "agents", file);
      assert(fs.lstatSync(target).isFile());
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      const text = fs.readFileSync(target, "utf8");
      const model = config.agents[file.slice(0, -3)]?.model ?? config.model;
      assert.equal(agentModel(text), model);
      assert.equal(text.replace(/^model: .+\n/m, ""), original[index]);
      assert.equal(fs.readFileSync(path.join(templates, file), "utf8"), original[index]);
    }
    success(f.run(["--profile-status"]));
  }
  const backups = path.join(f.repo, ".link-backups");
  const oldLink = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents"))
    .find(file => fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readlinkSync(oldLink), templates);
  const before = fs.statSync(path.join(f.configDir, "agents/test-engineer.md")).mtimeMs;
  const backupCount = fs.readdirSync(backups).length;
  success(f.run(["--setup", "work"]));
  assert.equal(fs.statSync(path.join(f.configDir, "agents/test-engineer.md")).mtimeMs, before);
  assert.equal(fs.readdirSync(backups).length, backupCount);
});

test("setup preserves unrelated local agents and backs up replaced files and per-agent symlinks", t => {
  const f = fixture(t);
  const agents = path.join(f.configDir, "agents");
  fs.mkdirSync(agents);
  fs.writeFileSync(path.join(agents, "custom.md"), "custom agent\n");
  fs.symlinkSync("custom.md", path.join(agents, "relative.md"));
  fs.mkdirSync(path.join(agents, "team"));
  fs.writeFileSync(path.join(agents, "team/custom.md"), "nested custom agent\n");
  const external = path.join(f.root, "external.md");
  fs.writeFileSync(external, "external agent\n");
  fs.symlinkSync(external, path.join(agents, "test-engineer.md"));
  fs.symlinkSync(external, path.join(agents, "external.md"));
  fs.writeFileSync(path.join(agents, "builder.md"), "original builder\n");
  success(f.run(["--setup", "personal"]));
  assert.equal(fs.readFileSync(external, "utf8"), "external agent\n");
  assert.equal(fs.readFileSync(path.join(agents, "custom.md"), "utf8"), "custom agent\n");
  assert.equal(fs.readFileSync(path.join(agents, "team/custom.md"), "utf8"), "nested custom agent\n");
  assert.equal(fs.readlinkSync(path.join(agents, "external.md")), external);
  assert.equal(fs.readlinkSync(path.join(agents, "relative.md")), "custom.md");
  assert.equal(fs.readFileSync(path.join(agents, "relative.md"), "utf8"), "custom agent\n");
  assert(fs.lstatSync(path.join(agents, "test-engineer.md")).isFile());
  const backups = path.join(f.repo, ".link-backups");
  const backup = path.join(backups, fs.readdirSync(backups)[0], "agents");
  assert.equal(fs.readlinkSync(path.join(backup, "test-engineer.md")), external);
  assert.equal(fs.readFileSync(path.join(backup, "builder.md"), "utf8"), "original builder\n");
});

test("directory-link migration keeps relative custom links pointing to their original referents", t => {
  const f = fixture(t);
  const external = path.join(f.root, "external");
  const source = path.join(external, "agents");
  fs.mkdirSync(path.join(source, "team"), { recursive: true });
  fs.writeFileSync(path.join(external, "shared.md"), "external shared agent\n");
  // A lexical copy of ../shared.md would incorrectly select this local file.
  fs.writeFileSync(path.join(f.configDir, "shared.md"), "wrong local agent\n");
  fs.symlinkSync("../shared.md", path.join(source, "custom.md"));
  fs.symlinkSync("../../shared.md", path.join(source, "team/custom.md"));
  fs.symlinkSync("../missing.md", path.join(source, "missing.md"));
  fs.symlinkSync("../../missing.md", path.join(source, "team/missing.md"));
  fs.mkdirSync(path.join(external, "elsewhere/deep"), { recursive: true });
  fs.writeFileSync(path.join(external, "elsewhere/shared.md"), "external shared agent\n");
  fs.symlinkSync("../elsewhere/deep", path.join(source, "pivot"));
  fs.symlinkSync("pivot/../shared.md", path.join(source, "symlink-parent.md"));
  fs.mkdirSync(path.join(external, "custom-team"));
  fs.writeFileSync(path.join(external, "custom-team/custom.md"), "external team agent\n");
  fs.symlinkSync("../custom-team", path.join(source, "custom-team"));
  fs.symlinkSync(source, path.join(f.configDir, "agents"));
  success(f.run(["--setup", "personal"]));
  for (const file of ["custom.md", "team/custom.md", "symlink-parent.md"]) {
    const actual = fs.statSync(path.join(f.configDir, "agents", file));
    const expected = fs.statSync(path.join(source, file));
    assert.equal(actual.ino, expected.ino);
    assert.equal(actual.dev, expected.dev);
    assert.equal(fs.readFileSync(path.join(f.configDir, "agents", file), "utf8"), "external shared agent\n");
  }
  assert.equal(fs.readFileSync(path.join(f.configDir, "agents/custom-team/custom.md"), "utf8"),
    "external team agent\n");
  assert.equal(fs.readlinkSync(path.join(f.configDir, "agents/missing.md")), `${source}/../missing.md`);
  assert.equal(fs.readlinkSync(path.join(f.configDir, "agents/team/missing.md")), `${source}/team/../../missing.md`);
  assert.equal(fs.readlinkSync(path.join(source, "custom.md")), "../shared.md");
  success(f.run(["--profile-status"]));
});

test("cross-device setup preserves dangling directory and per-agent links in backups", t => {
  const f = fixture(t);
  const agents = path.join(f.configDir, "agents");
  const missing = path.join(f.root, "missing-agents");
  fs.symlinkSync(missing, agents);
  success(f.run(["--setup", "work"], crossDeviceRenames(f)));
  const backups = path.join(f.repo, ".link-backups");
  const oldLink = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents"))
    .find(file => fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readlinkSync(oldLink), missing);
  fs.mkdirSync(path.join(agents, "team"));
  fs.symlinkSync("../../missing.md", path.join(agents, "team/custom.md"));
  success(f.run(["--setup", "personal"], crossDeviceRenames(f)));
  assert.equal(fs.readlinkSync(path.join(agents, "team/custom.md")), "../../missing.md");
  const backup = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents"))
    .find(file => fs.lstatSync(file).isDirectory());
  assert.equal(fs.readlinkSync(path.join(backup, "team/custom.md")), "../../missing.md");
  success(f.run(["--profile-status"]));
});

test("partial cross-device cleanup cannot delete the completed agents backup", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const agents = path.join(f.configDir, "agents");
  fs.writeFileSync(path.join(agents, "custom.md"), "recover this original\n");
  const before = fs.readdirSync(agents).map(file =>
    [file, fs.readFileSync(path.join(agents, file), "utf8")]);
  const preload = path.join(f.root, "partial-cleanup.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (source.includes(".link-backups") !== destination.includes(".link-backups")) {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      }
      return rename(source, destination);
    };
    const remove = fs.rmSync;
    fs.rmSync = (file, options) => {
      if (file === ${JSON.stringify(agents)} + "." + process.pid + ".previous") {
        fs.unlinkSync(path.join(file, "custom.md"));
        throw Object.assign(new Error("simulated partial cleanup"), { code: "EACCES" });
      }
      return remove(file, options);
    };
  `);
  const result = f.run(["--setup", "personal"], { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
  success(result);
  assert.match(result.stderr, /simulated partial cleanup.*Complete copy retained/);
  assert.equal(fs.readFileSync(path.join(agents, "custom.md"), "utf8"), "recover this original\n");
  const backups = path.join(f.repo, ".link-backups");
  const backup = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents"))
    .find(dir => fs.existsSync(path.join(dir, "custom.md")));
  for (const [file, text] of before) {
    assert.equal(fs.readFileSync(path.join(backup, file), "utf8"), text);
  }
  assert.equal(agentModel(fs.readFileSync(path.join(agents, "test-engineer.md"), "utf8")), "opencode-go/glm-5.3");
  success(f.run(["--profile-status"]));
});

test("a failed same-volume displacement retains originals and the completed cross-device copy", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const agents = path.join(f.configDir, "agents");
  fs.writeFileSync(path.join(agents, "custom.md"), "keep original\n");
  const preload = path.join(f.root, "failed-displacement.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (source === ${JSON.stringify(agents)} && destination.endsWith(".previous")) {
        throw Object.assign(new Error("simulated displacement failure"), { code: "EACCES" });
      }
      if (source.includes(".link-backups") !== destination.includes(".link-backups")) {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      }
      return rename(source, destination);
    };
  `);
  const result = f.run(["--setup", "personal"], { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /simulated displacement failure/);
  assert.equal(fs.readFileSync(path.join(agents, "custom.md"), "utf8"), "keep original\n");
  const backups = path.join(f.repo, ".link-backups");
  const backup = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents/custom.md"))
    .find(file => fs.existsSync(file));
  assert.equal(fs.readFileSync(backup, "utf8"), "keep original\n");
  success(f.run(["--profile-status"]));
  assert.equal(fs.readdirSync(f.configDir).some(file => file.endsWith(".tmp")), false);
  assert.equal(fs.existsSync(path.join(f.configDir, ".oc2-setup.lock")), false);
});

test("launch detects changed templates, edited or missing agents, and relinked agent directories", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const target = path.join(f.configDir, "agents/test-engineer.md");
  fs.appendFileSync(target, "\nlocal edit\n");
  assert.match(f.run([]).stderr, /settings changed/);
  success(f.run(["--setup", "work"]));
  fs.unlinkSync(target);
  assert.match(f.run(["--profile-status"]).stderr, /settings changed/);
  success(f.run(["--setup", "work"]));
  const templates = path.join(f.repo, "home/.config/opencode/agents");
  fs.appendFileSync(path.join(templates, "test-engineer.md"), "\nshared prompt change\n");
  assert.match(f.run([]).stderr, /settings changed/);
  success(f.run(["--setup", "work"]));
  fs.renameSync(path.join(f.configDir, "agents"), path.join(f.configDir, "old-agents"));
  fs.symlinkSync(path.join(f.configDir, "old-agents"), path.join(f.configDir, "agents"));
  assert.match(f.run([]).stderr, /settings changed/);
  success(f.run(["--setup", "personal"]));
  assert.equal(agentModel(fs.readFileSync(target, "utf8")), "opencode-go/glm-5.3");
});

test("removed templates retire old generated agents into the backup, not unrelated agents", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const agents = path.join(f.configDir, "agents");
  const original = fs.readFileSync(path.join(agents, "researcher.md"), "utf8");
  fs.writeFileSync(path.join(agents, "custom.md"), "keep local agent\n");
  fs.unlinkSync(path.join(f.repo, "home/.config/opencode/agents/researcher.md"));
  assert.match(f.run(["--profile-status"]).stderr, /settings changed/);
  success(f.run(["--setup", "personal"]));
  assert.equal(fs.existsSync(path.join(agents, "researcher.md")), false);
  assert.equal(fs.readFileSync(path.join(agents, "custom.md"), "utf8"), "keep local agent\n");
  const backups = path.join(f.repo, ".link-backups");
  const backup = fs.readdirSync(backups).map(dir => path.join(backups, dir, "agents/researcher.md"))
    .find(file => fs.existsSync(file));
  assert.equal(fs.readFileSync(backup, "utf8"), original);
  success(f.run(["--profile-status"]));
});

test("unsafe agent templates fail before changing the saved profile", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const target = path.join(f.repo, "home/.config/opencode/agents/test-engineer.md");
  const original = fs.readFileSync(target, "utf8");
  const config = fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8");
  for (const content of [
    original.replace("---\n", "---\nmodel: openai/stale\n"),
    original.replace("---\n", "---\nname: wrong-id\n"),
    "missing frontmatter\n",
  ]) {
    fs.writeFileSync(target, content);
    assert.match(f.run(["--setup", "personal"]).stderr, /model-neutral frontmatter/);
    assert.equal(fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8"), config);
  }
});

test("failure installing the agents directory rolls back the whole profile, including across filesystems", t => {
  for (const linked of [false, true]) {
    const f = fixture(t);
    const agents = path.join(f.configDir, "agents");
    const templates = path.join(f.repo, "home/.config/opencode/agents");
    if (linked) fs.symlinkSync(templates, agents);
    else success(f.run(["--setup", "work"]));
    const before = fs.readFileSync(path.join(agents, "test-engineer.md"), "utf8");
    const config = fs.existsSync(path.join(f.configDir, "opencode.jsonc"))
      ? fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8") : null;
    const preload = path.join(f.root, "fail-agents.mjs");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      const rename = fs.renameSync;
      fs.renameSync = (source, destination) => {
        if (source.endsWith(".tmp") && destination.endsWith("/agents")) {
          throw new Error("simulated agent install failure");
        }
        if (source.includes(".link-backups") !== destination.includes(".link-backups")) {
          throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
        }
        return rename(source, destination);
      };
    `);
    const result = f.run(["--setup", "personal"], {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /simulated agent install failure/);
    assert.equal(fs.readFileSync(path.join(agents, "test-engineer.md"), "utf8"), before);
    assert.equal(fs.lstatSync(agents).isSymbolicLink(), linked);
    if (linked) assert.equal(fs.readlinkSync(agents), templates);
    assert.equal(fs.existsSync(path.join(f.configDir, "opencode.jsonc")), config !== null);
    if (config !== null) {
      assert.equal(fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8"), config);
      success(f.run(["--profile-status"]));
    }
    assert.equal(fs.readdirSync(f.configDir).some(file => file.endsWith(".tmp")), false);
    assert.equal(fs.existsSync(path.join(f.configDir, ".oc2-setup.lock")), false);
  }
});

for (const profile of ["personal", "work", "work-copilot-only"]) {
  test(`${profile} stages JetBrains Kotlin and Eclipse Java language servers`, t => {
    const f = fixture(t);
    success(f.run(["--setup", profile]));
    assert.deepEqual(f.config().lsp, {
      "kotlin-ls": {
        command: ["kotlin-lsp", "--stdio"],
        extensions: [".kt", ".kts"],
      },
      jdtls: {
        command: ["jdtls"],
        extensions: [".java"],
      },
    });
  });

  test(`${profile} enables independent headless browser servers for parallel reviewers`, t => {
    const f = fixture(t);
    success(f.run(["--setup", profile]));
    assert.deepEqual(f.config().mcp.servers.playwright, {
      type: "local",
      command: [
        "npx", "-y", "@playwright/mcp@latest", "--headless",
        "--output-dir", "{env:HOME}/.cache/opencode/browser-evidence/playwright",
      ],
      disabled: false,
    });
    assert.deepEqual(f.config().mcp.servers["ui-browser"], {
      type: "local",
      command: [
        "npx", "-y", "@playwright/mcp@latest", "--headless", "--isolated",
        "--output-dir", "{env:HOME}/.cache/opencode/browser-evidence/ui-browser",
      ],
      disabled: false,
    });
  });
}

test("environment selects setup only; conflicting inputs fail", t => {
  const f = fixture(t);
  success(f.run(["--setup"], { OPENCODE_PROFILE: "work" }));
  assert.match(f.run(["--profile-status"]).stdout, /Profile: work/);
  const result = f.run(["--setup", "personal"], { OPENCODE_PROFILE: "work" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /disagree/);
  assert.match(f.run(["--profile-status"]).stdout, /Profile: work/);
});

test("setup backs up the existing link, legacy JSON, and keeps shared source intact", t => {
  const f = fixture(t);
  const shared = path.join(f.repo, "shared.jsonc");
  fs.writeFileSync(shared, '{"original": true}\n');
  fs.symlinkSync(shared, path.join(f.configDir, "opencode.jsonc"));
  fs.writeFileSync(path.join(f.configDir, "opencode.json"), '{"legacy": true}\n');
  fs.writeFileSync(path.join(f.configDir, "service.json"), '{"untouched": true}\n');
  success(f.run(["--setup", "work"]));
  assert.equal(fs.lstatSync(path.join(f.configDir, "opencode.jsonc")).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(shared, "utf8"), '{"original": true}\n');
  assert.equal(fs.readFileSync(path.join(f.configDir, "service.json"), "utf8"), '{"untouched": true}\n');
  assert.equal(fs.existsSync(path.join(f.configDir, "opencode.json")), false);
  const backups = fs.readdirSync(path.join(f.repo, ".link-backups"));
  assert.equal(backups.length, 1);
  const backup = path.join(f.repo, ".link-backups", backups[0]);
  assert.equal(fs.readlinkSync(path.join(backup, "opencode.jsonc")), shared);
  assert.equal(fs.readFileSync(path.join(backup, "opencode.json"), "utf8"), '{"legacy": true}\n');
  const before = fs.statSync(path.join(f.configDir, "opencode.jsonc")).mtimeMs;
  success(f.run(["--setup", "work"]));
  assert.equal(fs.statSync(path.join(f.configDir, "opencode.jsonc")).mtimeMs, before);
  assert.equal(fs.readdirSync(path.join(f.repo, ".link-backups")).length, 1);
});

test("invalid setup inputs do not change an existing configuration", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const before = fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8");
  for (const args of [["--setup"], ["--setup", "../work"], ["--setup", "missing"],
    ["--setup", "work", "extra"], ["--list-profiles", "extra"]]) {
    assert.equal(f.run(args).status, 1);
    assert.equal(fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8"), before);
  }
  f.edit(f.profileFile("work"), profile => { profile.config.agents.build.model = "opencode-go/glm-5.3"; });
  assert.equal(f.run(["--setup", "work"]).status, 1);
  assert.equal(fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8"), before);
});

test("rejects wildcard allowlists, malformed rules, and prototype keys", t => {
  for (const change of [
    p => { p.allowed_providers = ["*"]; },
    p => { p.config.policies = [{ action: "provider.use", resource: "*", effect: "ask" }]; },
    p => { p.config.agents.plan.model = "{env:MODEL}"; },
    p => { p.launcher = { ca_file: "relative.pem" }; },
  ]) {
    const f = fixture(t);
    f.edit(f.profileFile("work"), change);
    assert.equal(f.run(["--setup", "work"]).status, 1);
    assert.equal(fs.existsSync(path.join(f.configDir, "opencode.jsonc")), false);
  }
  const f = fixture(t);
  fs.writeFileSync(f.profileFile("work"), '{"__proto__": {}, "config": {}}');
  assert.match(f.run(["--setup", "work"]).stderr, /Unsupported key/);
  fs.copyFileSync(path.join(repoRoot, "config/opencode/profiles/work.json"), f.profileFile("work"));
  f.edit(f.profileFile("work"), p => { p.config.nested = [{ constructor: "unsafe" }]; });
  assert.match(f.run(["--setup", "work"]).stderr, /Unsupported key constructor/);
});

test("rejects launch before setup, stale sources, and edited generated config", t => {
  const f = fixture(t);
  assert.match(f.run([]).stderr, /No saved profile/);
  success(f.run(["--setup", "work"]));
  fs.appendFileSync(path.join(f.configDir, "opencode.jsonc"), " ");
  assert.match(f.run([]).stderr, /settings changed/);
  success(f.run(["--setup", "work"]));
  f.edit(f.profileFile("work"), p => { p.config.update = "disable"; });
  assert.match(f.run(["--profile-status"]).stderr, /settings changed/);
  success(f.run(["--setup", "work"]));
});

test("restores the original config if replacing another output fails", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.configDir, "opencode.jsonc"), '{"original": true}\n');
  fs.mkdirSync(path.join(f.configDir, "oc2-profile.json"));
  assert.equal(f.run(["--setup", "work"]).status, 1);
  assert.equal(fs.readFileSync(path.join(f.configDir, "opencode.jsonc"), "utf8"), '{"original": true}\n');
  assert.equal(fs.existsSync(path.join(f.configDir, ".oc2-setup.lock")), false);
  assert.equal(fs.readdirSync(f.configDir).some(file => file.endsWith(".tmp")), false);
});

test("backs up regular files and symlinks across filesystems without following links", t => {
  const f = fixture(t);
  const shared = path.join(f.repo, "shared.jsonc");
  fs.writeFileSync(shared, '{"original": true}\n');
  fs.symlinkSync(shared, path.join(f.configDir, "opencode.jsonc"));
  fs.writeFileSync(path.join(f.configDir, "opencode.json"), '{"legacy": true}\n', { mode: 0o600 });
  success(f.run(["--setup", "work"], crossDeviceRenames(f)));
  const backupRoot = path.join(f.repo, ".link-backups");
  const backup = path.join(backupRoot, fs.readdirSync(backupRoot)[0]);
  assert.equal(fs.readlinkSync(path.join(backup, "opencode.jsonc")), shared);
  assert.equal(fs.readFileSync(shared, "utf8"), '{"original": true}\n');
  assert.equal(fs.readFileSync(path.join(backup, "opencode.json"), "utf8"), '{"legacy": true}\n');
  assert.equal(fs.statSync(path.join(backup, "opencode.json")).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.configDir, "opencode.json")), false);
});

test("restores cross-filesystem backups when a later replacement fails", t => {
  const f = fixture(t);
  const original = path.join(f.configDir, "opencode.jsonc");
  fs.writeFileSync(original, '{"original": true}\n', { mode: 0o600 });
  fs.mkdirSync(path.join(f.configDir, "oc2-profile.json"));
  assert.equal(f.run(["--setup", "work"], crossDeviceRenames(f)).status, 1);
  assert.equal(fs.readFileSync(original, "utf8"), '{"original": true}\n');
  assert.equal(fs.statSync(original).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.configDir, ".oc2-setup.lock")), false);
});

test("restores both saved outputs when installation fails after replacing the config", t => {
  const f = fixture(t);
  success(f.run(["--setup", "personal"]));
  const files = ["opencode.jsonc", "oc2-profile.json"];
  const before = files.map(file => fs.readFileSync(path.join(f.configDir, file), "utf8"));
  const result = f.run(["--setup", "work"], crossDeviceRenames(f, true));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /simulated install failure/);
  assert.deepEqual(files.map(file => fs.readFileSync(path.join(f.configDir, file), "utf8")), before);
  assert.equal(fs.existsSync(path.join(f.configDir, ".oc2-setup.lock")), false);
  assert.equal(fs.readdirSync(f.configDir).some(file => file.endsWith(".tmp")), false);
  assert.match(f.run(["--profile-status"]).stdout, /Profile: personal/);
});

test("refuses legacy XDG isolation and overlapping setup", t => {
  const f = fixture(t);
  assert.match(f.run(["--setup", "work"], {
    XDG_CONFIG_HOME: path.join(f.home, ".config/opencode-v2"),
  }).stderr, /Unset XDG_CONFIG_HOME/);
  fs.mkdirSync(path.join(f.configDir, ".oc2-setup.lock"));
  assert.equal(f.run(["--setup", "work"]).status, 1);
  assert.equal(fs.existsSync(path.join(f.configDir, "opencode.jsonc")), false);
});

test("work CA is optional and explicit caller settings are preserved", t => {
  const f = fixture(t);
  const ca = path.join(f.root, "corporate.pem");
  // Empty test file is enough for the launcher's existence check.
  fs.writeFileSync(ca, "");
  f.edit(f.profileFile("work"), p => { p.launcher.ca_file = ca; });
  success(f.run(["--setup", "work"]));
  const result = f.run(["run", "test"]);
  assert.equal(result.status, 17);
  assert.equal(JSON.parse(result.stdout).ca, ca);
  const callerCa = path.join(f.root, "caller.pem");
  fs.writeFileSync(callerCa, "");
  const custom = f.run([], { NODE_EXTRA_CA_CERTS: callerCa });
  assert.equal(JSON.parse(custom.stdout).ca, callerCa);
  const empty = f.run([], { NODE_EXTRA_CA_CERTS: "" });
  assert.equal(JSON.parse(empty.stdout).ca, "");
  fs.unlinkSync(ca);
  assert.equal(JSON.parse(f.run([]).stdout).ca, null);
});

test("shared reviewer definition does not fix a provider or change its permissions", () => {
  const reviewer = fs.readFileSync(path.join(repoRoot,
    "home/.config/opencode/agents/adversarial-reviewer.md"), "utf8");
  assert.doesNotMatch(reviewer.split("---")[1], /^model:/m);
  assert.match(reviewer, /action: edit\s+resource: "\*"\s+effect: deny/);
  assert.match(reviewer, /action: shell\s+resource: "\*"\s+effect: deny/);
});

test("swarm agents are model-neutral and every profile requires their models", t => {
  for (const name of ["orchestrator", "builder", "test-engineer", "specification-reviewer", "ui-design-reviewer"]) {
    const agent = fs.readFileSync(path.join(repoRoot,
      `home/.config/opencode/agents/${name}.md`), "utf8");
    assert.doesNotMatch(agent.split("---")[1], /^model:/m);
    const f = fixture(t);
    f.edit(f.profileFile("work"), profile => { delete profile.config.agents[name]; });
    assert.match(f.run(["--setup", "work"]).stderr, new RegExp(`Missing model for agents.${name}`));
  }
});

test("adding a configured specialist requires a profile model without changing the validator", t => {
  const f = fixture(t);
  const workflow = path.join(f.repo, "home/.config/opencode/plugins/swarm/workflow.json");
  f.edit(workflow, value => {
    value.reviewers["security-reviewer"] = {
      required: false,
      description: "Review authentication and authorization changes.",
    };
  });
  assert.match(f.run(["--setup", "work"]).stderr, /Missing model for agents.security-reviewer/);
  f.edit(f.profileFile("work"), profile => {
    profile.config.agents["security-reviewer"] = { model: profile.config.agents["test-engineer"].model };
  });
  success(f.run(["--setup", "work"]));
  assert(f.config().agents["security-reviewer"].model.startsWith("openai/"));
  f.edit(workflow, value => { value.reviewers["security-reviewer"].after = ["test-engineer"]; });
  success(f.run(["--setup", "work"]));
  f.edit(workflow, value => { value.reviewers["security-reviewer"].after = ["unknown-reviewer"]; });
  assert.match(f.run(["--setup", "work"]).stderr, /Invalid swarm workflow/);
});

test("the rendered specification reviewer routes repairable verification gaps to triage", t => {
  const f = fixture(t);
  success(f.run(["--setup", "work"]));
  const agent = fs.readFileSync(path.join(f.configDir, "agents", "specification-reviewer.md"), "utf8")
    .replace(/\s+/g, " ");
  assert.match(agent, /Use `blocked` when another builder round cannot remove a prerequisite for review/);
  assert.match(agent, /This verdict takes precedence over `changes_requested`/);
  assert.match(agent, /Otherwise, use `changes_requested` for[^`]+missing or failing required tests/);
});

test("UI reviewers require independent Playwright MCP evidence without granting write or install access", () => {
  for (const name of ["test-engineer", "ui-design-reviewer"]) {
    const agent = fs.readFileSync(path.join(repoRoot,
      `home/.config/opencode/agents/${name}.md`), "utf8");
    assert.match(agent, /Playwright MCP/);
    assert.match(agent, /non-web UI/i);
    assert.match(agent, /blocked/);
    assert.match(agent, /action: edit\s+resource: "\*"\s+effect: deny/);
    assert.match(agent, /action: subagent\s+resource: "\*"\s+effect: deny/);
    assert.match(agent, name === "test-engineer"
      ? /action: "ui_browser_\*"\s+resource: "\*"\s+effect: deny/
      : /action: "playwright_\*"\s+resource: "\*"\s+effect: deny/);
    assert.match(agent, name === "test-engineer"
      ? /action: shell\s+resource: "\*"\s+effect: ask/
      : /action: shell\s+resource: "\*"\s+effect: deny/);
  }
});

test("test engineer preapproves local testing, not arbitrary shell commands or permanent edits", () => {
  const agent = fs.readFileSync(path.join(repoRoot,
    "home/.config/opencode/agents/test-engineer.md"), "utf8");
  const frontmatter = agent.split("---")[1];
  const rules = [...frontmatter.matchAll(
    /  - action: (?:"([^"]+)"|(\S+))\n    resource: "([^"\n]*)"\n    effect: (allow|ask|deny)/g,
  )].map(([, quotedAction, action, resource, effect]) => ({
    action: quotedAction ?? action, resource, effect,
  }));
  assert.equal(rules.length, frontmatter.match(/  - action:/g).length,
    "every declared permission must be checked");

  // V2 uses whole-value wildcards; a trailing " *" also matches no arguments.
  // This checks the declared rules, not the live server's shell scanner.
  const matches = (pattern, value) => {
    if (pattern.endsWith(" *") && value === pattern.slice(0, -2)) return true;
    const expression = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${expression}$`).test(value);
  };
  const effect = (action, resource) => rules.filter(rule =>
    matches(rule.action, action) && matches(rule.resource, resource)).at(-1)?.effect;

  for (const tmpdir of [
    "/private/var/folders/_m/30vlc0bd0gbbfz6383pdzzc80000gn/T/opencode",
    "/another/session/temp",
  ]) {
    assert.equal(effect("shell",
      `TMPDIR=${tmpdir} ./scripts/run-test ./gradlew --offline --console=plain pipelineTest --tests com.dexcom.platform.api.partner.pipeline.CodecFramingTests --rerun-tasks`),
      "allow");
    const prefix = `TMPDIR=${tmpdir} TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1`;
    assert.equal(effect("shell",
      `${prefix} ./scripts/run-test ./gradlew --offline --console=plain pipelineTest pipelineIntegrationTest pipelinePackageCheck --rerun-tasks`),
      "allow");
    for (const command of [
      `TMPDIR=${tmpdir} ./scripts/other-test ./gradlew test`,
      `TMPDIR=${tmpdir} ./scripts/run-test unfamiliar-command`,
      `TMPDIR=${tmpdir} TESTCONTAINERS_HOST_OVERRIDE=0.0.0.0 ./scripts/run-test ./gradlew test`,
      `${prefix} ./scripts/other-test ./gradlew test`,
      `${prefix} ./scripts/run-test unfamiliar-command`,
    ]) assert.equal(effect("shell", command), "ask", command);
  }

  for (const command of [
    "git status", "git status --short",
    "git diff --no-ext-diff --no-textconv --cached -- src/app.js",
    "git grep", "git grep -n 'pipelineTest\\|pipelineIntegrationTest' -- build.gradle.kts",
    "git log --oneline -5", "git ls-files --others --exclude-standard",
    "git check-ignore coverage/report.json", "git rev-parse --show-toplevel",
    "mktemp -d", "node --test test/*.test.js",
    "sed", "sed -n '1,40p' file.txt",
    "grep", "grep -n 'pipelineTest' build.gradle.kts", "grep -R -n -- 'pipelineTest' src",
    "sed -i.bak 's/before/after/g' /approved-temp/fixture.txt",
    "printf", "printf '%s\\n' result",
    "node -e 'console.log(1)'", "node /approved-temp/probe.mjs",
    "python -c 'print(1)'", "python3 /approved-temp/probe.py", "pytest -q",
    "bash -n scripts/link-home.sh", "bash scripts/test-links.sh",
    "scripts/check.sh", "./scripts/check.sh --verbose", "./scripts/nested/probe --flag",
    "bash scripts/link-home.sh", "bash ./scripts/nested/check.sh --verbose",
    "sh scripts/check.sh", "sh ./scripts/check.sh --verbose",
    "zsh scripts/check.zsh", "zsh ./scripts/nested/check.zsh --verbose",
    "npm test", "npm test -- --runInBand", "npm run test", "npm run test:unit",
    "npm run check", "npm run check:types", "npm run lint", "npm run typecheck",
    "npm run build", "npm run dev", "npm run dev -- --host 127.0.0.1",
    "npm run start", "npm run preview -- --host 127.0.0.1", "npm start",
    "docker compose -f compose.test.yml config",
    "docker compose -f compose.test.yml up -d",
    "TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 ./gradlew test",
    "TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 ./gradlew check --offline",
  ]) assert.equal(effect("shell", command), "allow", command);

  for (const command of [
    "unfamiliar-command", "npm install", "npm ci", "npm exec playwright test",
    "npm run deploy", "npm run migrate", "npm run dev:production",
    "npx playwright test", "npx --no-install playwright test",
    "pnpm dlx playwright", "bunx playwright", "pip install pytest",
    "python3.12 -m pytest", "uv run pytest", "brew install node",
    "curl https://example.com/script.sh", "wget https://example.com/script.sh",
    "bash -c 'touch source.js'", "sh script.sh", "bash other-scripts/check.sh",
    "sh ../scripts/check.sh", "rm scripts/check.sh", "echo scripts/check.sh",
    "git push", "git reset --hard", "git clean -fd", "git checkout -- source.js",
    "rm -rf build", "sudo true", "killall node", "docker compose up",
    "docker compose --file compose.test.yml up", "docker ps",
    "TESTCONTAINERS_HOST_OVERRIDE=0.0.0.0 ./gradlew test",
    "TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 unfamiliar-command",
  ]) assert.equal(effect("shell", command), "ask", command);

  for (const action of ["edit", "subagent", "question", "ui_browser_browser_navigate"]) {
    assert.equal(effect(action, "source.js"), "deny", action);
  }
  assert.match(agent, /Do not use runtimes or allowed scripts\s+to bypass an approval or denial/);
  assert.match(agent, /Never change the\s+candidate or ignore rules/);
  assert.match(agent, /Stop only processes you started before\s+submission/);
  const instructions = fs.readFileSync(path.join(repoRoot,
    "home/.config/opencode/AGENTS.md"), "utf8");
  assert.match(instructions, /For `test-engineer`, routine local checks.*are preauthorized/);
});
