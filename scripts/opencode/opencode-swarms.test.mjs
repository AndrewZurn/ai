import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { argumentsFor, run } from "./opencode-swarms.mjs";

function fixture() {
  const calls = [];
  const lines = [];
  const sessions = new Map([
    ["ses_root", { id: "ses_root", agent: "orchestrator", location: { directory: "/repo" }, time: { busy: 2 },
      model: { providerID: "openai", id: "root-model" } }],
    ["ses_child", { id: "ses_child", parentID: "ses_root", agent: "builder",
      location: { directory: "/repo" }, time: { busy: 2 }, metadata: { reviewGate: "run_test" },
      model: { providerID: "github-copilot", id: "builder-model", variant: "high" } }],
    ["ses_nested", { id: "ses_nested", parentID: "ses_child", agent: "general",
      location: { directory: "/repo" }, time: {} }],
  ]);
  const messages = new Map();
  const inboxes = new Map([["ses_root", [{ id: "msg_root" }]], ["ses_child", [{ id: "msg_child" }]]]);
  const saved = {
    runID: "run_test", root: "ses_root", directory: "/repo", phase: "BUILDING", protocolVersion: 3,
    blockID: "block_test", stopRevision: 0, stopFailures: [], sessions: [{ sessionID: "ses_root" }, { sessionID: "ses_child" }],
  };
  const failures = new Set();
  let operations = 0;
  const api = async (method, endpoint, options = {}) => {
    calls.push({ method, endpoint, ...options });
    if (failures.has(endpoint)) throw new Error("simulated API failure");
    if (endpoint === "/api/debug/location") return [{ directory: "/repo" }, { directory: "/empty" }];
    if (endpoint === "/api/session/active") return { data: Object.fromEntries([...sessions]
      .filter(([, s]) => s.time.busy > (s.time.idle ?? 0)).map(([id]) => [id, { type: "running" }])) };
    if (endpoint.startsWith("/api/rpc/")) {
      if (options.directory === "/empty") return { output: null };
      if (endpoint.endsWith("/verify")) {
        assert.deepEqual(options.data.input, { runID: saved.runID });
        return { output: { runID: saved.runID, candidate: "candidate_test", ...saved.verification } };
      }
      if (endpoint.endsWith("/recheck")) {
        assert.deepEqual(options.data.input, {
          runID: saved.runID, expectedStopRevision: saved.stopRevision, inboxesChecked: true,
        });
        saved.stopRevision++;
        saved.stopFailures = [];
        saved.rootStopRequired = false;
      }
      if (endpoint.endsWith("/control")) {
        assert.equal(options.data.input.runID, saved.runID);
        const action = options.data.input.action;
        if (action === "resume" && saved.operatorStop) throw new Error("Operator stop awaits confirmation.");
        if (action === "resume" && saved.phase !== "BLOCKED") throw new Error("Only a blocked run can resume.");
        saved.phase = { interrupt: "BLOCKED", resume: "BUILDING", cancel: "CANCELLED" }[action];
        if (action !== "resume") {
          const id = `operator_${++operations}`;
          saved.operatorStop = {
            id, action, inspectionReady: true,
            nativeStops: [...(saved.operatorStop?.nativeStops ?? []), id],
          };
        }
      }
      if (endpoint.endsWith("/finishStop")) {
        assert.equal(options.data.input.requestsSettled, true);
        saved.operatorStop.nativeStops = saved.operatorStop.nativeStops
          .filter(id => id !== options.data.input.operationID);
      }
      if (endpoint.endsWith("/confirm")) {
        assert.equal(options.data.input.operationID, saved.operatorStop.id);
        assert.equal(options.data.input.rootInboxEmpty, true);
        assert.equal(options.data.input.participantInboxesEmpty, true);
        if (saved.operatorStop.nativeStops.length) throw new Error("Native stop attempts are still outstanding.");
        delete saved.operatorStop;
      }
      return { output: structuredClone(saved) };
    }
    const url = new URL(endpoint, "http://local");
    if (url.pathname === "/api/session") return {
      data: [...sessions.values()].filter(s => s.parentID === url.searchParams.get("parentID")),
      cursor: {},
    };
    const [, , , id, resource, item] = url.pathname.split("/");
    const session = sessions.get(id);
    if (!session) throw Object.assign(new Error("SessionNotFoundError"), { status: 404 });
    if (resource === "message") {
      assert.equal(method, "get");
      assert.equal(url.searchParams.get("type"), "assistant");
      assert.equal(url.searchParams.get("order"), "desc");
      assert.equal(url.searchParams.get("limit"), "1");
      assert.equal(url.searchParams.has("cursor"), false);
      return { data: structuredClone((messages.get(id) ?? [])
        .filter(message => message.type === "assistant")
        .sort((a, b) => b.time.created - a.time.created).slice(0, 1)), cursor: {} };
    }
    if (resource === "inbox") {
      if (method === "delete") {
        inboxes.set(id, (inboxes.get(id) ?? []).filter(m => m.id !== item));
        return;
      }
      return { data: structuredClone(inboxes.get(id) ?? []) };
    }
    if (resource === "interrupt") { session.time.idle = 3; return { interrupted: true }; }
    assert.equal(method, "get", "session deletion and prompt submission are forbidden");
    return { data: structuredClone(session) };
  };
  return {
    api, calls, lines, saved, failures, sessions, messages, inboxes,
    invoke: args => run(args, { api, output: line => lines.push(line), isRepository: async () => true }),
  };
}

test("no arguments lists loaded swarms without sending a model turn or mutation", async () => {
  const f = fixture();
  assert.equal(await f.invoke(["--json"]), 0);
  const rows = JSON.parse(f.lines[0]);
  assert.equal(rows[0].runID, "run_test");
  assert.equal(rows[0].active, 2);
  assert.deepEqual(rows[0].sessions.map(s => [s.agent, s.model]), [
    ["orchestrator", { providerID: "openai", id: "root-model" }],
    ["builder", { providerID: "github-copilot", id: "builder-model", variant: "high" }],
  ]);
  assert(rows[0].sessions.every(s => s.modelSource === "session"));
  assert(!f.calls.some(c => c.endpoint.includes("/message?")));
  assert(f.calls.every(c => c.method === "get" || c.endpoint.endsWith("/inspect")));
});

test("verify reports the checkout result without changing the approved run", async () => {
  const f = fixture();
  const args = ["verify", "run_test", "--directory", "/repo"];
  await assert.rejects(f.invoke(args), /Only an approved run/);
  f.saved.phase = "APPROVED";
  for (const [status, reason, exit] of [
    ["matches", null, 0],
    ["changed", "content: code.js", 1],
    ["unverified", "Fingerprint timed out.", 2],
  ]) {
    f.saved.verification = { status, reason, changes: [] };
    assert.equal(await f.invoke([...args, "--json"]), exit);
    assert.deepEqual(JSON.parse(f.lines.at(-1)), {
      runID: "run_test", candidate: "candidate_test", ...f.saved.verification,
    });
  }
  f.failures.add("/api/rpc/swarm-operator/verify");
  assert.equal(await f.invoke(args), 2);
  assert.deepEqual(f.lines.slice(-2), ["Could not verify the checkout.", "simulated API failure"]);
  f.failures.add("/api/rpc/swarm-operator/inspect");
  for (const lookupArgs of [args, ["verify", "run_test"]]) {
    assert.equal(await f.invoke([...lookupArgs, "--json"]), 2);
    const result = JSON.parse(f.lines.at(-1));
    assert.equal(result.status, "unverified");
    assert.equal(result.runID, null);
  }
  f.failures.delete("/api/rpc/swarm-operator/inspect");
  await assert.rejects(f.invoke(["verify", "run_missing", "--directory", "/repo"]), /not the current swarm/);
  assert.equal(f.saved.phase, "APPROVED");
  assert(f.calls.every(call => call.method === "get" || /\/(inspect|verify)$/.test(call.endpoint)));
});

test("recheck confirms an approved run only after reading the entire idle session tree", async () => {
  const f = fixture();
  const args = ["recheck", "run_test", "--directory", "/repo", "--json"];
  await assert.rejects(f.invoke(args), /approved run/);
  Object.assign(f.saved, { phase: "APPROVED", rootStopRequired: true, stopRevision: 3,
    stopFailures: [{ sessionID: "ses_root", reason: "Inbox unconfirmed" }] });
  f.inboxes.clear();
  assert.equal(await f.invoke(args), 2, "busy participants");
  for (const session of f.sessions.values()) session.time.idle = 3;
  f.inboxes.set("ses_nested", [{ id: "msg_keep" }]);
  assert.equal(await f.invoke(args), 2, "queued descendant input");
  assert.deepEqual(f.inboxes.get("ses_nested"), [{ id: "msg_keep" }]);
  f.inboxes.clear();
  f.failures.add("/api/session/ses_child/inbox");
  assert.equal(await f.invoke(args), 2, "unavailable inbox");
  f.failures.clear();
  f.saved.sessions[1].pendingAdmissions = ["session.prompt"];
  assert.equal(await f.invoke(args), 2, "unsettled admission");
  f.saved.sessions[1].pendingAdmissions = [];
  f.saved.sessions.push({ sessionID: "ses_missing" });
  assert.equal(await f.invoke(args), 2, "participant absent from discovery");
  f.saved.sessions.pop();
  f.saved.operatorStop = { id: "stop_pending" };
  assert.equal(await f.invoke(args), 2, "outstanding operator stop");
  delete f.saved.operatorStop;
  assert(f.calls.every(call => call.method === "get" || call.endpoint.endsWith("/inspect")));
  assert.equal(await f.invoke(args), 0);
  const receipt = JSON.parse(f.lines.at(-1));
  assert.equal(receipt.phase, "APPROVED");
  assert.equal(receipt.rootStopRequired, false);
  assert.deepEqual(receipt.stopFailures, []);
  assert(f.calls.every(call => call.method === "get" || /\/(inspect|recheck)$/.test(call.endpoint)));
});

test("recheck keeps a cancelled run cancelled and preserves queued descendant input", async () => {
  const f = fixture();
  Object.assign(f.saved, { phase: "CANCELLED", stopFailures: [{ sessionID: "ses_child" }] });
  for (const session of f.sessions.values()) session.time.idle = 3;
  f.inboxes.clear();
  f.inboxes.set("ses_nested", [{ id: "msg_keep" }]);
  const args = ["recheck", "run_test", "--directory", "/repo"];
  assert.equal(await f.invoke(args), 2);
  assert.deepEqual(f.inboxes.get("ses_nested"), [{ id: "msg_keep" }]);
  f.inboxes.clear();
  assert.equal(await f.invoke(args), 0);
  assert.equal(f.saved.phase, "CANCELLED");
  assert.deepEqual(f.saved.stopFailures, []);
  assert(f.calls.every(call => call.method === "get" || /\/(inspect|recheck)$/.test(call.endpoint)));
});

test("recheck distinguishes unavailable inspection from an invalid target in both lookup modes", async () => {
  for (const lookup of [[], ["--directory", "/repo"]]) {
    const f = fixture();
    f.failures.add("/api/rpc/swarm-operator/inspect");
    assert.equal(await f.invoke(["recheck", "run_test", "--json", ...lookup]), 2);
    const failure = JSON.parse(f.lines.at(-1));
    assert.equal(failure.runID, null);
    assert.match(failure.error, /simulated API failure|could not be inspected/);
    f.failures.clear();
    await assert.rejects(f.invoke(["recheck", "run_missing", "--json", ...lookup]),
      /not found|not the current swarm/);
    assert(f.calls.every(call => call.method === "get" || call.endpoint.endsWith("/inspect")));
  }
});

test("recheck refuses a session tree that changes during inspection", async () => {
  const f = fixture();
  Object.assign(f.saved, { phase: "APPROVED", rootStopRequired: true,
    stopFailures: [{ sessionID: "ses_root", reason: "Inbox unconfirmed" }] });
  for (const session of f.sessions.values()) session.time.idle = 3;
  f.inboxes.clear();
  const api = async (...args) => {
    const result = await f.api(...args);
    if (args[1].endsWith("/ses_root/inbox"))
      f.sessions.set("ses_added", { id: "ses_added", parentID: "ses_root", time: {} });
    return result;
  };
  assert.equal(await run(["recheck", "ses_root"], { api, output: () => {} }), 2);
  assert(f.calls.every(call => call.method === "get" || call.endpoint.endsWith("/inspect")));
});

test("a new client rejects an old server before creating a stop fence or sending native mutations", async () => {
  const f = fixture();
  delete f.saved.protocolVersion;
  await assert.rejects(f.invoke(["interrupt", "run_test"]), /Unsupported recovery protocol/);
  assert(!f.calls.some(call => call.endpoint.endsWith("/control") || call.endpoint.endsWith("/beginStop") ||
    call.endpoint.includes("/interrupt?") || call.method === "delete"));
  assert.equal(f.saved.phase, "BUILDING");
  assert.equal(f.saved.operatorStop, undefined);
});

test("pending admissions require a fresh operator fence before native inbox inspection", async () => {
  const f = fixture();
  const api = async (...args) => {
    const result = await f.api(...args);
    if (args[1].endsWith("/control")) {
      result.output.operatorStop.inspectionReady = false;
      result.output.sessions[1].pendingAdmissions = ["session.prompt"];
    }
    return result;
  };
  assert.equal(await run(["interrupt", "run_test", "--json"], {
    api, output: line => f.lines.push(line), isRepository: async () => true,
  }), 2);
  assert(f.saved.operatorStop);
  assert(!f.calls.some(call => call.endpoint.includes("/inbox") || call.endpoint.endsWith("/confirm")));
  for (const sessionID of ["ses_root", "ses_child", "ses_nested"]) {
    assert(f.calls.some(call => call.endpoint === `/api/session/${sessionID}/interrupt?resume=false`),
      `${sessionID} still needs an execution interrupt while inbox confirmation is withheld`);
  }
  assert.match(JSON.parse(f.lines[0]).confirmationError, /Admissions were pending/);
});

test("a delayed native pass keeps concurrent retry and resume fenced until it finishes", async () => {
  const f = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const api = async (...args) => {
    if (args[1].endsWith("/control")) {
      const result = await f.api(...args);
      result.output.operatorStop.inspectionReady = false;
      return result;
    }
    if (args[1].includes("/interrupt?")) {
      entered.resolve();
      await release.promise;
      assert.equal(f.saved.phase, "BLOCKED", "old native requests must finish before resume");
    }
    return f.api(...args);
  };
  const first = run(["interrupt", "run_test", "--json"], {
    api, output: () => {}, isRepository: async () => true,
  });
  await entered.promise;
  assert.equal(await f.invoke(["interrupt", "run_test", "--json"]), 2);
  assert.match(JSON.parse(f.lines.at(-1)).confirmationError, /still outstanding/);
  await assert.rejects(f.invoke(["resume", "run_test"]), /stop awaits confirmation/);
  release.resolve();
  assert.equal(await first, 2);
  assert.equal(await f.invoke(["interrupt", "run_test", "--json"]), 0);
  assert.equal(await f.invoke(["resume", "run_test"]), 0);
});

test("uncertain native transport completion retains the native-attempt fence", async () => {
  const f = fixture();
  const api = (...args) => {
    if (args[1].includes("/interrupt?")) throw Object.assign(new Error("transport timed out"),
      { uncertainNativeRequest: true });
    return f.api(...args);
  };
  assert.equal(await run(["interrupt", "run_test", "--json"], {
    api, output: line => f.lines.push(line), isRepository: async () => true,
  }), 2);
  assert.equal(f.saved.operatorStop.nativeStops.length, 1);
  assert(!f.calls.some(call => call.endpoint.endsWith("/finishStop") || call.endpoint.endsWith("/confirm")));
});

test("list displays each participant's provider, model and optional variant", async () => {
  const f = fixture();
  assert.equal(await f.invoke(["list"]), 0);
  assert.match(f.lines[0], /\tMODELS$/);
  assert.match(f.lines[1], /orchestrator: openai\/root-model; builder: github-copilot\/builder-model#high$/);
  assert(f.calls.every(c => c.method === "get" || c.endpoint.endsWith("/inspect")));
});

test("inspect enriches saved participants with live model selections without changing the ledger", async () => {
  for (const target of ["run_test", "ses_root", "ses_child"]) {
    const f = fixture();
    f.sessions.get("ses_child").model = { providerID: "openai", id: "changed-model", variant: "low" };
    assert.equal(await f.invoke(["inspect", target, "--directory", "/repo"]), 0);
    const snapshot = JSON.parse(f.lines[0]);
    assert.deepEqual(snapshot.sessions[1].model,
      { providerID: "openai", id: "changed-model", variant: "low" });
    assert.equal(snapshot.sessions[1].agent, "builder");
    assert.equal(f.saved.sessions[1].model, undefined);
    assert(f.calls.every(c => c.method === "get" || c.endpoint.endsWith("/inspect")));
    assert(f.calls.filter(c => c.endpoint.startsWith("/api/session/"))
      .every(c => c.directory === "/repo"));
  }
});

test("missing selected models are unknown rather than inferred from profiles", async () => {
  const f = fixture();
  delete f.sessions.get("ses_child").model;
  assert.equal(await f.invoke(["list"]), 0);
  assert.match(f.lines[1], /builder: unknown$/);
  assert.equal(await f.invoke(["inspect", "ses_root"]), 0);
  const child = JSON.parse(f.lines.at(-1)).sessions[1];
  assert.equal(child.model, null);
  assert.equal(child.modelSource, null);
  assert.equal(child.modelError, undefined);
});

test("an inherited builder model is read from the newest assistant message in all read outputs", async () => {
  for (const args of [["list"], ["list", "--json"], ["inspect", "ses_root"]]) {
    const f = fixture();
    delete f.sessions.get("ses_child").model;
    const model = { providerID: "openai", id: "effective-builder-model", variant: "high" };
    f.messages.set("ses_child", [
      { type: "assistant", model: { providerID: "other", id: "old-model" }, time: { created: 1 } },
      { type: "user", time: { created: 3 }, content: ["private user prompt"] },
      { type: "assistant", model, time: { created: 2 }, content: ["private assistant content"] },
    ]);
    assert.equal(await f.invoke(args), 0);
    if (args.length === 1) {
      assert.match(f.lines[1], /builder: openai\/effective-builder-model#high$/);
    } else {
      const result = JSON.parse(f.lines[0]);
      const child = (Array.isArray(result) ? result[0] : result).sessions[1];
      assert.deepEqual(child.model, model);
      assert.equal(child.modelSource, "latest-assistant");
    }
    assert(!f.lines.join("").includes("private"));
    const reads = f.calls.filter(c => c.endpoint.includes("/message?"));
    assert.equal(reads.length, 1);
    assert.equal(reads[0].directory, "/repo");
    assert.equal(f.saved.sessions[1].model, undefined);
    assert(f.calls.every(c => c.method === "get" || c.endpoint.endsWith("/inspect")));
  }
});

test("explicit session selections take precedence over older assistant models", async () => {
  const f = fixture();
  f.messages.set("ses_child", [
    { type: "assistant", model: { providerID: "other", id: "old-model" }, time: { created: 1 } },
  ]);
  assert.equal(await f.invoke(["inspect", "ses_root"]), 0);
  const child = JSON.parse(f.lines[0]).sessions[1];
  assert.equal(child.model.id, "builder-model");
  assert.equal(child.modelSource, "session");
  assert(!f.calls.some(c => c.endpoint.includes("/message?")));
});

test("assistant model lookup failures preserve the swarm and report incomplete output", async () => {
  const f = fixture();
  delete f.sessions.get("ses_child").model;
  f.failures.add("/api/session/ses_child/message?type=assistant&order=desc&limit=1");
  assert.equal(await f.invoke(["inspect", "ses_root"]), 2);
  const snapshot = JSON.parse(f.lines[0]);
  assert.equal(snapshot.phase, "BUILDING");
  assert.equal(snapshot.sessions[0].model.id, "root-model");
  assert.equal(snapshot.sessions[1].model, null);
  assert.equal(snapshot.sessions[1].modelSource, null);
  assert.match(snapshot.sessions[1].modelError, /simulated API failure/);
});

test("model lookup failures preserve readable swarm state and report incomplete output", async () => {
  for (const failure of ["unavailable", "deleted"]) {
    const f = fixture();
    if (failure === "deleted") f.sessions.delete("ses_child");
    else f.failures.add("/api/session/ses_child");
    assert.equal(await f.invoke(["list"]), 2);
    assert.match(f.lines[1], /BUILDING/);
    assert.match(f.lines[1], /ses_child: unavailable$/);
    assert.equal(await f.invoke(["inspect", "ses_root", "--json"]), 2);
    const snapshot = JSON.parse(f.lines.at(-1));
    assert.equal(snapshot.runID, "run_test");
    assert.equal(snapshot.sessions[0].model.id, "root-model");
    assert.equal(snapshot.sessions[1].model, null);
    assert.match(snapshot.sessions[1].modelError, /simulated API failure|SessionNotFoundError/);
  }
});

test("list does not fetch models for filtered completed runs or unavailable checkouts", async () => {
  const f = fixture();
  f.saved.phase = "APPROVED";
  await f.invoke(["list", "--json"]);
  assert(!f.calls.some(c => c.endpoint === "/api/session/ses_child" && c.directory));
  f.calls.length = 0;
  f.failures.add("/api/rpc/swarm-operator/inspect");
  assert.equal(await f.invoke(["list", "--all", "--json"]), 2);
  assert(JSON.parse(f.lines.at(-1)).every(row => row.phase === "UNAVAILABLE"));
  assert(!f.calls.some(c => c.endpoint.startsWith("/api/session/") && c.directory));
});

test("terminal model summaries cannot inject lines or terminal control characters", async () => {
  const f = fixture();
  f.sessions.get("ses_child").model.id = "model\n\t\x1b[31m";
  assert.equal(await f.invoke(["list"]), 0);
  assert(!/[\n\x1b]/.test(f.lines[1]));
  assert.equal(f.lines[1].split("\t").length, 6);
});

test("completed runs require --all and inspect exposes their saved operator snapshot", async () => {
  const f = fixture();
  f.saved.phase = "CANCELLED";
  await f.invoke(["list", "--json"]);
  assert.deepEqual(JSON.parse(f.lines.pop()), []);
  await f.invoke(["list", "--all", "--json"]);
  assert.equal(JSON.parse(f.lines.pop())[0].phase, "CANCELLED");
  await f.invoke(["inspect", "run_test", "--json"]);
  assert.equal(JSON.parse(f.lines.pop()).runID, "run_test");
});

test("list --all points to recheck for an idle approved run with an unconfirmed inbox", async () => {
  const f = fixture();
  f.saved.phase = "APPROVED";
  f.saved.stopFailures = [{ sessionID: f.saved.root, reason: "Inbox unconfirmed" }];
  for (const session of f.sessions.values()) session.time.idle = 3;
  assert.equal(await f.invoke(["list", "--all"]), 0);
  assert.match(f.lines[1], /\tAPPROVED\t0\t/);
  assert.match(f.lines[2], /oc2-swarms recheck run_test/);
  assert(f.calls.every(call => call.method === "get" || call.endpoint.endsWith("/inspect")));
});

for (const action of ["interrupt", "cancel"]) {
  test(`${action} stops the selected root and descendants and cancels queued input`, async () => {
    const f = fixture();
    assert.equal(await f.invoke([action, "run_test", "--json"]), 0);
    const result = JSON.parse(f.lines[0]);
    assert.equal(result.phase, action === "cancel" ? "CANCELLED" : "BLOCKED");
    assert.equal(result.ledgerConfirmed, true);
    assert.equal(result.stopped.length, 3);
    assert(result.stopped.every(s => s.stopped));
    assert([...f.inboxes.values()].every(items => items.length === 0));
    assert(f.calls.filter(c => c.method === "delete").every(c => c.endpoint.includes("/inbox/")));
    assert(!f.calls.some(c => /\/(prompt|command|synthetic)$/.test(c.endpoint)));
  });
}

test("start resumes only an existing blocked swarm and never invokes native stop", async () => {
  const f = fixture();
  f.saved.phase = "BLOCKED";
  for (const session of f.sessions.values()) session.time.idle = 3;
  await assert.rejects(f.invoke(["start", "ses_root"]), /inboxes need a stop/);
  assert(!f.calls.some(call => call.endpoint.endsWith("/control")));
  f.inboxes.clear();
  assert.equal(await f.invoke(["start", "ses_root", "--json"]), 0);
  assert.equal(JSON.parse(f.lines[0]).phase, "BUILDING");
  const { input } = f.calls.find(c => c.endpoint.endsWith("/control")).data;
  assert.equal(input.expectedBlockID, f.saved.blockID);
  assert.equal(input.expectedStopRevision, f.saved.stopRevision);
  assert.equal(input.inboxesChecked, true);
  assert(!f.calls.some(c => c.endpoint.includes("interrupt?") || c.method === "delete"));
  await assert.rejects(f.invoke(["resume", "ses_root"]), /Only a blocked/);
});

test("resume dispatch failures returning BLOCKED cannot report confirmation or exit zero", async () => {
  const f = fixture();
  f.saved.phase = "BLOCKED";
  f.inboxes.clear();
  for (const session of f.sessions.values()) session.time.idle = 3;
  const api = async (...args) => {
    const result = await f.api(...args);
    if (args[1].endsWith("/control")) {
      f.saved.phase = "BLOCKED";
      result.output.phase = "BLOCKED";
      result.output.reason = "Dispatch failed";
    }
    return result;
  };
  const lines = [];
  assert.equal(await run(["resume", "ses_root", "--json"], {
    api, output: line => lines.push(line),
  }), 2);
  assert.equal(JSON.parse(lines[0]).ledgerConfirmed, false);
  assert(!f.calls.some(c => c.endpoint.includes("interrupt?")));
});

test("headless fallback can apply only the exact pending clarification", async () => {
  const f = fixture();
  f.saved.phase = "BLOCKED";
  f.inboxes.clear();
  for (const session of f.sessions.values()) session.time.idle = 3;
  const args = ["resume", "run_test", "--request", "original-request"];
  for (const other of ["replacement-request", null]) {
    f.saved.resumeRequest = other;
    await assert.rejects(f.invoke(args), /Resume request changed or missing/);
    assert(!f.calls.some(c => c.endpoint.endsWith("/control")));
  }
  f.saved.resumeRequest = "original-request";
  await f.invoke(args);
  assert.equal(f.calls.find(c => c.endpoint.endsWith("/control")).data.input.request, "original-request");
});

test("an inbox-endpoint 404 is incomplete recovery, not proof that an existing session is absent", async () => {
  const f = fixture();
  f.sessions.get("ses_root").time = {};
  const api = async (...args) => {
    if (args[1] === "/api/session/ses_root/inbox")
      throw Object.assign(new Error("404 inbox endpoint unavailable"), { status: 404 });
    return f.api(...args);
  };
  const lines = [];
  assert.equal(await run(["interrupt", "ses_root", "--json"], {
    api, output: line => lines.push(line),
  }), 2);
  const result = JSON.parse(lines[0]);
  assert.equal(result.ledgerConfirmed, false);
  assert.equal(result.stopped.find(s => s.sessionID === "ses_root").stopped, false);
  assert(f.calls.some(c => c.endpoint === "/api/session/ses_root/interrupt?resume=false"),
    "still interrupt execution even if queued input cannot be checked");
  assert(!f.calls.some(c => c.endpoint.endsWith("/confirm")));
  assert(f.saved.operatorStop);
});

test("descendant pagination preserves the parent filter and rejects unrelated returned sessions", async () => {
  const f = fixture();
  const pages = [];
  const api = async (...args) => {
    const url = new URL(args[1], "http://local");
    if (url.pathname === "/api/session") {
      pages.push(url);
      if (url.searchParams.has("cursor")) return {
        data: [{ id: "ses_unrelated", parentID: "ses_elsewhere" }], cursor: {},
      };
      return { data: [structuredClone(f.sessions.get("ses_child"))], cursor: { next: "page2" } };
    }
    return f.api(...args);
  };
  await assert.rejects(run(["interrupt", "ses_root"], { api, output: () => {} }), /unrelated parent/);
  assert(pages.every(page => page.searchParams.get("parentID") === "ses_root"));
  assert(!f.calls.some(c => c.endpoint.includes("interrupt?") || c.method === "delete"));
  assert.deepEqual(f.saved.operatorStop.nativeStops, [], "completed discovery cannot strand a native-effects lease");
  assert.equal(await f.invoke(["interrupt", "ses_root", "--json"]), 0);
});

test("partial stop failures are reported while other participants are still stopped", async () => {
  const f = fixture();
  f.failures.add("/api/session/ses_child/interrupt?resume=false");
  assert.equal(await f.invoke(["cancel", "ses_root", "--json"]), 2);
  const result = JSON.parse(f.lines[0]);
  assert.equal(result.ledgerConfirmed, false);
  assert.equal(result.stopped.find(s => s.sessionID === "ses_child").stopped, false);
  assert.equal(result.stopped.find(s => s.sessionID === "ses_root").stopped, true);
  assert.equal(result.stopped.find(s => s.sessionID === "ses_nested").stopped, true);
  assert(f.saved.operatorStop, "an incomplete stop must keep the run fenced");
  assert(!f.calls.some(c => c.endpoint.endsWith("/confirm")));
});

test("a failed confirmation keeps the operator lease until an explicit retry succeeds", async () => {
  const f = fixture();
  f.failures.add("/api/rpc/swarm-operator/confirm");
  assert.equal(await f.invoke(["interrupt", "ses_root", "--json"]), 2);
  assert(f.saved.operatorStop);
  await assert.rejects(f.invoke(["resume", "ses_root"]), /awaits confirmation/);
  f.failures.delete("/api/rpc/swarm-operator/confirm");
  assert.equal(await f.invoke(["interrupt", "ses_root", "--json"]), 0);
  assert.equal(f.saved.operatorStop, undefined);
});

test("native stops never affect sessions outside the selected descendant tree", async () => {
  const f = fixture();
  f.sessions.set("ses_unrelated", {
    id: "ses_unrelated", agent: "build", location: { directory: "/other" }, time: { busy: 2 },
  });
  assert.equal(await f.invoke(["cancel", "ses_root", "--json"]), 0);
  assert.equal(f.sessions.get("ses_unrelated").time.idle, undefined);
  assert(!f.calls.some(c => c.endpoint.includes("ses_unrelated/interrupt")));
});

test("native emergency interruption works without the plugin but cannot claim ledger confirmation", async () => {
  const f = fixture();
  f.failures.add("/api/rpc/swarm-operator/inspect");
  assert.equal(await f.invoke(["interrupt", "ses_root", "--json"]), 2);
  const result = JSON.parse(f.lines[0]);
  assert.equal(result.ledgerConfirmed, false);
  assert(result.stopped.every(s => s.stopped));
  assert(!f.calls.some(c => c.endpoint.endsWith("/control")));
});

test("a stale control rejection never falls back to stopping sessions from a newer run", async () => {
  const f = fixture();
  f.failures.add("/api/rpc/swarm-operator/control");
  await assert.rejects(f.invoke(["cancel", "ses_root"]), /simulated API failure/);
  assert(!f.calls.some(c => c.endpoint.includes("interrupt?") || c.method === "delete"));
});

test("cancel requires plugin confirmation rather than silently falling back to native interruption", async () => {
  const f = fixture();
  f.failures.add("/api/rpc/swarm-operator/inspect");
  await assert.rejects(f.invoke(["kill", "ses_root"]), /Cannot inspect swarm/);
  assert(!f.calls.some(c => c.endpoint.includes("interrupt?") || c.method === "delete"));
});

test("invalid or bulk mutation arguments are rejected before contacting the service", async () => {
  const f = fixture();
  for (const args of [
    ["cancel", "run_test", "--all"], ["cancel"], ["list", "run_test"],
    ["resume", "run_test", "extra"], ["list", "--timeout-seconds", "0"], ["--unknown"],
  ]) await assert.rejects(f.invoke(args));
  assert.equal(f.calls.length, 0);
  assert.equal(argumentsFor(["kill", "run_test"]).action, "cancel");
  assert.equal(argumentsFor(["--directory", "/repo", "inspect", "run_test"]).directory, "/repo");
});

test("general and every subcommand help work without a running service or target", async () => {
  for (const args of [
    ["--help"], ["-h"], ["help"], ["help", "interrupt"], ["list", "--help"],
    ["inspect", "--help"], ["recheck", "--help"], ["resume", "-h"], ["start", "--help"],
    ["interrupt", "--help"], ["cancel", "--help"], ["kill", "--help"],
  ]) {
    const lines = [];
    assert.equal(await run(args, {
      api: () => { assert.fail("help must not contact OpenCode"); },
      output: line => lines.push(line),
    }), 0);
    assert.match(lines[0], /Usage: oc2-swarms/);
    assert.match(lines[0], /Exit codes:/);
    if (args.length > 1 && args[0] !== "help") assert.match(lines[0], /Examples:/);
  }
  await assert.rejects(run(["help", "unknown"]), /Unknown help topic/);
});

test("launcher resolves the relocated swarm script outside the repository", () => {
  const launcher = fileURLToPath(new URL("../../home/.local/bin/oc2-swarms", import.meta.url));
  const help = execFileSync("bash", [launcher, "help", "interrupt"], {
    cwd: os.tmpdir(), encoding: "utf8",
  });
  assert.match(help, /Usage: oc2-swarms interrupt/);
  assert.match(help, /Examples:/);
});

test("list --all and inspect include archived finished runs while keeping mutations scoped to the current run", async () => {
  const f = fixture();
  f.saved.supportsHistory = true;
  const archived = [
    {
      runID: "run_old_approved", root: "ses_old", directory: "/repo", phase: "APPROVED", protocolVersion: 3,
      archived: true, webPrompts: false, webCommits: false, guardedStop: false, supportsHistory: true,
      startedAt: 100, endedAt: 200, stopFailures: [],
      sessions: [
        { sessionID: "ses_old", role: "orchestrator" },
        { sessionID: "ses_deleted", role: "builder" },
        { sessionID: "ses_moved", role: "adversarial-reviewer" },
        { sessionID: "ses_archived_child", role: "test-engineer" },
      ],
    },
    {
      runID: "run_old_cancelled", root: "ses_root", directory: "/repo", phase: "CANCELLED", protocolVersion: 3,
      archived: true, webPrompts: false, webCommits: false, guardedStop: false, supportsHistory: true,
      startedAt: 50, endedAt: 80, stopFailures: [],
      sessions: [{ sessionID: "ses_root", role: "orchestrator" }],
    },
  ];
  f.sessions.set("ses_old", {
    id: "ses_old", agent: "orchestrator", location: { directory: "/repo" }, time: {},
    model: { providerID: "openai", id: "old-model" },
  });
  f.sessions.set("ses_moved", {
    id: "ses_moved", parentID: "ses_old", agent: "adversarial-reviewer", location: { directory: "/elsewhere" }, time: {},
  });
  f.sessions.set("ses_archived_child", {
    id: "ses_archived_child", parentID: "ses_old", agent: "test-engineer", location: { directory: "/repo" }, time: { archived: 999 },
  });
  let historyFails = false;
  const baseApi = f.api;
  const api = async (method, endpoint, options) => {
    if (endpoint.endsWith("/history")) {
      f.calls.push({ method, endpoint, ...options });
      if (historyFails) throw new Error("history timeout");
      const list = options.directory === "/repo" ? structuredClone(archived) : [];
      const wanted = options.data?.input?.runID;
      return { output: wanted ? list.filter(item => item.runID === wanted) : list };
    }
    return baseApi(method, endpoint, options);
  };
  const invoke = args => run(args, { api, output: line => f.lines.push(line), isRepository: async () => true });

  // Default list (without --all) must not call /history or include archived runs.
  assert.equal(await invoke(["list", "--json"]), 0);
  assert.deepEqual(JSON.parse(f.lines.at(-1)).map(r => r.runID), ["run_test"]);
  assert(!f.calls.some(c => c.endpoint.endsWith("/history")));

  // list --all includes archived runs, resolves surviving session models, skips moved/archived sessions without reading messages,
  // and tolerates deleted historical sessions (exit 0).
  assert.equal(await invoke(["list", "--all", "--json"]), 0);
  const all = JSON.parse(f.lines.at(-1));
  assert.deepEqual(all.map(r => [r.runID, r.phase, Boolean(r.archived), r.active]), [
    ["run_test", "BUILDING", false, 2],
    ["run_old_approved", "APPROVED", true, 0],
    ["run_old_cancelled", "CANCELLED", true, 0],
  ]);
  assert.equal(all[1].sessions[0].model.id, "old-model");
  assert.equal(all[1].sessions[1].model, null);
  assert.equal(all[1].sessions[1].modelError, undefined);
  assert.equal(all[1].sessions[2].model, null);
  assert.equal(all[1].sessions[2].agent, null);
  assert.equal(all[1].sessions[3].model, null);
  assert.equal(all[1].sessions[3].agent, null);
  assert(!f.calls.some(c => c.endpoint.includes("/ses_moved/message") || c.endpoint.includes("/ses_archived_child/message")));

  // inspect works on an archived run ID (both with and without --directory, using direct runID lookup with --directory).
  assert.equal(await invoke(["inspect", "run_old_approved"]), 0);
  assert.equal(JSON.parse(f.lines.at(-1)).archived, true);
  assert.equal(await invoke(["inspect", "run_old_approved", "--directory", "/repo"]), 0);
  assert.equal(JSON.parse(f.lines.at(-1)).runID, "run_old_approved");
  assert.deepEqual(f.calls.findLast(c => c.endpoint.endsWith("/history")).data.input, { runID: "run_old_approved" });

  // History read failures preserve the current run but report incomplete discovery (exit 2) and surface on inspect.
  historyFails = true;
  assert.equal(await invoke(["list", "--all"]), 2);
  assert(f.lines.some(line => /Cannot inspect archived runs in \/repo: history timeout/.test(line)));
  await assert.rejects(invoke(["inspect", "run_old_approved", "--directory", "/repo"]), /Cannot inspect archived swarms: history timeout/);
  await assert.rejects(invoke(["inspect", "run_old_approved"]), /archived runs could not be inspected/);
  historyFails = false;

  // Mutations and checkout verification reject archived run IDs.
  for (const cmd of [["cancel", "run_old_approved"], ["verify", "run_old_approved"], ["recheck", "run_old_approved"]]) {
    await assert.rejects(invoke(cmd), /Run not found|not the current swarm/);
  }
});
