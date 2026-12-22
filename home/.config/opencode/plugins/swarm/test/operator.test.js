import assert from "node:assert/strict";
import test from "node:test";
import { ControllerRuntime } from "../lib/runtime.js";
import { operatorDefinition, registerOperator } from "../lib/operator.js";

function fixture() {
  const runtime = new ControllerRuntime(`operator-test-${Math.random()}`);
  const saved = {
    id: "run_test", root: "ses_root", directory: "/repo", phase: "BUILDING",
    round: 1, maxRounds: 5, requirements: "PRIVATE TASK CONTENT",
    jobs: [{ sessionID: "ses_child", role: "builder" }],
  };
  let handlers;
  const calls = [];
  const gate = {
    key: "active", runtime,
    ctx: { storage: { get: async () => structuredClone(saved) } },
    control: async (...args) => {
      calls.push(args); saved.phase = "CANCELLED"; return structuredClone(saved);
    },
  };
  registerOperator({ rpc: { register: (definition, methods) => {
    assert.equal(definition, operatorDefinition);
    handlers = methods;
  } } }, gate, operatorDefinition);
  const context = {
    error: (type, message) => { throw Object.assign(new Error(message), { type }); },
  };
  return { gate, saved, handlers, context, calls };
}

test("operator inspection bypasses a wedged workflow queue and does not expose prompt contents", async () => {
  const f = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const locked = f.gate.runtime.locked(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const snapshot = await f.handlers.inspect({}, f.context);
  assert.equal(snapshot.runID, "run_test");
  assert.equal(snapshot.branch, null, "older runs must return a JSON value for the branch");
  assert.deepEqual(snapshot.sessions.map(s => s.sessionID), ["ses_root", "ses_child"]);
  assert(!JSON.stringify(snapshot).includes("PRIVATE"));
  assert.equal(f.calls.length, 0);
  release.resolve();
  await locked;
});

test("operator controls reject stale IDs and forward the exact run and caller signal", async () => {
  const f = fixture();
  await assert.rejects(f.handlers.control({ runID: "stale", action: "cancel", protocolVersion: 3 }, f.context), /run changed/);
  await assert.rejects(f.handlers.control({ runID: "run_test", action: "delete" }, f.context), /Invalid operator/);
  assert.equal(f.calls.length, 0);
  const abort = new AbortController();
  const snapshot = await f.handlers.control({ runID: "run_test", action: "cancel", protocolVersion: 3 },
    { ...f.context, signal: abort.signal });
  assert.equal(snapshot.phase, "CANCELLED");
  assert.equal(f.calls[0][0], "ses_root");
  assert.equal(f.calls[0][1], "cancel");
  assert.equal(f.calls[0][2].runID, "run_test");
  assert.equal(f.calls[0][2].signal, abort.signal);
  assert.equal(typeof f.calls[0][2].operatorID, "string");
});

test("operator verification requires the exact approved run and forwards the caller signal", async () => {
  const f = fixture();
  const input = { runID: f.saved.id };
  const signal = new AbortController().signal;
  const context = { ...f.context, signal };
  await assert.rejects(f.handlers.verify(input, context), /Only an approved run/);
  f.saved.phase = "APPROVED";
  f.saved.candidate = { id: "candidate_test" };
  await assert.rejects(f.handlers.verify({ runID: "stale" }, context), /run changed/);
  const result = { runID: input.runID, candidate: "candidate_test", status: "matches", changes: [], reason: null };
  f.gate.verifyApproved = async (run, callerSignal) => {
    assert.deepEqual(run, f.saved);
    assert.equal(callerSignal, signal);
    return result;
  };
  assert.deepEqual(await f.handlers.verify(input, context), result);
  assert.equal(f.calls.length, 0);
});

test("an operator inspection can be aborted while storage is unavailable", async () => {
  const f = fixture();
  f.gate.ctx.storage.get = () => new Promise(() => {});
  const abort = new AbortController();
  const inspecting = f.handlers.inspect({}, { signal: abort.signal });
  const rejected = assert.rejects(inspecting, /operator disconnected/);
  abort.abort(new Error("operator disconnected"));
  await rejected;
});

test("concurrent controls return their own transaction tokens instead of the latest ledger token", async () => {
  const f = fixture();
  let sequence = 0;
  f.gate.control = async () => {
    f.saved.operatorStop = { id: `stop_${++sequence}`, inspectionReady: true };
    return structuredClone(f.saved);
  };
  const receipts = await Promise.all([1, 2].map(() =>
    f.handlers.control({ runID: f.saved.id, action: "interrupt", protocolVersion: 3 }, f.context)));
  assert.deepEqual(receipts.map(receipt => receipt.operatorStop.id), ["stop_1", "stop_2"]);
});

test("continuation requires a guarded stop instead of a standalone continue RPC", async () => {
  const f = fixture();
  await assert.rejects(f.handlers.control({
    runID: "run_test", action: "interrupt", protocolVersion: 3, expectedBlockID: "block_test", expectedStopRevision: 0,
    continueAfterStop: true,
  }, f.context), /Resume request changed/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.handlers.control({
    runID: "run_test", action: "continue",
  }, f.context), /Invalid operator action/);
  await assert.rejects(f.handlers.control({
    runID: "run_test", action: "interrupt", protocolVersion: 3, continueAfterStop: true,
  }, f.context), /identify the blocked run/);
  await assert.rejects(f.handlers.control({
    runID: "run_test", action: "interrupt", protocolVersion: 3, clarification: "Must not be silently lost",
  }, f.context), /Only continuation/);
});

test("an old client is rejected before control can mutate or preempt the run", async () => {
  const f = fixture();
  await assert.rejects(f.handlers.control({
    runID: "run_test", action: "interrupt", protocolVersion: 2,
  }, f.context), /Unsupported recovery protocol/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.saved.phase, "BUILDING");
});

test("plain operator resume requires inbox verification and binds a non-destructive check to the episode", async () => {
  const f = fixture();
  const input = { runID: f.saved.id, action: "resume", protocolVersion: 3 };
  await assert.rejects(f.handlers.control(input, f.context), /Inspect native inboxes/);
  assert.equal(f.calls.length, 0);
  await f.handlers.control({ ...input, expectedBlockID: "block_x", expectedStopRevision: 7, inboxesChecked: true }, f.context);
  const options = f.calls[0][2];
  assert.equal(options.idleOnly, true);
  assert.equal(options.expectedBlockID, "block_x");
  assert.equal(options.expectedStopRevision, 7);
});

test("operator history returns only archived finished runs newest-first as read-only snapshots", async () => {
  const f = fixture();
  const store = new Map([
    ["active", f.saved],
    ["active/artifacts", [{ kind: "report", file: ".swarms/r.html" }]],
    ["active/planFailure", { kind: "filesystem" }],
    ["active/run_old/deck-signals/ev1", { id: "ev1", at: 999 }],
    ["active/run_test", { ...f.saved, phase: "APPROVED" }], // duplicate of active run ID must be skipped
    ["active/run_bogus", { id: "run_other", phase: "APPROVED", jobs: [] }], // mismatched key/id skipped
    ["active/run_building", { id: "run_building", root: "ses_b", directory: "/repo", phase: "BUILDING", jobs: [] }],
    ["active/run_older", {
      id: "run_older", root: "ses_old", directory: "/repo", phase: "CANCELLED", round: 1, maxRounds: 5,
      startedAt: 100, history: [{ phase: "CANCELLED", at: 200 }], requirements: "PRIVATE OLD",
      jobs: [{ sessionID: "ses_old_b", role: "builder" }],
    }],
    ["active/run_newer", {
      id: "run_newer", root: "ses_root", directory: "/repo", phase: "APPROVED", round: 2, maxRounds: 5,
      startedAt: 300, history: [{ phase: "APPROVED", at: 500 }], requirements: "PRIVATE NEW",
      jobs: [{ sessionID: "ses_new_b", role: "builder" }],
    }],
  ]);
  f.gate.ctx.storage.get = async key => structuredClone(store.get(key));
  f.gate.ctx.storage.scan = async ({ prefix, after, limit }) => {
    const keys = [...store.keys()].filter(k => k.startsWith(prefix) && (!after || k > after)).sort();
    const slice = keys.slice(0, limit);
    return {
      entries: slice.map(key => ({ key, value: structuredClone(store.get(key)) })),
      next: keys.length > limit ? slice.at(-1) : undefined,
    };
  };

  const inspect = await f.handlers.inspect({}, f.context);
  assert.equal(inspect.supportsHistory, true);
  const history = await f.handlers.history({}, f.context);
  assert.deepEqual(history.map(item => [item.runID, item.phase, item.archived, item.endedAt]), [
    ["run_newer", "APPROVED", true, 500],
    ["run_older", "CANCELLED", true, 200],
  ]);
  assert(history.every(item => item.webPrompts === false && item.webCommits === false && item.guardedStop === false));
  assert(!JSON.stringify(history).includes("PRIVATE"));

  // Direct single-run lookup returns only the matching archived run.
  assert.deepEqual((await f.handlers.history({ runID: "run_older" }, f.context)).map(item => item.runID), ["run_older"]);
  assert.deepEqual(await f.handlers.history({ runID: "run_test" }, f.context), []);

  // Large archives (>50 runs) are not silently truncated.
  for (let i = 0; i < 60; i++) {
    const id = `run_bulk_${String(i).padStart(2, "0")}`;
    store.set(`active/${id}`, {
      id, root: "ses_old", directory: "/repo", phase: "APPROVED", round: 1, maxRounds: 5,
      startedAt: 1000 + i, history: [{ phase: "APPROVED", at: 2000 + i }], jobs: [],
    });
  }
  const bulk = await f.handlers.history({}, f.context);
  assert.equal(bulk.length, 62);
  assert.equal(bulk[0].runID, "run_bulk_59");
  assert.equal(bulk.at(-1).runID, "run_older");

  // Mutations still reject archived run IDs because only the current active run can be controlled.
  await assert.rejects(f.handlers.control({
    runID: "run_newer", action: "cancel", protocolVersion: 3,
  }, f.context), /The run changed/);
});
