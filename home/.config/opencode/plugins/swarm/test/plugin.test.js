import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setup } from "../lib/plugin.js";
import { reviewers, uiReviewer } from "../lib/protocol.js";
import { statusView } from "../lib/views.js";
import { orchestratorInstructions, reportOnlyInstructions } from "../lib/instructions.js";
import { SwarmController } from "../lib/controller.js";
import { ControllerRuntime } from "../lib/runtime.js";
import { planRevision } from "../lib/plan.js";
import { checkoutIdentity } from "../lib/file-stat.js";
import { branchState } from "../lib/web-checkout.js";

const root = "ses_root";

// A reload retains the fake host's sessions, messages and storage. The real
// plugin must register its hooks, commands and tools again.
async function pluginHost(t, options = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-plugin-")));
  let cleanup;
  t.after(async () => {
    await cleanup?.();
    await fs.rm(directory, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: directory });
  await fs.writeFile(path.join(directory, "PLAN.md"), "Implement the task and add guard regression tests.\n");
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const storage = new Map();
  const prompts = [];
  const synthetics = [];
  const opened = [];
  const sessions = new Map([[root, {
    id: root, agent: "build", location: { directory }, time: {},
    permissions: [{ action: "shell", resource: "*", effect: "allow" }],
  }]]);
  const messages = new Map([[root, [{ type: "user", id: "msg_original", text: "Original acceptance criteria" }]]]);
  const agents = new Map([
    ["build", { instructions: "Build instructions", permissions: [{ action: "edit", resource: "*", effect: "ask" }] }],
    ["builder", { system: "placeholder", model: "profile-specific" }],
    ["orchestrator", { permissions: [] }],
  ]);
  const hook = domain => async (name, callback) => hooks.set(`${domain}:${name}`, callback);
  const register = registry => async callback => callback({ add: item => registry.set(item.name, item) });
  const rpcContext = { error: (_, message) => { throw new Error(message); } };
  let operator;
  const ctx = {
    location: { directory }, options,
    rpc: { register: async (_, methods) => {
      operator = methods;
      return { events: { emit: async (_, event) => {
        await methods.control({ runID: event.runID, action: "resume", protocolVersion: 3,
          inboxesChecked: true, request: event.request, expectedBlockID: event.blockID,
          expectedStopRevision: event.stopRevision }, rpcContext);
      } } };
    } },
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    agent: {
      get: async ({ agentID }) => ({ id: agentID, description: `Reviews ${agentID} concerns.` }),
      transform: async callback => callback({
        get: id => agents.get(id), update: (id, update) => update(agents.get(id)),
      }),
    },
    permission: {
      hook: hook("permission"),
      assert: async ({ sessionID, agent, action, resources }) => {
        const rules = [...agents.get(agent).permissions, ...sessions.get(sessionID).permissions];
        for (const resource of resources) {
          const rule = rules.findLast(rule =>
            [action, "*"].includes(rule.action) && [resource, "*"].includes(rule.resource));
          const event = { sessionID, action, resources: [resource], effect: rule?.effect ?? "allow" };
          await hooks.get("permission:evaluate")(event);
          if (event.effect === "deny") throw new Error(`Dispatch denied: ${resource}`);
        }
      },
    },
    tool: { transform: register(tools), hook: hook("tool") },
    command: { transform: register(commands) },
    event: { subscribe: ({ signal }) => (async function* () {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    })() },
    session: {
      hook: hook("session"),
      get: async ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      context: async ({ sessionID }) => structuredClone(messages.get(sessionID) ?? []),
      update: async ({ sessionID, title }) => { sessions.get(sessionID).title = title; },
      create: async input => {
        if (!sessions.has(input.id)) {
          sessions.set(input.id, { ...input, location: { directory }, time: {} });
          messages.set(input.id, []);
        }
        return sessions.get(input.id);
      },
      switchAgent: async ({ sessionID, agent }) => { sessions.get(sessionID).agent = agent; },
      prompt: async input => {
        // As in V2, the hook runs during admission, inside controller dispatch.
        await hooks.get("session:prompt")({ ...input, messageID: input.id, prompt: { text: input.text } });
        prompts.push(input);
        messages.get(input.sessionID).push({ ...input, type: "user" });
      },
      synthetic: async input => {
        synthetics.push(input);
        messages.get(input.sessionID).push({ ...input, type: "synthetic" });
      },
      interrupt: async () => {},
    },
  };
  const key = new SwarmController(ctx, directory).key;
  const active = () => storage.get(key);
  const sessionID = role => role === "orchestrator" ? root : active().sessions[role];
  return {
    directory, ctx, hooks, commands, storage, key, active, agents, sessions, prompts, synthetics, opened,
    async load(dependencies = {}) {
      await cleanup?.();
      for (const registry of [hooks, tools, commands]) registry.clear();
      const recovered = Promise.withResolvers();
      cleanup = await setup(ctx, {
        openReport: async file => opened.push(file), ...dependencies, onRecovery: recovered.resolve,
      });
      await recovered.promise;
    },
    command: (name, text = "") => commands.get(name).execute({ sessionID: root, prompt: { text } }),
    verify: runID => operator.verify({ runID }, rpcContext),
    async tool(name, input, role = "orchestrator") {
      const { content } = await tools.get(`swarm_${name}`).execute(input, { sessionID: sessionID(role) });
      const result = JSON.parse(content);
      if (name !== "context") {
        assert(content.length < 6000, `${name} must return a compact response`);
        assert.equal(result.history, undefined);
        assert.equal(result.candidate?.manifest, undefined);
        if (name !== "status") assert.equal(result.operation, name);
      }
      return result;
    },
    idle(role) {
      const session = sessions.get(sessionID(role));
      session.outcome = "succeeded";
      session.time.idle = Date.now();
      messages.get(session.id).push({
        type: "idle", id: `msg_idle_${role}_${active().round}`, outcome: session.outcome, time: { created: session.time.idle },
      });
    },
    async permission(role, action, resources, effect = "allow") {
      const event = { sessionID: sessionID(role), action, resources, effect };
      await hooks.get("permission:evaluate")(event);
      return event.effect;
    },
  };
}

async function webCommand(directory, file) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd: directory });
  git("add", ".");
  git("commit", "--allow-empty", "--no-gpg-sign", "-qm", "Commit plan");
  const checkout = await checkoutIdentity(directory);
  const revision = planRevision(file, await fs.stat(file));
  const branch = await branchState(directory);
  return `--web ${checkout}:${revision}:${branch.revision} --plan ${JSON.stringify(path.relative(directory, file))}`;
}

test("web launches guard the selected file across permission waits and enter normal plan review", async t => {
  const host = await pluginHost(t);
  const file = path.join(host.directory, "plans", "new plan.md");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, "# Original plan");
  await host.load();
  const initial = await webCommand(host.directory, file);
  const authorize = host.ctx.permission.assert;
  host.ctx.permission.assert = async input => {
    await authorize(input);
    if (input.action === "read") await fs.writeFile(file, "# Replacement plan");
  };
  await assert.rejects(host.command("swarm", initial), /selected plan changed/);
  assert.equal(host.active(), undefined);
  assert.equal(host.sessions.get(root).agent, "build");
  host.ctx.permission.assert = authorize;
  const next = await webCommand(host.directory, file);
  await fs.rename(file, `${file}.bak`);
  await fs.symlink(path.join(host.directory, "PLAN.md"), file);
  await assert.rejects(host.command("swarm", next), /Uncommitted changes/);
  assert.equal(host.prompts.length, 0);
  await fs.unlink(file);
  await fs.rename(`${file}.bak`, file);
  await host.command("swarm", await webCommand(host.directory, file));
  assert.equal(host.active().phase, "PLAN_REVIEW");
  assert.equal(host.active().plan.content, "# Replacement plan");
  assert.equal(host.active().requirements, "Implement the referenced plan.");
  assert.equal(host.sessions.get(root).agent, "orchestrator");
  assert.deepEqual(host.prompts.map(p => p.sessionID), [root]);
});

for (const action of ["read", "subagent"]) {
  test(`replacing the checkout while ${action} permission is pending cannot move a web launch`, async t => {
    const host = await pluginHost(t);
    const { directory } = host;
    const old = `${directory}-old`;
    const file = path.join(directory, "plans", "plan.md");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "# Same plan");
    const command = await webCommand(directory, file);
    const revision = planRevision(file, await fs.stat(file));
    await host.load();
    const authorize = host.ctx.permission.assert;
    host.ctx.permission.assert = async input => {
      await authorize(input);
      if (input.action !== action) return;
      host.ctx.permission.assert = authorize;
      await fs.rename(directory, old);
      t.after(() => fs.rm(old, { recursive: true, force: true }));
      execFileSync("git", ["init", "-q", directory]);
      await fs.rename(path.join(old, "plans"), path.join(directory, "plans"));
      assert.equal(planRevision(file, await fs.stat(file)), revision);
    };
    await assert.rejects(host.command("swarm", command),
      /selected checkout changed/);
    assert.equal(host.active(), undefined);
    assert.equal(host.prompts.length, 0);
  });
}

for (const change of ["branch", "untracked", "shared branch", "hidden index"]) {
  test(`web enrollment rejects ${change} changes while awaiting dispatch permission`, async t => {
    const host = await pluginHost(t);
    const file = path.join(host.directory, "plans/plan.md");
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "Plan");
    const command = await webCommand(host.directory, file);
    await host.load();
    const authorize = host.ctx.permission.assert;
    host.ctx.permission.assert = async input => {
      await authorize(input);
      if (input.action !== "subagent") return;
      host.ctx.permission.assert = authorize;
      const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
        { cwd: host.directory, encoding: "utf8" }).trim();
      if (change === "branch") git("switch", "-qc", "different");
      else if (change === "shared branch") {
        const linked = `${host.directory}-same-branch`;
        t.after(() => fs.rm(linked, { recursive: true, force: true }));
        git("worktree", "add", "-q", "--force", linked, git("branch", "--show-current"));
      } else if (change === "hidden index") {
        git("update-index", "--assume-unchanged", "PLAN.md");
        await fs.writeFile(path.join(host.directory, "PLAN.md"), "Hidden edit");
      } else await fs.writeFile(path.join(host.directory, "new.txt"), "new work");
    };
    const error = { branch: /branch or commit changed/, untracked: /Uncommitted changes/,
      "shared branch": /checked out more than once/, "hidden index": /assume-unchanged/ };
    await assert.rejects(host.command("swarm", command), error[change]);
    assert.equal(host.active(), undefined);
    assert.equal(host.prompts.length, 0);
  });
}

test("a stalled attention write does not hold later events on the workflow stream", { timeout: 5000 }, async t => {
  const host = await pluginHost(t);
  const start = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const secondWrite = Promise.withResolvers();
  host.ctx.event.subscribe = async function* ({ signal }) {
    await start.promise;
    for (const id of ["stalled", "next"]) {
      yield { id, type: "permission.asked", created: Date.now(), location: host.ctx.location, data: { sessionID: root } };
    }
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  };
  const set = host.ctx.storage.set;
  host.ctx.storage.set = async (key, value) => {
    if (key.endsWith("/stalled")) await stalled.promise;
    await set(key, value);
    if (key.endsWith("/next")) secondWrite.resolve();
  };
  await host.load({ deckRpc: {} });
  await host.command("swarm", "--plan PLAN.md");
  start.resolve();
  try { await secondWrite.promise; } finally { stalled.resolve(); }
});

test("manual orchestrator dispatch fails closed outside Git without changing ordinary sessions", async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-non-git-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let agent = "orchestrator";
  let before;
  const ctx = {
    location: { directory },
    tool: {
      hook: async (name, callback) => { if (name === "execute.before") before = callback; },
      transform: async () => { assert.fail("non-Git locations must not register controller tools"); },
    },
    session: { get: async () => ({ agent, location: { directory } }) },
  };
  assert.equal(await setup(ctx), undefined);
  await assert.rejects(before({ tool: "subagent", sessionID: root }), /owns all agent dispatch/);
  await before({ tool: "read", sessionID: root });
  agent = "build";
  await before({ tool: "subagent", sessionID: root });
});

test("report-only recovery restricts advertised tools, direct calls, and Code Mode", async t => {
  const f = await pluginHost(t);
  await f.load();
  const run = {
    id: "run_recovery", root, location: f.directory, phase: "REVIEWING", sessions: { "test-engineer": "ses_test" },
    jobs: [{ role: "test-engineer", kind: "report_only" }], history: [],
  };
  f.storage.set(f.key, run);
  const allowed = ["swarm_status", "swarm_context", "swarm_report"];
  const denied = ["shell", "read", "edit", "patch", "execute", "search", "playwright_browser_click",
    "ui_browser_browser_click", "subagent", "swarm_candidate", "arbitrary_mcp_tool"];
  const context = () => ({ sessionID: "ses_test", agent: "test-engineer", system: [],
    tools: Object.fromEntries([...allowed, ...denied].map(name => [name, {}])) });
  const event = context();
  await f.hooks.get("session:context")(event);
  assert.deepEqual(new Set(Object.keys(event.tools)), new Set(allowed));
  assert(event.system.some(part => part.text === reportOnlyInstructions));
  const before = f.hooks.get("tool:execute.before");
  for (const tool of denied) await assert.rejects(before({ sessionID: "ses_test", tool }), /report-only recovery/);
  for (const tool of allowed) await before({ sessionID: "ses_test", tool });
  await before({ sessionID: "ses_unrelated", tool: "execute" });
  for (const action of ["shell", "edit"]) assert.equal(await f.permission("test-engineer", action, ["*"]), "deny");
  run.jobs.push({ role: "test-engineer", kind: "work" });
  await before({ sessionID: "ses_test", tool: "execute" });
  const normal = context();
  await f.hooks.get("session:context")(normal);
  assert(normal.tools.execute);
  assert.equal(await f.permission("test-engineer", "shell", ["node --test"]), "allow");
});

test("the registered permission hook isolates reviewer browsers and preserves shell policy", async t => {
  const f = await pluginHost(t);
  await f.load();
  const roles = [...reviewers, uiReviewer];
  const run = { id: "run_checks", root, phase: "REVIEWING",
    sessions: Object.fromEntries(roles.map(role => [role, `ses_${role}`])), jobs: [] };
  f.storage.set(f.key, run);
  for (const role of roles) {
    const ui = role === uiReviewer;
    assert.equal(await f.permission(role, "playwright_browser_navigate", ["*"]), ui ? "deny" : "allow");
    assert.equal(await f.permission(role, "ui_browser_browser_navigate", ["*"]), ui ? "allow" : "deny");
    assert.equal(await f.permission(role, "edit", ["code.js"]), "deny");
    if (role === "test-engineer") {
      for (const resources of [["node --test"], ["npm test", "npx playwright install"], ["python3 -c 'print(1)'"]]) {
        for (const effect of ["allow", "ask", "deny"]) {
          assert.equal(await f.permission(role, "shell", resources, effect), effect);
        }
      }
    } else {
      for (const command of ["touch candidate", "git diff; touch candidate", "git diff --output=code.js",
        "git diff --ext-diff", "git status > code.js", "git log --output=code.js", "git diff -- --no-ext-diff --no-textconv"]) {
        assert.equal(await f.permission(role, "shell", [command]), "deny", `${role}: ${command}`);
      }
      for (const command of ["git status --short", "git log --oneline -5", "git diff --no-ext-diff --no-textconv --cached -- code.js"]) {
        assert.equal(await f.permission(role, "shell", [command]), "allow", command);
      }
    }
    run.jobs.push({ role, done: true });
    assert.equal(await f.permission(role, "shell", ["git status --short"]), "deny", "submission ends shell access");
  }
  run.jobs = [];
  run.phase = "TRIAGING";
  assert.equal(await f.permission("test-engineer", "shell", ["node --test"]), "deny");
});

test("deny-only dispatch preserves exact and blanket rules; invalid edits cannot disable recovery", async t => {
  const f = await pluginHost(t);
  const workflow = { version: 1, reviewers: {
    baseline: { required: true, description: "Baseline." },
    specialist: { required: false, description: "Specialist." },
  } };
  const rules = [
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "subagent", resource: "specialist", effect: "deny" },
    { action: "subagent", resource: "old-*", effect: "ask" },
  ];
  f.agents.get("orchestrator").permissions = structuredClone(rules);
  f.sessions.get(root).agent = "orchestrator";
  await f.load({ workflow });
  const savedRoles = ["baseline", "old-specialist"];
  const sessions = Object.fromEntries(savedRoles.map(role => [role, `ses_${role}`]));
  for (const [role, id] of Object.entries(sessions)) {
    f.sessions.set(id, { id, agent: role, parentID: root, location: { directory: f.directory }, time: {} });
  }
  f.storage.set(f.key, {
    id: "run_saved", root, location: f.directory, phase: "REVIEWING", round: 1, history: [], sessions,
    jobs: savedRoles.map(role => ({ role, sessionID: sessions[role], round: 1, sent: true, deadline: Date.now() + 60_000 })),
    selectedReviewers: ["old-specialist"], workflow: { version: 1, reviewers: {
      baseline: workflow.reviewers.baseline, "old-specialist": workflow.reviewers.specialist,
    } },
  });
  assert.deepEqual(f.agents.get("orchestrator").permissions, rules);
  for (const resource of ["baseline", "specialist", "old-specialist", "builder"]) {
    for (const effect of ["deny", "ask", "allow"]) {
      assert.equal(await f.permission("orchestrator", "subagent", [resource], effect), effect);
    }
  }
  for (const resources of [[], ["unconfigured"], ["baseline", "unconfigured"]]) {
    assert.equal(await f.permission("orchestrator", "subagent", resources), "deny");
  }
  assert.equal(await f.permission("old-specialist", "edit", ["code.js"]), "deny");
  assert.equal(await f.permission("old-specialist", "shell", ["touch code.js"]), "deny");
  assert.equal(await f.permission("old-specialist", "shell", ["git diff --no-ext-diff --no-textconv"]), "allow");
  await f.load({ readWorkflow: () => { throw new SyntaxError("Malformed workflow JSON"); } });
  assert.deepEqual(f.agents.get("orchestrator").permissions, rules);
  assert(f.commands.has("swarm-resume"));
  assert.equal(await f.permission("orchestrator", "subagent", ["old-specialist"], "ask"), "ask");
  const status = await f.tool("status", {});
  assert.equal(status.phase, "REVIEWING");
  assert.deepEqual(status.requiredReviewers, savedRoles);
  f.active().phase = "CANCELLED";
  await assert.rejects(f.tool("start", { task: "New task", plan: "PLAN.md" }), /Malformed workflow JSON/);
});

test("failed slash enrollment restores the previous agent and exposes its diagnostic after reload", async t => {
  const f = await pluginHost(t);
  await f.load();
  await assert.rejects(f.command("swarm", " "), /Usage:/);
  assert.equal(f.synthetics.length, 0);
  await assert.rejects(f.command("swarm", "--plan missing.md"), { code: "ENOENT" });
  assert.equal(f.sessions.get(root).agent, "build");
  assert.equal(f.storage.get(`${f.key}/planFailure`).kind, "filesystem");
  f.ctx.permission.assert = async () => { throw new Error("read denied"); };
  await assert.rejects(f.command("swarm", "--plan PLAN.md"), /read denied/);
  assert.equal(f.sessions.get(root).agent, "build");
  assert.match(f.synthetics.at(-1).text, /authorization.*PLAN.md/);
  await f.load();
  await f.command("swarm-plan-diagnostic");
  const diagnostic = JSON.parse(f.synthetics.at(-1).text);
  assert.equal(diagnostic.phase, "ENROLLMENT_FAILED");
  assert.equal(diagnostic.planReadFailure.error.message, "read denied");
  assert.equal(diagnostic.planReadFailure.policy.session.available, true);
  assert.equal(f.active(), undefined);
  assert.equal(f.prompts.length, 0);
});

test("slash resume saves the clarification and returns to the orchestrator before restarting work", async t => {
  const f = await pluginHost(t);
  await f.load();
  await f.command("swarm", "--plan PLAN.md Implement the task");
  await f.tool("plan", {
    request: f.active().planReview.request, decision: "ready", summary: "Plan reviewed", questions: [], answers: [],
  });
  const text = "Handle empty input.\nKeep the existing output format.";
  await assert.rejects(f.command("swarm-resume", text), /Only a blocked run can resume/);
  assert.equal(f.active().requirements, "Implement the task");
  f.idle("builder");
  await f.load();
  const blocked = f.active();
  assert.equal(blocked.phase, "BLOCKED");
  const promptCount = f.prompts.length;
  const files = [{ uri: "file:///fixture/example.md", name: "example.md" }];
  const skills = [{ id: "example" }];
  await f.commands.get("swarm-resume").execute({ sessionID: root, prompt: { text, files, skills } });

  const resumed = f.active();
  assert.equal(resumed.phase, "PLAN_REVIEW");
  assert.equal(resumed.round, blocked.round);
  assert.deepEqual(resumed.plan, blocked.plan);
  assert.notEqual(resumed.planReview.requirements, blocked.planReview.approved);
  assert.equal(resumed.history.filter(entry => entry.clarification === text).length, 1);
  const [handoff] = f.prompts.slice(promptCount);
  assert.equal(f.prompts.length, promptCount + 1);
  assert.equal(handoff.sessionID, root);
  assert.match(handoff.text, /Phase: PLAN_REVIEW/);
  assert.deepEqual(handoff.files, files);
  assert.deepEqual(handoff.skills, skills);
  assert.deepEqual(JSON.parse(f.synthetics.at(-1).text), statusView(resumed));

  await f.load();
  const page = await f.tool("context", { run: resumed.id, section: "requirements", cursor: "" });
  assert.equal(JSON.parse(page.text).requirements, `Implement the task\n\nUser clarification:\n${text}`);
  assert.equal(f.prompts.length, promptCount + 1, "reload must not resend the handoff");
});

for (const configured of [false, true]) {
  test(`slash enrollment wires ${configured ? "configured" : "default"} limits and candidate exclusions`, async t => {
    const common = JSON.parse(await fs.readFile(
      new URL("../../../../../../config/opencode/common.json", import.meta.url), "utf8"));
    const options = configured
      ? { ...common.plugins.find(entry => entry.package === "./plugins/swarm").options, maxSubagentRetries: 1 } : {};
    const f = await pluginHost(t, options);
    const timeouts = new Set();
    const wait = ControllerRuntime.prototype.wait;
    t.mock.method(ControllerRuntime.prototype, "wait", function (...args) {
      timeouts.add(this.timeout);
      return wait.apply(this, args);
    });
    await f.load({ now: () => 1000 });
    await f.command("swarm", "--plan PLAN.md Task");
    const run = f.active();
    assert.deepEqual(run.candidateIgnore, options.candidateIgnore ?? []);
    assert.equal(run.maxSubagentRetries, configured ? 1 : 3);
    assert.equal(run.maxRounds, options.maxRounds ?? 8);
    assert.equal(run.roundBudget, options.maxRounds ?? 8);
    assert.deepEqual([...timeouts], [configured ? 300_000 : 60_000]);
    const job = run.jobs.at(-1);
    assert.equal(job.deadline - job.created, (options.timeoutMinutes ?? 30) * 60_000);
  });
}

test("slash enrollment, exhausted resume and reloads complete a two-round repair and publish one report", async t => {
  const manifest = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "opencode-swarm");
  assert.equal(manifest.exports["."], "./index.ts");
  assert.equal(manifest.exports["./tui"], "./tui.ts");
  const f = await pluginHost(t, { maxRounds: 1 });
  const file = path.join(f.directory, "code.js");
  await fs.writeFile(file, "candidate\n");
  await f.load();
  const builderAgent = f.agents.get("builder");
  assert.equal(builderAgent.model, "profile-specific");
  assert.equal(builderAgent.system, f.agents.get("build").system);
  assert.equal(builderAgent.instructions, f.agents.get("build").instructions);
  assert.deepEqual(builderAgent.permissions, [...f.agents.get("build").permissions,
    { action: "subagent", resource: "*", effect: "deny" }]);
  await f.command("swarm", "--plan PLAN.md Implement the task");
  const run = f.active();
  assert.equal(run.phase, "PLAN_REVIEW");
  assert.equal(run.requirements, "Implement the task");
  assert.equal(f.sessions.get(root).title, "Swarm: Implement the task");
  assert.deepEqual(f.prompts.map(prompt => prompt.sessionID), [root]);
  for (const hint of ["/swarm-status", "btw:", "question:", "/swarm-resume", "/swarm-cancel"]) {
    assert(f.synthetics.at(-1).text.includes(hint), `startup help should identify ${hint}`);
  }
  await assert.rejects(f.command("swarm", "--plan PLAN.md Duplicate"), /already has an active run/);
  assert.equal(f.synthetics.length, 1);
  const context = { sessionID: root, agent: "orchestrator", system: [], tools: {} };
  await f.hooks.get("session:context")(context);
  assert(context.system.some(part => part.text === orchestratorInstructions));
  const requirements = await f.tool("context", { run: run.id, section: "requirements", cursor: "" });
  assert.match(JSON.parse(requirements.text).plan.content, /add guard regression tests/);
  await f.tool("plan", {
    request: run.planReview.request, decision: "ready", summary: "Plan reviewed", questions: [], answers: [],
  });
  assert.equal(f.sessions.get(run.sessions.builder).title, "builder: Implement the task");
  const before = structuredClone(f.active());
  const userMessage = (messageID, text) => f.hooks.get("session:prompt")({ sessionID: root, messageID, prompt: { text } });
  await userMessage("msg_side", " \tQUESTION: Why?");
  assert.deepEqual(f.active(), before);

  const owner = "adversarial-reviewer";
  const finding = {
    id: "missing-guard", severity: "major", kind: "defect", location: "code.js:1",
    description: "Missing guard", expected: "Handle empty input", actual: "Throws",
    reproduction: "Pass empty input", recommendation: "Add guard",
  };
  const findingID = `${owner}:${finding.id}`;
  const rounds = [];
  for (const round of [1, 2]) {
    const repair = round === 2;
    assert.equal(await f.permission("builder", "edit", ["code.js"]), "allow");
    await f.tool("candidate", {
      summary: repair ? "Fixed guard" : "Implementation", evidence: "Scripted checks",
      ui: repair ? { changes: "web", evidence: "Updated /settings error state" }
        : { changes: "none", evidence: "Parser only" },
      responses: repair ? [{ findingID, action: "fixed", reason: "Guard added" }] : [],
    }, "builder");
    assert.equal(await f.permission("builder", "edit", ["code.js"]), "deny");
    await assert.rejects(f.hooks.get("tool:execute.before")({
      tool: "subagent", sessionID: run.sessions.builder,
    }), /owns all agent dispatch/);
    const builderContext = {
      sessionID: run.sessions.builder, agent: "builder", system: [], tools: { edit: {}, swarm_status: {} },
    };
    await f.hooks.get("session:context")(builderContext);
    assert.deepEqual(Object.keys(builderContext.tools), ["swarm_status"]);
    f.idle("builder");
    await f.load();
    const candidate = f.active().candidate.id;
    const selection = {
      request: f.active().selectionRequest.id, candidate,
      decisions: [{ reviewer: uiReviewer, action: repair ? "invoke" : "skip",
        reason: repair ? "Visible error state" : "Parser only" }],
    };
    const permissions = f.agents.get("orchestrator").permissions;
    permissions.push({ action: "subagent", resource: "*", effect: "deny" });
    const unselected = structuredClone(f.active());
    await assert.rejects(f.tool("select", selection), /Dispatch denied/);
    assert.deepEqual(f.active(), unselected);
    permissions.pop();
    await f.tool("select", selection);
    const participants = repair ? [...reviewers, uiReviewer] : reviewers;
    assert.equal(f.active().sessions[uiReviewer] !== undefined, repair);
    const firstReviewer = f.active().sessions[owner];
    assert.equal(f.sessions.get(firstReviewer).title, `${owner}: Implement the task`);
    rounds.push({ candidate, summary: "Reviewed candidate.", reviewers: participants.map(reviewer => ({
      reviewer, summary: "Checked changes.", findings: ["Guard behavior verified."],
    })) });
    async function report(role, changes = {}) {
      await f.tool("report", { candidate, verdict: "approve", summary: "Reviewed", evidence: "Scripted review",
        findings: [], decisions: [], ...changes }, role);
      f.idle(role);
    }
    await report(owner, repair ? { decisions: [{ findingID, outcome: "resolved", reason: "Verified guard" }] }
      : { verdict: "changes_requested", findings: [finding] });
    await report("test-engineer");
    if (repair) await report(uiReviewer);
    await f.load();
    const reports = { run: run.id, section: "reports", cursor: "" };
    const own = await f.tool("context", reports, "test-engineer");
    assert.deepEqual(Object.keys(JSON.parse(own.text)), ["test-engineer"]);
    const upstream = await f.tool("context", reports, "specification-reviewer");
    assert(Object.hasOwn(JSON.parse(upstream.text), owner));
    await report("specification-reviewer");
    await f.load();
    if (!repair) {
      assert.equal(f.active().phase, "BLOCKED");
      assert.equal(f.active().maxRounds, 1);
      assert.equal(f.active().htmlReport, null);
      await f.command("swarm-resume");
      assert.equal(f.active().phase, "TRIAGING");
      assert.equal(f.active().maxRounds, 2);
      assert.equal(f.active().round, 1);
      assert.equal(JSON.parse(f.synthetics.at(-1).text).roundsRemaining, 1);
      assert.equal(await f.permission("builder", "edit", ["code.js"]), "deny");
      const triage = { request: f.active().triageRequest.id, candidate, summary: "Handle empty input",
        decisions: [{ findingID, action: "fix", reason: "Required guard" }] };
      await assert.rejects(f.tool("triage", triage, "builder"), /cannot perform/);
      await f.tool("triage", triage);
      await fs.writeFile(file, "fixed candidate\n");
    }
  }

  assert.equal((await f.tool("status", {})).phase, "REPORTING");
  assert.equal(f.opened.length, 0);
  assert.match(f.prompts.at(-1).text, /\bswarm_report_html\b/);
  const narrative = {
    request: f.active().reportRequest.id, candidate: rounds[1].candidate,
    title: "Guard implementation review", summary: "Fixed and verified the guard.", limitations: "Scripted fixture.",
    executiveSummary: { rounds, findings: "One resolved defect.", verification: "Checked empty input.", actions: "None." },
  };
  await assert.rejects(f.tool("report_html", narrative, "builder"), /cannot perform/);
  const result = await f.tool("report_html", narrative);
  assert.equal(result.phase, "APPROVED");
  assert.deepEqual(result.requiredReviewers, [...reviewers, uiReviewer]);
  assert.equal(path.dirname(result.htmlReport.path), path.join(f.directory, ".swarms"));
  const html = await fs.readFile(result.htmlReport.path, "utf8");
  assert.match(html, /Guard implementation review/);
  assert.match(html, /oc2-swarms verify &lt;run-id&gt;/);
  execFileSync("git", ["add", "-A"], { cwd: f.directory });
  await f.load();
  assert.equal((await f.tool("status", {})).phase, "APPROVED",
    "staging the owned report must preserve approval across reload");
  assert.equal((await f.verify(f.active().id)).status, "matches");
  await f.tool("report_html", narrative);
  assert.deepEqual(f.opened, [result.htmlReport.path]);
  const completed = structuredClone(f.active());
  await userMessage("msg_after", "Explain the review.");
  await f.load();
  assert.deepEqual(f.active(), completed);
  f.sessions.get(root).agent = "build";
  const buildContext = { sessionID: root, agent: "build", system: [], tools: {} };
  await f.hooks.get("session:context")(buildContext);
  assert.deepEqual(buildContext.system, []);
  const history = await f.ctx.session.context({ sessionID: root });
  assert(history.some(message => message.type === "synthetic"));
  assert(history.every(message => !message.text?.includes(orchestratorInstructions)),
    "ordinary Build history must not retain the orchestrator instructions");
  for (const action of ["edit", "shell"]) assert.equal(await f.permission("orchestrator", action, [file]), "allow");
  await f.hooks.get("tool:execute.before")({ tool: "subagent", sessionID: root });
  f.sessions.get(root).agent = "orchestrator";
  await fs.writeFile(file, "unreviewed change\n");
  await f.command("swarm-status");
  assert.deepEqual(JSON.parse(f.synthetics.at(-1).text), statusView(completed));
  assert(f.synthetics.at(-1).text.length < 6000);
  const verification = await f.verify(completed.id);
  assert.equal(verification.status, "changed");
  assert(verification.changes.some(change => change.path === path.basename(file)));
  assert.deepEqual(f.active(), completed);
});
