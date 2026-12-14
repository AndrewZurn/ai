import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { argumentsFor } from "./opencode-swarms.mjs";
import { monitorData, monitorServer } from "./swarm-web.mjs";
import { controlState, manageRun, replyToRequest } from "./swarm-web-actions.mjs";
import { toolSynopsis } from "./tool-synopsis.mjs";

test("web is untargeted and its help does not need service access", () => {
  assert.equal(argumentsFor(["web"]).action, "web");
  assert.equal(argumentsFor(["help", "web"]).helpAction, "web");
  for (const args of [["ses_x"], ["--json"], ["--directory", "/tmp"], ["--all"]])
    assert.throws(() => argumentsFor(["web", ...args]));
});

test("fleet and detail use scoped deck data and live requests without leaking the operator ledger", async () => {
  let phase = "BUILDING", broken = false, answered = false;
  let replacement = false;
  const calls = [];
  const signal = { id: "question", role: "builder", at: 123, label: "Asked a question" };
  const api = async (method, route, { directory, data } = {}) => {
    calls.push({ method, route, directory, data });
    if (route === "/api/debug/location") return ["/one", "/two"].map(directory => ({ directory }));
    if (route === "/api/session/active") return { data: { "/one/b": { type: "running" } } };
    if (route === "/api/rpc/swarm-operator/inspect") {
      if (broken && directory === "/two") throw new Error("Unavailable");
      return { output: { directory, root: directory, runID: replacement ? "replacement" : `run${directory}`, phase, sessions: [],
        secret: "operator-only" } };
    }
    if (route === "/api/rpc/swarm-deck/snapshot") {
      const { offset, compact, revision } = data.input;
      assert.equal(data.input.sessionID, directory);
      assert.equal(compact, Boolean(data.input.latestSignal));
      if (offset) assert.equal(revision, "rev");
      const suffix = data.input.signalDigest === "known" && data.input.signalCount === 2;
      return { output: { id: replacement ? "replacement" : `run${directory}`, root: directory, phase, title: "A task",
        round: 2, maxRounds: 5, submitted: 1, total: 3, report: phase === "APPROVED" ? "/project/report.html" : null,
        reason: phase === "BLOCKED" ? "Review limit" : "", revision: "rev",
        rows: offset ? [] : [{ role: "builder", sessionID: `${directory}/b`, waits: [] }],
        signals: suffix ? [] : compact || offset ? [signal] : [{ id: "start", at: 1, label: "Started" }],
        signalDigest: "known", signalBase: suffix ? 2 : 0, next: compact || offset || suffix ? null : 32 } };
    }
    if (route === "/api/form") return { data: answered ? [] : [
      { id: "other", sessionID: "unrelated", title: "unrelated-private" },
      { id: "form", sessionID: "/one/b", title: "Select target" }] };
    if (route === "/api/permission/request") {
      if (replacement) throw new Error("native list unavailable");
      return { data: [] };
    }
    assert.fail(`Unexpected service call ${method} ${route}`);
  };
  const data = monitorData(api, async () => true);
  const fleet = await data.fleet();
  assert.deepEqual(fleet.map(r => r.state), ["INPUT NEEDED", "BUILDING"]);
  assert.equal(fleet[0].latest.id, signal.id);
  assert.equal(fleet[0].requests[0].role, "builder");
  assert.doesNotMatch(JSON.stringify(fleet), /operator-only|unrelated-private|"signals"|"rows"/);
  assert.equal(await data.detail("/two", "run/one"), null);
  phase = "BLOCKED";
  const blocked = await data.detail("/one", "run/one");
  assert.equal(blocked.state, "BLOCKED");
  assert.equal(blocked.controls.phase, "BLOCKED");
  assert.deepEqual([blocked.round, blocked.maxRounds], [2, 5]);
  assert.equal(blocked.requests.length, 1);
  assert.equal(blocked.rows[0].running, false);
  assert.deepEqual(blocked.signals.map(s => s.id), ["start", "question"]);
  answered = true; phase = "REVIEWING"; broken = true;
  const refreshed = await data.fleet();
  assert.equal(refreshed[0].state, "REVIEWING");
  assert.equal((await data.detail("/one", "run/one")).rows[0].running, true);
  assert.equal(refreshed[0].latest.label, "Asked a question");
  assert.deepEqual(refreshed[1], { directory: "/two", unavailable: true, root: "/two", id: "run/two" });
  phase = "APPROVED";
  const approved = await data.detail("/one", "run/one");
  assert.equal(approved.report, "/project/report.html");
  assert.equal(approved.rows[0].running, false);
  assert.equal(calls.at(-1).data.input.signalCount, 2);
  assert.deepEqual(approved.signals, blocked.signals);
  data.resetHistory();
  await data.detail("/one", "run/one");
  assert.equal(calls.at(-1).data.input.offset, 32);
  replacement = true; phase = "REVIEWING";
  assert.deepEqual((await data.fleet())[0], { directory: "/one", root: "/one", id: "replacement", unavailable: true });
  assert.equal(await data.detail("/one", "run/one"), null);
  assert(calls.every(c => c.method === "get" || c.route.endsWith("/inspect") || c.route.endsWith("/snapshot")));
});

test("legacy plan previews require an unambiguous label and the originally discovered checkout", async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-plan-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const directory = path.join(temp, "project");
  await fs.mkdir(directory);
  let plan = "plan.md", visible = true;
  await fs.writeFile(path.join(directory, plan), "# Original checkout");
  const api = async (_, route) => {
    if (route === "/api/debug/location") return visible ? [{ directory }] : [];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: { directory, root: "root", runID: "run", sessions: [] } };
    if (route.endsWith("/snapshot")) return { output: { id: "run", root: "root", plan, phase: "CANCELLED", rows: [], signals: [] } };
    assert.fail(`Unexpected ${route}`);
  };
  const data = monitorData(api, async () => true);
  await data.fleet();
  assert.deepEqual(await data.plan("root", "run"), { content: "# Original checkout", source: "checkout" });
  plan = "review plan.md";
  assert.equal(await data.plan("root", "run"), null);
  plan = "plan.md";
  visible = false;
  assert.deepEqual(await data.fleet(), []);
  await fs.rename(directory, path.join(temp, "previous"));
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, plan), "# Replacement checkout");
  visible = true;
  await data.fleet();
  assert.equal(await data.plan("root", "run"), null);
});

test("tool synopses show targets and actions without copying patches, partial arguments or results", () => {
  const call = (name, input) => toolSynopsis({ name, state: { status: "completed", input } });
  assert.equal(call("read", { path: "lib/app.js", offset: 12, limit: 4 }), "read · lib/app.js · lines 12–15");
  assert.equal(call("edit", { filePath: "lib/app.js", newString: "body" }), "edit · lib/app.js");
  assert.equal(call("grep", { pattern: "layout", path: "web" }), "grep · layout · in web");
  assert.equal(call("patch", { patchText: "*** Begin Patch\n*** Update File: a\n+new content\n*** Add File: b\n+more\n*** End Patch" }),
    "patch · Update a; Add b");
  assert.equal(call("custom", { document: "body" }), "custom · Arguments: document");
  assert.doesNotMatch(call("shell", { command: "example --password confidential-value" }), /confidential-value/);
  assert.equal(call("webfetch", { url: "https://user:password@example.org/docs?token=secret" }), "webfetch · https://example.org/docs");
  assert.equal(call("execute", { code: 'await tools.playwright.browser_snapshot({})' }), "execute · playwright.browser_snapshot");
  assert.equal(toolSynopsis({ name: "shell", state: { status: "streaming", input: "partial" } }), "shell · receiving arguments");
});

test("agent work feed reads only the selected live participant and projects public work", async () => {
  let session = "ses_builder", role = "builder";
  let reads = 0;
  const api = async (method, endpoint, { directory, data } = {}) => {
    if (endpoint === "/api/debug/location") return [{ directory: "/repo" }];
    if (endpoint === "/api/session/active") return { data: {} };
    assert.equal(directory, "/repo");
    if (endpoint.endsWith("/inspect")) return { output: { root: "ses_root", runID: "run", directory, sessions: [] } };
    if (endpoint.endsWith("/snapshot")) return { output: {
      id: "run", root: "ses_root", phase: "APPROVED", round: 2, maxRounds: 5, startedAt: 10, endedAt: 50, report: "report.html", rows: [
        { role, sessionID: session, waits: [] }], signals: [],
    } };
    const prefix = `/api/session/${session}/message?type=assistant&`;
    if (role === "orchestrator" && endpoint === prefix + "order=desc&limit=8")
      return { data: Array.from({ length: 8 }, () => ({ type: "assistant", time: { created: 60 } })), cursor: { next: "older" } };
    assert.equal(endpoint, prefix + (role === "orchestrator" ? "cursor=older&limit=8" : "order=desc&limit=8"));
    assert.equal(method, "get"); assert.equal(data, undefined); reads++;
    return { data: [{ type: "assistant", time: { created: 20 }, tokens: { input: 41, output: 7 },
      model: { providerID: "test", id: "sample" }, content: [
      { type: "reasoning", text: "private" }, { type: "text", text: "Running tests." },
      { type: "tool", name: "checks", time: { created: 21, completed: 29 }, state: { status: "completed" } },
      { type: "tool", name: "shell", time: { created: 24 }, state: { status: "running", input: { command: "git status --short" } } },
    ] }, ...[5, 60].map(created => ({ type: "assistant", time: { created }, content: [{ type: "text", text: "Other run" }] })),
      { type: "user", content: "private" }] };
  };
  const data = monitorData(api, async () => true);
  await data.fleet();
  const activity = (role, id) => data.activity("ses_root", "run", role, id);
  const feed = await activity("builder", session);
  assert.equal(feed.stats.reviewRound, undefined);
  assert.deepEqual(feed.entries, [
    { kind: "tool", label: "Completed", text: "checks", at: 29 },
    { kind: "tool", label: "Running", text: "shell · git status --short", at: 24 },
    { kind: "message", label: "Agent message", text: "Running tests.", at: 20 },
  ]);
  assert.deepEqual([feed.stats.input, feed.stats.output, feed.stats.tools, feed.stats.steps, feed.stats.model],
    [41, 7, 2, 1, "test/sample"]);
  assert.equal(await activity("reviewer", session), null);
  assert.equal(await activity("builder", "unrelated"), null);
  session = "replacement";
  assert.equal(await activity("builder", "ses_builder"), null);
  assert.equal(reads, 1);
  session = "ses_root"; role = "orchestrator";
  const orchestrator = await activity(role, session);
  assert.deepEqual(orchestrator.entries, feed.entries);
});

test("agent outputs prefer a successful submission over closing chatter and isolate earlier runs", async () => {
  const root = "root", role = "test-engineer", session = "child";
  let accepted = true, start = 10;
  const api = async (_, route) => {
    if (route === "/api/debug/location") return [{ directory: "/repo" }];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: { root, directory: "/repo", runID: "run", sessions: [] } };
    if (route.endsWith("/snapshot")) return { output: { root, id: "run", phase: "CANCELLED", startedAt: start, endedAt: 60,
      candidate: "c2", rows: [{ role, sessionID: session, waits: [] }],
      signals: accepted ? [{ id: "report:job", role, sessionID: session, at: 21 }] : [] } };
    assert(route.startsWith("/api/session/child/message?"));
    if (!route.includes("cursor=")) return { data: [{ type: "assistant", time: { created: 50 }, content: [
      { type: "reasoning", text: "not public" }, { type: "text", text: "Finished checks." },
      { type: "tool", name: "swarm_report", state: { status: "error" } }] }], cursor: { next: "previous" } };
    const ack = { operation: "report", id: "run", candidate: { id: "c1" },
      phase: accepted ? "REVIEWING" : "BLOCKED", reason: accepted ? "" : "Submitted after deadline." };
    return { data: [{ type: "assistant", time: { created: 20 }, content: [
      { type: "tool", name: "swarm_report", time: { ran: 20, completed: 22 }, state: { status: "completed",
        content: [{ type: "text", text: JSON.stringify(ack) }], input: {
        candidate: "c1", verdict: "changes_requested", summary: "Address the missing state.", evidence: "Browser check.",
        findings: [{ id: "state", severity: "major", recommendation: "Show the error." }] } } }] }] };
  };
  const data = monitorData(api, async () => true);
  await data.fleet();
  const output = () => data.activity(root, "run", role, session, undefined, true);
  const report = await output();
  assert.equal(report.kind, "report");
  assert.equal(report.earlier, true);
  assert.equal(report.sections[1].text, "Requested change: Show the error.");
  assert.equal(await data.activity(root, "run", role, "other", undefined, true), null);
  accepted = false;
  assert.deepEqual((await output()).sections, [{ title: "Latest public message", text: "Finished checks." }]);
  start = 55;
  assert.deepEqual(await output(), { kind: "empty" });
});

test("operator reply validates the pending owner and sends only a scoped native decision", async () => {
  const calls = [];
  const api = async (...args) => calls.push(args);
  const request = { kind: "permission", session: "owner", id: "req" };
  const input = { action: "permission", session: "owner", decision: "once" };
  await assert.rejects(replyToRequest(api, "/repo", request, { ...input, decision: "approve-all" }));
  await assert.rejects(replyToRequest(api, "/repo", request, { ...input, session: "unrelated" }));
  await replyToRequest(api, "/repo", request, input);
  assert.deepEqual(calls, [["post", "/api/session/owner/permission/req/reply", { directory: "/repo", data: { decision: "once" } }]]);
  await replyToRequest(api, "/repo", request, { ...input, decision: "always" });
  assert.deepEqual(calls[1][2].data, { decision: "always" });
});

test("web lifecycle guards stale confirmations and resumes through the fenced operator with context", async () => {
  const snapshot = { runID: "r", root: "s", directory: "/repo", phase: "BLOCKED", blockID: "b",
    protocolVersion: 3, stopRevision: 2, sessions: [] };
  const input = { action: "resume", context: "Use the revised scope", expected: controlState(snapshot) };
  let control;
  const api = async (method, route, options) => {
    if (route.startsWith("/api/session?")) return { data: [] };
    if (route === "/api/session/s") return { data: { time: {} } };
    if (route === "/api/session/s/inbox") return { data: [] };
    assert.equal(route, "/api/rpc/swarm-operator/control");
    control = options.data.input;
    return { output: { ...snapshot, phase: "PLAN_REVIEW" } };
  };
  await assert.rejects(manageRun(api, { ...snapshot, stopRevision: 3 }, input), /changed/);
  assert.equal(control, undefined);
  await manageRun(api, snapshot, input);
  assert.equal(control.clarification, input.context);
  assert.equal(control.expectedBlockID, "b");
  assert.equal(control.expectedStopRevision, 2);
  assert.equal(control.inboxesChecked, true);
});

test("web prompts bind to the live orchestrator and preserve question versus requirement semantics", async () => {
  const snapshot = { root: "root", runID: "run", directory: "/repo", phase: "BUILDING", blockID: null, stopRevision: 1, webPrompts: true };
  const input = { action: "prompt", expected: controlState(snapshot), mode: "question", text: "What changed?",
    submission: "11111111-1111-4111-8111-111111111111" };
  const calls = [];
  const api = async (method, path, options) => {
    assert.equal(path, "/api/rpc/swarm-operator/prompt");
    calls.push(options.data.input);
  };
  await manageRun(api, snapshot, input);
  await manageRun(api, snapshot, input);
  assert.equal(calls[0].text, "question: What changed?");
  assert.equal(calls[0].runID, "run");
  assert.equal(calls[0].messageID, calls[1].messageID);
  await manageRun(api, snapshot, { ...input, mode: "requirements", text: "Update the parser" });
  assert.equal(calls[2].text, "Update the parser");
  assert.notEqual(calls[2].messageID, calls[0].messageID);
  await assert.rejects(manageRun(api, snapshot, { ...input, mode: "requirements", text: "BTW: why?" }));
  await assert.rejects(manageRun(api, { ...snapshot, webPrompts: false }, input), /updated swarm plugin/);
  assert.equal(calls.length, 3);
});

test("loopback server scopes writes to explicit local dashboard actions and shares its event feed", async t => {
  let notify, observers = 0;
  const released = Promise.withResolvers();
  const server = monitorServer({ fleet: async () => [], detail: async () => null }, emit => {
    notify = emit;
    observers++;
    emit({ type: "connected" });
    return released.resolve;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (route, init) => fetch(base + route, init);
  for (const file of ["/", "/mark.svg", "/monitor.css", "/monitor.js", "/deck-display.js", "/agent-feed.js", "/operator.js"])
    assert.equal((await get(file)).status, 200);
  assert.deepEqual(await (await get("/fleet")).json(), []);
  assert.equal((await get("/run?root=missing")).status, 404);
  assert.equal((await get("/api/session")).status, 404);
  assert.equal((await get("/fleet", { method: "POST" })).status, 405);
  assert.equal((await get("/action", { method: "POST" })).status, 403);
  assert.equal((await get("/action", { method: "POST", headers: { Origin: base } })).status, 403);
  assert.equal((await get("/fleet", { headers: { Origin: "https://unrelated.example" } })).status, 403);
  const abort = new AbortController();
  const first = await get("/events", { signal: abort.signal });
  const second = await get("/events", { signal: abort.signal });
  const reader = second.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /connected/);
  notify({ type: "refresh", root: "root" });
  assert.match(new TextDecoder().decode((await reader.read()).value), /"root":"root"/);
  assert.equal(observers, 1);
  assert.equal(first.headers.get("Content-Type"), "text/event-stream");
  abort.abort();
  await released.promise;
});
