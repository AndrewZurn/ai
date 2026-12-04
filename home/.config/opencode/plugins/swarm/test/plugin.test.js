import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setup } from "../lib/plugin.js";
import { reviewers, reviewRounds, roundReviewers, uiReviewer } from "../lib/protocol.js";
import { packet, statusView } from "../lib/views.js";
import { orchestratorInstructions } from "../lib/instructions.js";
import { SwarmController } from "../lib/controller.js";
import { ControllerRuntime } from "../lib/runtime.js";

test("plugin package, entrypoint, and directory use the swarm identity", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "opencode-swarm");
  assert.equal(manifest.exports["."], "./index.ts");
  const entrypoint = await fs.readFile(new URL("../index.ts", import.meta.url), "utf8");
  assert.match(entrypoint, /id: "swarm"/);
  await assert.rejects(fs.access(new URL("../../review-gate", import.meta.url)), { code: "ENOENT" });
});

test("manual orchestrator dispatch fails closed outside Git without changing ordinary sessions", async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-non-git-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const hooks = new Map();
  let agent = "orchestrator";
  const ctx = {
    location: { directory },
    tool: {
      hook: async (name, callback) => hooks.set(name, callback),
      transform: async () => { assert.fail("non-Git locations must not register controller tools"); },
    },
    session: { get: async () => ({ agent, location: { directory } }) },
  };
  assert.equal(await setup(ctx), undefined);
  const before = hooks.get("execute.before");
  assert(before, "manual-dispatch guard must register before repository detection");
  await assert.rejects(before({ tool: "subagent", sessionID: "ses_outside" }), /owns all agent dispatch/);
  await before({ tool: "read", sessionID: "ses_outside" });
  agent = "build";
  await before({ tool: "subagent", sessionID: "ses_outside" });
});

test("standard instructions include reusable workflow policy without seeded-evaluation rules", () => {
  for (const requirement of [
    /Do not launch agents manually, waive required reviews, reset budgets automatically/,
    /submit another participant's candidate or report/,
    /All mandatory and selected reviewers must explicitly approve the same final candidate/,
    /read every specialist's saved description/,
    /in parallel/,
    /A clean first review can pass without a repair cycle/,
    /only the owning reviewer may verify a fix or accept\/reject dismissal/,
    /swarm_report_html.*reportRequest\.id.*candidate\.id/,
    /orchestrator must author a decision-focused executive summary/,
    /400–550 words \(2–3 minutes\)/,
    /must not exceed 600 words/,
    /cover every unique candidate in chronological order, including the final candidate/,
    /overlapping reviewer reports are not necessarily distinct defects/,
    /Review approval is not deployment readiness/,
    /<repository-root>\/\.swarms\/.*opens it in the web browser/,
    /Completion requires the controller's APPROVED state with htmlReport\.path/,
    /final response must link htmlReport\.path.*candidate ID, review rounds, test evidence.*limitations/,
    /Do not claim checks that were not run/,
    /use \/swarm-status rather than a conversational status question/,
    /plan file is read once at enrollment/,
    /do not reopen or reauthorize the source file/,
    /Messages starting with btw: or question:.*case-insensitive.*leading whitespace.*side questions in every phase/,
    /answer without changing the plan, requirements, approvals, or workflow state/,
    /Do not treat them as implementation requests or clarification answers/,
    /After implementation starts and before completion, new ordinary messages.*invalidate current approvals.*block the workflow/,
    /After APPROVED, ordinary messages leave the completed run unchanged/,
    /start a new \/swarm --plan <path> for follow-up work/,
    /\/swarm-resume after clarification/,
    /Wait for plugin notifications rather than polling/,
  ]) assert.match(orchestratorInstructions, requirement);
  assert.doesNotMatch(orchestratorInstructions,
    /unchanged seed|seeded baseline|at least one genuine|evaluation failure/i);
});

test("report-only recovery restricts model tools and rejects stale direct and Code Mode calls", async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-report-only-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: directory });
  const storage = new Map();
  const hooks = new Map();
  const recovered = Promise.withResolvers();
  const hook = domain => async (name, callback) => hooks.set(`${domain}:${name}`, callback);
  const ctx = {
    location: { directory }, options: {},
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    agent: { transform: async () => {} },
    tool: { transform: async () => {}, hook: hook("tool") },
    command: { transform: async () => {} },
    permission: { hook: hook("permission") },
    session: {
      hook: hook("session"),
      get: async () => ({ agent: "test-engineer", location: { directory } }),
    },
    event: { subscribe: ({ signal }) => (async function* () {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    })() },
  };
  const cleanup = await setup(ctx, { onRecovery: recovered.resolve });
  t.after(cleanup);
  await recovered.promise;
  const gate = new SwarmController(ctx, directory);
  const run = {
    id: "run_report_only", root: "ses_root", location: directory, phase: "REVIEWING",
    sessions: { "test-engineer": "ses_test" }, candidate: { id: "1:candidate" },
    jobs: [{ role: "test-engineer", kind: "report_only" }], history: [],
  };
  storage.set(gate.key, structuredClone(run));
  const tools = [
    "swarm_status", "swarm_context", "swarm_report", "shell", "read", "edit", "patch",
    "execute", "search", "playwright_browser_click", "ui_browser_browser_click",
    "subagent", "swarm_candidate", "arbitrary_mcp_tool",
  ];
  const event = {
    sessionID: "ses_test", agent: "test-engineer", system: [],
    tools: Object.fromEntries(tools.map(name => [name, {}])),
  };
  await hooks.get("session:context")(event);
  assert.deepEqual(Object.keys(event.tools), ["swarm_status", "swarm_context", "swarm_report"]);
  assert(event.system.some(part => part.text.includes("Do not restart review")));
  const before = hooks.get("tool:execute.before");
  for (const tool of tools.slice(3)) {
    await assert.rejects(before({ sessionID: "ses_test", tool }), /report-only recovery permits only/);
  }
  for (const tool of tools.slice(0, 3)) await before({ sessionID: "ses_test", tool });
  for (const action of ["shell", "edit"]) {
    const permission = { sessionID: "ses_test", action, resources: ["*"], effect: "allow" };
    await hooks.get("permission:evaluate")(permission);
    assert.equal(permission.effect, "deny");
  }
  await before({ sessionID: "ses_unrelated", tool: "execute" });
  // A later full review restores the normal tools without relaxing agent permissions.
  run.jobs.push({ role: "test-engineer", kind: "work" });
  storage.set(gate.key, structuredClone(run));
  await before({ sessionID: "ses_test", tool: "execute" });
  const normal = { ...event, system: [], tools: Object.fromEntries(tools.map(name => [name, {}])) };
  await hooks.get("session:context")(normal);
  assert(normal.tools.execute);
  const permission = { sessionID: "ses_test", action: "shell", resources: ["node --test"], effect: "allow" };
  await hooks.get("permission:evaluate")(permission);
  assert.equal(permission.effect, "allow");
});

test("reporting handoff asks the orchestrator for the structured summary and complete history", async () => {
  const prompt = packet({
    id: "run_test", phase: "REPORTING", directory: "/repo", candidate: { id: "1:candidate" },
    reports: {}, findings: [], context: [], history: [],
  }, "orchestrator");
  for (const text of [
    "executiveSummary.rounds", "exact ID", "two short storytelling sentences",
    "nonempty array", "executiveSummary.findings", "executiveSummary.verification",
    "limitations", "executiveSummary.actions", "full recorded history",
    "distinguishing builder claims from independent reviewer execution",
    "Replace general round bullets with a reviewers array",
    "one concise line", "each reviewer's own findings", "no report recorded",
  ]) assert(prompt.includes(text), text);
  const agent = await fs.readFile(new URL("../../../agents/orchestrator.md", import.meta.url), "utf8");
  assert.match(agent, /executiveSummary\.rounds/);
  assert.match(agent, /600-word prose limit/);
});

test("deny-only dispatch preserves exact and blanket rules; invalid edits cannot disable recovery", async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-custom-plugin-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: directory });
  const workflow = { version: 1, reviewers: {
    baseline: { required: true, description: "Review baseline concerns." },
    specialist: { required: false, description: "Review specialist concerns." },
  } };
  const storage = new Map();
  const hooks = new Map();
  const basePermissions = [
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "subagent", resource: "specialist", effect: "deny" },
    { action: "subagent", resource: "old-*", effect: "ask" },
  ];
  let orchestrator = { permissions: structuredClone(basePermissions) };
  const tools = new Map();
  const commands = new Map();
  const ctx = {
    location: { directory }, options: {},
    storage: {
      get: async key => structuredClone(storage.get(key)),
      set: async (key, value) => storage.set(key, structuredClone(value)),
    },
    agent: { transform: async callback => callback({
      get: id => id === "orchestrator" ? orchestrator : undefined,
      update: (id, update) => update(orchestrator),
    }) },
    tool: { transform: async callback => callback({ add: tool => tools.set(tool.name, tool) }), hook: async () => {} },
    command: { transform: async callback => callback({ add: command => commands.set(command.name, command) }) },
    permission: { hook: async (name, callback) => hooks.set(name, callback) },
    session: {
      hook: async () => {},
      get: async () => ({ agent: "orchestrator", location: { directory } }),
    },
    event: { subscribe: ({ signal }) => (async function* () {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    })() },
  };
  const gate = new SwarmController(ctx, directory, { workflow });
  storage.set(gate.key, {
    root: "ses_root", location: directory, phase: "REVIEWING", jobs: [], candidate: null,
    sessions: { "old-specialist": "ses_old" }, history: [],
    selectedReviewers: ["old-specialist"],
    workflow: { version: 1, reviewers: {
      baseline: { required: true, description: "Review baseline concerns." },
      "old-specialist": { required: false, description: "Review old specialist concerns." },
    } },
  });
  let cleanup = await setup(ctx, { workflow });
  t.after(() => cleanup());
  assert.deepEqual(orchestrator.permissions, basePermissions, "resolved permissions are not rewritten");
  for (const resource of ["baseline", "specialist", "old-specialist", "builder"]) {
    for (const effect of ["deny", "ask", "allow"]) {
      const event = { sessionID: "ses_root", action: "subagent", resources: [resource], effect };
      await hooks.get("evaluate")(event);
      assert.equal(event.effect, effect, `${resource}: preserve ${effect}, including blanket decisions`);
    }
  }
  for (const resources of [[], ["unconfigured"], ["baseline", "unconfigured"]]) {
    const event = { sessionID: "ses_root", action: "subagent", resources, effect: "allow" };
    await hooks.get("evaluate")(event);
    assert.equal(event.effect, "deny");
  }
  for (const [action, resources, expected] of [
    ["edit", ["code.js"], "deny"],
    ["shell", ["touch code.js"], "deny"],
    ["shell", ["git diff --no-ext-diff --no-textconv"], "allow"],
  ]) {
    const event = { sessionID: "ses_old", action, resources, effect: "allow" };
    await hooks.get("evaluate")(event);
    assert.equal(event.effect, expected);
  }
  await cleanup();
  orchestrator = { permissions: structuredClone(basePermissions) };
  // Simulate unreadable/malformed external JSON without changing the checkout.
  cleanup = await setup(ctx, { readWorkflow: () => { throw new SyntaxError("Malformed workflow JSON"); } });
  assert(tools.has("swarm_status"), "tools still register with malformed new configuration");
  assert(commands.has("swarm-resume"), "recovery controls remain available");
  assert.deepEqual(orchestrator.permissions, basePermissions,
    "saved reviewer permissions remain untouched without trusting the invalid new configuration");
  const recoveredDispatch = {
    sessionID: "ses_root", action: "subagent", resources: ["old-specialist"], effect: "ask",
  };
  await hooks.get("evaluate")(recoveredDispatch);
  assert.equal(recoveredDispatch.effect, "ask", "saved reviewer membership survives invalid edits");
  const status = JSON.parse((await tools.get("swarm_status").execute({}, { sessionID: "ses_root" })).content);
  assert.equal(status.phase, "REVIEWING");
  assert.deepEqual(status.requiredReviewers, ["baseline", "old-specialist"]);
  const stored = storage.get(gate.key);
  stored.phase = "CANCELLED";
  await assert.rejects(tools.get("swarm_start").execute({
    task: "New task", plan: "PLAN.md",
  }, { sessionID: "ses_root" }), /Malformed workflow JSON/);
});

for (const uiChanges of ["none", "web"]) {
  test(`registers V2 APIs, permissions, and a complete scripted run (${uiChanges} UI)`,
    t => scriptedRun(t, uiChanges));
}

async function scriptedRun(t, uiChanges) {
  const common = JSON.parse(await fs.readFile(
    new URL("../../../../../../config/opencode/common.json", import.meta.url), "utf8"));
  const configured = uiChanges === "web";
  const options = configured
    ? { ...common.plugins.find(entry => entry.package === "./plugins/swarm").options, maxSubagentRetries: 1 } : {};
  const turnTimeout = configured ? 60 * 60_000 : 30 * 60_000;
  const operationTimeout = configured ? 300_000 : 60_000;
  const operationTimeouts = [];
  const wait = ControllerRuntime.prototype.wait;
  t.mock.method(ControllerRuntime.prototype, "wait", function (...args) {
    operationTimeouts.push(this.timeout);
    return wait.apply(this, args);
  });
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-plugin-test-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: directory });
  await fs.writeFile(path.join(directory, "code.js"), "candidate\n");
  await fs.writeFile(path.join(directory, "PLAN.md"), "Implement the task and add guard regression tests.\n");
  const state = new Map();
  const tools = new Map();
  const commands = new Map();
  const hooks = new Map();
  const sessions = new Map([["ses_root", {
    id: "ses_root", agent: "build", location: { directory }, time: {},
    permissions: [{ action: "shell", resource: "*", effect: "allow" }],
  }]]);
  const messages = new Map([["ses_root", [{
    type: "user", text: "Original acceptance criteria", id: "msg_original",
  }]]]);
  const agents = new Map([
    ["build", { system: undefined, instructions: "Build instructions", permissions: [
      { action: "edit", resource: "*", effect: "ask" },
    ] }],
    ["builder", { system: "placeholder", model: "profile-specific" }],
    ["orchestrator", { permissions: [] }],
  ]);
  const prompts = [];
  const synthetics = [];
  const openedReports = [];
  const hook = domain => async (name, callback) => { hooks.set(`${domain}:${name}`, callback); };
  let subscriber;
  const ctx = {
    location: { directory }, options,
    storage: {
      get: async key => structuredClone(state.get(key)),
      set: async (key, value) => { state.set(key, structuredClone(value)); },
    },
    agent: {
      get: async ({ agentID }) => ({ id: agentID, description: `Reviews ${agentID} concerns.` }),
      transform: async callback => callback({
        get: id => agents.get(id), update: (id, update) => update(agents.get(id)),
      }),
    },
    permission: {
      assert: async ({ sessionID, agent, action, resources }) => {
        const rules = [...(agents.get(agent)?.permissions ?? []), ...(sessions.get(sessionID)?.permissions ?? [])];
        const matches = (pattern, value) => pattern === "*" || pattern === value;
        for (const resource of resources) {
          const rule = rules.findLast(rule => matches(rule.action, action) && matches(rule.resource, resource));
          const event = { sessionID, action, resources: [resource], effect: rule?.effect ?? "allow" };
          await hooks.get("permission:evaluate")(event);
          if (event.effect === "deny") throw new Error(`Dispatch denied: ${resource}`);
        }
      },
      hook: hook("permission"),
    },
    tool: {
      transform: async callback => callback({ add: tool => tools.set(tool.name, tool) }),
      hook: hook("tool"),
    },
    command: { transform: async callback => callback({ add: command => commands.set(command.name, command) }) },
    event: {
      subscribe: ({ signal }) => {
        subscriber = { signal };
        return (async function* () {
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        })();
      },
    },
    session: {
      hook: hook("session"),
      get: async ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      context: async ({ sessionID }) => structuredClone(messages.get(sessionID) ?? []),
      update: async ({ sessionID, title }) => { sessions.get(sessionID).title = title; },
      create: async input => {
        if (!sessions.has(input.id)) sessions.set(input.id, {
          ...input, location: { directory }, time: {},
        });
        return sessions.get(input.id);
      },
      switchAgent: async ({ sessionID, agent }) => { sessions.get(sessionID).agent = agent; },
      prompt: async input => {
        // In real V2 the prompt hook runs during admission, inside dispatch.
        // This also proves that the internal-prompt bypass cannot deadlock.
        await hooks.get("session:prompt")({
          sessionID: input.sessionID, messageID: input.id, prompt: { text: input.text },
          metadata: input.metadata,
        });
        prompts.push(input);
        if (!messages.has(input.sessionID)) messages.set(input.sessionID, []);
        messages.get(input.sessionID).push({ ...input, type: "user" });
      },
      synthetic: async input => {
        synthetics.push(structuredClone(input));
        if (!messages.has(input.sessionID)) messages.set(input.sessionID, []);
        messages.get(input.sessionID).push({ ...structuredClone(input), type: "synthetic" });
      },
      interrupt: async () => {},
    },
  };
  const configure = async () => {
    const recovered = Promise.withResolvers();
    const cleanup = await setup(ctx, {
      openReport: async file => { openedReports.push(file); },
      onRecovery: recovered.resolve,
    });
    await recovered.promise;
    return cleanup;
  };
  const cleanup = await configure();
  t.after(cleanup);
  assert.equal(tools.size, 9);
  assert.deepEqual([...commands.keys()], ["swarm", "swarm-plan-diagnostic", "swarm-status", "swarm-resume", "swarm-cancel"]);
  assert.equal(agents.get("builder").system, undefined);
  assert.equal(agents.get("builder").model, "profile-specific");
  assert.equal(agents.get("builder").instructions, "Build instructions");
  assert.deepEqual(agents.get("builder").permissions.at(-1),
    { action: "subagent", resource: "*", effect: "deny" });
  assert.deepEqual(agents.get("orchestrator").permissions,
    [], "plugin transforms do not rewrite orchestrator permissions");

  await assert.rejects(commands.get("swarm").execute({
    sessionID: "ses_root", prompt: { text: " " },
  }), /Usage:/);
  assert.equal(sessions.get("ses_root").agent, "build");
  assert.equal(synthetics.length, 0);
  await assert.rejects(commands.get("swarm").execute({
    sessionID: "ses_root", prompt: { text: "--plan missing.md" },
  }), { code: "ENOENT" });
  assert.equal(sessions.get("ses_root").agent, "build", "a missing plan must restore the previous agent");
  assert.equal(state.size, 1, "failed preflight saves only its diagnostic, not a run");
  assert.equal([...state.values()][0].kind, "filesystem");
  assert([...state.keys()][0].endsWith("/planFailure"));
  assert.equal(prompts.length, 0);
  const authorize = ctx.permission.assert;
  ctx.permission.assert = async () => { throw new Error("read denied"); };
  await assert.rejects(commands.get("swarm").execute({
    sessionID: "ses_root", prompt: { text: "--plan PLAN.md" },
  }), /read denied/);
  ctx.permission.assert = authorize;
  assert.equal(sessions.get("ses_root").agent, "build", "read denial must restore the previous agent");
  assert.equal(state.size, 1);
  assert.equal([...state.values()][0].kind, "authorization");
  assert.equal(synthetics.length, 2, "preflight failures explain the attempted read without starting a model");
  assert.match(synthetics[1].text, /authorization.*PLAN.md/);
  await cleanup();
  const diagnosticReloadCleanup = await configure();
  t.after(diagnosticReloadCleanup);
  await commands.get("swarm-plan-diagnostic").execute({ sessionID: "ses_root" });
  const diagnostic = JSON.parse(synthetics.at(-1).text);
  assert.equal(diagnostic.phase, "ENROLLMENT_FAILED");
  assert.equal(diagnostic.planReadFailure.error.message, "read denied");
  assert.equal(diagnostic.planReadFailure.policy.session.available, true);
  assert.equal(prompts.length, 0, "inspection does not create a model turn or run");
  synthetics.length = 0;
  await commands.get("swarm").execute({
    sessionID: "ses_root", prompt: { text: "--plan PLAN.md Implement the task", files: [], skills: [] },
  });
  const active = () => [...state.entries()].find(([key]) => key.endsWith("/active"))[1];
  assert.equal(active().maxSubagentRetries, configured ? 1 : 3);
   const invoke = async (name, input, sessionID) => {
     const output = (await tools.get(`swarm_${name}`).execute(input, { sessionID })).content;
     const result = JSON.parse(output);
     if (name !== "context") {
       assert(output.length < 6000, `${name} must return a compact response`);
       assert.equal(result.history, undefined);
       assert.equal(result.candidate?.manifest, undefined);
       if (name !== "status") assert.equal(result.operation, name);
     }
     return result;
   };
  const select = async () => {
    assert.equal(active().phase, "SELECTING");
    const input = {
      request: active().selectionRequest.id, candidate: active().candidate.id,
      decisions: [{
        reviewer: uiReviewer, action: uiChanges === "none" ? "skip" : "invoke",
        reason: uiChanges === "none" ? "No UI changes need design review." : "Settings changes need usability review.",
      }],
    };
    const before = structuredClone(active());
    agents.get("orchestrator").permissions.push({ action: "subagent", resource: "*", effect: "deny" });
    await assert.rejects(invoke("select", input, "ses_root"), /Dispatch denied/);
    assert.deepEqual(active(), before, "a later blanket deny prevents all review dispatch without changing state");
    agents.get("orchestrator").permissions.pop();
    await invoke("select", input, "ses_root");
    if (uiChanges !== "none") {
      assert(sessions.has(active().sessions[uiReviewer]));
      assert(active().jobs.filter(job => job.round === active().round && reviewers.includes(job.role))
        .every(job => !job.finished),
        "UI reviewer is dispatched before any baseline reviewer finishes");
    }
  };
  const finishUI = async cleanup => {
    if (uiChanges === "none") {
      assert.equal(active().sessions[uiReviewer], undefined);
      return cleanup;
    }
    assert.equal(active().phase, "REVIEWING");
    const sessionID = active().sessions[uiReviewer];
    assert.equal(active().jobs.at(-1).role, uiReviewer);
    assert(active().jobs.filter(job => reviewers.slice(0, 2).includes(job.role)).every(job => job.finished));
    for (const [action, resources, expected] of [
      ["edit", ["code.js"], "deny"],
      ["shell", ["touch candidate"], "deny"],
      ["shell", ["git diff --no-ext-diff --no-textconv -- code.js"], "allow"],
    ]) {
      const event = { sessionID, action, resources, effect: "allow" };
      await hooks.get("permission:evaluate")(event);
      assert.equal(event.effect, expected);
    }
    await invoke("report", {
      candidate: active().candidate.id, verdict: "approve", summary: "UI verified",
      evidence: "Scripted Playwright MCP review evidence", findings: [], decisions: [],
    }, sessionID);
    assert.equal(active().phase, "REVIEWING", "specification review still needs the saved UI evidence");
    messages.get(sessionID).push({
      type: "idle", id: `msg_ui_${active().round}`, outcome: "succeeded",
      time: { created: Date.now() },
    });
    await cleanup();
    const nextCleanup = await configure();
    t.after(nextCleanup);
    return nextCleanup;
  };
  const finishSpecification = async cleanup => {
    const role = "specification-reviewer";
    const job = active().jobs.at(-1);
    assert.equal(job.role, role);
    assert.equal(job.round, active().round);
    assert.equal(Boolean(job.finished), false);
    const dependencies = uiChanges === "none" ? reviewers.slice(0, 2) : [...reviewers.slice(0, 2), uiReviewer];
    const page = await invoke("context", {
      run: active().id, section: "reports", cursor: "",
    }, active().sessions[role]);
    assert.deepEqual(Object.keys(JSON.parse(page.text)), dependencies);
    await invoke("report", {
      candidate: active().candidate.id, verdict: "approve", summary: "Requirements reconciled",
      evidence: "Reconciled the candidate and recorded independent peer evidence.",
      findings: [], decisions: [],
    }, active().sessions[role]);
    assert.equal(active().phase, "REVIEW_HANDOFF");
    messages.get(active().sessions[role]).push({
      type: "idle", id: `msg_specification_${active().round}`, outcome: "succeeded",
      time: { created: Date.now() },
    });
    await cleanup();
    const nextCleanup = await configure();
    t.after(nextCleanup);
    return nextCleanup;
  };
  const run = active();
  assert.deepEqual(run.candidateIgnore, options.candidateIgnore ?? [],
    "plugin options reach enrollment and are saved with the run");
  assert(operationTimeouts.length > 0);
  assert(operationTimeouts.every(timeout => timeout === operationTimeout),
    "plugin options reach the bounded controller operations in milliseconds");
  const assertDeadline = job => {
    assert(job.deadline >= job.created + turnTimeout);
    assert(job.deadline <= Date.now() + turnTimeout);
  };
  assertDeadline(run.jobs.at(-1));
  assert.equal(run.requirements, "Implement the task", "policy must not alter task requirements");
  assert.equal(sessions.get("ses_root").title, "Swarm: Implement the task",
    "the slash command names the main swarm session without an agent-generated title");
  assert.equal(run.phase, "PLAN_REVIEW", "builder must wait for plan review");
  assert.equal(synthetics.length, 1);
  assert.equal(synthetics[0].sessionID, "ses_root");
  assert.match(synthetics[0].text, /\/swarm-status checks progress/);
  assert.match(synthetics[0].text, /btw: or question:/);
  assert.match(synthetics[0].text, /ordinary messages pause the workflow/);
  assert.match(synthetics[0].text, /After APPROVED, ordinary messages leave the completed run unchanged/);
  assert.match(synthetics[0].text, /\/swarm-resume.*\/swarm-cancel/);
  assert(!synthetics[0].text.includes(orchestratorInstructions),
    "persistent startup help must not retain the agent-only workflow policy");
  const initialContext = { sessionID: "ses_root", agent: "orchestrator", system: [], tools: {} };
  await hooks.get("session:context")(initialContext);
  assert(initialContext.system.some(part => part.text === orchestratorInstructions),
    "the command-selected orchestrator receives the full workflow instructions");
  await assert.rejects(commands.get("swarm").execute({
    sessionID: "ses_root", prompt: { text: "--plan PLAN.md Attempt duplicate enrollment" },
  }), /already has an active run/);
  assert.equal(synthetics.length, 1, "failed enrollment does not emit another startup message");
  assert.equal(active().requirements, run.requirements);
  assert.equal(prompts.length, 1, "only the orchestrator receives the plan at enrollment");
  assert.equal(prompts[0].sessionID, "ses_root");
  assert.match(prompts[0].text, /swarm_context/);
  const requirements = await invoke("context", {
    run: run.id, section: "requirements", cursor: "",
  }, "ses_root");
  assert.match(requirements.text, /Implement the task and add guard regression tests/);
  assert.equal(requirements.nextCursor, null);
  await invoke("plan", {
    request: active().planReview.request, decision: "ready",
    summary: "The provided plan defines the implementation and regression checks.",
    questions: [], answers: [],
  }, "ses_root");
  assertDeadline(active().jobs.findLast(job => job.role === "builder"));
  assert.equal(await fs.readFile(path.join(directory, "PLAN.md"), "utf8"),
    "Implement the task and add guard regression tests.\n", "plan review leaves the supplied file unchanged");
  const builder = run.sessions.builder;
  assert.equal(sessions.get(builder).title, "builder: Implement the task");
  assert.equal(prompts.length, 2);
  assert.equal(sessions.get("ses_root").agent, "orchestrator");
  const beforeSideQuestions = structuredClone(active());
  for (const [index, text] of ["btw: Why this approach?", " \tQUESTION: What happens next?"].entries()) {
    const event = {
      sessionID: "ses_root", messageID: `msg_side_question_${index}`,
      prompt: { text },
    };
    await hooks.get("session:prompt")(event);
    assert.equal(event.prompt.text, text, "side questions must remain available to the chat");
    assert.deepEqual(active(), beforeSideQuestions, "side questions must not change the active run");
    assert.equal(prompts.length, 2, "side questions must not dispatch blocker notifications");
  }
  const denied = { sessionID: builder, action: "edit", effect: "allow" };
  await hooks.get("permission:evaluate")(denied);
  assert.equal(denied.effect, "allow");
  await invoke("candidate", {
    summary: "Complete", evidence: "Checks passed", responses: [],
    ui: { changes: uiChanges, evidence: uiChanges === "none"
      ? "No user interface changes" : "Changed /settings. URL: http://localhost:3000/settings" },
  }, builder);
  await hooks.get("permission:evaluate")(denied);
  assert.equal(denied.effect, "deny");
  await assert.rejects(hooks.get("tool:execute.before")({
    tool: "subagent", sessionID: builder,
  }), /owns all agent dispatch/);
  const context = { sessionID: builder, agent: "builder", system: [], tools: { edit: {}, swarm_status: {} } };
  await hooks.get("session:context")(context);
  assert.deepEqual(Object.keys(context.tools), ["swarm_status"]);
  sessions.get(builder).outcome = "succeeded";
  sessions.get(builder).time.idle = Date.now() + 1000;
  messages.get(builder).push({
    type: "idle", id: "msg_builder_idle", outcome: "succeeded", time: { created: Date.now() },
  });
  // Recovery in a freshly loaded adapter is the same path used by the event consumer.
  await diagnosticReloadCleanup();
  const reloadedCleanup = await configure();
  t.after(reloadedCleanup);
  assert(subscriber.signal);
  await select();
  assert.equal(active().phase, "REVIEWING");
  const testSession = run.sessions["test-engineer"];
  for (const resources of [
    ["node --test test/*.test.js"],
    ["npm test", "npx playwright install"],
    ["python3 -c 'print(1)'"],
    ["git status --short"],
  ]) {
    for (const effect of ["allow", "ask", "deny"]) {
      const event = { sessionID: testSession, action: "shell", resources, effect };
      await hooks.get("permission:evaluate")(event);
      assert.equal(event.effect, effect, `test engineer must preserve ${effect}: ${resources}`);
      assert.equal(event.message, undefined, "no unconditional exploratory approval prompt");
    }
  }
  const testEdit = {
    sessionID: testSession, action: "edit", resources: ["code.js"], effect: "allow",
  };
  await hooks.get("permission:evaluate")(testEdit);
  assert.equal(testEdit.effect, "deny", "local testing does not grant candidate edit access");
  for (const [role, action, expected] of [
    ["test-engineer", "ui_browser_browser_navigate", "deny"],
    ["test-engineer", "playwright_browser_navigate", "allow"],
    ...(uiChanges === "none" ? [] : [
      [uiReviewer, "playwright_browser_navigate", "deny"],
      [uiReviewer, "ui_browser_browser_navigate", "allow"],
    ]),
  ]) {
    const event = { sessionID: active().sessions[role], action, resources: ["*"], effect: "allow" };
    await hooks.get("permission:evaluate")(event);
    assert.equal(event.effect, expected, `${role}: ${action}`);
  }
  for (const role of ["adversarial-reviewer", "specification-reviewer"]) {
    for (const command of [
      "touch candidate", "git diff; touch candidate", "git diff --output=code.js",
      "git diff --ext-diff", "git status > code.js", "git log --output=code.js",
      "git diff -- --no-ext-diff --no-textconv",
    ]) {
      const event = { sessionID: run.sessions[role], action: "shell",
        resources: [command], effect: "allow" };
      await hooks.get("permission:evaluate")(event);
      assert.equal(event.effect, "deny", `${role}: ${command}`);
    }
    for (const command of ["git status --short", "git log --oneline -5",
      "git diff --no-ext-diff --no-textconv --cached -- code.js"]) {
      const event = { sessionID: run.sessions[role], action: "shell",
        resources: [command], effect: "allow" };
      await hooks.get("permission:evaluate")(event);
      assert.equal(event.effect, "allow", command);
    }
  }
  for (const role of reviewers.slice(0, 2)) {
    await invoke("report", {
      candidate: active().candidate.id,
      verdict: role === reviewers[0] ? "changes_requested" : "approve",
      summary: role === reviewers[0] ? "Missing guard" : "No findings",
      evidence: "Scripted review evidence",
      findings: role === reviewers[0] ? [{
        id: "missing-guard", severity: "major", kind: "defect", location: "code.js:1",
        description: "Missing guard", expected: "Handle empty input", actual: "Throws",
        reproduction: "Pass empty input", recommendation: "Add guard and regression test",
      }] : [],
      decisions: [],
    }, run.sessions[role]);
    const afterReport = {
      sessionID: run.sessions[role], action: "shell",
      resources: ["node --test test/*.test.js"], effect: "allow",
    };
    await hooks.get("permission:evaluate")(afterReport);
    assert.equal(afterReport.effect, "deny", "review submission ends shell access");
    sessions.get(run.sessions[role]).time.idle = Date.now() + 2000;
    messages.get(run.sessions[role]).push({
      type: "idle", id: `msg_${role}_idle`, outcome: "succeeded",
      time: { created: Date.now() },
    });
  }
  // Restart recovers completed evidence producers before dispatching specification review.
  await reloadedCleanup();
  let finalCleanup = await configure();
  t.after(finalCleanup);
  finalCleanup = await finishUI(finalCleanup);
  finalCleanup = await finishSpecification(finalCleanup);
  assert.equal(active().phase, "TRIAGING");
  const inactiveTestShell = {
    sessionID: testSession, action: "shell",
    resources: ["node --test test/*.test.js"], effect: "allow",
  };
  await hooks.get("permission:evaluate")(inactiveTestShell);
  assert.equal(inactiveTestShell.effect, "deny", "test access is limited to active review");
  const triageJob = active().jobs.at(-1);
  assert.equal(triageJob.role, "orchestrator");
  assert.equal(triageJob.kind, "triage");
  await hooks.get("permission:evaluate")(denied);
  assert.equal(denied.effect, "deny", "builder cannot edit before orchestrator triage");
  const rootContext = { sessionID: "ses_root", agent: "orchestrator", system: [], tools: {} };
  await hooks.get("session:context")(rootContext);
  assert(rootContext.system.some(part => part.text.includes("swarm_triage")));
  assert(rootContext.system.some(part => part.text === orchestratorInstructions),
    "instructions remain present after plugin reload and state transitions");
  const findingID = active().findings[0].id;
  const decision = {
    request: active().triageRequest.id, candidate: active().candidate.id,
    summary: "The failure is valid; add the required guard",
    decisions: [{ findingID, action: "fix", reason: "Requirement explicitly covers empty input" }],
  };
  await assert.rejects(invoke("triage", decision, builder), /cannot perform/);
  await invoke("triage", decision, "ses_root");
  const builderEdit = { sessionID: builder, action: "edit", resources: ["code.js"], effect: "allow" };
  await hooks.get("permission:evaluate")(builderEdit);
  assert.equal(builderEdit.effect, "allow");
  await fs.writeFile(path.join(directory, "code.js"), "fixed candidate\n");
  await invoke("candidate", {
    summary: "Added guard", evidence: "Regression check passed",
    ui: { changes: uiChanges, evidence: uiChanges === "none"
      ? "No user interface changes" : "Fixed /settings. URL: http://localhost:3000/settings" },
    responses: [{ findingID, action: "fixed", reason: "Implemented and verified the guard" }],
  }, builder);
  messages.get(builder).push({
    type: "idle", id: "msg_builder_fixed", outcome: "succeeded", time: { created: Date.now() },
  });
  await finalCleanup();
  const verificationCleanup = await configure();
  t.after(verificationCleanup);
  await select();
  assert.equal(active().phase, "REVIEWING");
  for (const role of reviewers.slice(0, 2)) {
    await invoke("report", {
      candidate: active().candidate.id, verdict: "approve", summary: "Verified",
      evidence: "Scripted regression verification", findings: [],
      decisions: role === reviewers[0] ? [{
        findingID, outcome: "resolved", reason: "Original reproduction is fixed",
      }] : [],
    }, run.sessions[role]);
    messages.get(run.sessions[role]).push({
      type: "idle", id: `msg_${role}_verified`, outcome: "succeeded", time: { created: Date.now() },
    });
  }
  await verificationCleanup();
  let approvedCleanup = await configure();
  t.after(approvedCleanup);
  approvedCleanup = await finishUI(approvedCleanup);
  approvedCleanup = await finishSpecification(approvedCleanup);
  assert.equal((await invoke("status", {}, "ses_root")).phase, "REPORTING");
  assert.equal(openedReports.length, 0);
  const reportInput = {
    request: active().reportRequest.id, candidate: active().candidate.id,
    title: "Guard implementation review",
    summary: "The orchestrator triaged the guard defect, the builder fixed it, and all owners approved.",
    executiveSummary: {
      rounds: reviewRounds(active()).map(round => ({
        candidate: round.candidate.id, summary: "The candidate was reviewed. The ledger records the outcome.",
        reviewers: roundReviewers(round).map(reviewer => ({
          reviewer, summary: "The reviewer checked the candidate.",
          findings: ["The regression and owner decisions were checked."],
        })),
      })),
      findings: "One guard defect was resolved without dismissal.",
      verification: "Scripted regression verification passed.",
      actions: "No follow-up within fixture scope; not a deployment approval.",
    },
    limitations: "Scripted test fixture, not a live model evaluation.",
  };
  await assert.rejects(invoke("report_html", reportInput, builder), /cannot perform/);
  const result = await invoke("report_html", reportInput, "ses_root");
  assert.equal(result.phase, "APPROVED");
  assert.deepEqual(result.requiredReviewers, uiChanges === "none" ? reviewers : [...reviewers, uiReviewer]);
  assert.equal(path.dirname(result.htmlReport.path), path.join(directory, ".swarms"));
  const html = await fs.readFile(result.htmlReport.path, "utf8");
  assert.match(html, /Guard implementation review/);
  assert.match(html, /<h2>Executive summary<\/h2>/);
  assert.match(html, /<h4>Round 1<\/h4>/);
  assert.match(html, /<h4>Round 2<\/h4>/);
  assert.deepEqual(openedReports, [result.htmlReport.path]);
  await invoke("report_html", reportInput, "ses_root");
  assert.equal(openedReports.length, 1, "report retries must not open duplicate tabs");
  assert.equal((await invoke("status", {}, "ses_root")).phase, "APPROVED");
  assert([...state.keys()].some(key => key.endsWith("/active/artifacts")),
    "artifact provenance is stored outside the individual run");
  const reviewedCandidate = structuredClone(active().candidate);
  execFileSync("git", ["add", "-A"], { cwd: directory });
  assert.equal((await invoke("status", {}, "ses_root")).phase, "APPROVED",
    "staging reviewed files and the unchanged owned HTML report must preserve approval");
  execFileSync("git", [
    "-c", "user.name=Swarm test", "-c", "user.email=swarm@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null",
    "commit", "-qm", "Commit reviewed files and report",
  ], { cwd: directory, stdio: "pipe" });
  assert.equal((await invoke("status", {}, "ses_root")).phase, "APPROVED");
  assert.deepEqual(active().candidate, reviewedCandidate,
    "committing must not change the candidate or its original review provenance");
  await invoke("report_html", reportInput, "ses_root");
  assert.equal(openedReports.length, 1, "Git bookkeeping must not republish the report");
  await approvedCleanup();
  const reportReloadCleanup = await configure();
  t.after(reportReloadCleanup);
  assert.equal((await invoke("status", {}, "ses_root")).phase, "APPROVED",
    "restart retains artifact provenance and the candidate fingerprint");
  assert.equal(openedReports.length, 1, "restart does not open another browser tab");
  const completed = structuredClone(active());
  const completedPrompts = prompts.length;
  await hooks.get("session:prompt")({
    sessionID: "ses_root", messageID: "msg_after_approval",
    prompt: { text: "Thanks. Explain the completed review." },
  });
  assert.deepEqual(active(), completed, "post-approval chat must not change the completed run");
  assert.equal((await invoke("status", {}, "ses_root")).phase, "APPROVED");
  assert.equal(prompts.length, completedPrompts, "post-approval chat must not queue a blocker");
  sessions.get("ses_root").agent = "build";
  const buildContext = {
    sessionID: "ses_root", agent: "build", system: [], tools: {},
    messages: await ctx.session.context({ sessionID: "ses_root" }),
  };
  await hooks.get("session:context")(buildContext);
  assert.equal(buildContext.system.length, 0, "ordinary Build gets no swarm instructions");
  assert(buildContext.messages.some(message => message.type === "synthetic"),
    "isolation check must include the retained synthetic startup message");
  assert(!JSON.stringify(buildContext.messages).includes("Swarm workflow instructions."),
    "ordinary Build history must not contain the full agent-only workflow policy");
  const ordinaryEdit = {
    sessionID: "ses_root", action: "edit", resources: ["code.js"], effect: "allow",
  };
  await hooks.get("permission:evaluate")(ordinaryEdit);
  assert.equal(ordinaryEdit.effect, "allow");
  const notifications = prompts.length;
  await hooks.get("session:prompt")({
    sessionID: "ses_root", messageID: "msg_unrelated_build",
    prompt: { text: "An ordinary Build task" },
  });
  assert.equal(active().phase, "APPROVED");
  assert.equal(prompts.length, notifications);
  sessions.get("ses_root").agent = "orchestrator";
  await fs.writeFile(path.join(directory, "untracked.test.js"), "new content");
   assert.equal((await invoke("status", {}, "ses_root")).phase, "BLOCKED");
   await commands.get("swarm-status").execute({ sessionID: "ses_root" });
   assert.deepEqual(JSON.parse(synthetics.at(-1).text), statusView(active()));
   assert(synthetics.at(-1).text.length < 6000, "slash status must not insert the full ledger");
   await commands.get("swarm-resume").execute({ sessionID: "ses_root" });
   assert.deepEqual(JSON.parse(synthetics.at(-1).text), statusView(active()));
   assert(synthetics.at(-1).text.length < 6000, "resume must reuse the compact status projection");
   await commands.get("swarm-cancel").execute({ sessionID: "ses_root" });
  sessions.get("ses_root").agent = "build";
  for (const action of ["edit", "shell"]) {
    const event = { sessionID: "ses_root", action, resources: ["anything"], effect: "allow" };
    await hooks.get("permission:evaluate")(event);
    assert.equal(event.effect, "allow", `ordinary Build ${action}`);
  }
  await hooks.get("tool:execute.before")({ tool: "subagent", sessionID: "ses_root" });
  assert.equal((await invoke("status", {}, "ses_root")).phase, "CANCELLED");
}
