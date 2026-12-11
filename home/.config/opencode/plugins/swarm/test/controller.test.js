import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SwarmController } from "../lib/controller.js";
import { snapshot } from "../lib/snapshot.js";
import { requiredReviewers, reviewers, reviewRounds, roundReviewers, uiReviewer } from "../lib/protocol.js";
import { operatorDefinition, registerOperator } from "../lib/operator.js";
import { contextDocument, statusView } from "../lib/views.js";
import { readPlan } from "../lib/plan.js";
import { readWorkflow } from "../lib/workflow.js";
import { setupControls } from "../lib/tui-controls.js";

export function fixture(options = {}) {
  const data = new Map();
  const sessions = new Map([["ses_root", {
    id: "ses_root", agent: "orchestrator", location: { directory: "/repo" }, time: {},
    permissions: [{ action: "shell", resource: "git push*", effect: "deny" }],
  }]]);
  const deliveries = new Map();
  const writtenReports = [];
  const openedReports = [];
  const messages = new Map([["ses_root", [
    { type: "user", id: "msg_original", text: "Original requirement: keep compatibility",
      files: options.files ?? [], skills: options.skills ?? [] },
    { type: "assistant", content: [{ text: "A biased builder summary" }] },
  ]]]);
  let clock = 1000;
  let digest = "contents-a";
  let manifest = {
    head: "head-a", index: "index-a",
    files: [
      { path: "code.js", kind: "file", mode: 0o644, digest: "code-a" },
      { path: "untracked.test.js", kind: "file", mode: 0o644, digest: "test-a" },
    ],
  };
  let planContent = "Implement the feature, preserve compatibility, and add regression tests.";
  const ctx = {
    storage: {
      get: async key => structuredClone(data.get(key)),
      set: async (key, value) => { data.set(key, structuredClone(value)); },
    },
    agent: { get: async ({ agentID }) => ({ id: agentID, description: `Reviews ${agentID} concerns.` }) },
    permission: { assert: async () => {} },
    session: {
      get: async ({ sessionID }) => {
        assert(sessions.has(sessionID), `Missing session ${sessionID}`);
        return structuredClone(sessions.get(sessionID));
      },
      context: async ({ sessionID }) => structuredClone(messages.get(sessionID) ?? []),
      update: async ({ sessionID, title }) => { sessions.get(sessionID).title = title; },
      create: async input => {
        if (!sessions.has(input.id)) sessions.set(input.id, {
          ...input, location: { directory: "/repo" }, time: {},
        });
        return structuredClone(sessions.get(input.id));
      },
      prompt: async input => {
        if (!deliveries.has(input.id)) {
          deliveries.set(input.id, structuredClone(input));
          if (!messages.has(input.sessionID)) messages.set(input.sessionID, []);
          messages.get(input.sessionID).push({ ...input, type: "user" });
          sessions.get(input.sessionID).time.busy = ++clock;
        }
        return input;
      },
      interrupt: async ({ sessionID }) => {
        const session = sessions.get(sessionID);
        if (session) {
          session.outcome = "interrupted";
          session.time.idle = ++clock;
          messages.get(sessionID)?.push({
            type: "idle", id: `msg_idle_${clock}`, outcome: "interrupted", time: { created: clock },
          });
        }
      },
    },
  };
  const dependencies = {
    // Retain the flat enrolled workflow for existing compatibility tests.
    // Graph tests pass the real default or a custom graph explicitly.
    readWorkflow: () => {
      const workflow = readWorkflow();
      for (const entry of Object.values(workflow.reviewers)) delete entry.after;
      return workflow;
    },
    snapshot: async () => ({
      digest, files: manifest.files.map(file => file.path), manifest: structuredClone(manifest),
    }),
    readPlan: async (directory, reference, authorize) => {
      await authorize("/repo/PLAN.md");
      return { path: "/repo/PLAN.md", content: planContent, sha256: planContent };
    },
    writeReport: async (run, narrative) => {
      writtenReports.push({ run, narrative });
      return {
        path: `/repo/.swarms/${run.id}-${run.reportRequest.id}.html`,
        candidate: run.candidate.id, sha256: "report-digest", bytes: 100,
        created: run.reportRequest.created,
      };
    },
    openReport: async file => { openedReports.push(file); },
    now: () => ++clock, ...options,
  };
  const controller = () => {
    const instance = new SwarmController(ctx, "/repo", dependencies);
    const reconcile = instance.reconcile.bind(instance);
    instance.reconcile = async () => {
      await reconcile();
      if (options.autoSelect !== false && state()?.phase === "SELECTING") {
        await instance.tool("select", selectionInput({ state }), "ses_root");
      }
    };
    return instance;
  };
  let gate = controller();
  const state = () => structuredClone(data.get(gate.key));
  const approvePlan = async () => {
    if (state()?.phase === "PLAN_REVIEW" && options.autoPlan !== false) {
      await gate.tool("plan", planInput({ state }), "ses_root");
    }
  };
  const tool = async (name, input, role = "orchestrator") => {
    const result = await gate.tool(name, input,
      role === "orchestrator" ? "ses_root" : state().sessions[role]);
    if (name === "start") await approvePlan();
    if (name === "report" && options.autoFinish !== false &&
      !["BLOCKED", "CANCELLED"].includes(state().phase)) await finish(role);
    return result;
  };
  const finish = async role => {
    const session = sessions.get(role === "orchestrator" ? "ses_root" : state().sessions[role]);
    session.outcome = "succeeded";
    session.time.idle = ++clock;
    messages.get(session.id).push({
      type: "idle", id: `msg_idle_${clock}`, outcome: "succeeded", time: { created: clock },
    });
    await gate.reconcile();
    if (state().phase === "REPORTING" && options.autoReport !== false) {
      await tool("report_html", htmlInput({ state }));
    }
  };
  return {
    ctx, data, sessions, deliveries, messages, writtenReports, openedReports, state, tool, finish, approvePlan,
    get gate() { return gate; },
    change: () => {
      digest = "contents-b";
      manifest = structuredClone(manifest);
      manifest.files[0].digest = "code-b";
    },
    setSnapshot: value => { digest = value.digest; manifest = structuredClone(value.manifest); },
    changePlan: () => { planContent = "Revised plan: validate all inputs and add regression tests."; },
    advance: duration => { clock += duration; },
    restart: (overrides = {}) => { Object.assign(dependencies, overrides); gate = controller(); return gate; },
    start: async () => {
      await gate.start("ses_root", "Implement the feature", {}, "PLAN.md");
      await approvePlan();
      return state();
    },
  };
}

export const candidateInput = responses => ({
  summary: "Implemented the task", evidence: "node --test: passed", responses: responses ?? [],
  ui: { changes: "none", evidence: "Only parser behavior changed; no UI surfaces." },
});

async function failParticipant(f, role, outcome = "failed", error) {
  const sessionID = f.state().sessions[role];
  await f.ctx.session.interrupt({ sessionID });
  f.sessions.get(sessionID).outcome = outcome;
  Object.assign(f.messages.get(sessionID).at(-1), { outcome, ...(error ? { error } : {}) });
}

function failNextWrite(f, matches, message, { afterSave = false } = {}) {
  const save = f.ctx.storage.set;
  f.ctx.storage.set = async (key, run) => {
    if (key !== f.gate.key || !matches(run)) return save(key, run);
    f.ctx.storage.set = save;
    if (afterSave) await save(key, run);
    throw new Error(message);
  };
}

async function crashAfterRetryReservation(f) {
  await f.start();
  await failParticipant(f, "builder");
  failNextWrite(f, run => run.jobs.some(job => job.retryOf), "crash after retry reservation", { afterSave: true });
  await assert.rejects(f.gate.reconcile(), /crash after retry reservation/);
  const retry = f.state().jobs.at(-1);
  assert(retry.retryOf && !retry.sent && !f.deliveries.has(retry.id));
  return retry.id;
}

function rejectDuplicatePrompt(f, id) {
  const prompt = f.ctx.session.prompt;
  f.ctx.session.prompt = async input => {
    assert.notEqual(input.id, id, "observe the admitted prompt instead of resending it");
    return prompt(input);
  };
}

function pauseOperation(operation) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    entered: entered.promise, release: release.resolve,
    async wait(...args) {
      entered.resolve();
      await release.promise;
      return operation?.(...args);
    },
  };
}

async function reserveDispatch(f, action, matches) {
  const flush = f.gate.flush.bind(f.gate);
  f.gate.flush = async () => {
    if (f.gate.run.jobs.some(job => !job.sent && !job.done && matches(job))) {
      throw new Error("crash before dispatch");
    }
    return flush();
  };
  try {
    await assert.rejects(action(), /crash before dispatch/);
  } finally {
    f.gate.flush = flush;
  }
  return f.state().jobs.findLast(job => !job.sent && !job.done && matches(job));
}

for (const kind of ["plan_review", "work", "selection", "triage", "html_report", "notification"]) {
  test(`an expired ordinary ${kind} outbox entry is never admitted after reload`, async () => {
    let clock = 1000;
    const f = fixture({ now: () => clock, autoPlan: false, autoSelect: false, autoReport: false });
    let action = () => f.start();
    if (kind !== "plan_review") {
      await f.start();
      action = () => f.tool("plan", planInput(f));
    }
    if (["selection", "triage", "html_report"].includes(kind)) {
      await action();
      await f.tool("candidate", candidateInput(), "builder");
      action = () => f.finish("builder");
      if (kind !== "selection") {
        await action();
        await f.tool("select", selectionInput(f));
        for (const role of reviewers.slice(0, -1)) {
          await f.tool("report", reportInput(f), role);
        }
        action = () => f.tool("report", reportInput(f, {
          verdict: kind === "triage" ? "changes_requested" : "approve",
        }), reviewers.at(-1));
      }
    }
    if (kind === "notification") {
      action = () => f.gate.locked(async () => {
        await f.gate.block("Test block");
        await f.gate.flush();
      });
    }
    const job = await reserveDispatch(f, action, job => job.kind === kind);
    clock = job.deadline; // Equality is expired, not one final admission opportunity.
    await f.restart().reconcile();
    const rejected = f.state().jobs.find(entry => entry.id === job.id);
    assert(!f.deliveries.has(job.id));
    assert.equal(f.state().phase, "BLOCKED");
    assert.deepEqual(rejected.rejection, { at: clock, code: "deadline",
      phase: kind === "notification" ? "BLOCKED" : {
        plan_review: "PLAN_REVIEW", work: "BUILDING", selection: "SELECTING",
        triage: "TRIAGING", html_report: "REPORTING",
      }[kind] });
    const evidence = contextDocument(f.state(), "history", "orchestrator").events
      .filter(entry => entry.phase === "DISPATCH_REJECTED" && entry.dispatch === job.id);
    assert.deepEqual(evidence, [{
      at: clock, phase: "DISPATCH_REJECTED", role: job.role, dispatch: job.id, reason: "deadline",
    }]);
    const count = f.state().jobs.length;
    await f.gate.reconcile();
    await f.gate.reconcile();
    assert.equal(f.state().jobs.length, count, "rejected notices must not renew themselves");
    assert.deepEqual(contextDocument(f.state(), "history", "orchestrator").events
      .filter(entry => entry.phase === "DISPATCH_REJECTED" && entry.dispatch === job.id), evidence);
    assert(!f.deliveries.has(job.id));
  });
}

for (const stage of ["session-create", "permission", "fingerprint", "final-identity"]) {
  test(`ordinary reviewer admission rechecks its deadline after ${stage} waits`, async () => {
    let clock = 1000;
    const f = fixture({ now: () => clock, autoSelect: false });
    await f.start();
    await f.tool("candidate", candidateInput(), "builder");
    await f.finish("builder");
    const job = await reserveDispatch(f, () => f.tool("select", selectionInput(f)),
      job => job.role === reviewers[0]);
    const gate = f.restart();
    let operation;
    if (stage === "session-create") {
      operation = pauseOperation(f.ctx.session.create);
      f.ctx.session.create = operation.wait;
    } else if (stage === "permission") {
      operation = pauseOperation();
      f.ctx.permission.assert = operation.wait;
    } else if (stage === "fingerprint") {
      operation = pauseOperation(gate.snapshot);
      gate.snapshot = operation.wait;
    } else {
      const authorize = gate.authorize.bind(gate);
      operation = pauseOperation((...args) => authorize(...args));
      let calls = 0;
      gate.authorize = (...args) => {
        if (++calls === reviewers.length + 1) return operation.wait(...args);
        return authorize(...args);
      };
    }
    // Flush directly so only admission prerequisites, not sweep work, are paused.
    const flushing = gate.locked(() => gate.flush());
    await operation.entered;
    clock = job.deadline;
    operation.release();
    await flushing;
    assert.equal(f.state().phase, "BLOCKED");
    assert(!f.deliveries.has(job.id));
    assert.equal(f.state().jobs.find(entry => entry.id === job.id).rejection.code, "deadline");
  });
}

for (const change of ["round", "candidate", "requirements", "phase", "replacement"]) {
  test(`ordinary reviewer outbox rejects obsolete ${change} without new admission`, async () => {
    const f = fixture({ autoSelect: false });
    await f.start();
    await f.tool("candidate", candidateInput(), "builder");
    await f.finish("builder");
    const job = await reserveDispatch(f, () => f.tool("select", selectionInput(f)),
      job => job.role === reviewers[0]);
    const run = f.state();
    if (change === "round") run.round++;
    if (change === "candidate") run.candidate.id = "new-candidate";
    if (change === "requirements") run.requirements += "\nNew requirement";
    if (change === "phase") run.phase = "TRIAGING";
    if (change === "replacement") run.jobs.push({
      ...structuredClone(job), id: "msg_replacement", text: "Current work",
    });
    f.data.set(f.gate.key, run);
    await f.restart().locked(() => f.gate.flush());
    assert(!f.deliveries.has(job.id));
    assert.equal(f.state().jobs.find(entry => entry.id === job.id).rejection.code, "obsolete");
    if (change === "replacement") {
      assert(f.deliveries.has("msg_replacement"), "discard old work without blocking its valid replacement");
    } else assert.equal(f.state().phase, "BLOCKED");
  });
}

const lostSentCases = ["work", "retry", "report_only"]
  .flatMap(kind => [false, true].map(compacted => ({ kind, compacted })));
for (const { kind, compacted } of lostSentCases) {
  test(`lost ${kind} sent flag is reconciled before expiry (${compacted ? "compacted" : "retained"} prompt)`, async () => {
    const f = fixture({ autoFinish: false });
    if (kind === "work") {
      await f.gate.start("ses_root", "Task", {}, "PLAN.md");
    } else await f.start();
    let action = () => f.tool("plan", planInput(f));
    if (kind === "retry") {
      await failParticipant(f, "builder");
      action = () => f.gate.reconcile();
    }
    if (kind === "report_only") {
      await f.tool("candidate", candidateInput(), "builder");
      await f.finish("builder");
      action = () => f.finish("test-engineer");
    }
    const role = kind === "report_only" ? "test-engineer" : "builder";
    failNextWrite(f, run => run.jobs.some(job => job.role === role && job.sent &&
      (kind === "retry" ? job.retryOf : kind === "report_only" ? job.kind === kind : true)),
    "lost sent flag");
    await assert.rejects(action(), /lost sent flag/);
    const job = f.state().jobs.findLast(job => job.role === role);
    assert.equal(job.sent, false);
    assert(f.deliveries.has(job.id));
    rejectDuplicatePrompt(f, job.id);
    f.gate.flush = async () => { throw new Error("crash after submission"); };
    await assert.rejects(f.tool(kind === "report_only" ? "report" : "candidate",
      kind === "report_only" ? reportInput(f) : candidateInput(), role), /crash after submission/);
    const session = f.sessions.get(job.sessionID);
    session.time.idle = session.time.busy + 1;
    f.messages.get(session.id).push({
      type: "idle", id: "msg_ontime_lost_sent", outcome: "succeeded",
      time: { created: job.deadline - 1 },
    });
    if (kind === "report_only") {
      // Peers also finished on time; recovery must not time them out instead.
      for (const peer of reviewers.filter(peer => peer !== role)) {
        f.gate.flush = async () => {};
        await f.tool("report", reportInput(f), peer);
        const other = f.sessions.get(f.state().sessions[peer]);
        const peerJob = f.state().jobs.findLast(entry => entry.role === peer);
        other.time.idle = other.time.busy + 1;
        f.messages.get(other.id).push({
          type: "idle", id: `msg_ontime_${peer}`, outcome: "succeeded",
          time: { created: peerJob.deadline - 1 },
        });
      }
    }
    if (compacted) {
      f.messages.set(job.sessionID, f.messages.get(job.sessionID).filter(message => message.id !== job.id));
    }
    f.advance(31 * 60 * 1000);
    await f.restart().reconcile();
    const recovered = f.state().jobs.find(entry => entry.id === job.id);
    assert(recovered.sent && recovered.finished);
    assert.equal(recovered.rejection, undefined);
    assert.equal(recovered.completionID, "msg_ontime_lost_sent");
    assert.equal(f.state().phase, kind === "report_only" ? "REPORTING" : "REVIEWING");
  });
}

test("final-boundary rejection and BLOCKED are persisted atomically across a crash", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock, autoPlan: false });
  await f.start();
  const job = await reserveDispatch(f, () => f.tool("plan", planInput(f)), job => job.role === "builder");
  const gate = f.restart();
  const authorize = gate.authorize.bind(gate);
  const identity = pauseOperation((...args) => authorize(...args));
  let calls = 0;
  gate.authorize = (...args) => ++calls === 2 ? identity.wait(...args) : authorize(...args);
  failNextWrite(f, run => run.jobs.some(entry => entry.id === job.id && entry.rejection),
    "crash after rejection persistence", { afterSave: true });
  const flushing = gate.locked(() => gate.flush());
  const rejected = assert.rejects(flushing, /crash after rejection persistence/);
  await identity.entered;
  clock = job.deadline;
  identity.release();
  await rejected;
  assert.equal(f.state().phase, "BLOCKED");
  assert(!f.deliveries.has(job.id));
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
});

test("a recovery-created notice persists its identity before an uncertain sent-flag write", async () => {
  const f = fixture();
  await f.start();
  await f.gate.locked(async () => {
    f.gate.run.rootStopRequired = true;
    await f.gate.block("Test block");
  });
  const run = f.state();
  run.rootStopRequired = false;
  f.data.set(f.gate.key, run);
  failNextWrite(f, run => run.jobs.some(job => job.kind === "notification" && job.sent),
    "notice sent flag lost");
  await assert.rejects(f.restart().reconcile(), /notice sent flag lost/);
  const notice = f.state().jobs.at(-1);
  assert.equal(notice.kind, "notification");
  assert.equal(notice.admissionAttempted, true);
  assert(!notice.sent && f.deliveries.has(notice.id));
  rejectDuplicatePrompt(f, notice.id);
  const count = f.deliveries.size;
  f.sessions.get("ses_root").agent = "build";
  await f.restart().reconcile();
  assert(!f.state().jobs.find(job => job.id === notice.id).cancelled,
    "an agent switch must retain the attempted notice as the episode deduplication record");
  f.sessions.get("ses_root").agent = "orchestrator";
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, count);
  assert.equal(f.state().jobs.filter(job => job.kind === "notification").length, 1);
  assert(f.state().jobs.find(job => job.id === notice.id).sent);
});

test("a late duplicate candidate cannot revoke a completed approval", async () => {
  const f = fixture();
  await reviewReady(f);
  await approveReviewers(f);
  const approved = f.state();
  assert.equal(approved.phase, "APPROVED");
  f.advance(31 * 60 * 1000);
  f.gate.snapshot = () => assert.fail("reject a finished builder before fingerprinting");
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /only be submitted while BUILDING/);
  assert.deepEqual(f.state(), approved);
});

const inboxCases = ["orchestrator", "builder"]
  .flatMap(role => [false, true].map(historyFails => ({ role, historyFails })));
for (const { role, historyFails } of inboxCases) {
  test(`${role} native inbox remains fenced after ${historyFails ? "failed" : "empty"} history lookup`, async () => {
    const f = fixture({ autoPlan: false });
    if (role === "builder") await f.start();
    const prompt = f.ctx.session.prompt;
    let queued;
    f.ctx.session.prompt = async input => {
      if (input.sessionID === "ses_root" && role === "builder") return prompt(input);
      queued = input;
      // Admission succeeded, but the host has not moved the inbox entry to context.
      return input;
    };
    failNextWrite(f, run => run.jobs.some(job => job.role === role && job.sent), "lost inbox sent flag");
    await assert.rejects(role === "orchestrator" ? f.start() : f.tool("plan", planInput(f)),
      /lost inbox sent flag/);
    const job = f.state().jobs.findLast(job => job.role === role);
    assert.equal(queued.id, job.id);
    assert.equal(job.admissionAttempted, true);
    f.ctx.session.prompt = async input => {
      assert.notEqual(input.id, job.id, "a context miss must not repeat native inbox admission");
      return prompt(input);
    };
    if (historyFails) {
      const context = f.ctx.session.context;
      f.ctx.session.context = async input => {
        if (input.sessionID === job.sessionID) {
          f.ctx.session.context = context;
          throw new Error("history unavailable");
        }
        return context(input);
      };
    }
    await f.restart().reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.match(f.state().reason, /admission is uncertain/);
    if (role === "orchestrator") assert.equal(f.state().rootStopRequired, true);
    const count = f.deliveries.size;
    await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
    assert.equal(f.deliveries.size, count, "idle execution alone must not permit inbox reuse");
    const operator = testOperator(f);
    const stopped = await operator.control("interrupt");
    await assert.rejects(operator.confirm(stopped.operatorStop.id, true, false), /descendant inbox/);
    // Emulate the CLI clearing queued inputs and stopping root and descendants.
    queued = null;
    await f.ctx.session.interrupt({ sessionID: "ses_root" });
    await operator.confirm(stopped.operatorStop.id);
    await f.gate.control("ses_root", "resume");
    assert.equal(f.state().phase, role === "builder" ? "BUILDING" : "PLAN_REVIEW");
    assert(f.state().jobs.at(-1).sent);
  });
}

for (const role of ["builder", reviewers[0]]) {
  test(`${role} cannot certify a never-sent attempt reservation as prompt admission`, async () => {
    const f = fixture({ autoPlan: false, autoSelect: false });
    await f.start();
    let action = () => f.tool("plan", planInput(f));
    if (role !== "builder") {
      await action();
      await f.tool("candidate", candidateInput(), "builder");
      await f.finish("builder");
      action = () => f.tool("select", selectionInput(f));
    }
    const reserved = await reserveDispatch(f, action, job => job.role === role);
    failNextWrite(f, run => run.jobs.some(job => job.id === reserved.id && job.admissionAttempted),
      "crash after attempt reservation", { afterSave: true });
    await assert.rejects(f.restart().locked(() => f.gate.flush()), /crash after attempt reservation/);
    const before = f.state();
    assert(!f.deliveries.has(reserved.id));
    assert(before.jobs.find(job => job.id === reserved.id).admissionAttempted);
    await assert.rejects(f.tool(role === "builder" ? "candidate" : "report",
      role === "builder" ? candidateInput() : reportInput(f), role), /Unverifiable dispatch/);
    assert.deepEqual(f.state(), before);
  });
}

test("an uncertain block notice becomes inactive without repeating block history or stops", async () => {
  const f = fixture();
  await f.start();
  await f.gate.locked(async () => {
    f.gate.run.rootStopRequired = true;
    await f.gate.block("Original blocker");
  });
  const run = f.state();
  run.rootStopRequired = false;
  f.data.set(f.gate.key, run);
  const prompt = f.ctx.session.prompt;
  f.ctx.session.prompt = async input => input.sessionID === "ses_root" ? input : prompt(input);
  failNextWrite(f, run => run.jobs.some(job => job.kind === "notification" && job.sent),
    "lost notice flag");
  await assert.rejects(f.restart().reconcile(), /lost notice flag/);
  let stops = 0;
  const interrupt = f.ctx.session.interrupt;
  f.ctx.session.interrupt = input => { stops++; return interrupt(input); };
  await f.restart().reconcile();
  const blocked = f.state();
  assert(blocked.rootStopRequired);
  assert.equal(blocked.jobs.at(-1).rejection.code, "uncertain");
  assert.equal(stops, 0, "the existing blocked episode must not repeat participant stops");
  f.advance(31 * 60 * 1000);
  await f.gate.reconcile();
  await f.gate.reconcile();
  assert.deepEqual(f.state(), blocked, "expiry must not renew or repeat an uncertain notice");
  assert.equal(stops, 0);
});

test("an obsolete notice cannot inspect failing history or block resumed work", async () => {
  const f = fixture();
  await f.start();
  const notice = await reserveDispatch(f, () => f.gate.locked(async () => {
    await f.gate.block("Test block");
    await f.gate.flush();
  }), job => job.kind === "notification");
  const context = f.ctx.session.context;
  // Resume itself reads root idle history; fail history only in its flush.
  const flush = f.gate.flush.bind(f.gate);
  f.gate.flush = async () => {
    f.ctx.session.context = async input => {
      if (input.sessionID === "ses_root") throw new Error("old notice history unavailable");
      return context(input);
    };
    return flush();
  };
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
  assert.equal(f.state().jobs.find(job => job.id === notice.id).rejection.code, "obsolete");
  assert(f.deliveries.has(f.state().jobs.at(-1).id));
});

test("a transient root lookup failure blocks a required turn instead of silently cancelling it", async () => {
  const f = fixture({ autoPlan: false });
  const job = await reserveDispatch(f, () => f.start(), job => job.kind === "plan_review");
  const get = f.ctx.session.get;
  f.ctx.session.get = async input => {
    f.ctx.session.get = get;
    throw new Error("temporary lookup failure");
  };
  await f.restart().locked(() => f.gate.flush());
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /temporary lookup failure/);
  assert(!f.deliveries.has(job.id));
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert(f.state().jobs.at(-1).sent);
});

test("parallel reviewer admission verifies its shared candidate only once per batch", async () => {
  const f = fixture({ autoSelect: false });
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  await reserveDispatch(f, () => f.tool("select", selectionInput(f)), job => job.role === reviewers[0]);
  let snapshots = 0;
  const snapshot = f.gate.snapshot;
  f.gate.snapshot = (...args) => { snapshots++; return snapshot(...args); };
  await f.gate.locked(() => f.gate.flush());
  assert.equal(snapshots, 1);
  for (const role of reviewers) {
    assert(f.state().jobs.findLast(job => job.role === role).sent);
  }
});

test("deadline expiry in the runtime microtask gap prevents actual host prompt entry", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock, autoSelect: false });
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  const job = await reserveDispatch(f, () => f.tool("select", selectionInput(f)),
    job => job.role === reviewers[0]);
  clock = job.deadline - 1;
  const wait = f.gate.runtime.wait.bind(f.gate.runtime);
  f.gate.runtime.wait = (label, ...args) => {
    if (label === "session.prompt") queueMicrotask(() => { clock = job.deadline; });
    return wait(label, ...args);
  };
  let hostCalls = 0;
  f.ctx.session.prompt = async () => { hostCalls++; };
  await f.gate.locked(() => f.gate.flush());
  assert.equal(hostCalls, 0);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().jobs.find(entry => entry.id === job.id).rejection.code, "deadline");
});

for (const historyFails of [false, true]) {
  test(`stop attempts interrupt a busy child even with ${historyFails ? "unreadable" : "missing"} admission history`, async () => {
    const f = fixture();
    await f.start();
    const run = f.state();
    const job = run.jobs.at(-1);
    job.sent = false;
    f.data.set(f.gate.key, run);
    f.messages.set(job.sessionID, []);
    if (historyFails) {
      const context = f.ctx.session.context;
      f.ctx.session.context = input => {
        if (input.sessionID === job.sessionID) throw new Error("history unavailable");
        return context(input);
      };
    }
    const interrupt = f.ctx.session.interrupt;
    let stops = 0;
    f.ctx.session.interrupt = input => { stops++; return interrupt(input); };
    const failures = await f.gate.locked(() => f.gate.stopParticipants());
    assert.equal(stops, 1);
    assert.equal(failures.length, 1, "stopping execution must not certify an unverified inbox");
    const session = f.sessions.get(job.sessionID);
    assert(session.time.idle > session.time.busy);
  });
}

test("notice preparation failure cannot suppress peer cancellation and stop attempts", async () => {
  const f = fixture({ autoFinish: false });
  await reviewReady(f);
  const run = f.state();
  const job = run.jobs.find(job => job.role === reviewers[0]);
  job.sent = false;
  f.data.set(f.gate.key, run);
  f.messages.set(job.sessionID, []);
  const context = f.ctx.session.context;
  f.ctx.session.context = input => {
    if (input.sessionID === "ses_root") throw new Error("notice idle lookup unavailable");
    return context(input);
  };
  await f.gate.locked(() => f.gate.flush());
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().blockCause.noticeUnavailable.code, "unavailable");
  for (const role of reviewers) {
    assert(f.state().jobs.findLast(job => job.role === role).cancelled);
    const session = f.sessions.get(f.state().sessions[role]);
    assert(session.time.idle > session.time.busy, `${role} must be interrupted despite notice failure`);
  }
});

test("a never-attempted block notice needs no history lookup and cannot replay block work", async () => {
  const f = fixture();
  await f.start();
  const job = await reserveDispatch(f, () => f.gate.locked(async () => {
    await f.gate.block("Original blocker");
    await f.gate.flush();
  }), job => job.kind === "notification");
  const before = f.state();
  f.ctx.session.context = async () => assert.fail("never-attempted notice needs no admission history");
  let stops = 0;
  f.ctx.session.interrupt = async () => { stops++; };
  await f.gate.locked(() => f.gate.flush());
  assert(f.deliveries.has(job.id));
  f.advance(31 * 60 * 1000);
  await f.gate.reconcile();
  await f.gate.reconcile();
  assert.deepEqual(f.state().history, before.history);
  assert.equal(stops, 0);
});

test("operator confirmation cannot use native inspection begun with outstanding admissions", async () => {
  const f = fixture();
  await f.start();
  let pending = true;
  const sessionID = f.state().sessions.builder;
  f.gate.runtime.pending = id => id === sessionID && pending ? ["session.prompt"] : [];
  const operator = testOperator(f);
  const stopped = await operator.control("interrupt");
  assert.equal(stopped.operatorStop.inspectionReady, false);
  pending = false; // An old request can now enqueue after a stale empty-inbox inspection.
  await f.ctx.session.interrupt({ sessionID: "ses_root" });
  await assert.rejects(operator.confirm(stopped.operatorStop.id), /pending at the operator fence/);
  assert(f.state().operatorStop, "stale confirmation must retain the operator fence");
  const fresh = await operator.control("interrupt");
  assert.equal(fresh.operatorStop.inspectionReady, true);
  assert.notEqual(fresh.operatorStop.id, stopped.operatorStop.id);
  await assert.rejects(operator.confirm(stopped.operatorStop.id), /operator stop changed/);
  await operator.confirm(fresh.operatorStop.id);
  assert.equal(f.state().operatorStop, undefined);
});

for (const role of ["orchestrator", "builder"]) {
  test(`${role} host acceptance does not certify a queued prompt as consumed`, async () => {
    const f = fixture({ autoPlan: false });
    if (role === "builder") await f.start();
    const queued = [];
    f.ctx.session.prompt = async input => { queued.push(input.id); return input; };
    if (role === "builder") await f.tool("plan", planInput(f));
    else await f.start();
    const job = f.state().jobs.findLast(job => job.role === role);
    assert(job.sent && !job.consumed);
    await f.gate.control("ses_root", role === "builder" ? "interrupt" : "cancel");
    assert(f.state().stopFailures.length > 0);
    if (role === "builder") {
      await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
    } else {
      await assert.rejects(f.start(), /could not be confirmed stopped/);
      assert(f.state().rootStopRequired);
    }
    assert.deepEqual(queued, [job.id], "no replacement may queue behind accepted-but-unconsumed work");
  });
}

test("recovery finishes participant stops after a crash at the first block write", async () => {
  const f = fixture({ autoFinish: false });
  await reviewReady(f);
  const peer = f.state().sessions[reviewers[1]];
  let stops = 0;
  const interrupt = f.ctx.session.interrupt;
  f.ctx.session.interrupt = input => { stops++; return interrupt(input); };
  failNextWrite(f, run => run.phase === "BLOCKED" && run.stopsPending,
    "crash before stop attempts", { afterSave: true });
  await assert.rejects(f.gate.locked(() => f.gate.block("Test block")), /crash before stop attempts/);
  assert(f.state().stopsPending);
  assert.equal(stops, 0);
  const session = f.sessions.get(peer);
  assert(session.time.busy > (session.time.idle ?? 0));
  const historyLength = f.state().history.length;
  await f.restart().reconcile();
  assert(!f.state().stopsPending);
  assert(stops > 0);
  assert(session.time.idle > session.time.busy);
  assert.equal(f.state().history.length, historyLength, "stop recovery does not repeat block history");
  assert.deepEqual(f.state().stopFailures, []);
});

test("status before stop recovery cannot queue a notice behind unconsumed root input", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock, autoPlan: false });
  const inbox = [];
  f.ctx.session.prompt = async input => { inbox.push(input.id); return input; };
  await f.start();
  const original = f.state().jobs.at(-1);
  clock = original.deadline;
  failNextWrite(f, run => run.phase === "BLOCKED" && run.stopsPending,
    "crash before stop recovery", { afterSave: true });
  await assert.rejects(f.gate.reconcile(), /crash before stop recovery/);
  assert(f.state().stopsPending);
  await f.restart().tool("status", {}, "ses_root");
  assert.deepEqual(inbox, [original.id]);
  assert(f.state().stopsPending);
  await f.gate.reconcile();
  assert(!f.state().stopsPending);
  assert(f.state().rootStopRequired);
  assert.deepEqual(inbox, [original.id]);
});

for (const kind of ["retry", "report_only"]) {
  test(`a missing original session cannot be recreated for ${kind} continuation`, async () => {
    const f = fixture();
    let job;
    if (kind === "retry") {
      const id = await crashAfterRetryReservation(f);
      job = f.state().jobs.find(job => job.id === id);
    } else {
      await reviewReady(f);
      job = await reserveDispatch(f, () => f.finish("test-engineer"), job => job.kind === "report_only");
    }
    f.sessions.delete(job.sessionID);
    f.messages.delete(job.sessionID);
    const get = f.ctx.session.get;
    f.ctx.session.get = input => {
      if (!f.sessions.has(input.sessionID)) throw Object.assign(new Error("missing original session"),
        { _tag: "SessionNotFoundError" });
      return get(input);
    };
    let creations = 0;
    f.ctx.session.create = async () => { creations++; };
    await f.restart().locked(() => f.gate.flush());
    assert.equal(f.state().phase, "BLOCKED");
    assert(!f.sessions.has(job.sessionID));
    assert(!f.deliveries.has(job.id));
    assert.equal(creations, 0, "continuations require their original session");
  });
}

test("an expired never-attempted notice keeps its episode ID across an agent switch", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock });
  await f.start();
  const job = await reserveDispatch(f, () => f.gate.locked(async () => {
    await f.gate.block("Original blocker");
    await f.gate.flush();
  }), job => job.kind === "notification");
  clock = job.deadline;
  f.sessions.get("ses_root").agent = "build";
  await f.restart().reconcile();
  assert.equal(f.state().jobs.find(entry => entry.id === job.id).rejection.code, "deadline");
  f.sessions.get("ses_root").agent = "orchestrator";
  await f.gate.reconcile();
  assert.equal(f.state().jobs.filter(job => job.kind === "notification").length, 1);
  assert(!f.deliveries.has(job.id));
});

test("an outstanding native stop pass prevents confirmation by a newer retry", async () => {
  const f = fixture();
  await f.start();
  const operator = testOperator(f);
  const first = await operator.control("interrupt");
  const second = await operator.control("interrupt");
  await f.ctx.session.interrupt({ sessionID: "ses_root" });
  await assert.rejects(operator.confirm(second.operatorStop.id), /Native stop attempts are still outstanding/);
  await assert.rejects(f.gate.control("ses_root", "resume"), /operator stop is awaiting confirmation/);
  await operator.finish(first.operatorStop.id);
  await operator.confirm(second.operatorStop.id);
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
});

test("a failed root stop lookup keeps an acknowledged but unconsumed inbox fenced from notices", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock, autoPlan: false });
  const inbox = [];
  f.ctx.session.prompt = async input => { inbox.push(input.id); return input; };
  await f.start();
  const original = f.state().jobs.at(-1);
  const get = f.ctx.session.get;
  const stop = f.gate.stopParticipants.bind(f.gate);
  let insideStop = false;
  f.gate.stopParticipants = async (...args) => {
    insideStop = true;
    try { return await stop(...args); }
    finally { insideStop = false; }
  };
  f.ctx.session.get = input => {
    if (insideStop && input.sessionID === "ses_root") throw new Error("root lookup unavailable");
    return get(input);
  };
  clock = original.deadline;
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert(f.state().rootStopRequired);
  assert(f.state().stopFailures.some(failure => failure.sessionID === "ses_root"));
  await f.gate.reconcile();
  assert.deepEqual(inbox, [original.id], "a notice must not queue behind unverified root input");
});

for (const role of ["builder", reviewers[0]]) {
  test(`optional history observation cannot reject an acknowledged ${role} submission`, async () => {
    const f = fixture({ autoFinish: false });
    if (role === "builder") await f.start();
    else await reviewReady(f);
    const job = f.state().jobs.findLast(job => job.role === role);
    assert(job.sent);
    f.ctx.session.context = async () => { throw new Error("history unavailable"); };
    await f.tool(role === "builder" ? "candidate" : "report",
      role === "builder" ? candidateInput() : reportInput(f), role);
    assert(f.state().jobs.find(entry => entry.id === job.id).done);
    if (role === "builder") assert.equal(f.state().phase, "HANDOFF");
    else assert.equal(f.state().reports[role].verdict, "approve");
  });
}

test("notice expiry during an inactive-root lookup retains the same episode deadline", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock });
  await f.start();
  const job = await reserveDispatch(f, () => f.gate.locked(async () => {
    await f.gate.block("Original blocker");
    await f.gate.flush();
  }), job => job.kind === "notification");
  clock = job.deadline - 1;
  const lookup = pauseOperation(f.ctx.session.get);
  f.ctx.session.get = lookup.wait;
  const flushing = f.gate.locked(() => f.gate.flush());
  await lookup.entered;
  clock = job.deadline;
  f.sessions.get("ses_root").agent = "build";
  lookup.release();
  await flushing;
  assert.equal(f.state().jobs.find(entry => entry.id === job.id).rejection.code, "deadline");
  f.sessions.get("ses_root").agent = "orchestrator";
  await f.gate.reconcile();
  const notices = f.state().jobs.filter(job => job.kind === "notification");
  assert.deepEqual(notices.map(job => [job.id, job.deadline]), [[job.id, job.deadline]]);
  assert(!f.deliveries.has(job.id));
});

test("candidate fingerprinting that reaches the deadline cannot mutate the candidate ledger", async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock });
  await f.start();
  const before = f.state();
  const fingerprint = pauseOperation(f.gate.snapshot);
  f.gate.snapshot = fingerprint.wait;
  const submitting = f.tool("candidate", candidateInput(), "builder");
  await fingerprint.entered;
  clock = before.jobs.at(-1).deadline;
  fingerprint.release();
  await submitting;
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().candidate, null);
  assert.equal(f.state().round, before.round);
  assert.deepEqual(f.state().findings, before.findings);
  assert.deepEqual(f.state().reports, before.reports);
  assert(!f.state().history.some(entry => entry.phase === "HANDOFF"));
});

const chainWorkflow = () => ({ version: 1, reviewers: {
  checks: { required: true, description: "Collect evidence." },
  final: { required: true, description: "Reconcile evidence.", after: ["checks"] },
} });

async function approveReviewers(f, roles = reviewers) {
  for (const role of roles) await f.tool("report", reportInput(f), role);
}

function testOperator(f) {
  let handlers;
  registerOperator({ rpc: { register: (_, methods) => { handlers = methods; } } },
    f.gate, operatorDefinition);
  const context = { error: (_, message) => { throw new Error(message); } };
  return {
    control: async (action, extra = {}) => {
      const receipt = await handlers.control({ runID: f.state().id, action, protocolVersion: 3, ...extra }, context);
      return action === "resume" ? receipt : handlers.beginStop({
        runID: receipt.runID, operationID: receipt.operatorStop.id,
      }, context);
    },
    finish: operationID => handlers.finishStop({
      runID: f.state().id, operationID, requestsSettled: true,
    }, context),
    confirm: async (operationID, rootInboxEmpty = true, participantInboxesEmpty = true) => {
      await handlers.finishStop({ runID: f.state().id, operationID, requestsSettled: true }, context);
      return handlers.confirm({
        runID: f.state().id, operationID,
        ...(rootInboxEmpty ? { rootInboxEmpty } : {}),
        ...(participantInboxesEmpty ? { participantInboxesEmpty } : {}),
      }, context);
    },
  };
}

async function gitRepo(t, prefix = "swarm-git-") {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Swarm test", "-c", "user.email=swarm@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: root, stdio: "pipe" });
  git("init", "-q");
  return { root, git };
}

test("subagent retry limits default to three and reject invalid values", async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.state().maxSubagentRetries, 3);
  for (const maxSubagentRetries of [-1, 1.5, "3", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => fixture({ maxSubagentRetries }), /Invalid swarm limits/);
  }
});

test("builder execution retries preserve context, work, round and the original deadline", async () => {
  const f = fixture();
  await f.start();
  const first = f.state().jobs.at(-1);
  f.change(); // Partial implementation remains in the working tree.
  await failParticipant(f, "builder", "failed", { type: "ProviderError", message: "Unavailable", status: 503 });
  await f.gate.reconcile();
  const run = f.state();
  const retry = run.jobs.at(-1);
  assert.equal(run.phase, "BUILDING");
  assert.equal(run.round, 0);
  assert.equal(run.subagentRetriesUsed, 1);
  assert.equal(retry.retryOf, first.id);
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.sessionID, first.sessionID);
  assert.equal(retry.deadline, first.deadline);
  assert.equal(retry.priorIdleID, run.jobs.find(job => job.id === first.id).completionID);
  assert.match(retry.text, /preserve partial work/);
  assert(f.deliveries.has(retry.id));
  assert.equal(run.history.at(-1).error.status, 503);
  const status = await f.tool("status", {});
  assert.equal(status.subagentRetriesUsed, 1);
  const history = contextDocument(run, "history", "orchestrator").events.at(-1);
  assert.equal(history.retryDispatch, retry.id);
  assert.equal(history.error.message, "Unavailable");
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  assert.equal(f.state().phase, "REVIEWING");
});

test("the shared budget survives duplicate recovery, changed configuration and explicit resume", async () => {
  const f = fixture({ maxSubagentRetries: 2 });
  await f.start();
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  const retry = f.state().jobs.at(-1).id;
  await f.restart({ maxSubagentRetries: 99 }).reconcile();
  await f.gate.reconcile();
  assert.equal(f.state().jobs.at(-1).id, retry);
  assert.equal(f.state().maxSubagentRetries, 2);
  assert.equal(f.state().subagentRetriesUsed, 1);
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /budget exhausted/);
  assert.equal(f.state().subagentRetriesUsed, 2);
  await f.gate.control("ses_root", "resume");
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().subagentRetriesUsed, 2);
});

test("parallel reviewer failures share the builder retry budget and retain peer reports", async () => {
  const f = fixture({ maxSubagentRetries: 3, autoFinish: false });
  await f.start();
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  const [first, second, peer] = reviewers;
  await f.tool("report", reportInput(f), peer);
  await f.finish(peer);
  const saved = f.state().reports[peer];
  await failParticipant(f, first);
  await failParticipant(f, second);
  await f.gate.reconcile();
  assert.equal(f.state().phase, "REVIEWING");
  assert.equal(f.state().subagentRetriesUsed, 3);
  assert.deepEqual(f.state().reports[peer], saved);
  assert.equal(f.state().jobs.filter(job => job.retryOf).length, 3);
  await f.tool("report", reportInput(f), first);
  await f.finish(first);
  await f.tool("report", reportInput(f), second);
  await f.finish(second);
  assert.equal(f.state().phase, "APPROVED");
});

test("reviewer retries do not release dependent reviewers before a successful submission and finish", async () => {
  const f = fixture({ autoFinish: false, workflow: chainWorkflow() });
  await reviewReady(f);
  await failParticipant(f, "checks");
  await f.gate.reconcile();
  assert(!f.state().jobs.some(job => job.role === "final"));
  await f.tool("report", reportInput(f), "checks");
  assert(!f.state().jobs.some(job => job.role === "final"));
  await f.finish("checks");
  assert(f.state().jobs.some(job => job.role === "final"));
});

for (const [outcome, error, retries] of [
  ["interrupted", undefined, 0],
  ["interrupted", { type: "AbortError", message: "User stopped", status: 503 }, 0],
  ["interrupted", { type: "UnknownError", message: "Unknown cause" }, 0],
  ["interrupted", { type: "ProviderError", message: "Unavailable", status: 503 }, 1],
  ["interrupted", { type: "ProviderError", message: "Rate limited", status: 429 }, 1],
  ["interrupted", { type: "ProviderError", message: "Request timed out", status: 408 }, 1],
  ["failed", { type: "PermissionDenied", message: "Denied" }, 0],
  ["failed", { type: "AuthenticationError", message: "Sign in" }, 0],
  ["failed", { type: "ProviderError", message: "Bad request", status: 400 }, 0],
  ["failed", { type: "ProviderError", message: "Sign in", status: 401 }, 0],
]) {
  test(`${outcome} with ${error?.type ?? "no error"}/${error?.status ?? "no status"} uses ${retries} retries`, async () => {
    const f = fixture();
    await f.start();
    await failParticipant(f, "builder", outcome, error);
    await f.gate.reconcile();
    assert.equal(f.state().subagentRetriesUsed, retries);
    assert.equal(f.state().phase, retries ? "BUILDING" : "BLOCKED");
  });
}

for (const legacy of [false, true]) {
  test(`${legacy ? "legacy runs" : "zero retry limits"} retain fail-closed behavior`, async () => {
    const f = fixture({ maxSubagentRetries: 0 });
    await f.start();
    if (legacy) {
      const run = f.state();
      delete run.maxSubagentRetries;
      delete run.subagentRetriesUsed;
      f.data.set(f.gate.key, run);
    }
    await failParticipant(f, "builder");
    await f.restart().reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().subagentRetriesUsed ?? 0, 0);
  });
}

for (const role of ["builder", reviewers[0]]) {
  test(`a ${role} failure after submission cannot retry committed state`, async () => {
    const f = fixture({ autoFinish: false });
    await f.start();
    await f.tool("candidate", candidateInput(), "builder");
    if (role !== "builder") {
      await f.finish("builder");
      await f.tool("report", reportInput(f), role);
    }
    await failParticipant(f, role);
    await f.gate.reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().subagentRetriesUsed, 0);
  });
}

for (const command of ["cancel", "interrupt"]) {
  test(`user ${command} prevents relaunch of a failed participant`, async () => {
    const f = fixture();
    await f.start();
    await failParticipant(f, "builder");
    await f.gate.control("ses_root", command);
    const deliveries = f.deliveries.size;
    await f.restart().reconcile();
    assert.equal(f.state().phase, command === "cancel" ? "CANCELLED" : "BLOCKED");
    assert.equal(f.state().subagentRetriesUsed, 0);
    assert.equal(f.deliveries.size, deliveries);
  });
}

test("execution retries do not extend deadlines or retry missing submissions", async () => {
  for (const late of [false, true]) {
    const f = fixture();
    await f.start();
    if (late) {
      await failParticipant(f, "builder");
      await f.gate.reconcile();
      f.advance(31 * 60 * 1000);
      await failParticipant(f, "builder");
      await f.gate.reconcile();
    } else await f.finish("builder");
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().subagentRetriesUsed, late ? 1 : 0);
  }
});

test("report-only recovery on the final round preserves reviews and gates dependent dispatch", async () => {
  const f = fixture({ maxRounds: 1, workflow: readWorkflow(), autoFinish: false });
  await reviewReady(f);
  const role = "test-engineer";
  await f.tool("report", reportInput(f), reviewers[0]);
  await f.finish(reviewers[0]);
  const before = f.state();
  const original = before.jobs.findLast(job => job.role === role);
  await f.finish(role); // Simulates a step-capped turn: succeeded, but only prose was produced.
  const run = f.state();
  const recovery = run.jobs.at(-1);
  assert.equal(run.phase, "REVIEWING");
  assert.equal(run.round, run.maxRounds);
  assert.equal(recovery.kind, "report_only");
  assert.equal(recovery.reportRecoveryOf, original.id);
  assert.equal(recovery.sessionID, original.sessionID);
  assert.equal(recovery.deadline, original.deadline);
  assert.equal(recovery.candidate, before.candidate.id);
  assert.equal(recovery.requirements, original.requirements);
  assert.equal(run.subagentRetriesUsed, 0);
  assert.deepEqual(run.reports, before.reports);
  assert(!run.jobs.some(job => job.role === "specification-reviewer"));
  assert.match(recovery.text, /Do not restart review/);
  assert.match(recovery.text, /changes_requested .*missing or failing required tests/);
  assert.match(recovery.text, /submit blocked/);
  assert.doesNotMatch(recovery.text, /repeat applicable UI/);
  assert.match(statusView(run).nextAction, /no operator action/);
  assert.equal(statusView(run).participants.find(p => p.reviewer === role).reportOnly, true);
  assert.match(statusView(run, role).nextAction, /existing evidence/);
  const event = contextDocument(run, "history", "orchestrator").events.at(-1);
  assert.equal(event.recoveryDispatch, recovery.id);
  const count = f.deliveries.size;
  await f.restart().reconcile();
  await f.gate.reconcile();
  assert.equal(f.deliveries.size, count);
  assert.equal(f.state().jobs.at(-1).id, recovery.id);
  await f.tool("report", reportInput(f), role);
  assert(!f.state().jobs.some(job => job.role === "specification-reviewer"),
    "a saved report alone does not satisfy the dependency");
  await f.finish(role);
  assert.equal(f.state().jobs.at(-1).role, "specification-reviewer");
  await f.tool("report", reportInput(f), "specification-reviewer");
  await f.finish("specification-reviewer");
  assert.equal(f.state().phase, "APPROVED");
  assert(f.state().htmlReport.path);
  const history = contextDocument(f.state(), "history", "orchestrator").events;
  assert(history.some(entry => entry.phase === "REPORT_RECOVERY_REPORT" && entry.verdict === "approve"));
  assert(history.some(entry => entry.phase === "REPORT_RECOVERY_FINISHED" &&
    entry.outcome === "succeeded" && entry.submitted));
});

for (const verdict of ["changes_requested", "blocked"]) {
  test(`report-only recovery preserves the reviewer's ${verdict} verdict`, async () => {
    const f = fixture();
    await reviewReady(f);
    await f.finish("test-engineer");
    await f.tool("report", reportInput(f, {
      verdict, findings: verdict === "changes_requested" ? [finding] : [],
      summary: "Existing evidence identifies a defect or a missing required check.",
    }), "test-engineer");
    assert.equal(f.state().reports["test-engineer"].verdict, verdict);
    if (verdict === "changes_requested") {
      await approveReviewers(f, reviewers.filter(role => role !== "test-engineer"));
      assert.equal(f.state().phase, "TRIAGING");
      assert.equal(f.state().findings[0].reviewer, "test-engineer");
    } else assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().htmlReport, null);
  });
}

for (const outcome of ["succeeded", "failed", "interrupted"]) {
  test(`a report-only turn that ${outcome} without a report never gets another retry`, async () => {
    const f = fixture({ maxSubagentRetries: 10 });
    await reviewReady(f);
    await f.finish("test-engineer");
    assert.equal(f.state().jobs.at(-1).kind, "report_only");
    const count = f.state().jobs.filter(job => job.role === "test-engineer").length;
    if (outcome === "succeeded") await f.finish("test-engineer");
    else {
      await failParticipant(f, "test-engineer", outcome, { type: "ProviderError", status: 503 });
      await f.gate.reconcile();
    }
    assert.equal(f.state().phase, "BLOCKED");
    assert.match(f.state().reason, /report-only recovery/);
    assert.equal(f.state().jobs.filter(job => job.role === "test-engineer").length, count);
    assert.equal(f.state().subagentRetriesUsed, 0);
    assert.equal(f.state().reports["test-engineer"], undefined);
    const deliveries = f.deliveries.size;
    await f.restart().reconcile();
    assert.equal(f.deliveries.size, deliveries);
  });
}

test("legacy runs do not acquire report recovery on reload or resume", async () => {
  const f = fixture();
  await reviewReady(f);
  const run = f.state();
  delete run.reportRecoveryEnabled;
  f.data.set(f.gate.key, run);
  await f.finish("test-engineer");
  assert.equal(f.state().phase, "BLOCKED");
  assert(!f.state().jobs.some(job => job.kind === "report_only"));
  await f.restart().control("ses_root", "resume");
  assert.equal(f.state().reportRecoveryEnabled, undefined);
});

test("report-only recovery survives an uncertain sent-flag write without duplicate admission", async () => {
  const f = fixture();
  await reviewReady(f);
  failNextWrite(f, run => run.jobs.some(job => job.kind === "report_only" && job.sent), "sent flag unavailable");
  await assert.rejects(f.finish("test-engineer"), /sent flag unavailable/);
  const recovery = f.state().jobs.at(-1);
  assert.equal(recovery.sent, false);
  assert(f.deliveries.has(recovery.id));
  rejectDuplicatePrompt(f, recovery.id);
  const count = f.deliveries.size;
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, count);
  assert.equal(f.state().jobs.at(-1).sent, true);
  assert.equal(f.state().history.filter(entry => entry.phase === "REPORT_RECOVERY").length, 1);
});

for (const stage of ["permission", "final-identity"]) {
  for (const identity of ["agent", "parent", "location"]) {
    test(`report-only admission rechecks ${identity} after a ${stage} wait`, async () => {
      const f = fixture();
      await reviewReady(f);
      const sessionID = f.state().sessions["test-engineer"];
      const changeIdentity = () => {
        const session = f.sessions.get(sessionID);
        if (identity === "agent") session.agent = "build";
        if (identity === "parent") session.parentID = "ses_unrelated";
        if (identity === "location") session.location.directory = "/elsewhere";
      };
      if (stage === "permission") {
        let assertions = 0;
        f.ctx.permission.assert = async () => {
          if (++assertions === 2) changeIdentity();
        };
      } else {
        const authorize = f.gate.authorize.bind(f.gate);
        let assertions = 0;
        f.gate.authorize = (...args) => {
          if (args[0] === sessionID && ++assertions === 3) changeIdentity();
          return authorize(...args);
        };
      }
      await f.finish("test-engineer");
      assert.equal(f.state().phase, "BLOCKED");
      const recovery = f.state().jobs.find(job => job.kind === "report_only");
      assert(recovery);
      assert(!f.deliveries.has(recovery.id), "do not admit work into a changed session");
    });
  }
}

for (const peersFinished of [false, true]) {
  test(`report recovery reconciles a saved report before the lost sent marker (${peersFinished ? "handoff" : "reviewing"})`, async () => {
    const f = fixture({ maxRounds: 1, autoFinish: false });
    await reviewReady(f);
    if (peersFinished) {
      for (const role of reviewers.filter(role => role !== "test-engineer")) {
        await f.tool("report", reportInput(f), role);
        await f.finish(role);
      }
    }
    failNextWrite(f, run => run.jobs.some(job => job.kind === "report_only" && job.sent), "sent flag unavailable");
    await assert.rejects(f.finish("test-engineer"), /sent flag unavailable/);
    const recovery = f.state().jobs.find(job => job.kind === "report_only");
    rejectDuplicatePrompt(f, recovery.id);
    // Crash after saving the report, before its flush can recover admission evidence.
    f.gate.flush = async () => { throw new Error("crash after report persistence"); };
    await assert.rejects(f.tool("report", reportInput(f), "test-engineer"), /crash after report persistence/);
    const saved = f.state().jobs.find(job => job.id === recovery.id);
    assert(saved.done);
    assert.equal(saved.sent, false);
    const session = f.sessions.get(recovery.sessionID);
    session.time.idle = session.time.busy + 1;
    f.messages.get(session.id).push({
      type: "idle", id: "msg_recovery_finished", outcome: "succeeded",
      time: { created: session.time.idle },
    });
    await f.restart().reconcile();
    const finished = f.state().jobs.find(job => job.id === recovery.id);
    assert.equal(finished.sent, true);
    assert.equal(finished.finished, true);
    assert.equal(finished.completionID, "msg_recovery_finished");
    if (!peersFinished) {
      for (const role of reviewers.filter(role => role !== "test-engineer")) {
        await f.tool("report", reportInput(f), role);
        await f.finish(role);
      }
    } else if (f.state().phase === "REPORTING") await f.tool("report_html", htmlInput(f));
    assert.equal(f.state().phase, "APPROVED");
    assert.equal(f.state().round, f.state().maxRounds);
  });
}

for (const cause of ["candidate", "requirements", "deadline", "permission", "identity", "cancel", "interrupt"]) {
  test(`report-only recovery cannot proceed after ${cause} changes`, async () => {
    const f = fixture();
    await reviewReady(f);
    // Stop just after the durable reservation, before admission, as a crash would.
    const flush = f.gate.flush.bind(f.gate);
    f.gate.flush = async () => {
      if (f.gate.run.jobs.at(-1).kind === "report_only") throw new Error("crash before admission");
      return flush();
    };
    await assert.rejects(f.finish("test-engineer"), /crash before admission/);
    const recovery = f.state().jobs.at(-1);
    assert.equal(recovery.sent, false);
    assert(!f.deliveries.has(recovery.id));
    if (cause === "candidate") f.change();
    if (cause === "requirements") {
      const run = f.state();
      run.requirements += "\nNew requirement";
      f.data.set(f.gate.key, run);
    }
    if (cause === "deadline") f.advance(31 * 60 * 1000);
    if (cause === "permission") f.ctx.permission.assert = async () => { throw new Error("dispatch denied"); };
    if (cause === "identity") f.sessions.get(recovery.sessionID).agent = "build";
    const gate = f.restart();
    if (["cancel", "interrupt"].includes(cause)) await gate.control("ses_root", cause);
    await gate.reconcile();
    assert(["BLOCKED", "CANCELLED"].includes(f.state().phase), f.state().phase);
    assert(!f.deliveries.has(recovery.id));
    assert.equal(f.state().jobs.filter(job => job.kind === "report_only").length, 1);
  });
}

test("an expired reviewer turn cannot reserve report-only recovery", async () => {
  const f = fixture();
  await reviewReady(f);
  f.advance(31 * 60 * 1000);
  await f.finish("test-engineer");
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /deadline/);
  assert(!f.state().jobs.some(job => job.kind === "report_only"));
});

test("report recovery is independent per reviewer and resets only for a new candidate", async () => {
  const f = fixture({ maxSubagentRetries: 0 });
  await reviewReady(f);
  for (const role of reviewers.slice(0, 2)) await f.finish(role);
  const recoveries = f.state().jobs.filter(job => job.kind === "report_only");
  assert.deepEqual(recoveries.map(job => job.role), reviewers.slice(0, 2));
  for (const role of reviewers) {
    await f.tool("report", reportInput(f, {
      verdict: role === "test-engineer" ? "changes_requested" : "approve",
    }), role);
  }
  assert.equal(f.state().phase, "TRIAGING");
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  const normal = f.state().jobs.findLast(job => job.role === "test-engineer");
  assert.equal(normal.kind, "work");
  assert.match(normal.text, /"nextAction":"Read complete requirements/);
  await f.finish("test-engineer");
  const recovery = f.state().jobs.at(-1);
  assert.equal(recovery.kind, "report_only");
  assert.notEqual(recovery.candidate, recoveries[0].candidate);
  assert.equal(f.state().round, 2);
  assert.equal(f.state().subagentRetriesUsed, 0);
});

test("a saved retry survives an uncertain sent-flag write without consuming more budget", async () => {
  const f = fixture();
  await f.start();
  await failParticipant(f, "builder");
  failNextWrite(f, run => run.jobs.some(job => job.retryOf && job.sent), "sent flag unavailable");
  await assert.rejects(f.gate.reconcile(), /sent flag unavailable/);
  const retry = f.state().jobs.at(-1);
  assert.equal(retry.sent, false);
  assert(f.deliveries.has(retry.id));
  rejectDuplicatePrompt(f, retry.id);
  const count = f.deliveries.size;
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, count);
  assert.equal(f.state().subagentRetriesUsed, 1);
  assert.equal(f.state().jobs.at(-1).id, retry.id);
  assert.equal(f.state().jobs.at(-1).sent, true);
});

test("reload refuses a saved retry when dispatch permission was revoked", async () => {
  const f = fixture();
  const retryID = await crashAfterRetryReservation(f);
  f.ctx.permission.assert = async () => { throw new Error("Dispatch permission revoked"); };
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /permission revoked/);
  assert(!f.deliveries.has(retryID));
  assert.equal(f.state().subagentRetriesUsed, 1);
});

for (const admitted of [false, true]) {
  test(`reload fences an unresolved retry prompt admission (${admitted ? "visible" : "not yet visible"} in history)`, async () => {
    const f = fixture();
    await f.start();
    await failParticipant(f, "builder");
    const prompt = f.ctx.session.prompt;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const settled = Promise.withResolvers();
    let retryID;
    let attempts = 0;
    f.ctx.session.prompt = async input => {
      if (input.sessionID === "ses_root") return prompt(input);
      attempts++;
      retryID = input.id;
      if (admitted) await prompt(input);
      entered.resolve();
      try {
        await release.promise; // Ignore the SDK cancellation signal.
        if (!admitted) await prompt(input);
        return input;
      } finally { settled.resolve(); }
    };
    const retrying = f.gate.reconcile();
    const rejected = assert.rejects(retrying, /plugin unloaded/);
    await entered.promise;
    f.gate.close();
    await rejected;
    const sessionID = f.state().sessions.builder;
    assert.deepEqual(f.gate.runtime.pending(sessionID), ["session.prompt"]);
    try {
      await f.restart().reconcile();
      assert.equal(attempts, 1, "recovery must not resubmit an unresolved admission");
      assert.equal(f.state().phase, "BLOCKED");
      assert.match(f.state().reason, /unsettled admission/);
      assert(f.state().stopFailures.some(failure => failure.sessionID === sessionID));
      assert.equal(f.state().subagentRetriesUsed, 1);
    } finally {
      release.resolve();
      await settled.promise;
      await Promise.resolve();
      await Promise.resolve();
    }
    assert(f.deliveries.has(retryID));
    assert.deepEqual(f.gate.runtime.pending(sessionID), []);
    f.ctx.session.prompt = prompt;
    await f.gate.reconcile();
    assert.equal(attempts, 1);
    await f.gate.control("ses_root", "resume");
    assert.deepEqual(f.state().stopFailures, []);
    assert.equal(f.state().subagentRetriesUsed, 1);
  });
}

test("reload refuses to queue an unsent retry behind unrelated busy work", async () => {
  const f = fixture();
  const retryID = await crashAfterRetryReservation(f);
  f.sessions.get(f.state().sessions.builder).time.busy = 1_000_000;
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /busy/);
  assert(!f.deliveries.has(retryID));
});

test("an expired durable retry is never admitted after reload", async () => {
  const f = fixture();
  const saved = await crashAfterRetryReservation(f);
  f.advance(31 * 60 * 1000);
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert(!f.deliveries.has(saved));
});

test("a slow final identity check cannot admit a retry past its deadline", async () => {
  const f = fixture();
  await f.start();
  await failParticipant(f, "builder");
  const authorize = f.gate.authorize.bind(f.gate);
  let assertions = 0;
  f.gate.authorize = async (...args) => {
    const session = await authorize(...args);
    if (++assertions === 3) f.advance(31 * 60 * 1000);
    return session;
  };
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  const retry = f.state().jobs.find(job => job.retryOf);
  assert(retry);
  assert(!f.deliveries.has(retry.id));
});

test("only enrollment of a new run replenishes the retry budget", async () => {
  const f = fixture();
  await f.start();
  const first = f.state().id;
  await failParticipant(f, "builder");
  await f.gate.reconcile();
  assert.equal(f.state().subagentRetriesUsed, 1);
  await f.gate.control("ses_root", "cancel");
  await f.start();
  assert.notEqual(f.state().id, first);
  assert.equal(f.state().subagentRetriesUsed, 0);
});

test("an old candidate call queued behind retry cannot submit into its replacement turn", async () => {
  const f = fixture();
  await f.start();
  await failParticipant(f, "builder");
  const permission = pauseOperation();
  f.ctx.permission.assert = permission.wait;
  const retrying = f.gate.reconcile();
  await permission.entered;
  const stale = f.tool("candidate", candidateInput(), "builder");
  permission.release();
  await retrying;
  await assert.rejects(stale, /Stale dispatch/);
  assert.equal(f.state().candidate, null);
  assert.equal(f.state().subagentRetriesUsed, 1);
});

test("cancellation preempts retry permission waits without reserving or launching a retry", async () => {
  const f = fixture();
  await f.start();
  await failParticipant(f, "builder");
  const permission = pauseOperation();
  f.ctx.permission.assert = permission.wait;
  const retrying = f.gate.reconcile();
  const rejected = assert.rejects(retrying, /cancelled by the user/);
  await permission.entered;
  await f.gate.control("ses_root", "cancel");
  permission.release();
  await rejected;
  await f.restart().reconcile();
  assert.equal(f.state().phase, "CANCELLED");
  assert.equal(f.state().subagentRetriesUsed, 0);
  assert(!f.state().jobs.some(job => job.retryOf));
});

for (const hazard of ["busy", "unsettled", "candidate-change", "deadline"]) {
  test(`${hazard} discovered during retry authorization prevents relaunch`, async () => {
    const f = fixture({ autoFinish: false });
    await reviewReady(f);
    const role = reviewers[0];
    await failParticipant(f, role);
    f.ctx.permission.assert = async () => {
      if (hazard === "busy") f.sessions.get(f.state().sessions[role]).time.busy = 1_000_000;
      if (hazard === "unsettled") f.gate.runtime.pending = () => ["session.prompt"];
      if (hazard === "candidate-change") f.change();
      if (hazard === "deadline") f.advance(31 * 60 * 1000);
    };
    await f.gate.reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().subagentRetriesUsed, 0);
    assert(!f.state().jobs.some(job => job.retryOf));
  });
}

test("the plan is read and authorized once across transitions, recovery, resume and approval", async () => {
  const f = fixture({ autoPlan: false });
  const calls = [];
  f.ctx.permission.assert = async input => { if (input.action === "read") calls.push(input); };
  await f.start();
  const pinned = f.state().plan;
  f.changePlan();
  f.ctx.permission.assert = async input => {
    if (input.action === "read") assert.fail("an enrolled plan must not be reauthorized");
  };
  await f.tool("status", {});
  await f.tool("plan", planInput(f, { decision: "clarify", questions: ["Which fixtures?"] }));
  await f.restart().reconcile();
  const page = await f.tool("context", { run: f.state().id, section: "requirements", cursor: "" });
  assert.deepEqual(JSON.parse(page.text).plan, pinned);
  await f.gate.control("ses_root", "interrupt");
  await f.gate.control("ses_root", "resume");
  await f.tool("plan", planInput(f, {
    answers: [{ question: "Which fixtures?", answer: "Synthetic fixtures." }],
  }));
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  await approveReviewers(f);
  assert.equal(f.state().phase, "APPROVED");
  assert.deepEqual(f.state().plan, pinned);
  assert.deepEqual(f.writtenReports[0].run.plan, pinned);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].metadata.operation, "enrollment");
  assert.equal(calls[0].sessionID, "ses_root");
  assert.equal(calls[0].agent, "orchestrator");
  assert.deepEqual(calls[0].resources, ["/repo/PLAN.md"]);
  assert.match(calls[0].metadata.swarmPlanRead, /^plan_read_/);
  assert.equal(f.gate.planAuthorizations.size, 0);
});

test("legacy plan-read blockers resume from their saved snapshot without another read", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  const pinned = f.state().plan;
  await f.gate.control("ses_root", "interrupt");
  const legacy = f.state();
  legacy.reason = "Plan cannot be read: Permission denied: read";
  legacy.planReadFailure = { id: "plan_read_legacy", kind: "authorization" };
  legacy.history.push({ phase: "PLAN_READ_FAILED", diagnostic: legacy.planReadFailure });
  f.data.set(f.gate.key, legacy);
  f.ctx.permission.assert = async ({ action }) => {
    if (action === "read") assert.fail("legacy recovery must use the stored plan");
  };
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().planReadFailure, null);
  assert.equal(f.state().reason, null);
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.deepEqual(f.state().plan, pinned);
  assert(f.state().history.some(entry => entry.diagnostic?.id === "plan_read_legacy"));
});

test("permission hook observations are correlated evidence, not final attribution", async () => {
  const f = fixture({ autoPlan: false });
  f.ctx.permission.assert = async input => {
    if (input.action !== "read") return;
    f.gate.observePlanPermission({ ...input, sessionID: "ses_unrelated", effect: "deny" });
    f.gate.observePlanPermission({ ...input, effect: "allow" });
    throw new Error("A later hook rejected the request");
  };
  await assert.rejects(f.start(), /later hook/);
  const diagnostic = await f.gate.enrollmentDiagnostic("ses_root");
  assert.deepEqual(diagnostic.hook, { observed: true, point: "swarm-hook-entry", effect: "allow" });
  assert.equal(diagnostic.attribution, "unknown");
  assert.equal(f.gate.planAuthorizations.size, 0);
});

test("diagnostic inspection is bounded and cannot mask the permission error", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 20 });
  const denied = new Error("Original assertion failure");
  f.ctx.permission.assert = async () => { throw denied; };
  f.ctx.agent.get = async () => new Promise(() => {});
  f.ctx.storage.set = async () => { throw new Error("Diagnostic storage unavailable"); };
  await assert.rejects(f.start(), error => error === denied);
  assert.equal(f.gate.lastPlanFailure.policy.agent.available, false);
  assert.equal(f.gate.planAuthorizations.size, 0);
});

test("initial read authorization timeouts have typed diagnostics and cannot enroll or dispatch", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 20 });
  f.ctx.permission.assert = async () => new Promise(() => {});
  await assert.rejects(f.start(), { code: "SWARM_TIMEOUT" });
  const diagnostic = await f.gate.enrollmentDiagnostic("ses_root");
  assert.equal(f.state(), undefined);
  assert.equal(diagnostic.kind, "timeout");
  assert.equal(diagnostic.error.code, "SWARM_TIMEOUT");
  assert.equal(f.sessions.size, 1);
});

test("enrollment evidence survives reload and is restricted to its caller and location", async () => {
  const f = fixture({ autoPlan: false });
  const denied = Object.assign(new Error("Synthetic denial"), { _tag: "Tool.Error" });
  f.ctx.permission.assert = async () => { throw denied; };
  await assert.rejects(f.start(), error => error === denied);
  assert.equal(f.state(), undefined, "failed enrollment does not create a run");
  const gate = f.restart();
  f.sessions.get("ses_root").agent = "build";
  const diagnostic = await gate.enrollmentDiagnostic("ses_root");
  assert.equal(diagnostic.kind, "authorization");
  assert.equal(diagnostic.error._tag, "Tool.Error");
  assert.equal(diagnostic.policy.session.available, true);
  assert.equal(f.deliveries.size, 0);
  await assert.rejects(gate.enrollmentDiagnostic("ses_unrelated"), /No failed enrollment diagnostic/);
  f.sessions.get("ses_root").location.directory = "/elsewhere";
  await assert.rejects(gate.enrollmentDiagnostic("ses_root"), /moved to another location/);
});

test("resume refuses a missing saved snapshot instead of attempting a disk read", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const previous = f.state();
  delete previous.plan.content;
  f.data.set(f.gate.key, previous);
  f.gate.readPlan = async () => { assert.fail("a missing snapshot requires explicit re-enrollment"); };
  await assert.rejects(f.gate.control("ses_root", "resume"), /no saved plan snapshot/);
  assert.deepEqual(f.state(), previous);
});

for (const interruption of ["reload", "cancel"]) {
  test(`${interruption} during plan authorization cannot persist a false denial or dispatch`, async () => {
    const f = fixture({ autoPlan: false });
    const entered = Promise.withResolvers();
    f.ctx.permission.assert = async () => { entered.resolve(); return new Promise(() => {}); };
    const abort = new AbortController();
    const checking = f.gate.start("ses_root", "Implement the feature", {}, "PLAN.md", abort.signal);
    const rejected = assert.rejects(checking, error => {
      if (interruption === "reload") assert.equal(error.code, "SWARM_RELOAD");
      else assert.equal(error.name, "AbortError");
      return true;
    });
    await entered.promise;
    if (interruption === "reload") f.gate.close();
    else abort.abort();
    await rejected;
    assert.equal(f.state(), undefined);
    assert.equal(f.data.size, 0);
    assert.equal(f.gate.planAuthorizations.size, 0);
  });
}

test("enrollment gives the main session, builder and reviewers descriptive task titles", async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.state().title, "Implement the feature");
  assert.equal(f.sessions.get("ses_root").title, "Swarm: Implement the feature");
  assert.equal(f.sessions.get(f.state().sessions.builder).title, "builder: Implement the feature");
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  for (const reviewer of reviewers)
    assert.equal(f.sessions.get(f.state().sessions[reviewer]).title, `${reviewer}: Implement the feature`);
});

test("tool enrollment without task details names the run from its plan heading", async () => {
  const f = fixture({ autoPlan: false, readPlan: async () => ({
    content: "# Partner pipeline\n\nImplement the feature.",
    path: "/repo/PLAN.md", sha256: "plan-title-hash",
  }) });
  await f.gate.tool("start", { task: "Implement the referenced plan.", plan: "PLAN.md" }, "ses_root");
  assert.equal(f.sessions.get("ses_root").title, "Swarm: Partner pipeline");
  assert.equal(f.state().title, "Partner pipeline");
});

test("resume, reused children and reload preserve later manual session titles", async () => {
  const f = fixture();
  const update = f.ctx.session.update;
  let updates = 0;
  f.ctx.session.update = async input => { updates++; return update(input); };
  await f.start();
  const builder = f.state().sessions.builder;
  f.sessions.get("ses_root").title = "My partner pipeline notes";
  f.sessions.get(builder).title = "Builder investigation";
  await f.gate.externalPrompt("ses_root", "msg_title_clarification", { text: "Preserve the existing interface." });
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  await f.restart().reconcile();
  assert.equal(f.sessions.get("ses_root").title, "My partner pipeline notes");
  assert.equal(f.sessions.get(builder).title, "Builder investigation");
  assert.equal(updates, 1);
});

test("rejected enrollment does not rename a session", async () => {
  const f = fixture();
  f.sessions.get("ses_root").title = "Existing custom title";
  f.ctx.permission.assert = async () => { throw new Error("permission denied"); };
  f.ctx.session.update = async () => { assert.fail("failed enrollment must not rename"); };
  await assert.rejects(f.start(), /permission denied/);
  assert.equal(f.sessions.get("ses_root").title, "Existing custom title");
  assert.equal(f.state(), undefined);
});

for (const hanging of [false, true]) {
  test(`${hanging ? "timed-out" : "failed"} title updates do not block enrollment or retry after reload`, async () => {
    const f = fixture({ autoPlan: false, operationTimeout: 15 });
    let updates = 0;
    let updateSignal;
    f.ctx.session.update = async (_, { signal }) => {
      updates++;
      updateSignal = signal;
      if (hanging) return new Promise(() => {});
      throw new Error("rename unavailable");
    };
    await f.start();
    assert.equal(f.state().phase, "PLAN_REVIEW");
    assert.match(f.state().titleError, hanging ? /session.update timed out/ : /rename unavailable/);
    assert.equal(f.deliveries.size, 1, "plan review is dispatched despite a cosmetic failure");
    if (hanging) assert.equal(updateSignal.aborted, true);
    await f.restart().reconcile();
    assert.equal(updates, 1);
  });
}

test("cancellation during a title update is not swallowed as a cosmetic failure", async () => {
  const f = fixture({ autoPlan: false });
  const entered = Promise.withResolvers();
  f.ctx.session.update = async () => { entered.resolve(); return new Promise(() => {}); };
  const abort = new AbortController();
  const enrolling = f.gate.start("ses_root", "Implement the feature", {}, "PLAN.md", abort.signal);
  const rejected = assert.rejects(enrolling, /enrollment cancelled/);
  await entered.promise;
  abort.abort(new Error("enrollment cancelled"));
  await rejected;
  assert.equal(f.deliveries.size, 0);
});

test("legacy runs without a saved title retain the existing child naming fallback", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  const run = f.state();
  delete run.title;
  f.data.set(f.gate.key, run);
  await f.tool("plan", planInput(f));
  assert.equal(f.sessions.get(run.sessions.builder).title, `builder: ${run.id}`);
});
export const reportInput = (f, overrides = {}) => ({
  candidate: f.state().candidate.id, verdict: "approve", summary: "No findings",
  evidence: "Reviewed code and requirements; checks passed", findings: [], decisions: [],
  ...overrides,
});
export const triageInput = (f, decisions, summary = "Address the review feedback") => ({
  request: f.state().triageRequest.id, candidate: f.state().candidate.id, summary,
  decisions: decisions ?? f.state().findings.filter(finding => finding.status === "open")
    .map(finding => ({ findingID: finding.id, action: "fix", reason: "Verified against requirements" })),
});
export const htmlInput = f => ({
  request: f.state().reportRequest.id, candidate: f.state().candidate.id,
  title: "Completed task review",
  summary: "Implemented and independently reviewed the requested task.",
  executiveSummary: {
    rounds: reviewRounds(f.state()).map(round => ({
      candidate: round.candidate.id,
      summary: "The candidate was independently reviewed. Its outcome is recorded in the ledger.",
      reviewers: roundReviewers(round).map(reviewer => ({
        reviewer, summary: "Review evidence is recorded.",
        findings: ["The reviewer's finding decisions are retained."],
      })),
    })),
    findings: "See the authoritative finding counts and owner decisions.",
    verification: "Recorded test commands and reviewer evidence support this candidate.",
    actions: "No further action within scope; deployment readiness is not assessed.",
  },
  limitations: "Finite testing does not prove the absence of defects.",
});
export const planInput = (f, overrides = {}) => ({
  request: f.state().planReview.request, decision: "ready",
  summary: "Read the complete plan: scope, acceptance criteria and verification are clear.",
  questions: [], answers: [], ...overrides,
});
export const selectionInput = (f, overrides = {}) => ({
  request: f.state().selectionRequest.id, candidate: f.state().candidate.id,
  decisions: Object.entries(f.state().workflow.reviewers).filter(([, entry]) => !entry.required)
    .map(([reviewer]) => ({
      reviewer,
      action: f.state().selectedReviewers.includes(reviewer) ||
        f.state().candidate.ui.changes !== "none" ? "invoke" : "skip",
      reason: f.state().candidate.ui.changes === "none"
        ? "The parser-only changes do not need the described UI expertise."
        : "The changed settings screen needs the described design and usability review.",
    })),
  ...overrides,
});

for (const web of [false, true]) {
  test(`default graph waits for dependency reports and idle turns (${web ? "web" : "no UI"})`, async () => {
    const f = fixture({ workflow: readWorkflow(), autoFinish: false });
    await f.start();
    const input = candidateInput();
    if (web) input.ui = { changes: "web", evidence: "Local browser test URL and synthetic access." };
    await f.tool("candidate", input, "builder");
    await f.finish("builder");
    const upstream = ["adversarial-reviewer", "test-engineer", ...(web ? [uiReviewer] : [])];
    const jobs = role => f.state().jobs.filter(job => job.role === role);
    assert(upstream.every(role => jobs(role).length === 1));
    assert.equal(jobs("specification-reviewer").length, 0);
    assert.equal(f.sessions.has(f.state().sessions["specification-reviewer"]), false);
    for (const role of upstream) {
      await f.tool("report", reportInput(f, { evidence: `Independent evidence from ${role}.` }), role);
    }
    await f.restart().reconcile();
    assert.equal(jobs("specification-reviewer").length, 0, "reports alone do not finish turns");
    for (const role of upstream.slice(0, -1)) await f.finish(role);
    assert.equal(jobs("specification-reviewer").length, 0);
    await f.finish(upstream.at(-1));
    assert.equal(jobs("specification-reviewer").length, 1);
    assert.equal(f.state().phase, "REVIEWING");
    const evidence = await f.tool("context", {
      run: f.state().id, section: "reports", cursor: "",
    }, "specification-reviewer");
    assert.deepEqual(Object.keys(JSON.parse(evidence.text)), upstream);
    for (const role of upstream) assert.match(evidence.text, new RegExp(`Independent evidence from ${role}`));
    const prompt = jobs("specification-reviewer")[0].text;
    assert.match(prompt, /saved evidence of participating dependency ancestors/);
    const deliveries = f.deliveries.size;
    await f.restart().reconcile();
    await f.gate.reconcile();
    assert.equal(f.deliveries.size, deliveries, "recovery must not repeat downstream dispatch");
    assert.equal(jobs("specification-reviewer").length, 1);
    await f.tool("report", reportInput(f), "specification-reviewer");
    assert.equal(f.state().phase, "REVIEW_HANDOFF");
    await f.finish("specification-reviewer");
    assert.equal(f.state().phase, "APPROVED");
    assert(f.state().htmlReport.path);
  });
}

test("missing required scenario evidence returns to the same builder after specification triage", async () => {
  const f = fixture({ workflow: readWorkflow() });
  const role = "specification-reviewer";
  await reviewReady(f);
  const builder = f.state().sessions.builder;
  const originalCandidate = f.state().candidate.id;
  await approveReviewers(f, reviewers.filter(reviewer => reviewer !== role));
  const prompt = f.state().jobs.findLast(job => job.role === role).text;
  assert.match(prompt, /changes_requested .*missing or failing required tests/);
  assert.match(prompt, /blocked .*required prerequisite/);
  assert.match(prompt, /takes precedence over changes_requested/);

  const coverage = {
    id: "missing-recovery-scenario", severity: "blocker", kind: "coverage",
    location: "ConsoleEndToEndTests", description: "Required broker recovery scenario is missing.",
    expected: "Verify confirmed output after broker recovery.", actual: "Only the normal path is tested.",
    reproduction: "Inspect the passing integration suite for a broker recovery case.",
    recommendation: "Add and run an isolated broker recovery scenario.",
  };
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", summary: "Required scenario evidence is missing.", findings: [coverage],
  }), role);
  assert.equal(f.state().phase, "TRIAGING");
  assert.equal(f.state().findings[0].status, "open");

  await f.tool("triage", triageInput(f));
  assert.equal(f.state().phase, "BUILDING");
  assert.equal(f.state().jobs.at(-1).sessionID, builder);
  f.change();
  await f.tool("candidate", candidateInput([{
    findingID: `${role}:${coverage.id}`, action: "fixed", reason: "Broker recovery scenario passed.",
  }]), "builder");
  await f.finish("builder");
  assert.equal(f.state().phase, "REVIEWING");
  assert.notEqual(f.state().candidate.id, originalCandidate);
  assert.deepEqual(f.state().reports, {});
  assert.equal(f.state().htmlReport, null);
});

test("custom graph supports chains and fan-in, and completes dependencies with findings", async () => {
  const entry = after => ({ required: true, description: "Review this concern.", after });
  const workflow = { version: 1, reviewers: {
    final: entry(["left", "right", "optional"]),
    left: entry(["root"]), right: entry(["root"]), root: entry([]),
    optional: { ...entry(["root"]), required: false },
  } };
  const f = fixture({ workflow });
  const currentJobs = () => f.state().jobs.filter(job =>
    job.round === f.state().round && job.role !== "builder" && job.role !== "orchestrator")
    .map(job => job.role);
  await reviewReady(f);
  assert.deepEqual(currentJobs(), ["root"], "JSON key order must not control dispatch");
  await f.tool("report", reportInput(f, { verdict: "changes_requested", findings: [finding] }), "root");
  assert.deepEqual(currentJobs(), ["root", "left", "right"]);
  await f.tool("report", reportInput(f), "left");
  assert.equal(currentJobs().includes("final"), false);
  await f.tool("report", reportInput(f), "right");
  assert.deepEqual(currentJobs(), ["root", "left", "right", "final"]);
  assert.equal(f.state().phase, "REVIEWING", "changes_requested must not bypass downstream review");
  const upstream = contextDocument(f.state(), "reports", "final");
  assert.deepEqual(Object.keys(upstream), ["root", "left", "right"]);
  assert.equal(upstream.root.verdict, "changes_requested");
  assert.equal(contextDocument(f.state(), "findings", "final")[0].reviewer, "root");
  await assert.rejects(f.tool("report", reportInput(f, { decisions: [{
    findingID: `root:${finding.id}`, outcome: "resolved", reason: "Peer evidence was read.",
  }] }), "final"), /owned by this reviewer/);
  assert.equal(f.state().findings[0].status, "open");
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "TRIAGING");
});

test("graph runs fresh on repairs and rejects downstream reports from prior dispatches", async () => {
  const f = fixture({ workflow: chainWorkflow() });
  await reviewReady(f);
  await f.tool("report", reportInput(f, { verdict: "changes_requested" }), "checks");
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "TRIAGING");
  const previous = f.state().candidate.id;
  await f.tool("triage", triageInput(f));
  f.change();
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  assert.notEqual(f.state().candidate.id, previous);
  assert.deepEqual(f.state().reports, {});
  const downstream = () => f.state().jobs.filter(job => job.role === "final");
  assert.equal(downstream().length, 1, "old dependency evidence cannot release a new review");
  await assert.rejects(f.tool("report", reportInput(f), "final"), /not been dispatched/);
  await f.restart().reconcile();
  await f.tool("report", reportInput(f), "checks");
  assert.equal(downstream().length, 2);
  assert.equal(downstream().at(-1).round, 2);
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "APPROVED");
});

for (const failure of ["blocked", "failed", "missing-report", "timeout", "changed-candidate"]) {
  test(`dependency ${failure} prevents downstream dispatch`, async () => {
    const f = fixture({ maxSubagentRetries: 0, autoFinish: false, workflow: chainWorkflow() });
    await reviewReady(f);
    if (failure === "blocked") {
      await f.tool("report", reportInput(f, {
        verdict: "blocked", summary: "Required test server unavailable.", findings: [finding],
      }), "checks");
      assert.equal(f.state().findings[0].id, `checks:${finding.id}`);
      assert.equal(f.state().findings[0].status, "open");
    } else if (failure === "missing-report") {
      await f.finish("checks");
      assert.equal(f.state().phase, "REVIEWING");
      assert.equal(f.state().jobs.at(-1).kind, "report_only");
      assert.equal(f.state().jobs.some(job => job.role === "final"), false);
      await f.finish("checks"); // No report after the single continuation must still block.
    } else {
      if (failure === "failed") {
        const sessionID = f.state().sessions.checks;
        f.sessions.get(sessionID).time.idle = 9999;
        f.messages.get(sessionID).push({
          id: "msg_failure", type: "idle", outcome: "failed", time: { created: 9999 },
        });
      } else if (failure === "timeout") f.advance(31 * 60 * 1000);
      else f.change();
      await f.gate.reconcile();
    }
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().jobs.some(job => job.role === "final"), false);
    await f.restart().reconcile();
    assert.equal(f.state().jobs.some(job => job.role === "final"), false);
  });
}

test("graph reload uses the enrolled dependencies, not edited external configuration", async () => {
  const workflow = chainWorkflow();
  const f = fixture({ workflow });
  await reviewReady(f);
  workflow.reviewers.final.after = [];
  await f.restart().reconcile();
  assert.deepEqual(f.state().workflow.reviewers.final.after, ["checks"]);
  assert.equal(f.state().jobs.some(job => job.role === "final"), false);
  await f.tool("report", reportInput(f), "checks");
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "APPROVED");
});

test("downstream outbox recovery retains the prompt ID after dispatch persistence fails", async () => {
  const f = fixture({ workflow: chainWorkflow() });
  await reviewReady(f);
  failNextWrite(f, run => run.jobs.some(job => job.role === "final" && job.sent), "downstream sent flag not saved");
  await assert.rejects(f.tool("report", reportInput(f), "checks"), /sent flag not saved/);
  const pending = f.state().jobs.at(-1);
  assert.equal(pending.role, "final");
  assert.equal(pending.sent, false);
  assert(f.deliveries.has(pending.id));
  const deliveries = f.deliveries.size;
  await f.restart().reconcile();
  assert.equal(f.state().jobs.at(-1).id, pending.id);
  assert.equal(f.state().jobs.at(-1).sent, true);
  assert.equal(f.deliveries.size, deliveries);
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "APPROVED");
});

test("downstream deadlines start at dispatch, not while dependencies collect evidence", async () => {
  const f = fixture({ workflow: chainWorkflow() });
  await reviewReady(f);
  f.advance(29 * 60 * 1000);
  await f.tool("report", reportInput(f), "checks");
  const jobs = f.state().jobs;
  assert(jobs.find(job => job.role === "final").deadline >
    jobs.find(job => job.role === "checks").deadline + 28 * 60 * 1000);
  f.advance(29 * 60 * 1000);
  await f.tool("report", reportInput(f), "final");
  assert.equal(f.state().phase, "APPROVED");
});

async function readSection(f, section, role = "orchestrator") {
  let cursor = "";
  let text = "";
  do {
    const page = await f.tool("context", { run: f.state().id, section, cursor }, role);
    text += page.text;
    cursor = page.nextCursor;
  } while (cursor);
  return JSON.parse(text);
}

test("shared context is authorized, survives compaction/reload and rejects stale requirement pages", async () => {
  const f = fixture({
    readPlan: async (directory, reference, authorize) => {
      await authorize("/repo/PLAN.md");
      return { path: "/repo/PLAN.md", content: "Pinned full requirement.\n".repeat(2000), sha256: "pinned" };
    },
  });
  await f.start();
  const input = { run: f.state().id, section: "requirements", cursor: "" };
  const first = await f.tool("context", input, "builder");
  assert(first.nextCursor);
  const original = f.state();
  await assert.rejects(f.gate.tool("context", input, "ses_stranger"), /cannot perform/);
  const builder = f.sessions.get(f.state().sessions.builder);
  for (const [key, value, expected] of [
    ["agent", "build", /agent has changed/],
    ["parentID", "ses_other", /does not belong/],
    ["location", { directory: "/elsewhere" }, /moved/],
  ]) {
    const previous = builder[key];
    builder[key] = value;
    await assert.rejects(f.tool("context", input, "builder"), expected);
    builder[key] = previous;
  }
  f.messages.set(builder.id, [{ type: "compaction", summary: "Earlier context was summarized." }]);
  f.restart();
  const next = await f.tool("context", { ...input, cursor: first.nextCursor }, "builder");
  assert.equal(next.offset, first.text.length);
  assert.deepEqual(f.state(), original, "read-only paging must not change workflow evidence or permissions");
  assert.equal((await f.gate.inspect(builder.id)).contextRef.run, input.run);
  const document = await readSection(f, "requirements", "builder");
  assert.equal(document.plan.content, original.plan.content);
  await f.gate.externalPrompt("ses_root", "msg_context_change", { text: "Also preserve empty values." });
  await assert.rejects(f.tool("context", { ...input, cursor: first.nextCursor }, "builder"), /Stale context cursor/);
  assert.match(JSON.stringify(await readSection(f, "requirements", "builder")), /Also preserve empty values/);
  await assert.rejects(f.tool("context", { ...input, run: "run_previous" }, "builder"), /Stale context run/);
});

test("detail reads still enforce candidate invalidation and cannot release edits or approvals", async () => {
  const f = fixture();
  await reviewReady(f);
  const input = { run: f.state().id, section: "candidate", cursor: "" };
  f.change();
  await f.tool("context", input, reviewers[0]);
  assert.equal(f.state().phase, "BLOCKED");
  assert(f.state().candidateInvalidation);
  await assert.rejects(f.tool("report", reportInput(f), reviewers[0]), /Stale dispatch/);
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /Stale dispatch/);
});

test("specialist selection requires the owner, a current token and complete reasoned decisions", async () => {
  const f = fixture({ autoSelect: false });
  await selectionReady(f);
  assert.equal(f.sessions.size, 2, "no reviewer starts before selection");
  const valid = selectionInput(f);
  await assert.rejects(f.tool("select", valid, "builder"), /cannot perform/);
  const before = f.state();
  for (const invalid of [
    { ...valid, request: "stale" },
    { ...valid, candidate: "stale" },
    { ...valid, decisions: [] },
    { ...valid, decisions: [...valid.decisions, ...valid.decisions] },
    { ...valid, decisions: [{ reviewer: reviewers[0], action: "skip", reason: "Skip mandatory" }] },
    { ...valid, decisions: [{ reviewer: "unknown", action: "invoke", reason: "Unknown" }] },
    { ...valid, decisions: [{ ...valid.decisions[0], reason: " " }] },
    { ...valid, decisions: [{ ...valid.decisions[0], action: "maybe" }] },
  ]) {
    await assert.rejects(f.tool("select", invalid), /Stale|every specialist|cannot be empty|invalid choice/);
    assert.deepEqual(f.state(), before);
  }
  const prompt = [...f.deliveries.values()].at(-1).text;
  assert.match(prompt, /workflow section/);
  assert.match(JSON.stringify(contextDocument(f.state(), "workflow", "orchestrator")),
    /Review web interface usability, visual design, and interaction quality in a browser/);
  assert.match(prompt, /actual candidate changes/);
  await f.tool("select", valid);
  assert.equal(f.state().phase, "REVIEWING");
  assert.deepEqual(requiredReviewers(f.state()), reviewers);
  assert.deepEqual(f.state().candidate.selection, valid.decisions);
  await assert.rejects(f.tool("select", valid), /not accepting/);
});

test("custom specialists are selected by description, run in parallel and retain approval ownership", async () => {
  const role = "security-reviewer";
  const workflow = {
    version: 1, reviewers: {
      ...Object.fromEntries(reviewers.map(reviewer => [reviewer, {
        required: true, description: `Review ${reviewer}.`,
      }])),
      [role]: {
        required: false,
        description: "Review authentication, authorization and credential handling changes.",
      },
    },
  };
  const f = fixture({ workflow, autoSelect: false });
  f.ctx.agent.get = async ({ agentID }) => ({
    id: agentID, description: agentID === role
      ? "Review authentication, authorization and credential handling changes." : `Review ${agentID}.`,
  });
  await selectionReady(f);
  assert.match(JSON.stringify(contextDocument(f.state(), "workflow", "orchestrator")),
    /authentication, authorization/);
  const invoke = () => ({
    request: f.state().selectionRequest.id, candidate: f.state().candidate.id,
    decisions: [{ reviewer: role, action: "invoke", reason: "The parser handles authorization tokens." }],
  });
  const first = invoke();
  await f.tool("select", first);
  const specialist = f.state().sessions[role];
  assert.deepEqual(requiredReviewers(f.state()), [...reviewers, role]);
  assert(f.sessions.has(specialist));
  assert(f.state().jobs.filter(job => reviewers.includes(job.role)).every(job => !job.finished));
  await approveReviewers(f);
  assert.equal(f.state().phase, "REVIEWING", "mandatory approvals do not replace a selected specialist");
  await f.tool("report", reportInput(f, { verdict: "changes_requested", findings: [finding] }), role);
  const findingID = `${role}:${finding.id}`;
  assert.equal(f.state().findings[0].id, findingID);
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", candidateInput([{ findingID, action: "fixed", reason: "Added token validation." }]), "builder");
  await f.finish("builder");
  await assert.rejects(f.tool("select", first), /Stale/);
  const before = f.state();
  await assert.rejects(f.tool("select", {
    ...invoke(), decisions: [{ reviewer: role, action: "skip", reason: "Latest repair seems small." }],
  }), /remain required/);
  assert.deepEqual(f.state(), before);
  await f.tool("select", invoke());
  assert.equal(f.state().sessions[role], specialist, "reuse the finding owner's session");
  await approveReviewers(f);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "resolved", reason: "Original reproduction and token checks pass." }],
  }), role);
  assert.equal(f.state().phase, "APPROVED");
  assert.deepEqual(roundReviewers(reviewRounds(f.state())[0]), [...reviewers, role]);
  assert(f.writtenReports[0].narrative.executiveSummary.rounds.every(round =>
    round.reviewers.at(-1).reviewer === role));
});

test("selection recovery freezes configuration and descriptions and does not duplicate dispatch", async () => {
  const workflow = { version: 1, reviewers: {
    baseline: { required: true, description: "Review baseline concerns." },
    specialist: { required: false, description: "Reviews specialist concerns." },
  } };
  const f = fixture({ workflow, autoSelect: false });
  await selectionReady(f);
  const before = f.state();
  const deliveries = f.deliveries.size;
  workflow.reviewers = { replacement: { required: true } };
  f.ctx.agent.get = async ({ agentID }) => ({ id: agentID, description: "Changed live description." });
  await f.restart().reconcile();
  assert.deepEqual(f.state(), before);
  assert.equal(f.deliveries.size, deliveries);
  assert.equal(f.state().workflow.reviewers.specialist.description, "Reviews specialist concerns.");
  await f.tool("select", {
    request: before.selectionRequest.id, candidate: before.candidate.id,
    decisions: [{ reviewer: "specialist", action: "invoke", reason: "The full task needs this expertise." }],
  });
  await f.restart().reconcile();
  assert.deepEqual(requiredReviewers(f.state()), ["baseline", "specialist"]);
  assert.equal(f.state().jobs.filter(job => job.role === "specialist").length, 1);
  assert.equal(f.state().sessions.replacement, undefined);
});

test("invalid new workflow edits do not prevent saved selection, repairs or status", async () => {
  const workflow = { version: 1, reviewers: {
    baseline: { required: true, description: "Review baseline concerns." },
    specialist: { required: false, description: "Reviews specialist concerns." },
  } };
  const f = fixture({ workflow, autoSelect: false });
  await selectionReady(f);
  const selection = {
    request: f.state().selectionRequest.id, candidate: f.state().candidate.id,
    decisions: [{ reviewer: "specialist", action: "invoke", reason: "The task needs its described expertise." }],
  };
  workflow.version = 999;
  await f.restart().reconcile();
  assert.equal(f.state().phase, "SELECTING");
  assert.equal((await f.tool("status", {})).workflow.version, 1);
  await f.tool("select", selection);
  await f.tool("report", reportInput(f, { verdict: "changes_requested", findings: [finding] }), "specialist");
  await f.tool("report", reportInput(f), "baseline");
  await f.restart().reconcile();
  assert.equal(f.state().phase, "TRIAGING");
  await f.tool("triage", triageInput(f));
  const findingID = `specialist:${finding.id}`;
  await f.tool("candidate", candidateInput([{ findingID, action: "fixed", reason: "Fixed and checked." }]), "builder");
  await f.finish("builder");
  await f.tool("select", { ...selection, request: f.state().selectionRequest.id, candidate: f.state().candidate.id });
  await f.tool("report", reportInput(f), "baseline");
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "resolved", reason: "Verified the repair." }],
  }), "specialist");
  assert.equal(f.state().phase, "APPROVED");
  await assert.rejects(f.start(), /Invalid swarm workflow/);
  assert.equal(f.state().phase, "APPROVED", "invalid new enrollment cannot replace the saved run");
});

test("new scope can add a previously skipped specialist in a later round", async () => {
  const f = fixture({ autoSelect: false });
  await selectionReady(f);
  await f.tool("select", selectionInput(f));
  for (const role of reviewers) {
    await f.tool("report", reportInput(f, role === reviewers[0] ? {
      verdict: "changes_requested", summary: "The requirements also affect the visible error state.",
    } : {}), role);
  }
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", {
    ...candidateInput(), ui: { changes: "web", evidence: "The error state changed on /settings." },
  }, "builder");
  await f.finish("builder");
  await f.tool("select", selectionInput(f));
  assert.deepEqual(requiredReviewers(f.state()), [...reviewers, uiReviewer]);
  const rounds = reviewRounds(f.state());
  assert.deepEqual(roundReviewers(rounds[0]), reviewers);
  assert.deepEqual(roundReviewers(rounds[1]), [...reviewers, uiReviewer]);
});

test("selection deadlines and candidate changes cannot be used to bypass review", async () => {
  for (const late of [false, true]) {
    const f = fixture({ autoSelect: false });
    await selectionReady(f);
    const input = selectionInput(f);
    if (late) {
      f.advance(31 * 60 * 1000);
      await f.tool("select", input);
    } else {
      f.change();
      await assert.rejects(f.tool("select", input), /not accepting/);
    }
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.sessions.size, 2);
    assert.equal(f.writtenReports.length, 0);
  }
});

test("slow selection permissions cannot dispatch after a deadline or changed candidate", async () => {
  for (const late of [false, true]) {
    const f = fixture({ autoSelect: false });
    await selectionReady(f);
    f.ctx.permission.assert = async ({ action }) => {
      if (action === "subagent") {
        if (late) f.advance(31 * 60 * 1000);
        else f.change();
      }
    };
    const input = selectionInput(f, { decisions: [{
      reviewer: uiReviewer, action: "invoke", reason: "The complete task needs design checks.",
    }] });
    if (late) await f.tool("select", input);
    else await assert.rejects(f.tool("select", input), /not accepting/);
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().sessions[uiReviewer], undefined);
    assert.equal(f.sessions.size, 2);
  }
});

test("a workflow with only mandatory reviewers dispatches without a selection turn", async () => {
  const f = fixture({ workflow: { version: 1, reviewers: {
    safety: { required: true, description: "Review safety concerns." },
  } } });
  await reviewReady(f);
  assert.equal(f.state().selectionRequest, null);
  assert.deepEqual(requiredReviewers(f.state()), ["safety"]);
  await f.tool("report", reportInput(f), "safety");
  assert.equal(f.state().phase, "APPROVED");
});

test("legacy enrolled runs retain their baseline and UI membership without specialist selection", async () => {
  const f = fixture();
  await f.start();
  const legacy = f.state();
  delete legacy.workflow;
  delete legacy.selectedReviewers;
  delete legacy.selectionRequest;
  legacy.version = 1;
  f.data.set(f.gate.key, legacy);
  await f.tool("candidate", {
    ...candidateInput(), ui: { changes: "web", evidence: "Legacy settings page work." },
  }, "builder");
  await f.finish("builder");
  assert.equal(f.state().phase, "REVIEWING");
  assert.deepEqual(requiredReviewers(f.state()), [...reviewers, uiReviewer]);
  assert(!f.state().jobs.some(job => job.kind === "selection"));
  for (const role of [...reviewers, uiReviewer]) await f.tool("report", reportInput(f), role);
  assert.equal(f.state().phase, "APPROVED");
});

test("workflow descriptions allow enrollment when the agent API omits description metadata", async () => {
  const f = fixture();
  f.ctx.agent.get = async ({ agentID }) => ({ id: agentID });
  await f.start();
  assert.equal(f.state().workflow.reviewers["adversarial-reviewer"].description,
    "Find defects, regressions, security risks, and unnecessary complexity in the implementation.");
});

test("a required plan is reviewed before any builder exists and only the orchestrator may release it", async () => {
  const f = fixture({ autoPlan: false });
  await assert.rejects(f.gate.tool("start", { task: "No plan" }, "ses_root"), /missing plan/);
  assert.equal(f.state(), undefined);
  await f.start();
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.equal(f.state().round, 0);
  assert.equal(f.sessions.size, 1);
  assert.equal(f.deliveries.size, 1);
  assert.equal([...f.deliveries.values()][0].sessionID, "ses_root");
  assert.match(JSON.stringify(await readSection(f, "requirements")), /preserve compatibility/);
  assert.match([...f.deliveries.values()][0].text, /specific questions/);
  await assert.rejects(f.gate.tool("plan", planInput(f), "ses_stranger"), /cannot perform/);
  const builder = f.state().sessions.builder;
  f.sessions.set(builder, {
    agent: "builder", parentID: "ses_root", location: { directory: "/repo" }, time: {},
  });
  await assert.rejects(f.tool("plan", planInput(f), "builder"), /cannot perform/);
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /Stale dispatch/);
  await assert.rejects(f.tool("plan", planInput(f, { request: "stale" })), /Stale plan/);
  await f.tool("plan", planInput(f));
  assert.equal(f.state().phase, "BUILDING");
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
  await assert.rejects(f.tool("plan", planInput(f)), /not accepting/);
});

test("targeted plan questions wait across restart and require all real answers before building", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  const first = planInput(f, {
    decision: "clarify", questions: ["What is the maximum input size?", "Which error code is required?"],
    summary: "Two acceptance criteria are missing.",
  });
  await f.tool("plan", first);
  assert.equal(f.state().phase, "CLARIFYING");
  assert.equal(f.sessions.size, 1);
  await assert.rejects(f.tool("plan", first), /Stale plan/);
  f.advance(24 * 60 * 60 * 1000);
  await f.restart().reconcile();
  assert.equal(f.state().phase, "CLARIFYING", "human answers have no dispatch deadline");
  const answers = [
    { question: first.questions[0], answer: "One MiB." },
    { question: first.questions[1], answer: "INVALID_INPUT." },
  ];
  const before = f.state();
  for (const invalid of [[], answers.slice(0, 1), [answers[0], answers[0]],
    [{ question: "Unasked question", answer: "Invented" }, answers[1]]]) {
    await assert.rejects(f.tool("plan", planInput(f, { answers: invalid })), /every pending/);
    assert.deepEqual(f.state(), before);
  }
  await f.tool("plan", planInput(f, { answers }));
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().planReview.answers, answers);
  assert.match(JSON.stringify(await readSection(f, "requirements", "builder")), /INVALID_INPUT/);
  assert.equal(f.state().round, 0);
});

test("ordinary clarification replies refresh plan review without blocking or requiring resume", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  await f.tool("plan", planInput(f, {
    decision: "clarify", questions: ["How should empty input behave?"],
  }));
  const old = planInput(f);
  const deliveries = f.deliveries.size;
  await f.gate.externalPrompt("ses_root", "msg_plan_answer", { text: "Return an empty result." });
  await f.gate.externalPrompt("ses_root", "msg_plan_answer", { text: "Return an empty result." });
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.equal(f.deliveries.size, deliveries, "user admission must not dispatch another root prompt");
  assert.equal(f.state().requirements.match(/Return an empty result/g).length, 1);
  await assert.rejects(f.tool("plan", old), /Stale plan/);
  await f.tool("plan", planInput(f, {
    answers: [{ question: "How should empty input behave?", answer: "Return an empty result." }],
  }));
  assert.equal(f.state().phase, "BUILDING");
});

test("further plan clarification rounds retain prior answers and rotate the request", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  await f.tool("plan", planInput(f, { decision: "clarify", questions: ["What is the input limit?"] }));
  const previous = planInput(f, {
    decision: "clarify", questions: ["Which error code applies above that limit?"],
    answers: [{ question: "What is the input limit?", answer: "One MiB." }],
  });
  await f.tool("plan", previous);
  await assert.rejects(f.tool("plan", previous), /Stale plan/);
  assert.equal(f.sessions.size, 1);
  await f.tool("plan", planInput(f, {
    answers: [{ question: previous.questions[0], answer: "INVALID_INPUT." }],
  }));
  assert.equal(f.state().planReview.answers.length, 2);
  assert.equal(f.state().history.filter(entry => entry.phase === "PLAN_REVIEWED").length, 3);
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
});

test("changed source plans do not replace saved requirements or revoke review and approval", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  const old = planInput(f);
  const pinned = f.state().plan;
  f.changePlan();
  await f.tool("status", {});
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.equal(f.state().planReview.request, old.request);
  assert.deepEqual(f.state().plan, pinned);
  await f.tool("plan", old);
  const g = fixture();
  await reviewReady(g);
  await approveReviewers(g);
  assert.equal(g.state().phase, "APPROVED");
  const approved = g.state();
  g.changePlan();
  await g.tool("status", {});
  await g.restart().reconcile();
  assert.deepEqual(g.state(), approved);
});

test("a real external plan can change, be retargeted and disappear without rereading; new enrollment refreshes", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-pinned-plan-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, "original.md");
  const reference = path.join(root, "PLAN.md");
  await fs.writeFile(target, "# Original immutable requirements\nKeep this snapshot.");
  await fs.symlink(target, reference);
  let reads = 0;
  const f = fixture({ autoPlan: false, readPlan: (_directory, _reference, authorize) => {
    reads++;
    return readPlan(root, reference, authorize);
  } });
  t.after(() => f.gate.close());
  await f.start();
  const pinned = f.state().plan;
  const request = f.state().planReview.request;
  const runID = f.state().id;
  await fs.writeFile(target, "# Replaced requirements\nDo not adopt automatically.");
  await f.tool("status", {});
  assert.deepEqual(f.state().plan, pinned);
  await fs.unlink(reference);
  await fs.symlink(path.join(root, "missing.md"), reference);
  await f.restart().reconcile();
  assert.deepEqual(f.state().plan, pinned);
  await fs.unlink(reference);
  await fs.unlink(target);
  assert.equal(f.state().planReview.request, request);
  await f.gate.control("ses_root", "interrupt");
  await f.gate.control("ses_root", "resume");
  assert.deepEqual(f.state().plan, pinned);
  assert.equal(reads, 1);
  const page = await f.tool("context", { run: runID, section: "requirements", cursor: "" });
  assert.deepEqual(JSON.parse(page.text).plan, pinned);
  await f.gate.control("ses_root", "cancel");
  await fs.writeFile(reference, "# Explicitly refreshed requirements");
  await f.start();
  assert.notEqual(f.state().id, runID);
  assert.equal(f.state().plan.content, "# Explicitly refreshed requirements");
  assert.notEqual(f.state().plan.sha256, pinned.sha256);
  assert.equal(reads, 2, "only explicit re-enrollment reads the source again");
});

test("missing and unreadable plans fail closed; a preflight deadline can resume without code rounds", async () => {
  const missing = fixture({ readPlan: async () => { throw new Error("plan missing"); } });
  await assert.rejects(missing.start(), /plan missing/);
  assert.equal(missing.deliveries.size, 0);
  const f = fixture({ autoPlan: false, maxRounds: 1 });
  await f.start();
  const old = planInput(f);
  f.advance(31 * 60 * 1000);
  await f.tool("plan", old);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().round, 0);
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "PLAN_REVIEW");
  await assert.rejects(f.tool("plan", old), /Stale plan/);
  await f.tool("plan", planInput(f));
  assert.equal(f.state().phase, "BUILDING");
});
const finding = {
  id: "empty-input", severity: "major", kind: "defect", location: "code.js:12",
  description: "Empty input crashes", expected: "Return an empty result",
  actual: "Throws", reproduction: "Call parse('')", recommendation: "Handle empty input",
};

async function firstHandoff(f) {
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  assert.equal(f.state().phase, "HANDOFF");
  assert.equal([...f.deliveries.values()].filter(d => d.sessionID !== "ses_root").length, 1);
  await f.finish("builder");
}

async function selectionReady(f) {
  await firstHandoff(f);
  assert.equal(f.state().phase, "SELECTING");
}

export async function reviewReady(f) {
  await firstHandoff(f);
  assert.equal(f.state().phase, "REVIEWING");
}

test("builder completes before parallel review dispatch; all three approvals are required", async () => {
  const f = fixture();
  await reviewReady(f);
  assert.equal(f.deliveries.size, 6);
  const builder = f.sessions.get(f.state().sessions.builder);
  const assignment = f.state().jobs.find(job => job.role === "builder");
  assert(assignment.sessionCreated);
  assert(assignment.startedAt >= f.state().startedAt);
  assert(assignment.endedAt >= assignment.startedAt);
  assert.deepEqual(builder.permissions, f.sessions.get("ses_root").permissions);
  const prompt = [...f.deliveries.values()].find(item => item.sessionID === builder.id).text;
  assert.match(prompt, /swarm_context/);
  const requirements = await f.tool("context", {
    run: f.state().id, section: "requirements", cursor: "",
  }, "builder");
  assert.match(requirements.text, /Original requirement/);
  assert.doesNotMatch(requirements.text, /biased builder summary/);
  assert.doesNotMatch(prompt, /biased builder summary/);
  await f.tool("report", reportInput(f), reviewers[0]);
  await f.tool("report", reportInput(f), reviewers[1]);
  assert.equal(f.state().phase, "REVIEWING");
  await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(f.state().phase, "APPROVED");
  assert.deepEqual(requiredReviewers(f.state()), reviewers);
  for (const job of f.state().jobs.filter(job => reviewers.includes(job.role))) {
    assert.equal(job.submission.verdict, "approve");
    assert(job.submission.at >= job.startedAt);
    assert(job.endedAt >= job.submission.at);
  }
  assert.equal(f.state().sessions[uiReviewer], undefined);
  assert(!f.state().jobs.some(job => job.role === uiReviewer));
});

test("UI scope and evidence are required, including an explicit no-UI reason", async () => {
  const f = fixture();
  await f.start();
  for (const ui of [undefined, { changes: "web" }, { changes: "maybe", evidence: "Unknown" },
    { changes: "none", evidence: " " }]) {
    const input = candidateInput();
    if (ui === undefined) delete input.ui;
    else input.ui = ui;
    await assert.rejects(f.tool("candidate", input, "builder"), /missing|invalid choice|cannot be empty/);
    assert.equal(f.state().phase, "BUILDING");
    assert.equal(f.state().round, 0);
  }
});

for (const changes of ["web", "non-web"]) {
  test(`${changes} UI specialist runs in parallel and requires a fourth approval`, async () => {
    const f = fixture({ autoFinish: false });
    await f.start();
    const ui = { changes, evidence: "Changed settings screen. Test URL: http://localhost:3000/settings" };
    await f.tool("candidate", { ...candidateInput(), ui }, "builder");
    assert.deepEqual(f.state().candidate.ui, ui);
    await f.finish("builder");
    assert.deepEqual(requiredReviewers(f.state()), [...reviewers, uiReviewer]);
    assert.equal(f.deliveries.size, 7);
    assert(f.sessions.has(f.state().sessions[uiReviewer]), "UI reviewer launched with baseline reviewers");
    assert(f.state().jobs.filter(job => reviewers.includes(job.role)).every(job => !job.finished));
    await approveReviewers(f);
    assert.equal(f.state().phase, "REVIEWING", "three approvals cannot complete UI review");
    for (const role of reviewers.filter(role => role !== "test-engineer")) await f.finish(role);
    assert(f.state().jobs.some(job => job.role === uiReviewer), "UI review does not wait for the test engineer");
    await f.finish("test-engineer");
    assert.equal(f.state().jobs.at(-1).role, uiReviewer);
    assert.equal(f.state().phase, "REVIEWING");
    assert(f.state().jobs.filter(job => reviewers.includes(job.role)).every(job => job.finished));
    const prompt = [...f.deliveries.values()].at(-1).text;
    assert.match(prompt, /http:\/\/localhost:3000\/settings/);
    assert.match(prompt, /Playwright MCP/);
    await f.restart().reconcile();
    assert.equal(f.state().jobs.filter(job => job.role === uiReviewer).length, 1,
      "recovery does not duplicate the UI dispatch");
    await f.tool("report", reportInput(f, { evidence: "Independent rendered UI review passed" }), uiReviewer);
    assert.equal(f.state().phase, "REVIEW_HANDOFF");
    await f.finish(uiReviewer);
    assert.equal(f.state().phase, "APPROVED");
    assert.equal(f.writtenReports[0].run.reports[uiReviewer].evidence,
      "Independent rendered UI review passed");
  });
}

for (const changes of ["web", "non-web"]) {
  test(`${changes} UI scope and owner verification remain required across repair rounds`,
    () => verifyUIRepair(changes));
}

async function verifyUIRepair(changes) {
  const f = fixture();
  await f.start();
  await f.tool("candidate", {
    ...candidateInput(), ui: { changes, evidence: "Changed the settings page" },
  }, "builder");
  await f.finish("builder");
  await approveReviewers(f);
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", findings: [{ ...finding, id: "clipped-label",
      description: "Label is clipped on mobile", location: "/settings at 375px" }],
  }), uiReviewer);
  assert.equal(f.state().phase, "TRIAGING");
  const findingID = f.state().findings[0].id;
  assert.equal(findingID, `${uiReviewer}:clipped-label`);
  await f.tool("triage", triageInput(f));
  const repair = candidateInput([{
    findingID, action: "fixed", reason: "Fixed label wrapping; checked mobile viewport",
  }]);
  await f.restart().reconcile();
  const before = f.state();
  for (const downgrade of changes === "web" ? ["none", "non-web"] : ["none"]) {
    await assert.rejects(f.tool("candidate", {
      ...repair, ui: { changes: downgrade, evidence: "Only the latest repair considered" },
    }, "builder"), /UI scope cannot be downgraded/);
    assert.deepEqual(f.state(), before, "rejected scope must not change proposals, candidate, or round");
  }
  await f.tool("candidate", {
    ...repair, ui: { changes, evidence: "Settings page still changed; verified the label repair" },
  }, "builder");
  assert(f.state().uiReviewRequired);
  assert.equal(f.state().candidate.ui.changes, changes);
  await f.finish("builder");
  await assert.rejects(f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "resolved", reason: "Not the owner" }],
  }), "test-engineer"), /owned by this reviewer/);
  await approveReviewers(f);
  assert.equal(f.state().jobs.filter(job => job.role === uiReviewer).length, 2);
  await assert.rejects(f.tool("report", reportInput(f), uiReviewer), /open findings/);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "resolved", reason: "Verified mobile label in browser" }],
  }), uiReviewer);
  assert.equal(f.state().phase, "APPROVED");
}

test("every configured reviewer must be available at enrollment", async () => {
  const f = fixture();
  const checked = [];
  f.ctx.agent.get = async ({ agentID }) => {
    checked.push(agentID);
    if (agentID === uiReviewer) throw new Error("UI reviewer unavailable");
    return { id: agentID };
  };
  await assert.rejects(f.start(), /UI reviewer unavailable/);
  assert(checked.includes(uiReviewer));
  assert.equal(f.state(), undefined);
  assert.equal(f.deliveries.size, 0);
});

test("denied UI reviewer dispatch and blocked UI browser checks cannot approve", async () => {
  const f = fixture({ autoSelect: false });
  await f.start();
  f.ctx.permission.assert = async ({ resources }) => {
    if (resources.includes(uiReviewer)) throw new Error("UI review permission denied");
  };
  const input = { ...candidateInput(), ui: { changes: "web", evidence: "Changed a form" } };
  await f.tool("candidate", input, "builder");
  await f.finish("builder");
  const before = f.state();
  await assert.rejects(f.tool("select", selectionInput(f)), /permission denied/);
  assert.deepEqual(f.state(), before);
  f.ctx.permission.assert = async () => {};
  await f.tool("select", selectionInput(f));
  await approveReviewers(f);
  await f.tool("report", reportInput(f, {
    verdict: "blocked", summary: "Playwright MCP cannot reach the test app",
  }), uiReviewer);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.writtenReports.length, 0);
  assert.equal(f.openedReports.length, 0);
});

test("an unregistered session or builder cannot forge reviewer approval", async () => {
  const f = fixture();
  await reviewReady(f);
  await assert.rejects(f.gate.tool("report", reportInput(f), "ses_forged"), /cannot perform/);
  await assert.rejects(f.tool("report", reportInput(f), "builder"), /cannot perform/);
  f.sessions.get(f.state().sessions[reviewers[0]]).agent = "builder";
  await assert.rejects(f.tool("report", reportInput(f), reviewers[0]), /agent has changed/);
});

test("fixes and dismissal proposals remain open until their owner verifies them", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", findings: [finding],
  }), reviewers[0]);
  await f.tool("report", reportInput(f), reviewers[1]);
  await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(f.state().phase, "TRIAGING");
  const findingID = f.state().findings[0].id;
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /only be submitted while BUILDING/);
  await f.tool("triage", triageInput(f, [{
    findingID, action: "dismiss", reason: "The public contract rejects empty input",
  }]));
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /every open finding/);
  await f.tool("candidate", candidateInput([{
    findingID, action: "dismiss", reason: "The public contract rejects empty input",
  }]), "builder");
  assert.equal(f.state().findings[0].status, "open");
  await f.finish("builder");
  await assert.rejects(f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "dismissed", reason: "Agreed" }],
  }), reviewers[1]), /owned by this reviewer/);
  await assert.rejects(f.tool("report", reportInput(f), reviewers[0]), /open findings/);
  assert.equal(f.state().reports[reviewers[0]], undefined);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "dismissed", reason: "Verified the documented contract" }],
  }), reviewers[0]);
  await f.tool("report", reportInput(f), reviewers[1]);
  await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().findings[0].status, "dismissed");
  assert.equal(f.state().findings[0].decisions[0].proposal.reason,
    "The public contract rejects empty input");
});

test("rejected dismissals return to the orchestrator; a later verified fix can close them", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", findings: [finding],
  }), reviewers[0]);
  await approveReviewers(f, reviewers.slice(1));
  const findingID = f.state().findings[0].id;
  await f.tool("triage", triageInput(f, [{
    findingID, action: "dismiss", reason: "Orchestrator initially considers this unnecessary",
  }]));
  await f.tool("candidate", candidateInput([{
    findingID, action: "dismiss", reason: "Unnecessary",
  }]), "builder");
  await f.finish("builder");
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested",
    decisions: [{ findingID, outcome: "rejected", reason: "Public API permits empty input" }],
  }), reviewers[0]);
  await approveReviewers(f, reviewers.slice(1));
  assert.equal(f.state().phase, "TRIAGING");
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", candidateInput([{
    findingID, action: "fixed", reason: "Added guard and regression test",
  }]), "builder");
  await f.finish("builder");
  await assert.rejects(f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "dismissed", reason: "Wrong decision type" }],
  }), reviewers[0]), /does not match/);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID, outcome: "resolved", reason: "Reproduction and regression test passed" }],
  }), reviewers[0]);
  await approveReviewers(f, reviewers.slice(1));
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().findings[0].decisions.length, 2);
});

test("stale, duplicate, and malformed reports cannot corrupt the ledger", async () => {
  const f = fixture();
  await reviewReady(f);
  await assert.rejects(f.tool("report", reportInput(f, { candidate: "stale" }), reviewers[0]), /Stale/);
  await assert.rejects(f.tool("report", { verdict: "approve" }, reviewers[0]), /missing/);
  await assert.rejects(f.tool("report", reportInput(f, {
    reviewer: reviewers[1],
  }), reviewers[0]), /unexpected field/);
  const valid = reportInput(f);
  await f.tool("report", valid, reviewers[0]);
  await f.tool("report", valid, reviewers[0]);
  await assert.rejects(f.tool("report", { ...valid, summary: "Changed" }, reviewers[0]), /already/);
  assert.equal(Object.keys(f.state().reports).length, 1);
});

test("content changes revoke pending and already issued approvals", async () => {
  for (const approved of [false, true]) {
    const f = fixture();
    await reviewReady(f);
    await approveReviewers(f, approved ? reviewers : reviewers.slice(0, 1));
    f.change();
    const result = await f.tool("status", {});
    assert.equal(result.phase, "BLOCKED");
    assert.match(result.reason, /contents changed/);
    await assert.rejects(f.tool("report", reportInput(f), reviewers[1]), /Stale dispatch/);
  }
});

for (const phase of ["REVIEWING", "REPORTING", "APPROVED"]) {
  for (const field of ["head", "index"]) {
    test(`${field} changes ${phase === "APPROVED" ? "preserve" : "block"} ${phase}`, async () => {
      const f = fixture({ autoReport: phase !== "REPORTING" });
      await reviewReady(f);
      if (phase !== "REVIEWING") await approveReviewers(f);
      assert.equal(f.state().phase, phase);
      const original = f.state();
      const manifest = structuredClone(original.candidate.manifest);
      manifest[field] = `${field}-changed`;
      f.setSnapshot({ digest: "git-only-change", manifest });
      const result = await f.tool("status", {});
      if (phase === "APPROVED") {
        assert.deepEqual(result, original, "Git bookkeeping must not rewrite review provenance");
        await f.restart().reconcile();
        assert.deepEqual(f.state(), original, "the policy must survive recovery");
        await f.tool("report_html", htmlInput(f));
        assert.equal(f.writtenReports.length, 1, "report retries must remain idempotent");
        assert.equal(f.openedReports.length, 1);
      } else {
        assert.equal(result.phase, "BLOCKED");
        assert(result.candidateInvalidation.changes.some(change =>
          change.kind === (field === "head" ? "HEAD" : "index")));
      }
    });
  }
}

for (const [name, mutate] of [
  ["content", files => { files[0].digest = "changed"; }],
  ["mode", files => { files[0].mode = 0o755; }],
  ["type", files => { files[0].kind = "symlink"; files[0].mode = null; }],
  ["addition", files => { files.push({ ...files[0], path: "new.js" }); }],
  ["deletion", files => { files[0] = { ...files[0], kind: "deleted", mode: null, digest: "deleted" }; }],
  ["rename", files => { files[0].path = "renamed.js"; }],
]) {
  test(`approved ${name} changes still block after Git bookkeeping changes`, async () => {
    const f = fixture();
    await reviewReady(f);
    await approveReviewers(f);
    const manifest = structuredClone(f.state().candidate.manifest);
    manifest.head = "new-head";
    manifest.index = "new-index";
    mutate(manifest.files);
    f.setSnapshot({ digest: "changed-content-and-git", manifest });
    const result = await f.tool("status", {});
    assert.equal(result.phase, "BLOCKED");
    assert(result.candidateInvalidation.changes.some(change => change.path));
    assert(!result.candidateInvalidation.changes.some(change => ["HEAD", "index"].includes(change.kind)),
      "post-approval diagnostics must identify file changes, not harmless Git bookkeeping");
  });
}

test("approved legacy candidates without manifests still fail closed on fingerprint changes", async () => {
  const f = fixture();
  await reviewReady(f);
  await approveReviewers(f);
  const original = f.state();
  delete original.candidate.manifest;
  f.data.set(f.gate.key, original);
  const manifest = { head: "new-head", index: "new-index", files: [] };
  f.setSnapshot({ digest: "different", manifest });
  assert.equal((await f.tool("status", {})).phase, "BLOCKED");
});

test("candidate exclusions are pinned across recovery, resume, invalid edits and legacy runs", async t => {
  const options = { candidateIgnore: ["**/test-results/**"] };
  const calls = [];
  options.snapshot = async (_directory, _artifacts, settings) => {
    calls.push(structuredClone(settings.candidateIgnore));
    return { digest: "stable", files: [], manifest: { head: "h", index: "i", files: [] } };
  };
  const f = fixture(options);
  t.after(() => f.gate.close());
  await reviewReady(f);
  assert.deepEqual(f.state().candidateIgnore, ["**/test-results/**"]);
  assert.deepEqual(contextDocument(f.state(), "workflow", "orchestrator").candidateIgnore,
    ["**/test-results/**"]);
  options.candidateIgnore.push("**/dist/**");
  await f.restart().reconcile();
  assert.deepEqual(f.state().candidateIgnore, ["**/test-results/**"]);
  options.candidateIgnore.splice(0, options.candidateIgnore.length, "../invalid");
  await f.restart().reconcile();
  assert.equal((await f.tool("status", {})).phase, "REVIEWING");
  await f.gate.externalPrompt("ses_root", "msg_clarify_ignore", { text: "Preserve compatibility" });
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  await f.tool("candidate", candidateInput(), "builder");
  assert(calls.every(patterns => JSON.stringify(patterns) === '["**/test-results/**"]'));
  const legacy = f.state();
  delete legacy.candidateIgnore;
  f.data.set(f.gate.key, legacy);
  await f.tool("status", {});
  assert.deepEqual(calls.at(-1), [], "legacy runs do not silently adopt exclusions");
  await f.gate.control("ses_root", "cancel");
  await assert.rejects(f.start(), /Invalid swarm candidateIgnore/);
  options.candidateIgnore.splice(0, options.candidateIgnore.length, "**/dist/**");
  f.restart();
  await f.start();
  assert.deepEqual(f.state().candidateIgnore, ["**/dist/**"]);
  assert.deepEqual(calls.at(-1), ["**/dist/**"], "new enrollment uses the new config");
});

test("generated Playwright output preserves reviews and approval but source changes still block", async t => {
  const { root } = await gitRepo(t, "swarm-ignore-git-");
  await fs.writeFile(path.join(root, "code.js"), "source\n");
  const f = fixture({
    candidateIgnore: ["**/test-results/**"],
    snapshot: (_directory, artifacts, options) => snapshot(root, artifacts, options),
  });
  t.after(() => f.gate.close());
  await reviewReady(f);
  const candidate = f.state().candidate.id;
  await fs.mkdir(path.join(root, "test-results"));
  await fs.writeFile(path.join(root, "test-results/screen.png"), "generated");
  assert.equal((await f.tool("status", {})).phase, "REVIEWING");
  await approveReviewers(f);
  assert.equal(f.state().phase, "APPROVED");
  await fs.writeFile(path.join(root, "test-results/screen.png"), "updated");
  await f.restart().reconcile();
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().candidate.id, candidate);
  await fs.writeFile(path.join(root, "code.js"), "changed source\n");
  assert.equal((await f.tool("status", {})).phase, "BLOCKED");
  assert(f.state().candidateInvalidation.changes.some(change => change.path === "code.js"));
});

test("excluded plan source changes do not invalidate the saved requirements", async t => {
  const f = fixture({ candidateIgnore: ["**/*.md"] });
  t.after(() => f.gate.close());
  await reviewReady(f);
  const pinned = f.state().plan;
  f.changePlan();
  assert.equal((await f.tool("status", {})).phase, "REVIEWING");
  assert.deepEqual(f.state().plan, pinned);
});

test("approved real Git staging, commits and history changes preserve contents and detect hidden edits", async t => {
  const { root, git } = await gitRepo(t, "swarm-approved-git-");
  await fs.writeFile(path.join(root, ".gitignore"), "ignored.js\n");
  await fs.writeFile(path.join(root, "code.js"), "initial\n");
  await fs.writeFile(path.join(root, "removed.js"), "remove this\n");
  await fs.writeFile(path.join(root, "ignored.js"), "tracked despite ignore rule\n");
  git("add", "--force", "--", ".gitignore", "code.js", "removed.js", "ignored.js");
  git("commit", "-qm", "Initial");
  await fs.writeFile(path.join(root, "code.js"), "approved\n");
  await fs.writeFile(path.join(root, "new.js"), "approved addition\n");
  await fs.unlink(path.join(root, "removed.js"));
  const f = fixture({
    snapshot: (_directory, artifacts, options) => snapshot(root, artifacts, options),
  });
  t.after(() => f.gate.close());
  await reviewReady(f);
  await approveReviewers(f);
  const approved = f.state();
  assert.equal(approved.phase, "APPROVED");
  for (const args of [
    ["add", "--", "code.js"],
    ["restore", "--staged", "--", "code.js"],
    ["add", "-A"],
    ["commit", "-qm", "Commit reviewed files"],
    ["commit", "--amend", "-qm", "Amend reviewed commit metadata"],
    ["reset", "--soft", "HEAD^"],
    ["reset", "--mixed", "--quiet", "HEAD"],
    ["rm", "--cached", "--", "ignored.js"],
  ]) {
    git(...args);
    assert.deepEqual(await f.tool("status", {}), approved, args.join(" "));
  }
  await f.restart().reconcile();
  assert.deepEqual(f.state(), approved, "Git-only changes must survive reload without new review rounds");
  assert(!git("ls-files", "--cached", "--others", "--exclude-standard").toString().includes("ignored.js"));
  await fs.writeFile(path.join(root, "ignored.js"), "unreviewed edit hidden from git ls-files\n");
  assert.equal((await f.tool("status", {})).phase, "BLOCKED");
  assert(f.state().candidateInvalidation.changes.some(change => change.path === "ignored.js"));
});

for (const approvedKind of ["file", "directory"]) {
  test(`approved ${approvedKind} contents survive an index with the opposite topology`, async t => {
    const { root, git } = await gitRepo(t, "swarm-approved-topology-");
    const writeSource = async kind => {
      if (kind === "directory") {
        await fs.mkdir(path.join(root, "src"));
        await fs.writeFile(path.join(root, "src", "code.js"), "approved code\n");
      } else {
        await fs.writeFile(path.join(root, "src"), "approved code\n");
      }
    };
    await writeSource(approvedKind === "file" ? "directory" : "file");
    git("add", "-A");
    git("commit", "-qm", "Original topology");
    await fs.rm(path.join(root, "src"), { recursive: true });
    await writeSource(approvedKind);
    git("add", "-A");
    git("commit", "-qm", "Reviewed topology");
    const f = fixture({
      snapshot: (_directory, artifacts, options) => snapshot(root, artifacts, options),
    });
    t.after(() => f.gate.close());
    await reviewReady(f);
    await approveReviewers(f);
    const approved = f.state();
    git("reset", "--mixed", "--quiet", "HEAD^");
    await assert.rejects(snapshot(root), /Unsafe parent|Cannot fingerprint directory/,
      "active reviews must keep rejecting index topology conflicts");
    assert.deepEqual(await f.tool("status", {}), approved,
      "index-only topology conflicts must not change approved contents");
    await f.restart().reconcile();
    assert.deepEqual(f.state(), approved, "the original paths must survive reload");
    await fs.writeFile(path.join(root, approvedKind === "file" ? "src" : "src/addition.js"),
      "unreviewed change\n");
    assert.equal((await f.tool("status", {})).phase, "BLOCKED",
      "normalizing the index must not conceal changed or additional working files");
  });
}

test("candidate invalidation retains bounded, content-free snapshot differences", async () => {
  const f = fixture();
  await reviewReady(f);
  f.setSnapshot({
    digest: "contents-b",
    manifest: {
      head: "head-b", index: "index-b",
      files: [
        { path: "code.js", kind: "file", mode: 0o755, digest: "code-b" },
        { path: "new.txt", kind: "file", mode: 0o644, digest: "new-content-hash" },
      ],
    },
  });
  const result = await f.tool("status", {});
  assert.equal(result.phase, "BLOCKED");
  assert.match(result.reason, /controller blocked the run and attempted to stop active participants/);
  assert.match(result.reason, /not a reviewer verdict/);
  assert.deepEqual(result.candidateInvalidation.changes.map(change => change.kind),
    ["HEAD", "index", "mode", "content", "added", "deleted"]);
  assert(!JSON.stringify(result.candidateInvalidation).includes("new-content-hash"));
  f.setSnapshot({
    digest: "contents-a",
    manifest: { head: "head-a", index: "index-a", files: [] },
  });
  const laterStatus = await f.tool("status", {});
  assert.equal(laterStatus.candidateInvalidation.actual, "contents-b");
  assert.deepEqual(laterStatus.candidateInvalidation.changes, result.candidateInvalidation.changes);
  assert.equal(laterStatus.requirements, "Implement the feature");
});

test("a blocked run keeps its first cause and does not repeat controller notifications", async () => {
  const f = fixture();
  await reviewReady(f);
  f.change();
  await f.tool("status", {});
  const originalCause = f.state().blockCause;
  const notifications = () => f.state().jobs.filter(job =>
    job.role === "orchestrator" && job.kind === "notification").length;
  const originalNotifications = notifications();
  assert.match(originalCause.reason, /Candidate contents changed/);

  await f.gate.externalPrompt("ses_root", "msg_blocked_clarification_1", {
    text: "Clarify the changed requirement",
  });
  assert.equal(f.state().blockCause.reason, originalCause.reason);
  assert.match(f.state().reason, /New user input invalidated the candidate/);
  assert.match(f.state().requirements, /Clarify the changed requirement/);
  assert.equal(notifications(), originalNotifications);

  await f.gate.externalPrompt("ses_root", "msg_blocked_clarification_2", {
    text: "Add another clarification",
  });
  assert.equal(f.state().blockCause.reason, originalCause.reason);
  assert.match(f.state().requirements, /Add another clarification/);
  assert.equal(notifications(), originalNotifications);
});

test("recovery retries a missing blocked notice and deduplicates once queued", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.gate.locked(async () => {
    f.gate.run.rootStopRequired = true;
    await f.gate.block("Initial block cause");
  });
  const notices = () => f.state().jobs.filter(job =>
    job.role === "orchestrator" && job.kind === "notification" && !job.cancelled);
  assert.equal(notices().length, 0);

  const blocked = f.state();
  blocked.rootStopRequired = false;
  f.data.set(f.gate.key, blocked);
  await f.gate.reconcile();
  assert.equal(notices().length, 1);
  const noticeID = notices()[0].id;
  await f.gate.reconcile();
  assert.deepEqual(notices().map(job => job.id), [noticeID]);
});

test("successful resume clears the current block cause", async () => {
  const f = fixture();
  await reviewReady(f);
  f.change();
  await f.tool("status", {});
  assert.match(f.state().blockCause.reason, /Candidate contents changed/);
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().blockCause, null);
  assert.equal(f.state().phase, "BUILDING");
});

test("a queued resume clarification cannot be applied to a replacement blocked run", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const original = f.state();

  const reading = pauseOperation(f.gate.readPlan);
  f.gate.readPlan = reading.wait;
  const prompt = f.ctx.session.prompt;
  f.ctx.session.prompt = async input => {
    await prompt(input);
    await f.ctx.session.interrupt({ sessionID: input.sessionID });
  };
  const starting = f.gate.start("ses_root", "Replacement task", {}, "PLAN.md");
  await reading.entered;
  const recovering = f.gate.reconcile();
  const resuming = assert.rejects(f.gate.control("ses_root", "resume", {
    prompt: { text: "Clarification for the original task" },
  }), /The run changed/);
  reading.release();
  await Promise.all([starting, recovering, resuming]);

  assert.notEqual(f.state().id, original.id);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().requirements, "Replacement task");
});

test("restart recovers handoff and never duplicates review dispatch", async () => {
  const f = fixture();
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  const builder = f.sessions.get(f.state().sessions.builder);
  builder.outcome = "succeeded";
  builder.time.idle = 100_000;
  f.messages.get(builder.id).push({
    type: "idle", id: "msg_idle_restart", outcome: "succeeded", time: { created: 100_000 },
  });
  await f.restart().reconcile();
  assert.equal(f.state().phase, "REVIEWING");
  await f.gate.reconcile();
  assert.equal(f.deliveries.size, 6);
  await Promise.all(reviewers.map(role => f.tool("report", reportInput(f), role)));
  assert.equal(f.state().phase, "APPROVED");
});

test("retry after prompt succeeded but durable sent flag failed uses the same prompt ID", async () => {
  const f = fixture();
  failNextWrite(f, run => run.jobs.some(job => job.sent), "simulated save failure");
  await assert.rejects(f.start(), /save failure/);
  assert.equal(f.deliveries.size, 1);
  assert.equal(f.state().jobs[0].sent, false);
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, 1);
  assert.equal(f.state().jobs[0].sent, true);
});

test("dispatch failures, missing submissions, interruption, and deadlines fail closed", async () => {
  const f = fixture();
  f.ctx.session.prompt = async () => { throw new Error("provider unavailable"); };
  await f.start();
  assert.equal(f.state().phase, "BLOCKED");
  for (const failure of ["missing", "interrupted", "deadline"]) {
    const g = fixture();
    await g.start();
    if (failure === "deadline") {
      g.advance(31 * 60 * 1000);
      await g.gate.reconcile();
    } else if (failure === "missing") {
      await g.finish("builder");
    } else {
      const child = g.sessions.get(g.state().sessions.builder);
      child.outcome = "interrupted";
      child.time.idle = 100_000;
      g.messages.get(child.id).push({
        type: "idle", id: "msg_idle_interrupt", outcome: "interrupted", time: { created: 100_000 },
      });
      await g.gate.reconcile();
    }
    assert.equal(g.state().phase, "BLOCKED", failure);
  }
});

test("a blocked reviewer and the round limit cannot become implicit approval", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.tool("report", reportInput(f, {
    verdict: "blocked", summary: "Required database unavailable",
  }), reviewers[1]);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().reports[reviewers[1]].verdict, "blocked");
  const g = fixture({ maxRounds: 1 });
  await reviewReady(g);
  await g.tool("report", reportInput(g, {
    verdict: "changes_requested", findings: [finding],
  }), reviewers[0]);
  for (const role of reviewers.slice(1)) await g.tool("report", reportInput(g), role);
  assert.equal(g.state().phase, "BLOCKED");
  assert.equal(g.state().htmlReport, null);
  await g.gate.control("ses_root", "resume");
  assert.equal(g.state().phase, "TRIAGING");
  assert.equal(g.state().maxRounds, 2);
  assert.equal(g.state().findings[0].status, "open");
  assert.equal(g.state().htmlReport, null);
});

async function rejectRepair(f) {
  const existing = f.state().findings[0];
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested",
    ...(existing ? {
      decisions: [{ findingID: existing.id, outcome: "rejected", reason: "The reproduction still fails." }],
    } : { findings: [finding] }),
  }), reviewers[0]);
  await approveReviewers(f, reviewers.slice(1));
}

async function submitRepair(f) {
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", candidateInput([{
    findingID: f.state().findings[0].id, action: "fixed", reason: "Added an empty-input guard.",
  }]), "builder");
  await f.finish("builder");
}

function controllerTui(f, confirm = async () => true) {
  let handlers;
  const subscribers = [];
  let request;
  const resume = registerOperator({ session: { synthetic: async () => {} }, rpc: { register: (_, methods) => {
    handlers = methods;
    return { events: { emit: (_, data) => {
      request = data;
      return Promise.all(subscribers.map(notify => notify({ data })));
    } } };
  } } }, f.gate, operatorDefinition);
  const context = { error: (_, message) => { throw new Error(message); } };
  const commands = new Map();
  const alerts = [];
  const inboxes = new Map();
  const client = {
    rpc: () => ({ events: { on: (_, callback) => { subscribers.push(callback); } },
      ...Object.fromEntries(Object.entries(handlers).map(([name, handle]) =>
        [name, input => handle(input, context)])) }),
    session: {
      get: input => f.ctx.session.get(input),
      list: async ({ parentID }) => ({
        data: [...f.sessions.values()].filter(session => session.parentID === parentID), cursor: {},
      }),
      interrupt: f.ctx.session.interrupt,
      inbox: {
        list: async ({ sessionID }) => inboxes.get(sessionID) ?? [],
        cancel: async ({ sessionID, inboxID }) => {
          inboxes.set(sessionID, inboxes.get(sessionID).filter(item => item.id !== inboxID));
        },
      },
    },
  };
  const attach = (confirm, current = () => ({ type: "session", sessionID: "ses_root" })) => setupControls({
    client,
    keymap: { layer: factory => factory().commands.forEach(command => commands.set(command.id, command)) },
    ui: {
      router: { current },
      toast: { show: () => {} },
      dialog: { confirm, alert: async value => { alerts.push(value.message); } },
    },
  }, operatorDefinition);
  attach(confirm);
  return {
    inboxes, alerts, client, attach, request: () => request,
    continue: async (text = "", attachments = {}) => {
      try { return await (await resume)("ses_root", { text, ...attachments }); }
      catch (error) { alerts.push(error.message); }
    },
    interrupt: () => commands.get("swarm.interrupt").run(),
  };
}

test("an accepted stop keeps its clarification across a competing resume and peer cancellation", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const ui = controllerTui(f);
  ui.inboxes.set("ses_root", [{ id: "queued_manual" }]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rpc = ui.client.rpc;
  const resumeStopped = f.gate.resumeStopped.bind(f.gate);
  f.gate.resumeStopped = async (...args) => {
    entered.resolve();
    await release.promise;
    return resumeStopped(...args);
  };
  const first = ui.continue("Original clarification");
  await entered.promise;
  assert.deepEqual(ui.inboxes.get("ses_root"), []);
  await ui.continue("Replacement clarification");
  assert.match(ui.alerts[0], /already pending/);
  await rpc().releaseResume({ request: ui.request().request, client: "other-client" });
  release.resolve();
  await first;
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.match(f.state().requirements, /Original clarification/);
  assert.doesNotMatch(f.state().requirements, /Replacement/);
});

test("a slash command delayed in root lookup cannot replace a request accepted after a later pause", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const ui = controllerTui(f);
  const lookup = Promise.withResolvers();
  const releaseLookup = Promise.withResolvers();
  const get = f.ctx.session.get;
  f.ctx.session.get = async input => {
    f.ctx.session.get = get;
    lookup.resolve();
    await releaseLookup.promise;
    return get(input);
  };
  const stale = ui.continue("Stale clarification");
  await lookup.promise;
  await ui.interrupt();
  ui.inboxes.set("ses_root", [{ id: "manual" }]);
  const committing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const resumeStopped = f.gate.resumeStopped.bind(f.gate);
  f.gate.resumeStopped = async (...args) => {
    committing.resolve();
    await finish.promise;
    return resumeStopped(...args);
  };
  const current = ui.continue("Current clarification");
  await committing.promise;
  releaseLookup.resolve();
  await stale;
  assert.match(ui.alerts[0], /blocked run or resume request changed/);
  finish.resolve();
  await current;
  assert.match(f.state().requirements, /Current clarification/);
  assert.doesNotMatch(f.state().requirements, /Stale clarification/);
});

test("leaving a second TUI does not cancel the root viewer's open resume dialog", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const decision = Promise.withResolvers();
  const departed = Promise.withResolvers();
  const ui = controllerTui(f, () => decision.promise);
  let visible = "ses_root";
  ui.attach(async () => { visible = "ses_other"; departed.resolve(); return false; },
    () => ({ type: "session", sessionID: visible }));
  ui.inboxes.set("ses_root", [{ id: "manual" }]);
  const resuming = ui.continue("Keep this request");
  await departed.promise;
  await new Promise(resolve => setImmediate(resolve));
  decision.resolve(true);
  await resuming;
  assert.deepEqual(ui.alerts, []);
  assert.match(f.state().requirements, /Keep this request/);
});

test("a declined request cannot be accepted by another client viewing the same root", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const ui = controllerTui(f, async () => false);
  ui.inboxes.set("ses_root", [{ id: "manual" }]);
  await ui.continue("Declined clarification");
  const { runID, request, blockID, stopRevision } = ui.request();
  await assert.rejects(ui.client.rpc().control({ runID, request, action: "interrupt", protocolVersion: 3,
    continueAfterStop: true, expectedBlockID: blockID, expectedStopRevision: stopRevision,
    client: "other-client" }), /already decided/);
  assert.equal(f.state().phase, "BLOCKED");
  assert.deepEqual(ui.inboxes.get("ses_root"), [{ id: "manual" }]);
});

test("failed native inspection leaves the fallback usable and the slash request retryable", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const ui = controllerTui(f);
  const rpc = ui.client.rpc;
  ui.client.rpc = () => {
    const api = rpc();
    return { ...api, inspect: async input => {
      const get = f.ctx.storage.get;
      f.ctx.storage.get = async () => { throw new Error("Storage unavailable"); };
      try { return await api.inspect(input); } finally { f.ctx.storage.get = get; }
    } };
  };
  await ui.continue("First attempt");
  assert(ui.alerts.some(message => message.includes(`--request ${ui.request().request}`)));
  ui.client.rpc = rpc;
  await ui.continue("Retry clarification");
  assert.match(f.state().requirements, /Retry clarification/);
  assert.doesNotMatch(f.state().requirements, /First attempt/);
});

for (const clarification of ["", "Keep the existing API and test an empty request."]) {
  test(`TUI recovery continues the same five-round run with uncertain inboxes (${clarification ? "clarified" : "unchanged"})`, async () => {
    const f = fixture({ maxRounds: 5 });
    await reviewReady(f);
    for (let round = 1; round <= 5; round++) {
      if (round > 1) await submitRepair(f);
      await rejectRepair(f);
    }
    const original = f.state();
    assert.equal(original.phase, "BLOCKED");
    // Recreate the observed incident: root and child admissions cannot be
    // certified through history alone, and the root is still running.
    const uncertain = f.state();
    uncertain.rootStopRequired = true;
    for (const job of uncertain.jobs) {
      job.consumed = false;
      job.inboxConfirmed = false;
      job.admissionUncertain = true;
    }
    f.data.set(f.gate.key, uncertain);
    for (const [sessionID, history] of f.messages) {
      f.messages.set(sessionID, history.filter(message =>
        !uncertain.jobs.some(job => job.id === message.id)));
    }
    f.sessions.get("ses_root").time.idle = 0;
    const ui = controllerTui(f);
    for (const sessionID of f.sessions.keys()) ui.inboxes.set(sessionID, [{ id: `queued_${sessionID}` }]);
    const attachments = clarification ? { files: [{ uri: "file:///repo/task.md" }], skills: [{ id: "review" }] } : {};
    await ui.continue(clarification, attachments);
    assert.deepEqual(ui.alerts, []);
    const resumed = f.state();
    assert.equal(resumed.phase, clarification ? "PLAN_REVIEW" : "TRIAGING");
    assert.equal(resumed.id, original.id);
    assert.equal(resumed.maxRounds, 10);
    assert.equal(resumed.roundBudget, 5);
    assert.equal(resumed.round, 5);
    assert.equal(resumed.operatorStop, undefined);
    assert.deepEqual(resumed.stopFailures, []);
    assert.equal(resumed.rootStopRequired, false);
    assert.deepEqual(resumed.findings, original.findings);
    assert.deepEqual(resumed.plan, original.plan);
    assert.equal(resumed.htmlReport, null);
    assert.equal(resumed.history.filter(entry => entry.phase === "ROUND_BUDGET_EXTENDED").length, 1);
    assert(resumed.history.some(entry => entry.phase === "ROUND_BUDGET_EXTENDED" &&
      entry.previousMaxRounds === 5 && entry.maxRounds === 10));
    if (clarification) {
      assert.equal(resumed.history.filter(entry => entry.clarification === clarification).length, 1);
      assert.match(resumed.requirements, /Keep the existing API/);
      assert(resumed.files.some(file => file.uri === "file:///repo/task.md"));
      assert(resumed.skills.some(skill => skill.id === "review"));
      assert.notEqual(resumed.planReview.approved, resumed.planReview.requirements);
      await f.approvePlan();
      assert.equal(f.state().phase, "TRIAGING");
    } else assert.equal(resumed.requirements, original.requirements);
    assert([...ui.inboxes.values()].every(inbox => inbox.length === 0));
    const beforeDuplicate = f.state();
    await ui.continue(clarification);
    assert.deepEqual(f.state(), beforeDuplicate);
    assert.match(ui.alerts.at(-1), /Only a blocked run/);
  });
}

test("continue cannot extend rounds or record clarification before participant stops are confirmed", async () => {
  const f = fixture({ maxRounds: 1 });
  await reviewReady(f);
  await rejectRepair(f);
  const original = f.state();
  f.ctx.session.interrupt = async () => { throw new Error("Stop unavailable"); };
  f.sessions.get("ses_root").time.busy = Number.MAX_SAFE_INTEGER;
  const ui = controllerTui(f);
  await ui.continue("New requirement.");
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().maxRounds, 1);
  assert.equal(f.state().requirements, original.requirements);
  assert(!f.state().history.some(entry => entry.phase === "ROUND_BUDGET_EXTENDED"));
  assert.match(ui.alerts[0], /Recovery is incomplete/);
  assert(f.state().operatorStop);
});

test("a stale blocked-episode continuation cannot preempt resumed work", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const blocked = f.state();
  await assert.rejects(f.gate.control("ses_root", "continue", {
    expectedBlockID: blocked.blockCause.id,
  }), /exact native-stop confirmation/);
  await f.gate.control("ses_root", "resume");
  const active = f.state();
  let preemptions = 0;
  const interrupt = f.gate.runtime.interrupt.bind(f.gate.runtime);
  f.gate.runtime.interrupt = (...args) => { preemptions++; return interrupt(...args); };
  await assert.rejects(f.gate.control("ses_root", "interrupt", {
    expectedBlockID: blocked.blockCause.id,
  }), /blocked run changed/);
  assert.deepEqual(f.state(), active);
  assert.equal(preemptions, 0);
});

test("a later client pause invalidates an older continuation's exact stop token", async () => {
  const f = fixture({ maxRounds: 1 });
  await reviewReady(f);
  await rejectRepair(f);
  const before = f.state();
  const a = controllerTui(f);
  f.sessions.get("ses_root").time.busy = Math.max(1, (f.sessions.get("ses_root").time.idle ?? 0) + 1);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rpc = a.client.rpc;
  a.client.rpc = (...args) => {
    const api = rpc(...args);
    return { ...api, confirm: async input => {
      entered.resolve();
      await release.promise;
      return api.confirm(input);
    } };
  };
  const continuing = a.continue("Old clarification");
  await entered.promise;
  const b = controllerTui(f);
  await b.interrupt();
  assert.deepEqual(b.alerts, []);
  assert.equal(f.state().operatorStop, undefined);
  release.resolve();
  await continuing;
  assert.match(a.alerts[0], /run or operator stop changed/);
  assert.equal(f.state().maxRounds, 1);
  assert.equal(f.state().requirements, before.requirements);
  assert.equal(f.state().phase, "BLOCKED");
});

test("a later confirmed pause supersedes a continuation still waiting for its first stop token", async () => {
  const f = fixture({ maxRounds: 1 });
  await reviewReady(f);
  await rejectRepair(f);
  const before = f.state();
  const a = controllerTui(f);
  f.sessions.get("ses_root").time.busy = Math.max(1, (f.sessions.get("ses_root").time.idle ?? 0) + 1);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rpc = a.client.rpc;
  const get = f.ctx.session.get;
  a.client.rpc = (...args) => {
    const api = rpc(...args);
    return { ...api, control: input => {
      f.ctx.session.get = async request => {
        f.ctx.session.get = get;
        entered.resolve();
        await release.promise;
        return get(request);
      };
      return api.control(input);
    } };
  };
  const continuing = a.continue("Obsolete clarification.");
  await entered.promise;
  const b = controllerTui(f);
  await b.interrupt();
  assert.deepEqual(b.alerts, []);
  assert.equal(f.state().blockCause.id, before.blockCause.id);
  assert.equal(f.state().operatorStop, undefined);
  assert(f.state().stopRevision > (before.stopRevision ?? 0));
  release.resolve();
  await continuing;
  assert.match(a.alerts[0], /later stop superseded/);
  assert.equal(f.state().requirements, before.requirements);
  assert.equal(f.state().maxRounds, 1);
  assert.equal(f.state().phase, "BLOCKED");
});

test("preempting a stop before its control reply cannot strand an unissued native-pass lease", async () => {
  const f = fixture();
  await f.start();
  const a = controllerTui(f);
  const get = f.ctx.session.get;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  f.ctx.session.get = async input => {
    if (first && input.sessionID === f.state().sessions.builder && f.state().operatorStop) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return get(input);
  };
  const stopping = a.interrupt();
  await entered.promise;
  assert.deepEqual(f.state().operatorStop.nativeStops, []);
  const b = controllerTui(f);
  await b.interrupt();
  await stopping;
  release.resolve();
  assert.deepEqual(b.alerts, []);
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().operatorStop, undefined);
  assert(a.alerts.some(message => /cancelled by the user/.test(message)));
});

test("native confirmation requires explicit reservation after the control receipt", async () => {
  const f = fixture();
  await f.start();
  let handlers;
  registerOperator({ rpc: { register: (_, methods) => { handlers = methods; } } }, f.gate, operatorDefinition);
  const context = { error: (_, message) => { throw new Error(message); } };
  const receipt = await handlers.control({ runID: f.state().id, action: "interrupt", protocolVersion: 3 }, context);
  const operationID = receipt.operatorStop.id;
  assert.deepEqual(receipt.operatorStop.nativeStops, []);
  const input = {
    runID: receipt.runID, operationID, rootInboxEmpty: true, participantInboxesEmpty: true,
  };
  await assert.rejects(handlers.confirm(input, context), /native stop pass was not reserved/);
  const reservation = { runID: receipt.runID, operationID };
  await handlers.beginStop(reservation, context);
  await handlers.beginStop(reservation, context);
  assert.deepEqual(f.state().operatorStop.nativeStops, [operationID]);
  await handlers.finishStop({ runID: receipt.runID, operationID, requestsSettled: true }, context);
  await assert.rejects(handlers.beginStop(reservation, context), /already settled/);
  assert.deepEqual(f.state().operatorStop.nativeStops, []);
  await f.ctx.session.interrupt({ sessionID: "ses_root", resume: false });
  await handlers.confirm(input, context);
  assert.equal(f.state().operatorStop, undefined);
});

test("cooperative recovery does not permanently register rejected or already-cancelled external input", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  // The host may reject later hooks or cancel this item without delivering it.
  // No strict pre-enqueue registry remains to mistake that absence for a leak.
  await f.gate.externalPrompt(f.state().sessions.builder, "msg_never_delivered", { text: "External input" });
  const ui = controllerTui(f);
  await ui.continue();
  assert.deepEqual(ui.alerts, []);
  assert.equal(f.state().phase, "BUILDING");
});

for (const initiallyBlocked of [false, true]) {
  test(`the TUI interrupt preempts a wedged operation at the selected revision (${initiallyBlocked ? "blocked" : "active"})`, async () => {
    const f = fixture({ operationTimeout: 1000 });
    await f.start();
    if (initiallyBlocked) await f.gate.control("ses_root", "interrupt");
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.ctx.permission.assert = async () => { entered.resolve(); await release.promise; };
    const waiting = f.gate.locked(() => f.gate.ctx.permission.assert({ action: "synthetic" }));
    const rejected = assert.rejects(waiting, /cancelled by the user/);
    await entered.promise;
    const ui = controllerTui(f);
    await ui.interrupt();
    await rejected;
    release.resolve();
    assert.deepEqual(ui.alerts, []);
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().operatorStop, undefined);
  });
}

test("a guarded continuation stop rejects a switched root before mutating the run", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const before = f.state();
  f.sessions.get("ses_root").agent = "build";
  await assert.rejects(f.gate.control(before.root, "interrupt", {
    operatorID: "test-stop",
    expectedBlockID: before.blockCause.id, expectedStopRevision: before.stopRevision, continueAfterStop: true,
  }), /back to Orchestrator/);
  assert.deepEqual(f.state(), before);
});

test("a pending server interrupt prevents TUI reuse even when later native interrupts succeed", async () => {
  const f = fixture({ operationTimeout: 10 });
  await f.start();
  const raw = f.ctx.session.interrupt;
  const release = Promise.withResolvers();
  let held = false;
  f.ctx.session.interrupt = async input => {
    if (!held && input.sessionID !== "ses_root") {
      held = true;
      await release.promise;
    }
    return raw(input);
  };
  await f.gate.control("ses_root", "interrupt");
  assert(held);
  assert(f.gate.runtime.pending(f.state().sessions.builder).includes("session.interrupt"));
  const ui = controllerTui(f);
  await ui.continue();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(ui.alerts[0], /Admissions were pending/);
  release.resolve();
  await release.promise;
  await Promise.resolve();
  await ui.continue();
  assert.equal(f.state().phase, "BUILDING");
});

test("a gateway timeout cannot release a native stop lease or permit a successful retry to resume", async () => {
  const f = fixture({ maxRounds: 1 });
  await reviewReady(f);
  await rejectRepair(f);
  const ui = controllerTui(f);
  f.sessions.get("ses_root").time.busy = (f.sessions.get("ses_root").time.idle ?? 0) + 1;
  const raw = ui.client.session.interrupt;
  let first = true;
  let lateInterrupt;
  ui.client.session.interrupt = async input => {
    if (first && input.sessionID === "ses_root") {
      first = false;
      lateInterrupt = () => raw(input);
      throw Object.assign(new Error("Upstream request still running"), { status: 504 });
    }
    return raw(input);
  };
  await ui.continue("Do not lose this clarification");
  const firstToken = f.state().operatorStop.id;
  assert(f.state().operatorStop.nativeStops.includes(firstToken));
  await ui.continue("Do not lose this clarification");
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().maxRounds, 1);
  assert(f.state().operatorStop.nativeStops.includes(firstToken));
  assert(!f.state().requirements.includes("Do not lose this clarification"));
  await lateInterrupt();
  assert.equal(f.state().phase, "BLOCKED");
});

test("atomic native confirmation does not issue more server interrupts before new work", async () => {
  const f = fixture();
  await f.start();
  await f.gate.control("ses_root", "interrupt");
  const raw = f.ctx.session.interrupt;
  let confirming = false;
  f.ctx.session.interrupt = input => {
    assert(!confirming, "confirmation must only verify already-stopped participants");
    return raw(input);
  };
  const ui = controllerTui(f);
  f.sessions.get("ses_root").time.busy = (f.sessions.get("ses_root").time.idle ?? 0) + 1;
  const rpc = ui.client.rpc;
  ui.client.rpc = (...args) => {
    const api = rpc(...args);
    return { ...api, confirm: input => { confirming = true; return api.confirm(input); } };
  };
  await ui.continue();
  assert.deepEqual(ui.alerts, []);
  assert.equal(f.state().phase, "BUILDING");
});

test("the default allowance is eight and a resume before exhaustion does not renew it", async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.state().maxRounds, 8);
  assert.equal(f.state().roundBudget, 8);
  await f.gate.control("ses_root", "interrupt");
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().maxRounds, 8);
  assert.equal(f.state().roundBudget, 8);
  assert(!f.state().history.some(entry => entry.phase === "ROUND_BUDGET_EXTENDED"));
});

test("explicit resumes renew full enrolled allowances, preserving findings and review history", async () => {
  const f = fixture({ maxRounds: 2 });
  await reviewReady(f);
  const original = f.state();
  for (let round = 1; round <= 6; round++) {
    if (round > 1) await submitRepair(f);
    await rejectRepair(f);
    assert.equal(f.state().round, round);
    assert.equal(f.state().htmlReport, null);
    if (round % 2) {
      assert.equal(f.state().phase, "TRIAGING");
      continue;
    }
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().maxRounds, round);
    const before = f.state();
    const deliveries = f.deliveries.size;
    // Changing live options cannot change the enrolled allowance on recovery.
    await f.restart({ maxRounds: 10 }).reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.equal(f.state().maxRounds, round);
    assert.equal(f.deliveries.size, deliveries);
    await f.gate.control("ses_root", "resume");
    const resumed = f.state();
    assert.equal(resumed.phase, "TRIAGING");
    assert.equal(resumed.id, original.id);
    assert.equal(resumed.round, round);
    assert.equal(resumed.maxRounds, round + 2);
    assert.equal(resumed.roundBudget, 2);
    assert.equal(resumed.subagentRetriesUsed, before.subagentRetriesUsed);
    assert.deepEqual(resumed.plan, original.plan);
    assert.deepEqual(resumed.findings, before.findings);
    assert.deepEqual(resumed.reports, before.reports);
    assert.deepEqual(resumed.history.slice(0, before.history.length), before.history);
    assert.deepEqual(contextDocument(resumed, "history", "orchestrator").events
      .filter(entry => entry.phase === "ROUND_BUDGET_EXTENDED").at(-1), {
      at: resumed.history.findLast(entry => entry.phase === "ROUND_BUDGET_EXTENDED").at,
      phase: "ROUND_BUDGET_EXTENDED", round,
      previousMaxRounds: round, maxRounds: round + 2, roundBudget: 2,
    });
    await assert.rejects(f.gate.control("ses_root", "resume"), /Only a blocked run/);
    assert.equal(f.state().maxRounds, round + 2);
  }
  await submitRepair(f);
  await assert.rejects(f.tool("report", reportInput(f), reviewers[0]), /open findings/);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID: f.state().findings[0].id, outcome: "resolved",
      reason: "Verified the reproduction and the regression test." }],
  }), reviewers[0]);
  assert.equal(f.state().phase, "REVIEWING");
  assert.equal(f.state().htmlReport, null);
  await approveReviewers(f, reviewers.slice(1));
  assert.equal(f.state().phase, "APPROVED");
  assert(f.state().htmlReport.path);
  assert.equal(f.state().round, 7);
  assert.equal(reviewRounds(f.state()).length, 7);
});

test("a saved five-round run adopts the current eight-round allowance on exhausted resume", async () => {
  const f = fixture({ maxRounds: 5 });
  await reviewReady(f);
  for (let round = 1; round <= 5; round++) {
    if (round > 1) await submitRepair(f);
    await rejectRepair(f);
  }
  const legacy = f.state();
  assert.equal(legacy.phase, "BLOCKED");
  delete legacy.roundBudget;
  f.data.set(f.gate.key, legacy);
  await f.restart({ maxRounds: undefined }).control("ses_root", "resume");
  assert.equal(f.state().phase, "TRIAGING");
  assert.equal(f.state().round, 5);
  assert.equal(f.state().maxRounds, 13);
  assert.equal(f.state().roundBudget, 8);
  await f.restart({ maxRounds: 3 }).reconcile();
  assert.equal(f.state().roundBudget, 8);
  assert.equal(f.state().maxRounds, 13);
});

for (const blocker of ["identity", "operator-stop", "participant-stop", "cancelled"]) {
  test(`round renewal cannot bypass ${blocker}`, async () => {
    const f = fixture({ maxRounds: 1 });
    await reviewReady(f);
    await rejectRepair(f);
    const blocked = f.state();
    let sessionID = "ses_root";
    let expected;
    if (blocker === "identity") {
      sessionID = blocked.sessions.builder;
      expected = /cannot perform/;
    } else if (blocker === "operator-stop") {
      blocked.operatorStop = { id: "stop_pending" };
      f.data.set(f.gate.key, blocked);
      expected = /awaiting confirmation/;
    } else if (blocker === "participant-stop") {
      f.ctx.session.interrupt = async () => { throw new Error("Stop unavailable"); };
      expected = /could not be confirmed stopped/;
    } else {
      await f.gate.control("ses_root", "cancel");
      expected = /Only a blocked run/;
    }
    const deliveries = f.deliveries.size;
    await assert.rejects(f.gate.control(sessionID, "resume"), expected);
    assert.equal(f.state().maxRounds, 1);
    assert(!f.state().history.some(entry => entry.phase === "ROUND_BUDGET_EXTENDED"));
    assert.equal(f.deliveries.size, deliveries);
  });
}

for (const phase of [
  "PLAN_REVIEW", "CLARIFYING", "BUILDING", "REVIEWING", "REPORTING", "BLOCKED", "APPROVED", "CANCELLED",
]) {
  test(`prefixed side questions leave ${phase} unchanged`, async t => {
    const f = fixture({
      autoPlan: !["PLAN_REVIEW", "CLARIFYING"].includes(phase),
      autoReport: phase !== "REPORTING",
    });
    t.after(() => f.gate.close());
    if (["REVIEWING", "REPORTING", "APPROVED"].includes(phase)) {
      await reviewReady(f);
      if (phase === "REVIEWING") await f.tool("report", reportInput(f), reviewers[0]);
      else await approveReviewers(f);
    } else {
      await f.start();
      if (phase === "CLARIFYING") {
        await f.tool("plan", planInput(f, {
          decision: "clarify", questions: ["How should empty input behave?"],
        }));
      } else if (phase === "BLOCKED") await f.gate.control("ses_root", "interrupt");
      else if (phase === "CANCELLED") await f.gate.control("ses_root", "cancel");
    }
    assert.equal(f.state().phase, phase);
    const before = f.state();
    const sessions = structuredClone([...f.sessions]);
    const deliveries = structuredClone([...f.deliveries]);
    for (const [index, text] of [
      "btw: Why this approach?", "question: What happens next?",
      "BTW:Why this approach?", "QuEsTiOn:What happens next?",
      " \tbtw: Why this approach?", "\n question: What happens next?",
      "btw:", "question:",
    ].entries()) {
      const prompt = {
        text,
        files: [{ uri: "file:///repo/side-question.md", name: "side-question.md" }],
        skills: [{ id: "side-question-skill" }],
      };
      await f.gate.externalPrompt("ses_root", `msg_side_${index}`, prompt);
      await f.gate.externalPrompt("ses_root", `msg_side_${index}`, prompt);
      assert.deepEqual(f.state(), before, text);
      assert.deepEqual([...f.sessions], sessions, "side questions must not interrupt participants");
      assert.deepEqual([...f.deliveries], deliveries, "side questions must not enqueue workflow prompts");
    }
    if (phase === "REVIEWING") {
      await f.restart().reconcile();
      assert.deepEqual(f.state(), before, "existing approvals and requirements must survive reload");
    }
  });
}

test("only exact leading side-question prefixes bypass requirement invalidation", async t => {
  for (const [index, text] of [
    "Can you answer this question: why?", "A note btw: support empty inputs.",
    "btw support empty inputs", "question about empty inputs",
    "btw : support empty inputs", "question : support empty inputs",
    "btw-extra: support empty inputs", "questionnaire: support empty inputs",
  ].entries()) {
    const f = fixture();
    t.after(() => f.gate.close());
    await reviewReady(f);
    await f.gate.externalPrompt("ses_root", `msg_requirement_${index}`, { text });
    assert.equal(f.state().phase, "BLOCKED", text);
    assert(f.state().requirements.includes(text));
  }
});

test("side questions preserve pinned plans but do not suppress candidate file invalidation", async t => {
  for (const prefix of ["btw:", "question:"]) {
    for (const change of ["change", "changePlan"]) {
      const f = fixture();
      t.after(() => f.gate.close());
      await reviewReady(f);
      f[change]();
      await f.gate.externalPrompt("ses_root", "msg_side_file_change", {
        text: `${prefix} Why this approach?`,
      });
      assert.equal((await f.tool("status", {})).phase,
        change === "change" ? "BLOCKED" : "REVIEWING", `${prefix} ${change}`);
    }
  }
});

test("new user requirements revoke approvals, deduplicate retries, and survive resume", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.gate.externalPrompt("ses_root", "msg_clarify", { text: "Also support empty inputs" });
  await f.gate.externalPrompt("ses_root", "msg_clarify", { text: "Also support empty inputs" });
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().requirements.match(/Also support empty inputs/g).length, 1);
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  assert.equal(f.state().phase, "BUILDING");
  assert.match(JSON.stringify(await readSection(f, "requirements", "builder")), /Also support empty inputs/);
  await f.gate.control("ses_root", "cancel");
  assert.equal(f.state().phase, "CANCELLED");
});

test("user messages after approval leave the completed run unchanged across restart", async () => {
  const f = fixture();
  await reviewReady(f);
  await approveReviewers(f);
  assert.equal(f.state().phase, "APPROVED");
  assert(f.state().htmlReport.path);
  const approved = f.state();
  const sessions = structuredClone([...f.sessions]);
  const deliveries = structuredClone([...f.deliveries]);
  const prompt = {
    text: "Thanks. Can you explain the result?",
    files: [{ uri: "file:///repo/follow-up.md", name: "follow-up.md" }],
    skills: [{ id: "follow-up-skill" }],
  };
  await f.gate.externalPrompt("ses_root", "msg_after_approval", prompt);
  await f.gate.externalPrompt("ses_root", "msg_after_approval", prompt);
  await f.gate.externalPrompt("ses_root", "msg_follow_up", { text: "Also support empty inputs." });
  assert.equal(f.state().phase, "APPROVED");
  assert.deepEqual(f.state(), approved, "messages must not change phase, requirements, report, or history");
  assert.deepEqual([...f.sessions], sessions, "completed participants must not be interrupted");
  assert.deepEqual([...f.deliveries], deliveries, "messages must not dispatch blocker notifications");
  await f.restart().reconcile();
  assert.deepEqual(await f.tool("status", {}), approved, "approval must remain durable");
  assert.equal(f.writtenReports.length, 1);
  assert.equal(f.openedReports.length, 1);
});

test("only one active run can own a checkout; moved sessions cannot submit", async () => {
  const f = fixture();
  await f.start();
  await assert.rejects(f.start(), /already has an active run/);
  f.sessions.get(f.state().sessions.builder).location.directory = "/elsewhere";
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /moved/);
  f.sessions.get("ses_root").agent = "build";
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
});

test("permission denial prevents any builder dispatch", async () => {
  const f = fixture();
  f.ctx.permission.assert = async () => { throw new Error("Policy denies reviewer"); };
  await assert.rejects(f.start(), /Policy denies/);
  assert.equal(f.deliveries.size, 0);
});

test("an orchestrator child owns its own builder and reviewers, not the outer parent", async () => {
  const f = fixture();
  f.sessions.get("ses_root").parentID = "ses_outer";
  await reviewReady(f);
  for (const role of reviewers) {
    assert.equal(f.sessions.get(f.state().sessions[role]).parentID, "ses_root");
    await f.tool("report", reportInput(f), role);
  }
  assert.equal(f.state().phase, "APPROVED");
  await assert.rejects(f.gate.tool("status", {}, "ses_outer"), /cannot perform/);
});

test("tool enrollment forwards stored attachments and skills natively without mention offsets", async () => {
  const f = fixture({
    files: [{ data: "c2NyZWVuc2hvdA==", mime: "image/png", source: { type: "data" },
      name: "spec.png", mention: { start: 4, end: 8 } }],
    skills: [{ id: "test-skill", name: "Test skill", mention: { start: 1, end: 3 } }],
  });
  await f.tool("start", { task: "Implement the attached screenshot", plan: "PLAN.md" });
  const builderPrompt = [...f.deliveries.values()].find(item => item.sessionID === f.state().sessions.builder);
  const planPrompt = [...f.deliveries.values()].find(item => item.sessionID === "ses_root");
  assert.deepEqual(builderPrompt.files, [{
    uri: "data:image/png;base64,c2NyZWVuc2hvdA==", name: "spec.png",
  }]);
  assert.deepEqual(builderPrompt.skills, [{ id: "test-skill" }]);
  assert.deepEqual(planPrompt.files, builderPrompt.files, "the orchestrator receives the plan's supporting attachments");
  assert.deepEqual(planPrompt.skills, builderPrompt.skills);
  assert.doesNotMatch(builderPrompt.text, /c2NyZWVuc2hvdA==/);
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  for (const role of reviewers) {
    const prompt = [...f.deliveries.values()].find(item => item.sessionID === f.state().sessions[role]);
    assert.deepEqual(prompt.files, builderPrompt.files);
    assert.deepEqual(prompt.skills, builderPrompt.skills);
  }
});

test("command attachments combine with older conversation attachments without stale mentions", async () => {
  const f = fixture({ files: [{
    data: "b2xk", mime: "application/pdf", name: "old.pdf", source: { type: "data" },
  }] });
  await f.gate.start("ses_root", "Implement both documents", {
    files: [{ uri: "data:image/png;base64,bmV3", mention: { start: 0, end: 3 } }],
    skills: [{ id: "extra-skill", mention: { start: 0, end: 3 } }],
  }, "PLAN.md");
  await f.approvePlan();
  const prompt = [...f.deliveries.values()].find(item => item.sessionID === f.state().sessions.builder);
  assert.equal(prompt.files.length, 2);
  assert(prompt.files.every(file => !Object.hasOwn(file, "mention")));
  assert.deepEqual(prompt.skills, [{ id: "extra-skill" }]);
});

test("reviewer turn completion is awaited before a fast follow-up round", async () => {
  const f = fixture({ autoFinish: false });
  await reviewReady(f);
  for (const role of reviewers) {
    await f.tool("report", reportInput(f, {
      verdict: "changes_requested", summary: "Improve the check",
    }), role);
  }
  assert.equal(f.state().phase, "REVIEW_HANDOFF");
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
  await f.finish(reviewers[0]);
  await f.finish(reviewers[1]);
  assert.equal(f.state().phase, "REVIEW_HANDOFF");
  await f.finish(reviewers[2]);
  assert.equal(f.state().phase, "TRIAGING");
  await f.tool("triage", triageInput(f));
  assert.equal(f.state().phase, "BUILDING");
  // Merely being idle from the old turn, even with a misleading timestamp,
  // must not be mistaken for the newly dispatched prompt finishing.
  f.sessions.get(f.state().sessions.builder).time.idle = 1_000_000;
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BUILDING");
  await f.tool("candidate", candidateInput(), "builder");
  await f.finish("builder");
  await approveReviewers(f);
  assert.equal(f.state().phase, "REVIEW_HANDOFF");
  for (const role of reviewers) await f.finish(role);
  assert.equal(f.state().phase, "APPROVED");
});

test("submissions cannot bypass deadlines between recovery sweeps", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.tool("report", reportInput(f), reviewers[0]);
  await f.tool("report", reportInput(f), reviewers[1]);
  f.advance(31 * 60 * 1000);
  const result = await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(result.phase, "BLOCKED");
  assert.match(result.reason, /after its deadline/);
  const g = fixture();
  await g.start();
  g.advance(31 * 60 * 1000);
  await g.tool("candidate", candidateInput(), "builder");
  assert.equal(g.state().phase, "BLOCKED");
  assert.equal(g.state().candidate, null);
});

test("delayed recovery accepts a submitted turn that finished before its deadline", async () => {
  const f = fixture({ autoFinish: false });
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  const builder = f.sessions.get(f.state().sessions.builder);
  builder.time.idle = 2000;
  f.messages.get(builder.id).push({
    type: "idle", id: "msg_ontime", outcome: "succeeded", time: { created: 2000 },
  });
  f.advance(31 * 60 * 1000);
  await f.restart().reconcile();
  assert.equal(f.state().phase, "REVIEWING");
});

test("compaction may remove the dispatch prompt without losing turn completion", async () => {
  const f = fixture();
  await f.start();
  await f.tool("candidate", candidateInput(), "builder");
  const builder = f.sessions.get(f.state().sessions.builder);
  builder.time.idle = 2000;
  f.messages.set(builder.id, [{
    type: "idle", id: "msg_after_compaction", outcome: "succeeded", time: { created: 2000 },
  }]);
  await f.gate.reconcile();
  assert.equal(f.state().phase, "REVIEWING");
});

test("failed reporting notifications are not retried into ordinary Build", async () => {
  const f = fixture();
  await reviewReady(f);
  const original = f.ctx.session.prompt;
  f.ctx.session.prompt = async input => {
    if (input.sessionID === "ses_root") throw new Error("temporary notification failure");
    return original(input);
  };
  await approveReviewers(f);
  assert.equal(f.state().phase, "BLOCKED");
  assert(f.state().jobs.some(job => job.role === "orchestrator" && !job.sent));
  f.sessions.get("ses_root").agent = "build";
  f.ctx.session.prompt = original;
  await f.restart().reconcile();
  assert.equal([...f.deliveries.values()].filter(prompt => prompt.sessionID === "ses_root").length, 2);
  assert(f.state().jobs.findLast(job => job.role === "orchestrator").cancelled);
});

test("failed follow-up enqueue leaves no sibling mutations outside the controller lock", async () => {
  const f = fixture();
  await reviewReady(f);
  for (const role of reviewers) {
    await f.tool("report", reportInput(f, {
      verdict: "changes_requested", summary: "Improve the checks",
    }), role);
  }
  await f.tool("triage", triageInput(f));
  await f.tool("candidate", candidateInput(), "builder");
  const original = f.ctx.session.context;
  let peerCalls = 0;
  const delayed = [];
  f.ctx.session.context = async input => {
    if (input.sessionID === f.state().sessions[reviewers[0]]) {
      throw new Error("reviewer context unavailable");
    }
    if (reviewers.slice(1).some(role => input.sessionID === f.state().sessions[role])) {
      peerCalls += 1;
      return new Promise(resolve => delayed.push(() => resolve(original(input))));
    }
    return original(input);
  };
  await assert.rejects(f.finish("builder"), /reviewer context unavailable/);
  await f.gate.fail(new Error("reviewer context unavailable"));
  delayed.forEach(resolve => resolve());
  await Promise.resolve();
  assert.equal(peerCalls, 0, "a failed enqueue must not leave peer context reads in flight");
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().jobs.filter(job => reviewers.includes(job.role)).length, 3);
  assert(!f.state().jobs.some(job => reviewers.includes(job.role) && !job.cancelled));
});

async function triageReady(f, extraFinding = false) {
  await reviewReady(f);
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", findings: [finding],
  }), reviewers[0]);
  await f.tool("report", reportInput(f, extraFinding ? {
    verdict: "changes_requested", findings: [{ ...finding, id: "boundary-case" }],
  } : {}), reviewers[1]);
  await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(f.state().phase, "TRIAGING");
}

test("only the orchestrator can triage; incomplete, duplicate, stale and forged decisions are atomic", async () => {
  const f = fixture();
  await triageReady(f, true);
  const valid = triageInput(f);
  for (const role of ["builder", ...reviewers]) {
    await assert.rejects(f.tool("triage", valid, role), /cannot perform/);
  }
  await assert.rejects(f.gate.tool("triage", valid, "ses_forged"), /cannot perform/);
  const before = f.state();
  for (const [input, expected] of [
    [{ ...valid, request: "stale-request" }, /Stale/],
    [{ ...valid, candidate: "stale-candidate" }, /Stale/],
    [{ ...valid, decisions: valid.decisions.slice(0, 1) }, /exactly once/],
    [{ ...valid, decisions: [valid.decisions[0], valid.decisions[0]] }, /exactly once/],
    [{ ...valid, decisions: [...valid.decisions, {
      findingID: "invented", action: "fix", reason: "No such finding",
    }] }, /exactly once/],
    [{ ...valid, decisions: [{ ...valid.decisions[0], reason: " " }] }, /cannot be empty/],
    [{ ...valid, decisions: [{ ...valid.decisions[0], action: "resolved" }] }, /invalid choice/],
    [{ ...valid, verdict: "approve" }, /unexpected field/],
    [{ ...valid, summary: "" }, /cannot be empty/],
  ]) {
    await assert.rejects(f.tool("triage", input), expected);
    assert.deepEqual(f.state(), before, "rejected triage must not partially change the ledger");
  }
  assert.equal([...f.deliveries.values()].filter(prompt =>
    prompt.sessionID === f.state().sessions.builder).length, 1);
  const notification = [...f.deliveries.values()].findLast(prompt => prompt.sessionID === "ses_root");
  assert.match(notification.text, /Triage every open finding/);
  assert.match(JSON.stringify(await readSection(f, "findings")), /empty-input/);
  assert.match(notification.text, new RegExp(f.state().triageRequest.id));
});

test("mixed triage controls builder actions but cannot resolve findings or replace any approval", async () => {
  const f = fixture();
  await triageReady(f, true);
  const [fixID, dismissID] = f.state().findings.map(finding => finding.id);
  const input = triageInput(f, [
    { findingID: fixID, action: "fix", reason: "Reproduction confirms an implementation defect" },
    { findingID: dismissID, action: "dismiss", reason: "The stated boundary is outside the contract" },
  ]);
  await f.tool("triage", input);
  assert.equal(f.state().phase, "BUILDING");
  assert(f.state().findings.every(finding => finding.status === "open" && !finding.proposal));
  assert.deepEqual(f.state().triage, input);
  const builderPrompt = [...f.deliveries.values()].at(-1);
  assert.match(builderPrompt.text, /Read the triage section/);
  const builderTriage = JSON.stringify(await readSection(f, "triage", "builder"));
  assert.match(builderTriage, /Reproduction confirms/);
  assert.match(builderTriage, /outside the contract/);
  assert.doesNotMatch(builderPrompt.text, /Submission recorded; stop and wait/);
  const responses = [
    { findingID: fixID, action: "fixed", reason: "Added guard and regression coverage" },
    { findingID: dismissID, action: "dismiss", reason: "Evidence confirms the orchestrator rationale" },
  ];
  await assert.rejects(f.tool("candidate", candidateInput([
    responses[0], { ...responses[1], action: "fixed" },
  ]), "builder"), /must follow orchestrator triage/);
  assert(f.state().findings.every(finding => !finding.proposal));
  await assert.rejects(f.tool("candidate", candidateInput([
    { ...responses[0], action: "dismiss" }, responses[1],
  ]), "builder"), /must follow orchestrator triage/);
  await f.tool("candidate", candidateInput(responses), "builder");
  await f.finish("builder");
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID: fixID, outcome: "resolved", reason: "Verified original reproduction" }],
  }), reviewers[0]);
  await f.tool("report", reportInput(f, {
    decisions: [{ findingID: dismissID, outcome: "dismissed", reason: "Independently agree with scope" }],
  }), reviewers[1]);
  assert.equal(f.state().phase, "REVIEWING");
  await f.tool("report", reportInput(f), reviewers[2]);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().findings[1].decisions[0].triage.reason, input.decisions[1].reason);
  assert.deepEqual(f.state().history.find(entry => entry.phase === "TRIAGED").decisions, input.decisions);
});

test("triage survives restart without duplicate notifications or builder dispatch", async () => {
  const f = fixture();
  await triageReady(f);
  const input = triageInput(f);
  const deliveries = f.deliveries.size;
  await f.restart().reconcile();
  assert.equal(f.state().phase, "TRIAGING");
  assert.equal(f.deliveries.size, deliveries);
  // Idle orchestration turns do not mean the whole workflow is complete.
  await f.finish("orchestrator");
  assert.equal(f.state().phase, "TRIAGING");
  failNextWrite(f, run => run.phase === "BUILDING" &&
    run.jobs.filter(job => job.role === "builder" && job.sent).length === 2, "simulated triage dispatch save failure");
  await assert.rejects(f.tool("triage", input), /save failure/);
  assert.equal(f.state().phase, "BUILDING");
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, deliveries + 1);
  assert.equal(f.state().history.filter(entry => entry.phase === "TRIAGED").length, 1);
  await assert.rejects(f.tool("triage", input), /not accepting triage/);
  assert.equal(f.deliveries.size, deliveries + 1);
});

test("triage is re-requested on resume with a new token and a current content baseline", async () => {
  const f = fixture();
  await triageReady(f);
  const stale = triageInput(f);
  await f.gate.externalPrompt("ses_root", "msg_triage_clarification", { text: "Preserve the legacy boundary" });
  f.change();
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  assert.equal(f.state().phase, "TRIAGING");
  assert.notEqual(f.state().triageRequest.id, stale.request);
  assert.equal(f.state().triageRequest.digest, "contents-b");
  await assert.rejects(f.tool("triage", stale), /Stale/);
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /Stale dispatch/);
  const current = triageInput(f);
  await f.tool("triage", current);
  const findingID = f.state().findings[0].id;
  await f.tool("candidate", candidateInput([{
    findingID, action: "fixed", reason: "Implemented the clarified boundary behavior",
  }]), "builder");
  assert.match(f.state().candidate.id, /contents-b$/);
});

test("content changes during triage invalidate its decisions before builder dispatch", async () => {
  const f = fixture();
  await triageReady(f);
  const input = triageInput(f);
  f.change();
  await assert.rejects(f.tool("triage", input), /not accepting triage/);
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /contents changed/);
  assert.equal(f.state().triage, null);
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
});

test("missing or late orchestrator triage blocks instead of silently resuming the builder", async () => {
  for (const submit of [false, true]) {
    const f = fixture();
    await triageReady(f);
    const input = triageInput(f);
    f.advance(31 * 60 * 1000);
    if (submit) await f.tool("triage", input);
    else await f.gate.reconcile();
    assert.equal(f.state().phase, "BLOCKED");
    assert.match(f.state().reason, /deadline/);
    assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
  }
});

test("general changes-requested feedback still requires triage even without open findings", async () => {
  const f = fixture();
  await reviewReady(f);
  await f.tool("report", reportInput(f, {
    verdict: "changes_requested", summary: "Explain the verification limitations",
  }), reviewers[0]);
  await approveReviewers(f, reviewers.slice(1));
  assert.equal(f.state().phase, "TRIAGING");
  await f.gate.externalPrompt("ses_root", "msg_general_clarification", { text: "Keep the same behavior" });
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  assert.equal(f.state().phase, "TRIAGING", "resume must not bypass general-feedback triage");
  await f.tool("triage", triageInput(f, [], "Document the verification limits; do not change behavior"));
  assert.equal(f.state().phase, "BUILDING");
  assert.match(JSON.stringify(await readSection(f, "triage", "builder")), /Document the verification limits/);
});

test("failed interruption keeps the old builder blocked until resume confirms it stopped", async () => {
  const f = fixture();
  await f.start();
  const interrupt = f.ctx.session.interrupt;
  f.ctx.session.interrupt = async () => { throw new Error("interruption unavailable"); };
  await f.gate.externalPrompt("ses_root", "msg_stop_failure", { text: "Use the clarified behavior" });
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().stopFailures.length, 1);
  await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
  assert.equal(f.state().phase, "BLOCKED");
  await assert.rejects(f.tool("candidate", candidateInput(), "builder"), /Stale dispatch/);
  assert.equal(f.state().candidate, null);
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
  f.ctx.session.interrupt = interrupt;
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().stopFailures, []);
  assert.match(JSON.stringify(await readSection(f, "requirements", "builder")), /Use the clarified behavior/);
});

test("resume refuses an interrupt response that leaves a child running", async () => {
  const f = fixture();
  await f.start();
  f.ctx.session.interrupt = async () => ({ interrupted: true });
  await f.gate.externalPrompt("ses_root", "msg_still_running", { text: "New requirement" });
  await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().stopFailures[0].reason, /still running/);
});

test("a hung participant interrupt is bounded and remains visible without blocking status", async () => {
  const f = fixture({ operationTimeout: 15 });
  await f.start();
  f.ctx.session.interrupt = () => new Promise(() => {});
  await f.gate.control("ses_root", "cancel");
  assert.equal(f.state().phase, "CANCELLED");
  assert.match(f.state().stopFailures[0].reason, /session.interrupt timed out/);
  assert.equal((await f.tool("status", {})).phase, "CANCELLED");
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
});

test("only an authorized cancellation preempts a stuck permission call", async () => {
  const f = fixture({ operationTimeout: 1000, autoSelect: false });
  await selectionReady(f);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let permissionSignal;
  f.ctx.permission.assert = (_, { signal }) => {
    permissionSignal = signal;
    entered.resolve();
    return release.promise;
  };
  const running = f.tool("select", selectionInput(f));
  const rejected = assert.rejects(running, /cancelled by the user/);
  await entered.promise;
  await assert.rejects(f.gate.control("ses_impostor", "cancel"), /cannot cancel/);
  assert.equal(permissionSignal.aborted, false);
  const deliveries = f.deliveries.size;
  await f.gate.control("ses_root", "cancel");
  await rejected;
  assert.equal(permissionSignal.aborted, true);
  assert.equal(f.state().phase, "CANCELLED");
  assert.equal(f.deliveries.size, deliveries, "cancellation must not wake the orchestrator");
  const saved = f.state();
  release.resolve();
  await release.promise;
  assert.deepEqual(f.state(), saved, "late completion cannot overwrite cancellation");
});

test("a timed-out admission cannot be reused until it settles and is stopped again", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 15 });
  await f.start();
  const prompt = f.ctx.session.prompt;
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  f.ctx.session.prompt = async input => {
    if (input.sessionID !== "ses_root") {
      await release.promise;
      await prompt(input);
      delivered.resolve();
      return input;
    }
    return prompt(input);
  };
  await f.tool("plan", planInput(f));
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /session.prompt timed out/);
  assert.match(f.state().stopFailures[0].reason, /unsettled admission/);
  await assert.rejects(f.restart().control("ses_root", "resume"), /could not be confirmed stopped/);
  release.resolve();
  await delivered.promise;
  await Promise.resolve();
  await Promise.resolve();
  f.ctx.session.prompt = prompt;
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().stopFailures, []);
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 2);
});

test("root admissions fence resume, cancellation and replacement until settlement and an explicit stop", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 15 });
  const prompt = f.ctx.session.prompt;
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  f.ctx.session.prompt = async input => {
    await release.promise;
    await prompt(input);
    delivered.resolve();
    return input;
  };
  await f.start();
  const original = f.state().id;
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().rootStopRequired, true);
  assert.equal(f.state().stopFailures[0].sessionID, "ses_root");
  await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
  await f.gate.control("ses_root", "cancel");
  assert.equal(f.state().phase, "CANCELLED");
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
  release.resolve();
  await delivered.promise;
  await Promise.resolve();
  await Promise.resolve();
  f.ctx.session.prompt = prompt;
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
  assert.match(f.state().stopFailures[0].reason, /interrupt its session/);
  await f.ctx.session.interrupt({ sessionID: "ses_root" });
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
  const operator = testOperator(f);
  const stopped = await operator.control("cancel");
  await operator.confirm(stopped.operatorStop.id);
  await f.start();
  assert.notEqual(f.state().id, original);
  assert.equal(f.state().phase, "PLAN_REVIEW");
});

test("a missing child cannot bypass an unresolved create admission", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 15 });
  await f.start();
  const get = f.ctx.session.get;
  f.ctx.session.get = input => {
    if (!f.sessions.has(input.sessionID)) throw Object.assign(new Error("not found"),
      { _tag: "SessionNotFoundError" });
    return get(input);
  };
  const create = f.ctx.session.create;
  const release = Promise.withResolvers();
  const created = Promise.withResolvers();
  f.ctx.session.create = async input => {
    await release.promise;
    const child = await create(input);
    created.resolve();
    return child;
  };
  await f.tool("plan", planInput(f));
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().stopFailures[0].reason, /unsettled admission/);
  await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
  await assert.rejects(f.start(), /prior child turns could not be confirmed stopped/);
  release.resolve();
  await created.promise;
  await Promise.resolve();
  await Promise.resolve();
  f.ctx.session.create = create;
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().stopFailures, []);
});

test("an idle root with a late queued prompt cannot clear its admission fence through resume", async () => {
  const f = fixture({ autoPlan: false, operationTimeout: 15 });
  const release = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const queued = [];
  f.ctx.session.prompt = async input => {
    await release.promise;
    queued.push(input);
    settled.resolve();
    return input;
  };
  await f.start();
  assert.equal(f.state().rootStopRequired, true);
  release.resolve();
  await settled.promise;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.sessions.get("ses_root").time.busy, undefined, "admission has queued but not started");
  await assert.rejects(f.gate.control("ses_root", "resume"), /could not be confirmed stopped/);
  assert.match(f.state().stopFailures[0].reason, /inbox is unconfirmed/);
  assert.equal(queued.length, 1, "resume cannot enqueue a second root prompt");
  assert.equal(f.state().rootStopRequired, true);
  const operator = testOperator(f);
  const stopped = await operator.control("interrupt");
  await assert.rejects(operator.confirm(stopped.operatorStop.id, false), /root inbox inspection/);
  assert.equal(f.state().rootStopRequired, true);
  queued.length = 0; // The operator's native inbox cancellation/inspection.
  await operator.confirm(stopped.operatorStop.id);
  assert.equal(f.state().rootStopRequired, false);
});

test("a cancellation authorized for an old run cannot preempt replacement enrollment", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  await f.gate.control("ses_root", "cancel");
  const original = f.state().id;
  const authorized = Promise.withResolvers();
  const releaseAuthorization = Promise.withResolvers();
  const get = f.ctx.session.get;
  f.ctx.session.get = async input => {
    if (input.sessionID === "ses_root") {
      authorized.resolve();
      await releaseAuthorization.promise;
    }
    return get(input);
  };
  const oldCancellation = f.gate.control("ses_root", "cancel");
  const rejected = assert.rejects(oldCancellation, /run changed/);
  await authorized.promise;
  f.sessions.set("ses_replacement", {
    id: "ses_replacement", agent: "orchestrator", location: { directory: "/repo" }, time: {},
  });
  f.messages.set("ses_replacement", []);
  const enrolling = Promise.withResolvers();
  const releaseEnrollment = Promise.withResolvers();
  let enrollmentSignal;
  f.ctx.permission.assert = async (_, { signal }) => {
    enrollmentSignal = signal;
    enrolling.resolve();
    await releaseEnrollment.promise;
  };
  const replacement = f.gate.start("ses_replacement", "New task", {}, "PLAN.md");
  await enrolling.promise;
  const attempted = Promise.withResolvers();
  const interrupt = f.gate.runtime.interrupt.bind(f.gate.runtime);
  f.gate.runtime.interrupt = runID => {
    const result = interrupt(runID);
    attempted.resolve(result);
    return result;
  };
  releaseAuthorization.resolve();
  assert.equal(await attempted.promise, false);
  assert.equal(enrollmentSignal.aborted, false);
  releaseEnrollment.resolve();
  await replacement;
  await rejected;
  assert.notEqual(f.state().id, original);
  assert.equal(f.state().root, "ses_replacement");
  assert.equal(f.state().phase, "PLAN_REVIEW");
});

test("archiving the old run does not rebind replacement enrollment to an old cancellation", async () => {
  const f = fixture({ autoPlan: false });
  await f.start();
  await f.gate.control("ses_root", "cancel");
  const original = f.state().id;
  const authorized = Promise.withResolvers();
  const releaseAuthorization = Promise.withResolvers();
  const get = f.ctx.session.get;
  f.ctx.session.get = async input => {
    if (input.sessionID === "ses_root") {
      authorized.resolve();
      await releaseAuthorization.promise;
    }
    return get(input);
  };
  const oldCancellation = f.gate.control("ses_root", "cancel");
  const rejected = assert.rejects(oldCancellation, /run changed/);
  await authorized.promise;
  f.sessions.set("ses_replacement", {
    id: "ses_replacement", agent: "orchestrator", location: { directory: "/repo" }, time: {},
  });
  f.messages.set("ses_replacement", []);
  const archiving = Promise.withResolvers();
  const releaseArchive = Promise.withResolvers();
  const set = f.ctx.storage.set;
  f.ctx.storage.set = async (key, value) => {
    if (key === `${f.gate.key}/${original}`) {
      archiving.resolve();
      await releaseArchive.promise;
    }
    return set(key, value);
  };
  const replacement = f.gate.start("ses_replacement", "New task", {}, "PLAN.md");
  await archiving.promise;
  const attempted = Promise.withResolvers();
  const interrupt = f.gate.runtime.interrupt.bind(f.gate.runtime);
  f.gate.runtime.interrupt = (...args) => {
    const result = interrupt(...args);
    attempted.resolve(result);
    return result;
  };
  releaseAuthorization.resolve();
  assert.equal(await attempted.promise, false);
  releaseArchive.resolve();
  await replacement;
  await rejected;
  assert.notEqual(f.state().id, original);
  assert.equal(f.state().root, "ses_replacement");
});
test("operator stop leases prevent run reuse until an exact, verified confirmation", async () => {
  const f = fixture();
  await f.start();
  await f.finish("orchestrator");
  const operator = testOperator(f);
  const stopped = await operator.control("interrupt");
  assert.equal(stopped.phase, "BLOCKED");
  assert(stopped.operatorStop.id);
  await assert.rejects(f.gate.control("ses_root", "resume"), /awaiting confirmation/);
  await assert.rejects(f.start(), /awaiting confirmation/);
  await assert.rejects(operator.confirm("stale-stop"), /operator stop changed/);
  await f.ctx.session.interrupt({ sessionID: "ses_root" });
  await operator.confirm(stopped.operatorStop.id);
  assert.equal(f.state().operatorStop, undefined);
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "BUILDING");
});

test("interrupted idle orchestrators block without auto-wake and resume acknowledges the interruption", async () => {
  const f = fixture();
  await f.start();
  await f.ctx.session.interrupt({ sessionID: "ses_root" });
  const deliveries = f.deliveries.size;
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /Orchestrator interrupted/);
  assert.equal(f.deliveries.size, deliveries);
  await f.restart().reconcile();
  assert.equal(f.deliveries.size, deliveries);
  await f.gate.control("ses_root", "resume");
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BUILDING");
});

test("tool cancellation fences a candidate even when fingerprint work ignores cancellation", async () => {
  const f = fixture();
  await f.start();
  const fingerprint = f.gate.snapshot;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.gate.snapshot = async () => { entered.resolve(); return release.promise; };
  const abort = new AbortController();
  const submitting = f.gate.tool("candidate", candidateInput(), f.state().sessions.builder, abort.signal);
  const rejected = assert.rejects(submitting, /candidate cancelled/);
  await entered.promise;
  abort.abort(new Error("candidate cancelled"));
  await rejected;
  f.gate.snapshot = fingerprint;
  const saved = await f.tool("status", {});
  release.resolve({ digest: "late-candidate", files: [] });
  await release.promise;
  assert.deepEqual(f.state(), saved);
  assert.equal(f.state().candidate, null);
});

test("an old candidate call queued behind resume cannot submit into the new dispatch", async () => {
  const f = fixture();
  await f.start();
  const interrupt = f.ctx.session.interrupt;
  f.ctx.session.interrupt = async () => { throw new Error("temporary interrupt failure"); };
  await f.gate.externalPrompt("ses_root", "msg_resume_epoch", { text: "Clarified acceptance criteria" });
  const stopping = pauseOperation(interrupt);
  f.ctx.session.interrupt = stopping.wait;
  const resuming = f.gate.control("ses_root", "resume");
  await stopping.entered;
  const stale = f.tool("candidate", candidateInput(), "builder");
  // The synchronous storage read in the fixture captures the old dispatch.
  stopping.release();
  await resuming;
  await assert.rejects(stale, /Stale dispatch/);
  await f.approvePlan();
  assert.equal(f.state().phase, "BUILDING");
  assert.equal(f.state().candidate, null);
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 2);
});

async function reportingReady(f) {
  await reviewReady(f);
  await approveReviewers(f);
  assert.equal(f.state().phase, "REPORTING");
}

test("completion requires an orchestrator HTML report after all reviewers finish", async () => {
  const f = fixture({ autoReport: false });
  await reportingReady(f);
  assert.equal(f.writtenReports.length, 0);
  assert.equal(f.openedReports.length, 0);
  const input = htmlInput(f);
  for (const role of ["builder", ...reviewers]) {
    await assert.rejects(f.tool("report_html", input, role), /cannot perform/);
  }
  await assert.rejects(f.gate.tool("report_html", input, "ses_forged"), /cannot perform/);
  await assert.rejects(f.tool("report_html", { ...input, request: "stale" }), /Stale HTML/);
  await assert.rejects(f.tool("report_html", { ...input, candidate: "stale" }), /Stale HTML/);
  await f.finish("orchestrator");
  assert.equal(f.state().phase, "REPORTING", "idle is not completion");
  await f.tool("report_html", input);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.writtenReports.length, 1);
  assert.equal(f.writtenReports[0].narrative.summary, input.summary);
  assert.deepEqual(f.writtenReports[0].narrative.executiveSummary, input.executiveSummary);
  assert.equal(f.openedReports[0], f.state().htmlReport.path);
  assert.equal(f.state().htmlReport.browser.state, "opened");
  await f.tool("report_html", input);
  assert.equal(f.writtenReports.length, 1);
  assert.equal(f.openedReports.length, 1);
  await assert.rejects(f.tool("report_html", { ...input, summary: "Replacement" }), /already recorded/);
});

test("invalid executive summaries can be corrected before freezing a draft or publishing", async () => {
  const f = fixture({ autoReport: false });
  await reportingReady(f);
  const input = htmlInput(f);
  for (const mutate of [
    copy => { delete copy.executiveSummary; },
    copy => { copy.executiveSummary.rounds = []; },
    copy => { copy.executiveSummary.rounds[0].candidate = "stale"; },
    copy => { copy.executiveSummary.rounds[0].reviewers = []; },
    copy => { copy.executiveSummary.rounds[0].reviewers[0].findings = []; },
    copy => { copy.executiveSummary.findings = "word ".repeat(601); },
  ]) {
    const invalid = structuredClone(input);
    mutate(invalid);
    await assert.rejects(f.tool("report_html", invalid), /executive|review round/i);
    assert.equal(f.state().phase, "REPORTING");
    assert.equal(f.state().reportDraft, null);
    assert.equal(f.writtenReports.length, 0);
    assert.equal(f.openedReports.length, 0);
  }
  await f.tool("report_html", input);
  assert.equal(f.state().phase, "APPROVED");
});

test("reporting cannot start early and cannot survive a changed candidate", async () => {
  const f = fixture({ autoReport: false });
  await f.start();
  await assert.rejects(f.tool("report_html", {
    request: "html_not_ready", candidate: "none", title: "Premature",
    summary: "Not approved", limitations: "No reviews yet",
    executiveSummary: { rounds: [], findings: "None", verification: "None", actions: "Wait for reviews" },
  }), /not accepting/);
  const g = fixture({ autoReport: false });
  await reportingReady(g);
  const input = htmlInput(g);
  g.change();
  await assert.rejects(g.tool("report_html", input), /not accepting/);
  assert.equal(g.state().phase, "BLOCKED");
  assert.equal(g.writtenReports.length, 0);
  assert.equal(g.openedReports.length, 0);
});

test("write failures retain reporting state and frozen narrative for an explicit retry", async () => {
  let attempts = 0;
  const f = fixture({
    autoReport: false,
    writeReport: async run => {
      attempts += 1;
      if (attempts === 1) throw new Error("disk full");
      return { path: "/repo/.swarms/report.html", candidate: run.candidate.id };
    },
  });
  await reportingReady(f);
  const input = htmlInput(f);
  await assert.rejects(f.tool("report_html", input), /disk full/);
  assert.equal(f.state().phase, "REPORTING");
  assert.equal(f.state().reportError, "disk full");
  assert.equal(f.openedReports.length, 0);
  await f.restart().reconcile();
  await assert.rejects(f.tool("report_html", { ...input, summary: "Different text" }), /already recorded/);
  await f.tool("report_html", input);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().reportError, null);
  assert.equal(attempts, 2);
  assert.equal(f.openedReports.length, 1);
});

test("candidate changes during report I/O prevent completion and browser launch", async () => {
  let change;
  const f = fixture({
    autoReport: false,
    writeReport: async () => {
      change();
      return { path: "/repo/.swarms/report.html" };
    },
  });
  change = f.change;
  await reportingReady(f);
  await f.tool("report_html", htmlInput(f));
  assert.equal(f.state().phase, "BLOCKED");
  assert.equal(f.state().htmlReport, null);
  assert.equal(f.openedReports.length, 0);
});

test("HTML file I/O that finishes after its deadline cannot approve or launch a browser", async () => {
  let advance;
  const f = fixture({
    autoReport: false,
    writeReport: async () => {
      advance(31 * 60 * 1000);
      return { path: "/repo/.swarms/report.html" };
    },
  });
  advance = f.advance;
  await reportingReady(f);
  await f.tool("report_html", htmlInput(f));
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /finished after its deadline/);
  assert.equal(f.state().htmlReport, null);
  assert.equal(f.openedReports.length, 0);
});

test("browser launch failures preserve the saved report and expose a manual-open warning", async () => {
  let launches = 0;
  const f = fixture({
    autoReport: false,
    openReport: async () => { launches += 1; throw new Error("No graphical display"); },
  });
  await reportingReady(f);
  const input = htmlInput(f);
  await f.tool("report_html", input);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().htmlReport.browser.state, "failed");
  assert.match(f.state().htmlReport.browser.error, /No graphical display/);
  await f.tool("report_html", input);
  assert.equal(launches, 1);
});

test("interrupted browser-attempt persistence does not open duplicate tabs on recovery", async () => {
  const f = fixture({ autoReport: false });
  await reportingReady(f);
  const input = htmlInput(f);
  failNextWrite(f, run => run.phase === "APPROVED", "crash after approval persistence", { afterSave: true });
  await assert.rejects(f.tool("report_html", input), /crash after/);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.openedReports.length, 0);
  await f.restart().reconcile();
  assert.equal(f.state().htmlReport.browser.state, "unknown");
  assert.match(f.state().htmlReport.browser.error, /manually/);
  await f.tool("report_html", input);
  assert.equal(f.openedReports.length, 0);
  assert.equal(f.writtenReports.length, 1);
});

test("missing report deadline can resume reporting without spending another code-review round", async () => {
  const f = fixture({ autoReport: false, maxRounds: 1 });
  await reportingReady(f);
  const old = htmlInput(f);
  f.advance(31 * 60 * 1000);
  await f.gate.reconcile();
  assert.equal(f.state().phase, "BLOCKED");
  assert.match(f.state().reason, /reporting exceeded/);
  await f.gate.control("ses_root", "resume");
  assert.equal(f.state().phase, "REPORTING");
  assert.equal(f.state().round, 1);
  assert.equal(f.state().maxRounds, 1);
  assert(!f.state().history.some(entry => entry.phase === "ROUND_BUDGET_EXTENDED"));
  assert.notEqual(f.state().reportRequest.id, old.request);
  await assert.rejects(f.tool("report_html", old), /Stale HTML/);
  await f.tool("report_html", htmlInput(f));
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().jobs.filter(job => job.role === "builder").length, 1);
});

test("a clarification at the final reporting round renews the allowance and requires new reviews", async () => {
  const f = fixture({ autoReport: false, maxRounds: 1 });
  await reportingReady(f);
  const old = htmlInput(f);
  f.advance(31 * 60 * 1000);
  await f.gate.reconcile();
  await f.gate.control("ses_root", "resume", {
    prompt: { text: "Also validate empty inputs." },
  });
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.equal(f.state().maxRounds, 2);
  assert.match(f.state().requirements, /Also validate empty inputs/);
  await assert.rejects(f.tool("report_html", old), /not accepting an HTML report/);
  await f.approvePlan();
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().reports, {});
  assert.equal(f.state().htmlReport, null);
  await f.tool("candidate", candidateInput(), "builder");
  assert.equal(f.state().round, 2);
  await f.finish("builder");
  await approveReviewers(f);
  assert.equal(f.state().phase, "REPORTING");
  await f.tool("report_html", htmlInput(f));
  assert.equal(f.state().phase, "APPROVED");
});

test("new requirements during reporting cannot reuse the previous review approvals", async () => {
  const f = fixture({ autoReport: false });
  await reportingReady(f);
  const previous = f.state().candidate.id;
  const reports = f.state().reports;
  await f.gate.externalPrompt("ses_root", "msg_report_clarification", { text: "Also implement validation" });
  await f.gate.control("ses_root", "resume");
  await f.approvePlan();
  assert.equal(f.state().phase, "BUILDING");
  assert.deepEqual(f.state().reports, {});
  assert.equal(f.writtenReports.length, 0);
  await f.tool("candidate", candidateInput(), "builder");
  const rounds = reviewRounds(f.state());
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].candidate.id, previous);
  assert.deepEqual(rounds[0].reports, reports,
    "cleared current approvals must not erase the earlier round's historical evidence");
  assert.deepEqual(f.state().reports, {}, "historical verdicts are not current approvals");
});

test("a user message received during report generation still blocks after reporting releases the lock", async () => {
  const f = fixture({ autoReport: false });
  const writing = pauseOperation(f.gate.writeReport);
  f.gate.writeReport = writing.wait;
  await reportingReady(f);
  const rendering = f.tool("report_html", htmlInput(f));
  await writing.entered;
  const clarifying = f.gate.externalPrompt("ses_root", "msg_during_report", {
    text: "Also validate empty inputs.",
  });
  writing.release();
  await Promise.all([rendering, clarifying]);
  assert.equal(f.state().phase, "BLOCKED", "arrival before approval must not be discarded");
  assert.match(f.state().requirements, /Also validate empty inputs/);
  assert.equal(f.state().history.filter(entry => entry.messageID === "msg_during_report").length, 1);
  await f.restart().reconcile();
  assert.equal(f.state().phase, "BLOCKED");
});

test("a message received after approval stays ignored while browser launch holds the lock", async () => {
  const f = fixture({ autoReport: false });
  const browser = pauseOperation(f.gate.openReport);
  f.gate.openReport = browser.wait;
  await reportingReady(f);
  const rendering = f.tool("report_html", htmlInput(f));
  await browser.entered;
  assert.equal(f.state().phase, "APPROVED");
  const approved = f.state();
  const chatting = f.gate.externalPrompt("ses_root", "msg_after_approval_during_launch", {
    text: "Thanks. Explain the result.",
  });
  browser.release();
  await Promise.all([rendering, chatting]);
  assert.equal(f.state().phase, "APPROVED");
  assert.equal(f.state().requirements, approved.requirements);
  assert.deepEqual(f.state().history, approved.history);
  assert.deepEqual(f.state().jobs, approved.jobs);
  assert.equal(f.state().htmlReport.browser.state, "opened");
});

test("a queued user message cannot add old-run clarifications to a replacement run", async () => {
  const f = fixture({ autoReport: false });
  const writing = pauseOperation(f.gate.writeReport);
  f.gate.writeReport = writing.wait;
  await reportingReady(f);
  const original = f.state().id;
  const rendering = f.tool("report_html", htmlInput(f));
  await writing.entered;
  const replacing = f.gate.start("ses_root", "Replacement task", {}, "PLAN.md");
  const clarifying = f.gate.externalPrompt("ses_root", "msg_old_run", { text: "Old-run clarification." });
  writing.release();
  await Promise.all([rendering, replacing, clarifying]);
  assert.notEqual(f.state().id, original);
  assert.equal(f.state().phase, "PLAN_REVIEW");
  assert.equal(f.state().requirements, "Replacement task");
  assert(!f.state().history.some(entry => entry.messageID === "msg_old_run"));
});

test("an interrupted HTML tool does not publish completion or launch a browser", async () => {
  const f = fixture({ autoReport: false });
  await reportingReady(f);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(f.gate.tool("report_html", htmlInput(f), "ses_root", abort.signal),
    { name: "AbortError" });
  assert.equal(f.state().phase, "REPORTING");
  assert.equal(f.writtenReports.length, 0);
  assert.equal(f.openedReports.length, 0);
});

test("interruption during HTML file I/O prevents automatic browser opening", async () => {
  const abort = new AbortController();
  const f = fixture({
    autoReport: false,
    writeReport: async () => {
      abort.abort();
      return { path: "/repo/.swarms/report.html" };
    },
  });
  await reportingReady(f);
  await assert.rejects(f.gate.tool("report_html", htmlInput(f), "ses_root", abort.signal),
    { name: "AbortError" });
  assert.equal(f.state().phase, "REPORTING");
  assert.equal(f.state().htmlReport, null);
  assert.equal(f.openedReports.length, 0);
});
