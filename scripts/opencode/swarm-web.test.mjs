import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { argumentsFor, helpFor } from "./opencode-swarms.mjs";
import { launchMonitor, monitorData, monitorServer } from "./swarm-web.mjs";
import { controlState, manageRun, replyToRequest } from "./swarm-web-actions.mjs";
import { createAuth, lanAddresses, resolveLanCredentials, selectLanHost } from "./swarm-web-auth.mjs";
import { toolSynopsis } from "./tool-synopsis.mjs";

test("web is untargeted and its help does not need service access", () => {
  assert.equal(argumentsFor(["web"]).action, "web");
  assert.equal(argumentsFor(["help", "web"]).helpAction, "web");
  assert.deepEqual(
    { lan: argumentsFor(["web", "--lan"]).lan, lanIP: argumentsFor(["web", "--lan"]).lanIP },
    { lan: true, lanIP: undefined }
  );
  const lan = argumentsFor(["web", "--lan", "--lan-ip", "192.168.1.25", "--username", "admin"]);
  assert.equal(lan.action, "web");
  assert.equal(lan.lan, true);
  assert.equal(lan.lanIP, "192.168.1.25");
  assert.equal(lan.username, "admin");
  const help = helpFor("web");
  assert.match(help, /--lan-ip/);
  assert.match(help, /--username/);
  assert.match(help, /OPENCODE_SWARMS_WEB_PASSWORD/);
  for (const args of [
    ["ses_x"], ["--json"], ["--directory", "/tmp"], ["--all"],
    ["--lan-ip", "192.168.1.25"], ["--username", "admin"],
    ["--lan", "--lan-ip", "not-an-ip"], ["--lan", "--username", "   "],
    ["--lan", "--username", "bad\nname"], ["--lan", "--lan-ip"], ["--lan", "--username"],
  ]) assert.throws(() => argumentsFor(["web", ...args]));
  assert.throws(() => argumentsFor(["list", "--lan"]), /only valid for web/);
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

test("dashboard commits use only the selected run's pinned checkout and reject stale or unsupported actions", async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-web-commit-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const directory = path.join(temp, "project");
  await fs.mkdir(directory);
  const current = { root: "ses_test", runID: "run", directory, phase: "APPROVED", sessions: [], webCommits: true };
  const requests = [];
  const api = async (_, route, options) => {
    if (route === "/api/debug/location") return [{ directory }];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: current };
    if (route.endsWith("/snapshot")) return { output: {
      id: current.runID, root: current.root, phase: current.phase, report: "/report.html", rows: [], signals: [],
    } };
    assert.equal(options.directory, directory);
    requests.push(options.data.input);
    if (route.endsWith("/commitPreview")) return { output: { branch: "main", revision: "r", files: [] } };
    if (route.endsWith("/commit")) return { output: { branch: "main", hash: "a".repeat(40) } };
    assert.fail(route);
  };
  const data = monitorData(api, async () => true);
  const input = { root: current.root, id: current.runID, candidate: "candidate", action: "commitPreview",
    checkout: "forged", directory: "/other", files: ["outside"] };
  await assert.rejects(data.act(input), /no longer selected/);
  await data.fleet();
  assert.equal((await data.act(input)).revision, "r");
  const commit = { ...input, action: "commit", revision: "r", message: "Work" };
  assert.match((await data.act(commit)).message, /Committed a{12} on main/);
  assert.match(requests[0].checkout, /^[a-f0-9]{64}$/);
  assert.deepEqual(requests[1], { runID: current.runID, root: current.root, candidate: "candidate",
    checkout: requests[0].checkout, message: "Work", revision: "r" });
  current.webCommits = false;
  await assert.rejects(data.act(commit), /reload/);
  current.webCommits = true;
  current.phase = "BUILDING";
  await assert.rejects(data.act(commit), /approved/);
  current.phase = "APPROVED";
  await fs.rename(directory, path.join(temp, "old"));
  await fs.mkdir(directory);
  await assert.rejects(data.act(commit), /checkout changed/);
  assert.equal(requests.length, 2);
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

test("review reports read directly from swarm-deck RPC and fall back to matched session submissions on older plugins", async () => {
  const root = "root", role = "adversarial-reviewer", session = "child";
  let supportsReviewReports = true;
  let rpcDetail = {
    source: "ledger", signalID: "report:r1", role, verdict: "changes_requested", round: 1, candidate: "1:aaa",
    at: 21, summary: "Fix the edge case.", evidence: "Verified.", decisions: [], priorOpen: [],
    findings: [{ id: `${role}:edge`, shortID: "edge", severity: "major", kind: "defect",
      location: "app.js:4", description: "Null deref.", expected: "Guard null.", actual: "Throws.",
      reproduction: "Pass null.", recommendation: "Add null check.", status: "resolved", resolvedInRound: 2 }],
  };
  let messageReads = 0;
  const api = async (_, route, { data } = {}) => {
    if (route === "/api/debug/location") return [{ directory: "/repo" }];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: { root, directory: "/repo", runID: "run", sessions: [] } };
    if (route.endsWith("/snapshot")) return { output: {
      root, id: "run", phase: "REVIEWING", startedAt: 10, endedAt: null,
      supportsReviewReports,
      rows: [{ role, sessionID: session, waits: [] }],
      signals: [
        { id: "report:r1", at: 21, role, sessionID: session, label: "Changes requested · 2 findings" },
        { id: "report:r2", at: 51, role, sessionID: session, label: "Approved" },
      ],
    } };
    if (route.endsWith("/reviewReport")) {
      assert.deepEqual(data.input, { sessionID: root, runID: "run", signalID: data.input.signalID });
      return { output: data.input.signalID === "report:r1" ? rpcDetail : null };
    }
    assert(route.startsWith(`/api/session/${session}/message?`));
    messageReads++;
    const ack2 = { operation: "report", id: "run", candidate: { id: "2:bbb" } };
    const ack1 = { operation: "report", id: "run", candidate: { id: "1:aaa" } };
    return { data: [
      { type: "assistant", time: { created: 50 }, content: [{
        type: "tool", name: "swarm_report", time: { ran: 50, completed: 52 }, state: { status: "completed",
          content: [{ type: "text", text: JSON.stringify(ack2) }],
          input: { candidate: "2:bbb", verdict: "approve", summary: "All fixed.", evidence: "Green.", findings: [], decisions: [] } },
      }] },
      { type: "assistant", time: { created: 20 }, content: [{
        type: "tool", name: "swarm_report", time: { ran: 20, completed: 22 }, state: { status: "completed",
          content: [{ type: "text", text: JSON.stringify(ack1) }],
          input: { candidate: "1:aaa", verdict: "changes_requested", summary: "Round 1 issues.", evidence: "Checks.",
            decisions: [], findings: [
              { id: "minor-item", severity: "minor", kind: "coverage", location: "a.js:1", description: "d1",
                expected: "e1", actual: "a1", reproduction: "r1", recommendation: "fix1" },
              { id: "major-item", severity: "major", kind: "defect", location: "b.js:2", description: "d2",
                expected: "e2", actual: "a2", reproduction: "r2", recommendation: "fix2" },
            ] } },
      }] },
    ] };
  };
  const data = monitorData(api, async () => true);
  await data.fleet();

  // Updated plugin uses reviewReport RPC directly without reading assistant messages.
  const fromLedger = await data.report(root, "run", "report:r1");
  assert.equal(fromLedger.source, "ledger");
  assert.equal(fromLedger.findings[0].status, "resolved");
  assert.equal(messageReads, 0);

  // Unknown signal or wrong run fails closed without falling back.
  assert.equal(await data.report(root, "run", "report:missing"), null);
  assert.equal(await data.report(root, "other", "report:r1"), null);
  assert.equal(await data.report(root, "run", "enrolled"), null);
  assert.equal(messageReads, 0);

  // Older plugin falls back to matching the exact receipt timestamp in assistant history.
  supportsReviewReports = false;
  const fromSession = await data.report(root, "run", "report:r1");
  assert.equal(fromSession.source, "session");
  assert.equal(fromSession.round, 1);
  assert.equal(fromSession.candidate, "1:aaa");
  assert.equal(fromSession.summary, "Round 1 issues.");
  assert.deepEqual(fromSession.findings.map(f => [f.shortID, f.severity, f.status]), [
    ["major-item", "major", null],
    ["minor-item", "minor", null],
  ]);
  assert.equal(messageReads, 1);
});

test("fleet and detail preserve archived finished runs sharing the same checkout or root session as read-only history", async () => {
  const archived = {
    runID: "run_1", root: "ses_shared", directory: "/repo", phase: "APPROVED", archived: true,
    supportsHistory: true, webPrompts: false, webCommits: false, guardedStop: false,
    startedAt: 10, endedAt: 50, sessions: [{ sessionID: "ses_shared" }, { sessionID: "ses_b1" }],
  };
  let activeRun = {
    runID: "run_2", root: "ses_shared", directory: "/repo", phase: "BUILDING",
    supportsHistory: true, webPrompts: true, webCommits: true, guardedStop: true,
    startedAt: 100, endedAt: null, sessions: [{ sessionID: "ses_shared" }, { sessionID: "ses_b2" }],
  };
  let historyList = [archived];
  let historyError = false;
  const api = async (_, route, { data } = {}) => {
    if (route === "/api/debug/location") return [{ directory: "/repo" }];
    if (route === "/api/session/active") return { data: { ses_b2: { type: "running" } } };
    if (route === "/api/form" || route === "/api/permission/request") return { data: [] };
    if (route.endsWith("/inspect")) return { output: structuredClone(activeRun) };
    if (route.endsWith("/history")) {
      if (historyError) throw new Error("history unavailable");
      const wanted = data?.input?.runID;
      const list = structuredClone(historyList);
      return { output: wanted ? list.filter(item => item.runID === wanted) : list };
    }
    if (route.endsWith("/snapshot")) {
      const targetID = data.input.runID ?? activeRun.runID;
      if (targetID === "run_1") {
        return { output: {
          id: "run_1", root: "ses_shared", phase: "APPROVED", archived: true, title: "First swarm",
          plan: "plans/first.md", startedAt: 10, endedAt: 50, round: 1, maxRounds: 5,
          supportsInitialPlan: true, supportsReviewReports: true, report: null,
          rows: [{ role: "orchestrator", sessionID: "ses_shared", waits: [] },
            { role: "builder", sessionID: "ses_b1", waits: [] }],
          signals: [{ id: "report:j1", at: 40, role: "audit", sessionID: "ses_a1", label: "Changes requested · 1 finding" }],
        } };
      }
      if (targetID === "run_2") {
        const archivedRun2 = historyList.find(item => item.runID === "run_2");
        return { output: {
          id: "run_2", root: "ses_shared", phase: archivedRun2?.phase ?? activeRun.phase,
          ...(archivedRun2 ? { archived: true } : {}), title: "Second swarm",
          plan: "plans/second.md", startedAt: 100, endedAt: archivedRun2?.endedAt ?? activeRun.endedAt,
          round: 1, maxRounds: 5, supportsInitialPlan: true, supportsReviewReports: true,
          report: (archivedRun2?.phase ?? activeRun.phase) === "APPROVED" ? "/repo/.swarms/second.html" : null,
          rows: [{ role: "orchestrator", sessionID: "ses_shared", waits: [] },
            { role: "builder", sessionID: "ses_b2", waits: [] }],
          signals: [{ id: "enrolled", at: 100, role: "orchestrator", sessionID: "ses_shared", label: "Plan enrolled" }],
        } };
      }
      return { output: {
        id: activeRun.runID, root: activeRun.root, phase: activeRun.phase, title: "Third swarm",
        plan: "plans/third.md", startedAt: 200, endedAt: null, round: 1, maxRounds: 5,
        supportsInitialPlan: true, supportsReviewReports: true, report: null,
        rows: [{ role: "orchestrator", sessionID: activeRun.root, waits: [] }],
        signals: [],
      } };
    }
    if (route.endsWith("/initialPlan")) return { output: { content: `# Plan for ${data.input.runID}` } };
    if (route.endsWith("/reviewReport")) return { output: { source: "ledger", signalID: data.input.signalID, summary: "Old findings", findings: [] } };
    if (route.startsWith("/api/session/ses_b1/message?")) {
      return { data: [{ type: "assistant", time: { created: 25 }, content: [{ type: "text", text: "Built run 1." }] }] };
    }
    assert.fail(`Unexpected ${route}`);
  };

  const data = monitorData(api, async () => true);
  const fleet = await data.fleet();
  assert.deepEqual(fleet.map(r => [r.id, r.state, r.archived]), [
    ["run_2", "BUILDING", false],
    ["run_1", "APPROVED", true],
  ]);

  // Both runs sharing ses_shared remain independently inspectable.
  const first = await data.detail("ses_shared", "run_1");
  const second = await data.detail("ses_shared", "run_2");
  assert.equal(first.title, "First swarm");
  assert.equal(first.archived, true);
  assert.equal(first.controls.webCommits, false);
  assert.equal(second.title, "Second swarm");
  assert.equal(second.archived, false);

  // Plan, review findings, and session activity all resolve for archived runs.
  assert.deepEqual(await data.plan("ses_shared", "run_1"), { content: "# Plan for run_1", source: "enrollment" });
  assert.equal((await data.report("ses_shared", "run_1", "report:j1")).summary, "Old findings");
  const feed = await data.activity("ses_shared", "run_1", "builder", "ses_b1");
  assert.equal(feed.entries[0].text, "Built run 1.");

  // Archived runs reject all mutations.
  await assert.rejects(data.act({ root: "ses_shared", id: "run_1", action: "commitPreview", candidate: "1:x" }),
    /Archived runs are read-only/);

  // Transient /history failures preserve previously confirmed archived runs as stale Finished entries and keep detail targets.
  historyError = true;
  const staleFleet = await data.fleet();
  assert.deepEqual(staleFleet.map(r => [r.id, r.state, Boolean(r.archived), Boolean(r.unavailable)]), [
    ["run_2", "BUILDING", false, false],
    ["run_1", "APPROVED", true, true],
  ]);
  assert.equal((await data.detail("ses_shared", "run_1")).title, "First swarm");

  // If the currently viewed run gets archived by a newer launch, a transient /history failure rejects instead of 404.
  historyList = [{ ...activeRun, phase: "APPROVED", archived: true, endedAt: 150 }, archived];
  activeRun = { ...activeRun, runID: "run_3", root: "ses_new", phase: "PLAN_REVIEW" };
  await assert.rejects(data.detail("ses_shared", "run_2"), /history unavailable/);

  // Once /history recovers, detail transitions the run to read-only archived mode instead of 404.
  historyError = false;
  const transitioned = await data.detail("ses_shared", "run_2");
  assert.equal(transitioned.id, "run_2");
  assert.equal(transitioned.archived, true);
  assert.equal(transitioned.controls.webCommits, false);
});

test("htmlReport reads verified report HTML for active and archived runs and distinguishes older plugins and tamper errors", async () => {
  let supportsHtmlReport = true;
  let rpcResponse = null;
  let rpcThrow = null;
  let activeID = "run_active";
  const api = async (_, route, { data } = {}) => {
    if (route === "/api/debug/location") return [{ directory: "/repo" }];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: {
      runID: activeID, root: "ses_root", directory: "/repo", phase: "APPROVED", supportsHistory: true, sessions: [],
    } };
    if (route.endsWith("/history")) return { output: [{
      runID: "run_archived", root: "ses_old", directory: "/repo", phase: "APPROVED", archived: true, sessions: [],
    }] };
    if (route.endsWith("/snapshot")) {
      const id = data.input.runID ?? activeID;
      const isArchived = Boolean(data.input.runID) && id !== activeID;
      return { output: {
        id, root: data.input.sessionID, phase: "APPROVED", archived: isArchived,
        report: `/repo/.swarms/${id}.html`, supportsHtmlReport, rows: [], signals: [],
      } };
    }
    if (route.endsWith("/htmlReport")) {
      if (rpcThrow) throw new Error(rpcThrow);
      return { output: rpcResponse ?? { path: `/repo/.swarms/${data.input.runID}.html`, content: `<h1>${data.input.runID}</h1>` } };
    }
    assert.fail(`Unexpected ${route}`);
  };
  const data = monitorData(api, async () => true);
  await data.fleet();

  assert.deepEqual(await data.htmlReport("ses_root", "run_active"), {
    path: "/repo/.swarms/run_active.html", content: "<h1>run_active</h1>",
  });
  assert.deepEqual(await data.htmlReport("ses_old", "run_archived"), {
    path: "/repo/.swarms/run_archived.html", content: "<h1>run_archived</h1>",
  });
  assert.equal(await data.htmlReport("ses_root", "other"), null);

  // If a new run replaces the active slot before fleet refreshes, htmlReport retries with runID and still succeeds.
  activeID = "run_replacement";
  assert.deepEqual(await data.htmlReport("ses_root", "run_active"), {
    path: "/repo/.swarms/run_active.html", content: "<h1>run_active</h1>",
  });
  activeID = "run_active";

  // Structured verification errors (e.g. modified, EACCES, EISDIR) pass through cleanly; transport errors throw.
  rpcResponse = { error: "EACCES: permission denied", path: "/repo/.swarms/run_active.html" };
  assert.deepEqual(await data.htmlReport("ses_root", "run_active"), rpcResponse);
  rpcResponse = null;
  rpcThrow = "service unavailable";
  await assert.rejects(data.htmlReport("ses_root", "run_active"), /service unavailable/);
  rpcThrow = null;

  supportsHtmlReport = false;
  assert.deepEqual(await data.htmlReport("ses_root", "run_active"), {
    unsupported: true, path: "/repo/.swarms/run_active.html",
  });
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

test("a finished run can recheck before commit without stopping sessions or modifying files", async () => {
  const current = { root: "s", runID: "r", directory: "/repo", phase: "APPROVED", sessions: [{ sessionID: "s" }],
    protocolVersion: 3, stopRevision: 3, stopFailures: [{ sessionID: "s" }], webCommits: true };
  const api = async (method, route, options) => {
    if (route === "/api/debug/location") return [{ directory: "/repo" }];
    if (route === "/api/session/active") return { data: {} };
    if (route.endsWith("/inspect")) return { output: structuredClone(current) };
    if (route.endsWith("/snapshot")) return { output: { id: "r", root: "s", phase: current.phase,
      report: "approved.html", rows: [], signals: [] } };
    if (route.startsWith("/api/session?") || route.endsWith("/inbox")) return { data: [] };
    if (route === "/api/session/s") return { data: { time: {} } };
    assert.equal(route, "/api/rpc/swarm-operator/recheck");
    assert.deepEqual(options.data.input, { runID: "r", expectedStopRevision: 3, inboxesChecked: true });
    current.stopFailures = [];
    current.stopRevision++;
    return { output: current };
  };
  const data = monitorData(api, async () => true);
  assert.equal((await data.fleet())[0].pendingStop, true);
  const expected = (await data.detail("s", "r")).controls;
  assert.equal(expected.canRecheck, true);
  assert.equal(controlState({ ...current, operatorStop: {} }).canRecheck, false);
  const action = { id: "r", root: "s", action: "recheck", expected };
  assert.match((await data.act(action)).message, /Confirmed idle/);
  assert.equal((await data.detail("s", "r")).controls.pendingStop, false);
  await assert.rejects(data.act(action), /changed/);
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
  const server = monitorServer({ fleet: async () => [], detail: async () => null,
    report: async (_root, _id, signal) => signal === "report:1" ? { signalID: signal, findings: [] } : null,
    htmlReport: async (_root, id) => id === "1" ? { path: "/repo/.swarms/r.html", content: "<h1>Report</h1>" } :
      id === "tampered" ? { error: "The approved report was replaced or modified.", path: "/repo/.swarms/r.html" } : null }, emit => {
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
  for (const file of ["/", "/mark.svg", "/monitor.css", "/monitor.js", "/auth.js", "/deck-display.js", "/agent-feed.js", "/agent-outputs.js", "/plan-viewer.js", "/findings-viewer.js", "/report-viewer.js", "/operator.js", "/launcher.js"])
    assert.equal((await get(file)).status, 200);
  assert.deepEqual(await (await get("/auth/status")).json(), { required: false, authenticated: true });
  assert.equal((await get("/auth/login", { method: "POST" })).status, 404);
  assert.equal((await get("/auth/logout", { method: "POST" })).status, 404);
  assert.deepEqual(await (await get("/fleet")).json(), []);
  assert.deepEqual(await (await get("/report?root=r&id=1&signal=report:1")).json(), { signalID: "report:1", findings: [] });
  assert.equal((await get("/report?root=r&id=1&signal=report:missing")).status, 404);
  assert.deepEqual(await (await get("/html-report?root=r&id=1")).json(), { path: "/repo/.swarms/r.html", content: "<h1>Report</h1>" });
  assert.equal((await get("/html-report?root=r&id=tampered")).status, 409);
  assert.equal((await get("/html-report?root=r&id=missing")).status, 404);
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

test("LAN host selection binds only to local private IPv4 interfaces", () => {
  const single = {
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    en0: [
      { family: "IPv6", internal: false, address: "fe80::1" },
      { family: "IPv4", internal: false, address: "192.168.1.42" },
    ],
    utun0: [{ family: "IPv4", internal: false, address: "100.64.0.10" }],
  };
  assert.deepEqual(lanAddresses(single), [{ name: "en0", address: "192.168.1.42" }]);
  assert.equal(selectLanHost(undefined, single), "192.168.1.42");
  assert.equal(selectLanHost("192.168.1.42", single), "192.168.1.42");
  assert.throws(() => selectLanHost("100.64.0.10", single), /not a local private IPv4 interface/);
  assert.throws(() => selectLanHost("127.0.0.1", single), /not a local private IPv4 interface/);

  const multi = {
    en0: [{ family: "IPv4", internal: false, address: "192.168.1.42" }],
    bridge100: [{ family: "IPv4", internal: false, address: "172.16.0.5" }],
  };
  assert.throws(() => selectLanHost(undefined, multi), /Select a local LAN address with --lan-ip/);
  assert.equal(selectLanHost("172.16.0.5", multi), "172.16.0.5");
  assert.throws(() => selectLanHost(undefined, { lo0: single.lo0 }), /No private LAN IPv4 address/);
});

test("LAN credentials support env vars, non-TTY validation, and hidden interactive TTY prompts", async () => {
  const fromEnv = await resolveLanCredentials({
    username: "cli-user",
    env: { OPENCODE_SWARMS_WEB_USER: "env-user", OPENCODE_SWARMS_WEB_PASSWORD: "  secret password  " },
    stdin: { isTTY: false },
    stderr: { isTTY: false },
  });
  assert.deepEqual(fromEnv, { username: "cli-user", password: "  secret password  " });

  await assert.rejects(resolveLanCredentials({
    env: {},
    stdin: { isTTY: false },
    stderr: { isTTY: false },
  }), /LAN mode requires credentials/);

  for (const badPassword of ["", "pass\n", "pass\r", "line1\r\nline2", "has\0nul"]) {
    await assert.rejects(resolveLanCredentials({
      env: { OPENCODE_SWARMS_WEB_USER: "admin", OPENCODE_SWARMS_WEB_PASSWORD: badPassword },
      stdin: { isTTY: false },
      stderr: { isTTY: false },
    }), /LAN password/);
  }

  function mockTty() {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.isRaw = false;
    const rawTransitions = [];
    stdin.setRawMode = value => {
      stdin.isRaw = value;
      rawTransitions.push(value);
    };
    const chunks = [];
    const stderr = { isTTY: true, write: chunk => { chunks.push(String(chunk)); } };
    return { stdin, stderr, chunks, rawTransitions };
  }

  const interactive = mockTty();
  const promptPromise = resolveLanCredentials({
    env: {},
    stdin: interactive.stdin,
    stderr: interactive.stderr,
    defaultUsername: "andrew",
  });
  interactive.stdin.write("\n");
  await new Promise(resolve => setImmediate(resolve));
  interactive.stdin.write("ab\x7f\x1b[Acd!\r");
  const credentials = await promptPromise;
  assert.deepEqual(credentials, { username: "andrew", password: "acd!" });
  assert.equal(interactive.stdin.isRaw, false);
  assert.deepEqual(interactive.rawTransitions.slice(-2), [true, false]);
  assert(!interactive.chunks.join("").includes("acd!"), "password must never echo to stderr");

  // Multibyte UTF-8 characters split across stream chunks must decode without corruption.
  const utf8Tty = mockTty();
  const utf8Promise = resolveLanCredentials({
    username: "admin",
    env: {},
    stdin: utf8Tty.stdin,
    stderr: utf8Tty.stderr,
  });
  const encoded = Buffer.from("café🔑\r", "utf8");
  for (let i = 0; i < encoded.length; i++) utf8Tty.stdin.write(encoded.subarray(i, i + 1));
  assert.deepEqual(await utf8Promise, { username: "admin", password: "café🔑" });
  assert.equal(utf8Tty.stdin.isRaw, false);

  const cancelled = mockTty();
  const cancelPromise = resolveLanCredentials({
    username: "admin",
    env: {},
    stdin: cancelled.stdin,
    stderr: cancelled.stderr,
  });
  cancelled.stdin.write("par\x03");
  await assert.rejects(cancelPromise, /cancelled/);
  assert.equal(cancelled.stdin.isRaw, false);
});

test("login throttling bounds concurrent verification per IP and globally and releases reservations", async () => {
  const gates = [];
  const auth = createAuth(
    { username: "operator", password: "secret" },
    {
      deriveKey: () => {
        const gate = Promise.withResolvers();
        gates.push(gate);
        return gate.promise;
      },
    },
  );
  const reqFor = ip => ({ headers: {}, socket: { remoteAddress: ip } });

  // Same IP: second concurrent login is rejected immediately without entering deriveKey.
  const first = auth.login(reqFor("192.168.1.10"), "operator", "wrong");
  assert.equal(gates.length, 1);
  const sameIpBlocked = await auth.login(reqFor("192.168.1.10"), "operator", "wrong");
  assert.equal(sameIpBlocked.status, 429);
  assert.equal(gates.length, 1);

  // Distinct IPs: up to 4 concurrent verifications globally; 5th is rejected immediately.
  const others = [
    auth.login(reqFor("192.168.1.11"), "operator", "wrong"),
    auth.login(reqFor("192.168.1.12"), "operator", "wrong"),
    auth.login(reqFor("192.168.1.13"), "operator", "wrong"),
  ];
  assert.equal(gates.length, 4);
  const globalBlocked = await auth.login(reqFor("192.168.1.14"), "operator", "wrong");
  assert.equal(globalBlocked.status, 429);
  assert.equal(gates.length, 4);

  // Rejecting one deriveKey still releases its reservation in finally.
  gates[0].reject(new Error("simulated scrypt error"));
  await assert.rejects(first, /simulated scrypt error/);
  for (const gate of gates.slice(1)) gate.resolve(Buffer.alloc(32));
  await Promise.all(others);

  // After reservations release, the first IP can invoke deriveKey again.
  const retry = auth.login(reqFor("192.168.1.10"), "operator", "wrong");
  assert.equal(gates.length, 5);
  gates[4].resolve(Buffer.alloc(32));
  assert.equal((await retry).status, 401);
});

test("authenticated monitorServer requires both cookie and origin-scoped proof, enforces rate limits, and rechecks session before actions", async t => {
  let currentTime = 1_000_000;
  let notify, observers = 0, fleetCalls = 0, actCalls = 0;
  let released = Promise.withResolvers();
  const server = monitorServer(
    {
      fleet: async () => { fleetCalls++; return [{ id: "run_1", directory: "/repo" }]; },
      detail: async () => ({ id: "run_1" }),
      plan: async () => ({ content: "# Plan", source: "enrollment" }),
      report: async () => ({ signalID: "report:1", findings: [] }),
      htmlReport: async () => ({ path: "/repo/.swarms/r.html", content: "<h1>Report</h1>" }),
      activity: async () => ({ entries: [], stats: {} }),
      act: async input => { actCalls++; return { ok: true, action: input.action }; },
    },
    emit => {
      notify = emit;
      observers++;
      emit({ type: "connected" });
      return () => released.resolve();
    },
    { auth: { username: "operator", password: "correct horse" }, now: () => currentTime },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const req = (route, init) => fetch(base + route, init);
  const sessionHeaders = (cookie, proof, extra = {}) => ({
    ...(cookie && { Cookie: cookie }),
    ...(proof && { "X-Swarm-Session": proof }),
    ...extra,
  });
  const postHeaders = (cookie, proof, extra = {}) => sessionHeaders(cookie, proof, {
    Origin: base,
    "X-Swarm-Action": "confirm",
    "Content-Type": "application/json",
    ...extra,
  });

  // Public shell assets and status load without leaking username or telemetry.
  assert.equal((await req("/")).status, 200);
  assert.equal((await req("/auth.js")).status, 200);
  assert.deepEqual(await (await req("/auth/status")).json(), { required: true, authenticated: false });

  // Every protected endpoint rejects unauthenticated requests without touching data or observe.
  const protectedGets = ["/fleet", "/projects", "/checkout?project=p", "/launch?submission=1", "/run?root=r&id=1", "/plan?root=r&id=1",
    "/report?root=r&id=1&signal=report:1", "/html-report?root=r&id=1",
    "/activity?root=r&id=1&role=builder&session=s",
    "/output?root=r&id=1&role=builder&session=s", "/events"];
  for (const route of protectedGets) {
    assert.equal((await req(route)).status, 401, `${route} must require sign-in`);
  }
  assert.equal((await req("/action", { method: "POST", headers: postHeaders(), body: JSON.stringify({ action: "interrupt" }) })).status, 401);
  assert.equal(fleetCalls, 0);
  assert.equal(actCalls, 0);
  assert.equal(observers, 0);

  // CSRF headers are still enforced on auth endpoints.
  assert.equal((await req("/auth/login", { method: "POST", body: "{}" })).status, 403);
  assert.equal((await req("/auth/login", {
    method: "POST",
    headers: { Origin: "https://evil.example", "X-Swarm-Action": "confirm", "Content-Type": "application/json" },
    body: JSON.stringify({ username: "operator", password: "correct horse" }),
  })).status, 403);
  assert.equal((await req("/auth/status", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);

  // Five failed logins trigger rate-limit lockout even for valid credentials.
  for (let attempt = 0; attempt < 5; attempt++) {
    const failed = await req("/auth/login", {
      method: "POST",
      headers: postHeaders(),
      body: JSON.stringify({ username: "operator", password: "wrong" }),
    });
    assert.equal(failed.status, 401);
  }
  const locked = await req("/auth/login", {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ username: "operator", password: "correct horse" }),
  });
  assert.equal(locked.status, 429);
  assert(Number(locked.headers.get("retry-after")) >= 1);

  // After lockout expires, valid login issues an HttpOnly cookie AND an origin-scoped proof.
  currentTime += 31_000;
  const login = await req("/auth/login", {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ username: "operator", password: "correct horse" }),
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.equal(loginBody.authenticated, true);
  assert.equal(loginBody.username, "operator");
  assert.match(loginBody.proof, /^[0-9a-f]{64}$/);
  const setCookie = login.headers.get("set-cookie");
  assert.match(setCookie, /^swarm_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  const cookie = setCookie.split(";")[0];
  const proof = loginBody.proof;

  // Parameterize missing cookie, missing proof, and mismatched proof across all protected endpoints.
  const wrongProof = "0".repeat(64);
  for (const [label, headers, actionHeaders] of [
    ["cookie without proof", { Cookie: cookie }, postHeaders(cookie)],
    ["proof without cookie", { "X-Swarm-Session": proof }, postHeaders(undefined, proof)],
    ["cookie with wrong proof", sessionHeaders(cookie, wrongProof), postHeaders(cookie, wrongProof)],
  ]) {
    assert.deepEqual(await (await req("/auth/status", { headers })).json(),
      { required: true, authenticated: false }, `/auth/status must reject ${label}`);
    for (const route of protectedGets) {
      assert.equal((await req(route, { headers })).status, 401, `${route} must reject ${label}`);
    }
    assert.equal((await req("/action", {
      method: "POST", headers: actionHeaders, body: JSON.stringify({ action: "resume" }),
    })).status, 401, `/action must reject ${label}`);
  }
  for (const logoutHeaders of [
    { Origin: base, "X-Swarm-Action": "confirm", Cookie: cookie },
    sessionHeaders(cookie, wrongProof, { Origin: base, "X-Swarm-Action": "confirm" }),
  ]) {
    assert.equal((await req("/auth/logout", { method: "POST", headers: logoutHeaders })).status, 401);
  }

  // Valid cookie + matching proof unlocks telemetry, actions, and SSE.
  assert.deepEqual(await (await req("/auth/status", { headers: sessionHeaders(cookie, proof) })).json(),
    { required: true, authenticated: true, username: "operator" });
  assert.equal((await (await req("/fleet", { headers: sessionHeaders(cookie, proof) })).json())[0].id, "run_1");
  const acted = await req("/action", {
    method: "POST",
    headers: postHeaders(cookie, proof),
    body: JSON.stringify({ action: "resume" }),
  });
  assert.equal(acted.status, 200);
  assert.deepEqual(await acted.json(), { ok: true, action: "resume" });
  assert.equal(actCalls, 1);

  // Deterministically synchronize on initial auth passing and first body chunk arriving
  // before mutating session state mid-body.
  async function postMidBodyAction(headers, beforeFinish) {
    const initialAuthPassed = Promise.withResolvers();
    const firstChunkReceived = Promise.withResolvers();
    const onPrepend = incoming => {
      if (incoming.url !== "/action") return;
      server.off("request", onPrepend);
      const push = incoming.push.bind(incoming);
      incoming.push = (chunk, encoding) => {
        const ok = push(chunk, encoding);
        if (chunk?.length) firstChunkReceived.resolve();
        return ok;
      };
    };
    const onAfter = (incoming, response) => {
      if (incoming.url !== "/action") return;
      server.off("request", onAfter);
      if (response.writableEnded) initialAuthPassed.reject(new Error("Action rejected before reading body."));
      else initialAuthPassed.resolve();
    };
    server.prependListener("request", onPrepend);
    server.on("request", onAfter);
    const responseStatus = Promise.withResolvers();
    const post = httpRequest({ host: "127.0.0.1", port, path: "/action", method: "POST", headers }, res => {
      res.resume();
      res.once("end", () => responseStatus.resolve(res.statusCode));
    });
    post.on("error", responseStatus.reject);
    post.write('{"action":');
    await Promise.all([initialAuthPassed.promise, firstChunkReceived.promise]);
    await beforeFinish();
    post.end('"interrupt"}');
    return responseStatus.promise;
  }

  // Open SSE stream is torn down when the owning session logs out, AND an in-flight
  // POST /action whose body finishes after revocation must not execute data.act().
  const stream = await req("/events", { headers: sessionHeaders(cookie, proof) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /connected/);
  assert.equal(observers, 1);

  const revokedStatus = await postMidBodyAction(postHeaders(cookie, proof), async () => {
    const logout = await req("/auth/logout", {
      method: "POST",
      headers: sessionHeaders(cookie, proof, { Origin: base, "X-Swarm-Action": "confirm" }),
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  });
  assert.equal(revokedStatus, 401);
  assert.equal(actCalls, 1, "revoked session must not execute an action whose body arrived after logout");
  await released.promise;
  assert.equal((await reader.read()).done, true);
  assert.equal((await req("/fleet", { headers: sessionHeaders(cookie, proof) })).status, 401);

  // Session expiry rejects subsequent calls, blocks mid-body actions, and ends active SSE streams.
  released = Promise.withResolvers();
  const relogin = await req("/auth/login", {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ username: "operator", password: "correct horse" }),
  });
  const secondCookie = relogin.headers.get("set-cookie").split(";")[0];
  const { proof: secondProof } = await relogin.json();
  const stream2 = await req("/events", { headers: sessionHeaders(secondCookie, secondProof) });
  const reader2 = stream2.body.getReader();
  await reader2.read();

  const expiredStatus = await postMidBodyAction(postHeaders(secondCookie, secondProof), async () => {
    currentTime += 13 * 60 * 60 * 1000;
  });
  assert.equal(expiredStatus, 401);
  assert.equal(actCalls, 1, "expired session must not execute an action whose body arrived after expiry");

  notify({ type: "refresh", root: "r" });
  await released.promise;
  assert.equal((await reader2.read()).done, true);
  assert.equal((await req("/fleet", { headers: sessionHeaders(secondCookie, secondProof) })).status, 401);

  // Logging out an already-expired session clears the stale cookie cleanly.
  const expiredLogout = await req("/auth/logout", {
    method: "POST",
    headers: sessionHeaders(secondCookie, secondProof, { Origin: base, "X-Swarm-Action": "confirm" }),
  });
  assert.equal(expiredLogout.status, 200);
  assert.match(expiredLogout.headers.get("set-cookie"), /Max-Age=0/);
});

test("launchMonitor --lan binds exclusively to the selected private LAN IPv4 address", async t => {
  const [lan] = lanAddresses();
  if (!lan) return t.skip("No local private IPv4 address available.");
  const lines = [];
  const api = async (_, route) => {
    if (route === "/api/debug/location") return [];
    if (route === "/api/session/active") return { data: {} };
    assert.fail(`Unexpected ${route}`);
  };
  const server = await launchMonitor(api, async () => false, line => lines.push(line), {
    lan: true,
    lanIP: lan.address,
    username: "lan-admin",
    env: { OPENCODE_SWARMS_WEB_PASSWORD: "lan-secret-value" },
    stdin: { isTTY: false },
    stderr: { isTTY: false },
    port: 0,
    openBrowser: false,
    observe: () => () => {},
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const base = `http://${lan.address}:${port}`;
  assert(lines[0].includes(base));
  assert(!lines.join("\n").includes("lan-secret-value"), "password must never appear in startup output");

  assert.deepEqual(await (await fetch(`${base}/auth/status`)).json(), { required: true, authenticated: false });
  assert.equal((await fetch(`${base}/fleet`)).status, 401);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/auth/status`), "LAN mode must not bind loopback");

  // Spoofed Host header (e.g. DNS rebinding or loopback host on LAN socket) must be rejected.
  const spoofedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: lan.address, port, path: "/auth/status", headers: { Host: `127.0.0.1:${port}` } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(spoofedStatus, 403);

  const login = await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { Origin: base, "X-Swarm-Action": "confirm", "Content-Type": "application/json" },
    body: JSON.stringify({ username: "lan-admin", password: "lan-secret-value" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const { proof } = await login.json();
  assert.equal((await fetch(`${base}/fleet`, { headers: { Cookie: cookie } })).status, 401);
  assert.deepEqual(await (await fetch(`${base}/fleet`, { headers: { Cookie: cookie, "X-Swarm-Session": proof } })).json(), []);
});
