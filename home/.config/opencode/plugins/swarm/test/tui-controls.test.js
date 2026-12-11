import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { clientRecoveryAPI, setupControls } from "../lib/tui-controls.js";
import { operatorDefinition } from "../lib/operator-protocol.js";

function fixture() {
  const calls = [];
  const alerts = [];
  const toasts = [];
  const confirmations = [];
  const commands = new Map();
  const location = { directory: "/remote/checkout" };
  const sessions = new Map([
    ["ses_root", { id: "ses_root", agent: "orchestrator", location, time: { busy: 2 } }],
    ["ses_child", { id: "ses_child", parentID: "ses_root", location, time: { busy: 2 } }],
    ["ses_nested", { id: "ses_nested", parentID: "ses_child", location, time: {} }],
    ["ses_unrelated", { id: "ses_unrelated", location, time: { busy: 2 } }],
  ]);
  const inboxes = new Map([["ses_root", [{ id: "msg_queued" }]], ["ses_child", [{ id: "msg_child" }]]]);
  const run = {
    runID: "run_test", root: "ses_root", blockID: "block_test", phase: "BLOCKED",
    directory: "/remote/checkout", protocolVersion: 3, stopRevision: 0, round: 5, maxRounds: 5, stopFailures: [], sessions: [],
  };
  let confirm = true;
  let sequence = 0;
  let route = { type: "session", sessionID: "ses_root" };
  const record = async (name, input, options, result) => {
    calls.push({ name, input, options });
    assert(options.signal instanceof AbortSignal);
    return typeof result === "function" ? result() : structuredClone(result);
  };
  let onResume;
  let clarification;
  const rpc = {
    events: { on: (_, callback) => { onResume = callback; } },
    releaseResume: (input, options) => record("releaseResume", input, options, {}),
    inspect: (input, options) => record("inspect", input, options, () => structuredClone(run)),
    beginStop: (input, options) => record("beginStop", input, options, () => {
      run.operatorStop.nativeStarted = true;
      return structuredClone(run);
    }),
    control: (input, options) => record("control", input, options, () => {
      assert.equal(input.runID, run.runID);
      if (input.expectedBlockID !== undefined)
        assert(run.phase === "BLOCKED" && run.blockID === input.expectedBlockID, "blocked run changed");
      if (input.expectedStopRevision !== undefined)
        assert.equal(run.stopRevision, input.expectedStopRevision, "stop revision changed");
      if (input.action === "interrupt") {
        run.stopRevision++;
        run.phase = "BLOCKED";
        const id = `stop_${++sequence}`;
        run.operatorStop = {
          id, inspectionReady: true, nativeStops: [id], continueAfterStop: input.continueAfterStop,
        };
      } else if (input.action === "resume") {
        assert.equal(input.inboxesChecked, true);
        run.phase = clarification ? "PLAN_REVIEW" : "TRIAGING";
        if (run.round >= run.maxRounds) run.maxRounds += 5;
      } else assert.fail(`Unexpected control: ${input.action}`);
      return structuredClone(run);
    }),
    finishStop: (input, options) => record("finishStop", input, options, () => {
      run.operatorStop.nativeStops = [];
      return structuredClone(run);
    }),
    confirm: (input, options) => record("confirm", input, options, () => {
      assert.equal(input.operationID, run.operatorStop.id);
      assert.equal(input.rootInboxEmpty, true);
      assert.equal(input.participantInboxesEmpty, true);
      if (input.continuation) {
        assert(run.operatorStop.continueAfterStop);
        if (run.round >= run.maxRounds) run.maxRounds += 5;
        run.phase = clarification ? "PLAN_REVIEW" : "TRIAGING";
      }
      delete run.operatorStop;
      return structuredClone(run);
    }),
  };
  const client = {
    rpc: definition => { assert.equal(definition, operatorDefinition); return rpc; },
    session: {
      get: (input, options) => record("get", input, options, () => structuredClone(sessions.get(input.sessionID))),
      list: (input, options) => record("list", input, options, {
        data: [...sessions.values()].filter(session => session.parentID === input.parentID), cursor: {},
      }),
      interrupt: (input, options) => record("interrupt", input, options, () => {
        assert.equal(input.resume, false);
        sessions.get(input.sessionID).time.idle = 3;
      }),
      inbox: {
        list: (input, options) => record("inbox", input, options, inboxes.get(input.sessionID) ?? []),
        cancel: (input, options) => record("cancelInbox", input, options, () => {
          inboxes.set(input.sessionID, inboxes.get(input.sessionID).filter(item => item.id !== input.inboxID));
        }),
      },
    },
  };
  const ctx = {
    client,
    keymap: { layer: factory => {
      for (const command of factory().commands) commands.set(command.slash.name, command);
    } },
    ui: {
      router: { current: () => route },
      toast: { show: options => toasts.push(options) },
      dialog: {
        confirm: async options => { confirmations.push(options); return confirm; },
        alert: async options => { alerts.push(options); },
      },
    },
  };
  setupControls(ctx, operatorDefinition);
  return {
    ctx, calls, alerts, toasts, confirmations, commands, run, sessions, inboxes, rpc,
    setConfirm: value => { confirm = value; },
    setRoute: value => { route = value; },
    execute: input => {
      clarification = input;
      return onResume({ data: { request: "resume_test", root: run.root, runID: run.runID,
        blockID: run.blockID, stopRevision: run.stopRevision } });
    },
  };
}

test("the package exports a TUI entrypoint with native plugin and RPC definitions", async () => {
  const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url)));
  assert.equal(pkg.exports["./tui"], "./tui.ts");
  const source = await fs.readFile(new URL("../tui.ts", import.meta.url), "utf8");
  assert.match(source, /@opencode\/plugin\/tui/);
  assert.match(source, /Rpc.define\(operatorDefinition\)/);
});

test("continue stops and verifies the complete tree before resuming with a text clarification", async () => {
  const f = fixture();
  assert.equal(f.commands.get("swarm-continue").slash.arguments, true);
  await f.execute("  Preserve compatibility and test empty input.  ");
  assert.deepEqual(f.alerts, []);
  assert.match(f.confirmations[0].message, /discards undelivered messages/);
  assert.match(f.confirmations[0].message, /Wait for pending sends/);
  assert.doesNotMatch(f.confirmations[0].message, /Preserve compatibility/);
  assert.equal(f.run.phase, "PLAN_REVIEW");
  assert.equal(f.run.maxRounds, 10);
  assert.deepEqual(f.calls.filter(c => c.name === "interrupt").map(c => c.input.sessionID).sort(),
    ["ses_child", "ses_nested", "ses_root"]);
  assert.equal(f.sessions.get("ses_unrelated").time.idle, undefined);
  assert.equal(f.inboxes.get("ses_root").length, 0);
  assert.equal(f.inboxes.get("ses_child").length, 0);
  const controls = f.calls.filter(c => c.name === "control");
  assert.deepEqual(controls.map(c => c.input), [
    { runID: "run_test", action: "interrupt", protocolVersion: 3, expectedBlockID: "block_test",
      expectedStopRevision: 0, continueAfterStop: true, request: "resume_test", client: controls[0].input.client },
  ]);
  assert.deepEqual(f.calls.find(c => c.name === "confirm").input.continuation,
    { request: "resume_test" });
  assert(f.calls.findIndex(c => c.name === "finishStop") < f.calls.findIndex(c => c.name === "confirm"));
  assert(f.calls.filter(c => c.name !== "get" || c.options.location)
    .every(c => c.options.location.directory === "/remote/checkout"));
  assert.equal(f.toasts.at(-1).variant, "success");
});

test("a plain continue reaches triage and cannot double-extend an active run", async () => {
  const f = fixture();
  await f.execute();
  await f.execute();
  assert.equal(f.run.phase, "TRIAGING");
  assert.equal(f.run.maxRounds, 10);
  assert.equal(f.calls.filter(c => c.name === "confirm" && c.input.continuation).length, 1);
  assert.match(f.alerts.at(-1).message, /Only a blocked run/);
});

for (const queued of [false, true]) {
  test(`idle tree with ${queued ? "queued input" : "empty inboxes"} selects the correct resume path`, async () => {
    const f = fixture();
    for (const session of f.sessions.values()) session.time.idle = 3;
    f.inboxes.clear();
    if (queued) f.inboxes.set("ses_nested", [{ id: "manual" }]);
    f.setConfirm(false);
    await f.execute();
    assert.deepEqual(f.alerts, []);
    assert.equal(f.confirmations.length, Number(queued));
    assert.equal(f.run.phase, queued ? "BLOCKED" : "TRIAGING");
    assert(!f.calls.some(c => ["cancelInbox", "interrupt"].includes(c.name)));
    assert.equal(f.inboxes.get("ses_nested")?.length ?? 0, Number(queued));
  });
}

for (const when of ["inspecting", "confirming"]) {
  test(`switching sessions while ${when} abandons resume without stopping anything`, async () => {
    const f = fixture();
    const move = () => f.setRoute({ type: "session", sessionID: "ses_unrelated" });
    if (when === "inspecting") {
      const inspect = f.rpc.inspect;
      f.rpc.inspect = (...args) => { move(); return inspect(...args); };
    } else f.ctx.ui.dialog.confirm = async () => { move(); return true; };
    await f.execute();
    assert.equal(f.calls.filter(c => c.name === "control").length, 0);
    if (when === "inspecting") assert.equal(f.confirmations.length, 0);
  });
}

test("continue before exhaustion preserves the remaining allowance", async () => {
  const f = fixture();
  f.run.maxRounds = 8;
  await f.execute("Keep the API stable.");
  assert.equal(f.run.maxRounds, 8);
  assert.equal(f.run.phase, "PLAN_REVIEW");
});

test("root identity uses the enrolled session directory, not the repository root", async () => {
  const f = fixture();
  f.run.directory = "/remote";
  f.run.rootDirectory = "/remote/checkout";
  await f.execute();
  assert.deepEqual(f.alerts, []);
  assert.equal(f.run.phase, "TRIAGING");
});

test("the dialog does not promise an unnecessary round for reporting-only recovery", async () => {
  const f = fixture();
  f.setConfirm(false);
  await f.execute();
  assert.doesNotMatch(f.confirmations[0].message, /round/);
});

test("declining recovery makes no mutation and retains the blocked run", async () => {
  const f = fixture();
  f.setConfirm(false);
  await f.execute("Do not lose this text.");
  assert(f.calls.every(c => ["get", "inspect", "releaseResume"].includes(c.name)));
  assert(f.calls.some(c => c.name === "releaseResume"));
  assert.equal(f.run.maxRounds, 5);
  assert.equal(f.run.phase, "BLOCKED");
});

for (const phase of ["BUILDING", "APPROVED", "CANCELLED"]) {
  test(`continue refuses ${phase} before offering a stop`, async () => {
    const f = fixture();
    f.run.phase = phase;
    await f.execute();
    assert.equal(f.confirmations.length, 0);
    assert(f.calls.every(c => ["get", "inspect"].includes(c.name)));
  });
}

test("recovery requires the current root session, not a different or child session", async () => {
  const f = fixture();
  f.setRoute({ type: "session", sessionID: "ses_child" });
  await f.execute();
  assert.deepEqual(f.alerts, []);
  assert.equal(f.confirmations.length, 0);
  assert(f.calls.every(c => ["get", "inspect"].includes(c.name)));
  f.setRoute({ type: "home" });
  await f.execute();
  assert.equal(f.commands.get("swarm-continue").enabled(), false);
});

test("a changed run after confirmation cannot stop or extend its replacement", async () => {
  const f = fixture();
  f.ctx.ui.dialog.confirm = async () => { f.run.blockID = "block_replacement"; return true; };
  await f.execute("Old clarification");
  assert.match(f.alerts[0].message, /blocked run changed/);
  assert(!f.calls.some(c => c.name === "interrupt"));
  assert.equal(f.run.maxRounds, 5);
});

test("an interrupt confirmation from a blocked episode cannot interrupt later resumed work", async () => {
  const f = fixture();
  f.ctx.ui.dialog.confirm = async () => {
    f.run.phase = "BUILDING";
    f.run.blockID = null;
    return true;
  };
  await f.commands.get("swarm-interrupt").run();
  assert.match(f.alerts[0].message, /blocked run changed/);
  assert(!f.calls.some(c => ["interrupt", "cancelInbox"].includes(c.name)));
});

test("continue refuses a Build root before offering destructive recovery", async () => {
  const f = fixture();
  f.sessions.get("ses_root").agent = "build";
  await f.execute();
  assert.match(f.alerts[0].message, /back to Orchestrator/);
  assert.equal(f.confirmations.length, 0);
  assert(!f.calls.some(c => ["control", "interrupt", "cancelInbox"].includes(c.name)));
});

test("the retired continue command gives migration guidance without resuming", async () => {
  const f = fixture();
  await f.commands.get("swarm-continue").run("Previous clarification");
  assert.match(f.toasts[0].message, /Use \/swarm-resume/);
  assert.deepEqual(f.calls, []);
});

test("a root switched to Build after the guarded RPC keeps its queued input intact", async () => {
  const f = fixture();
  const control = f.rpc.control;
  f.rpc.control = async (...args) => {
    const result = await control(...args);
    f.sessions.get("ses_root").agent = "build";
    f.inboxes.set("ses_root", [{ id: "msg_build_work" }]);
    return result;
  };
  await f.execute("Old clarification.");
  assert.match(f.alerts[0].message, /no longer this swarm's Orchestrator/);
  assert.deepEqual(f.inboxes.get("ses_root"), [{ id: "msg_build_work" }]);
  assert(!f.calls.some(c => ["cancelInbox", "interrupt", "confirm"].includes(c.name)));
  assert.equal(f.run.maxRounds, 5);
});

test("all interrupts settle before the final inbox verification barrier", async () => {
  const f = fixture();
  const interrupt = f.ctx.client.session.interrupt;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.ctx.client.session.interrupt = async (...args) => {
    if (args[0].sessionID === "ses_nested") {
      entered.resolve();
      await release.promise;
    }
    return interrupt(...args);
  };
  const recovering = f.execute();
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(c => c.name === "inbox" && c.input.sessionID === "ses_child").length, 1,
    "a fast child's final inbox read must wait for its slower peer");
  f.inboxes.set("ses_child", [{ id: "msg_refilled_while_stopping" }]);
  release.resolve();
  await recovering;
  assert.match(f.alerts[0].message, /Execution or queued input is still present/);
  assert(!f.calls.some(c => c.name === "confirm"));
  assert.equal(f.run.maxRounds, 5);
});

for (const status of [404, 503]) {
  test(`a still-listed descendant with an unreadable first lookup cannot be certified stopped (${status})`, async () => {
    const f = fixture();
    const get = f.ctx.client.session.get;
    let first = true;
    f.ctx.client.session.get = async (...args) => {
      if (args[0].sessionID === "ses_nested" && first) {
        first = false;
        throw Object.assign(new Error("Service error 404 during lookup"), { status });
      }
      return get(...args);
    };
    await f.execute();
    assert.match(f.alerts[0].message, /Session lookup failed/);
    assert(!f.calls.some(c => c.name === "confirm"));
    assert.equal(f.run.maxRounds, 5);
  });
}

test("a descendant created after discovery keeps the run blocked until a fresh recovery", async () => {
  const f = fixture();
  const list = f.ctx.client.session.list;
  let first = true;
  f.ctx.client.session.list = async (...args) => {
    const result = await list(...args);
    if (first) {
      first = false;
      f.sessions.set("ses_late", {
        id: "ses_late", parentID: "ses_root", location: { directory: "/remote/checkout" }, time: { busy: 2 },
      });
    }
    return result;
  };
  await f.execute("Keep compatibility.");
  assert.match(f.alerts[0].message, /Session tree changed/);
  assert.equal(f.run.phase, "BLOCKED");
  assert.equal(f.run.maxRounds, 5);
  assert(!f.calls.some(c => c.name === "confirm"));
  await f.execute("Keep compatibility.");
  assert.equal(f.run.phase, "PLAN_REVIEW");
  assert.equal(f.sessions.get("ses_late").time.idle, 3);
});

test("a missing final inbox array is not evidence of an empty inbox", async () => {
  const f = fixture();
  const list = f.ctx.client.session.inbox.list;
  let rootCalls = 0;
  f.ctx.client.session.inbox.list = (...args) => {
    if (args[0].sessionID === "ses_root" && ++rootCalls === 2) return {};
    return list(...args);
  };
  await f.execute();
  assert.match(f.alerts[0].message, /no inbox array/);
  assert(!f.calls.some(c => c.name === "confirm"));
  assert.equal(f.run.maxRounds, 5);
});

test("an incomplete stop records neither a clarification nor an extra round", async () => {
  const f = fixture();
  f.ctx.client.session.interrupt = async ({ sessionID }) => {
    if (sessionID === "ses_child") throw Object.assign(new Error("Cannot stop child"), { status: 503 });
    f.sessions.get(sessionID).time.idle = 3;
  };
  await f.execute("Keep this clarification.");
  assert.match(f.alerts[0].message, /Recovery is incomplete/);
  assert.match(f.alerts[0].message, /uncertain completion/);
  assert.equal(f.run.phase, "BLOCKED");
  assert.equal(f.run.maxRounds, 5);
  assert(f.run.operatorStop);
  assert(!f.calls.some(c => c.name === "confirm" && c.input.continuation));
});

test("pending admissions prevent inbox clearance and continuation", async () => {
  const f = fixture();
  const control = f.rpc.control;
  f.rpc.control = async (...args) => {
    const result = await control(...args);
    if (args[0].action === "interrupt") result.operatorStop.inspectionReady = false;
    return result;
  };
  await f.execute("Keep this clarification.");
  assert(!f.calls.some(c => ["inbox", "cancelInbox", "confirm"].includes(c.name)));
  assert.equal(f.run.phase, "BLOCKED");
  assert.equal(f.run.maxRounds, 5);
  assert.match(f.alerts[0].message, /Admissions were pending/);
});

test("native transport uncertainty keeps the stop lease without false completion", async () => {
  const f = fixture();
  f.ctx.client.session.inbox.cancel = async () => { throw new Error("Disconnected"); };
  await f.execute();
  assert(!f.calls.some(c => ["finishStop", "confirm"].includes(c.name)));
  assert(f.run.operatorStop.nativeStops.length);
  assert.equal(f.run.maxRounds, 5);
  assert.match(f.alerts[0].message, /uncertain completion/);
});

test("interrupt offers a client-side stop without continuation", async () => {
  const f = fixture();
  f.run.phase = "BUILDING";
  await f.commands.get("swarm-interrupt").run();
  assert.equal(f.run.phase, "BLOCKED");
  assert.equal(f.run.operatorStop, undefined);
  assert.equal(f.run.maxRounds, 5);
  assert.equal(f.calls.filter(c => c.name === "control").length, 1);
  assert.equal(f.toasts.at(-1).variant, "success");
});

test("concurrent commands in one TUI do not initiate competing recovery attempts", async () => {
  const f = fixture();
  const response = Promise.withResolvers();
  f.ctx.ui.dialog.confirm = () => response.promise;
  const first = f.execute();
  await f.execute();
  assert.match(f.toasts[0].message, /already in progress/);
  response.resolve(true);
  await first;
  assert.equal(f.calls.filter(c => c.name === "control" && c.input.action === "interrupt").length, 1);
});

test("the client adapter supplies location and cancellation to RPC and native calls", async () => {
  const f = fixture();
  const api = clientRecoveryAPI(f.ctx.client, operatorDefinition, { directory: "/remote/checkout" });
  await api.inspect();
  await api.listChildren("ses_root", "page_next");
  assert.deepEqual(f.calls.at(-1).input, { parentID: "ses_root", limit: 100, cursor: "page_next" });
  assert(f.calls.every(c => c.options.signal instanceof AbortSignal &&
    c.options.location.directory === "/remote/checkout"));
});
