import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { candidate, report, sha256, triage } from "../lib/protocol.js";
import { isPlanForm, pendingRequests, readDeckPageSet, watchDeckStream } from "../lib/deck-client.js";
import { deckSnapshot, registerDeck, reviewReportData } from "../lib/deck.js";
import { duration, progressBar, scanPosition, signalWindow, signature, stateLabel, waveFrame } from "../lib/deck-display.js";

function fixture() {
  const reviewers = Object.fromEntries(["audit", "test", "spec", "optional"].map(role =>
    [role, { required: role !== "optional", after: role === "spec" ? ["audit", "test", "optional"] : [] }]));
  return {
    id: "run", root: "root", directory: "/repo", phase: "REVIEWING", startedAt: 100,
    plan: { path: "/repo/plans/check.md", content: "secret" }, round: 2, maxRounds: 5,
    workflow: { reviewers }, selectedReviewers: [], reports: { audit: { candidate: "c2", verdict: "approve" },
      test: { candidate: "c1", verdict: "approve" } }, sessions: { audit: "a", spec: "s", test: "t" },
    candidate: { id: "c2" }, jobs: [
      { id: "1", sessionID: "a", role: "audit", round: 2, sent: true, startedAt: 200, endedAt: 400,
        finished: true, submission: { at: 390, verdict: "approve", findings: 0 } },
      { id: "2", sessionID: "t", role: "test", round: 2, sessionCreated: true, text: "secret" },
    ], findings: [], history: [],
  };
}

test("candidate counts, actual spawns, dependencies and stable signal targets", () => {
  const run = fixture();
  assert.equal(deckSnapshot(run, "s"), null);
  assert.equal(deckSnapshot(run, "unrelated"), null);
  const view = deckSnapshot(run, "t");
  assert.deepEqual(view.rows[0].waits, ["test", "spec"]);
  assert.equal(view.total, 3);
  assert.equal(view.submitted, 1);
  assert.equal(view.plan, "plans/check.md");
  assert.deepEqual(view.rows.at(-1).waits, ["test"]);
  assert.equal(view.rows.at(-1).sessionID, null);
  assert.equal(view.signals.at(-1).sessionID, "a");
  assert.ok(!JSON.stringify(view).includes("secret"));
  run.phase = "BUILDING";
  assert.deepEqual(deckSnapshot(run, run.root).rows[0].waits, ["builder"]);
  run.phase = "REVIEWING";
  run.selectedReviewers.push("optional");
  assert.equal(deckSnapshot(run, "root").total, 4);
  run.round++;
  run.candidate.id = "c3";
  assert.equal(deckSnapshot(run, "root").submitted, 0);
});

test("legacy runs display unknown timestamps and distinguish approval from report readiness", () => {
  const run = fixture();
  delete run.startedAt;
  run.phase = "APPROVED";
  run.htmlReport = { candidate: "c1", path: "/repo/old.html" };
  let view = deckSnapshot(run, "root");
  assert.equal(view.startedAt, null);
  assert.equal(view.report, null);
  assert.notEqual(view.rows[0].status, "Report ready");
  run.htmlReport.candidate = "c2";
  run.history.push({ phase: "APPROVED", at: 800 });
  view = deckSnapshot(run, "root");
  assert.equal(view.endedAt, 800);
  assert.equal(view.report, "/repo/old.html");
});

test("reopening a report requires its original identity, content and a current session", async t => {
  const run = fixture();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swarm-report-check-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  run.directory = await fs.realpath(dir);
  const folder = path.join(run.directory, ".swarms");
  const filename = path.join(folder, "report.html");
  await fs.mkdir(folder);
  await fs.writeFile(filename, "good", { mode: 0o600 });
  const stat = await fs.stat(filename);
  const artifact = { file: ".swarms/report.html", kind: "report", sha256: sha256("good"),
    identity: { dev: stat.dev, ino: stat.ino, birthtime: stat.birthtimeMs } };
  const opened = [];
  let handlers;
  let rootDir = run.directory;
  const gate = { runtime: { wait: (_, read) => read() }, ctx: { storage: { get: () => run, scan: () => ({ entries: [] }) },
    session: { get: ({ sessionID }) => ({ location: { directory: sessionID === "root" ? rootDir : "/moved" },
      parentID: sessionID === "root" ? undefined : "root" }) } }, artifacts: () => [artifact],
    openReport: file => opened.push(file) };
  await registerDeck({ rpc: { register: (_, methods) => { handlers = methods; } } }, gate, {});
  const open = (overrides = {}) => handlers.openReport({ sessionID: "root", runID: "run",
    candidate: "c2", ...overrides }, {});
  await assert.rejects(open());
  run.phase = "APPROVED";
  run.htmlReport = { candidate: "c2", path: filename, bytes: 4, sha256: artifact.sha256 };
  run.history.push({ phase: "APPROVED", candidate: "c2", at: 900 });
  await assert.rejects(open({ runID: "stale" }));
  await assert.rejects(open({ sessionID: "s" }));
  await open({ path: "/elsewhere" });
  assert.deepEqual(opened, [run.htmlReport.path]);
  const view = await handlers.snapshot({ sessionID: "root" }, {});
  assert.equal(view.supportsHtmlReport, true);
  assert.deepEqual(view.signals.find(s => s.label === "HTML report ready")?.htmlReport, {
    round: 2, candidate: "c2", findings: 0, resolved: 0,
  });
  assert.equal(view.rows.find(r => r.role === "audit").sessionID, null);
  assert.equal(await handlers.snapshot({ sessionID: "a" }, {}), null);
  const initialPlan = (sessionID, runID = "run") => handlers.initialPlan({ sessionID, runID }, {});
  assert.deepEqual(await initialPlan("root"), { content: run.plan.content });
  assert.equal(await initialPlan("root", "old"), null);
  assert.equal(await initialPlan("a"), null);
  const htmlReport = (sessionID, runID = "run") => handlers.htmlReport({ sessionID, runID }, {});
  assert.deepEqual(await htmlReport("root"), { path: filename, content: "good" });
  assert.equal(await htmlReport("root", "old"), null);
  assert.equal(await htmlReport("a"), null);
  rootDir = "/elsewhere";
  assert.equal(await initialPlan("root"), null);
  assert.equal(await htmlReport("root"), null);
  await assert.rejects(open());
  rootDir = run.directory;
  await fs.writeFile(filename, "evil");
  await assert.rejects(open(), /modified/);
  const tampered = await htmlReport("root");
  assert.equal(tampered.path, filename);
  assert.match(tampered.error, /modified/);
  // Replacing the report with a directory fails on metadata check before reading contents and returns structured error.
  await fs.rm(filename);
  await fs.mkdir(filename);
  const asDir = await htmlReport("root");
  assert.equal(asDir.path, filename);
  assert.match(asDir.error, /replaced or modified/);
  await fs.rmdir(filename);
  await fs.writeFile(filename, "good", { mode: 0o600 });
  await fs.rename(folder, folder + "-moved");
  await fs.symlink(folder + "-moved", folder);
  await assert.rejects(open(), /directory/);
  const linked = await htmlReport("root");
  assert.equal(linked.path, filename);
  assert.match(linked.error, /directory/);
  assert.equal(opened.length, 1);
});

test("blocked deck matches stop confirmation and exhausted-round rules", () => {
  const run = fixture();
  Object.assign(run, { phase: "BLOCKED", round: 2, maxRounds: 2, stopsPending: true });
  run.plan.sha256 = "hash";
  const job = run.jobs[1];
  Object.assign(job, { cancelled: true, sent: true });
  const view = () => deckSnapshot(run, run.root);
  const row = () => view().rows.find(r => r.role === "test");
  assert.match(view().recovery, /\/swarm-resume to renew the full allowance/);
  assert.equal(row().status, "Stop requested");
  run.stopsPending = false;
  run.stopFailures = [{ sessionID: "t", reason: "still busy" }];
  assert.match(row().status, /unconfirmed: still busy/);
  assert.equal(row().active, true);
  run.stopFailures = [];
  assert.equal(row().status, "Stopped");
  run.operatorStop = {};
  assert.match(view().recovery, /confirm the stop/);
});

test("host adapter routes simultaneous requests and clears an answered native clarification", () => {
  const run = deckSnapshot(fixture(), "root");
  Object.assign(run, { questions: 1, planRequest: "plan1", planQuestions: ["Which file?"] });
  const permissions = [{ id: "perm1", action: "read" }];
  const forms = [{ sessionID: "root", id: "form1", title: "Select target", fields: [{ title: "Which file?" }] }];
  const sessions = { status: () => "idle", permission: { list: id => id === "a" ? permissions : [] },
    form: { list: id => id === "root" ? forms : [] } };
  assert.deepEqual(pendingRequests(run, sessions).map(item => item.session), ["root", "a"]);
  assert.ok(isPlanForm(run, forms[0]));
  forms.pop();
  assert.deepEqual(pendingRequests(run, sessions, {}, "plan1").map(r => r.id), ["perm1"]);
  permissions.pop();
  assert.deepEqual(pendingRequests(run, sessions, {}, "plan1"), []);
  run.planRequest = "plan2";
  assert.equal(pendingRequests(run, sessions, {}, "plan1")[0].session, "root");
  forms.push({ sessionID: "root", id: "side", title: "Continue side question?" });
  assert.ok(!isPlanForm(run, forms[0]));
  assert.deepEqual(pendingRequests(run, sessions, {}, "plan1").map(r => r.id), ["side", "plan"]);
});

test("graph transport reassembles fan-in fragments but rejects mixed revisions", async () => {
  const page = (next, revision, wait) => ({ next, revision, id: "run", rows: [{ role: "spec", waits: [wait] }] });
  const pages = [page(1, 1, "audit"), page(null, 1, "test")];
  const read = n => Promise.resolve(pages[n]);
  assert.deepEqual((await readDeckPageSet(read)).rows[0].waits, ["audit", "test"]);
  pages[1].revision++;
  await assert.rejects(readDeckPageSet(read), /changed/);
  let firstReads = 0;
  const repaired = await readDeckPageSet(n => {
    if (n === 0 && ++firstReads === 2) pages[0].revision++;
    return pages[n];
  });
  assert.equal(firstReads, 2);
  assert.deepEqual(repaired.rows[0].waits, ["audit", "test"]);
});

test("large graph pages reuse the first projection; the strip omits unspawned reviewers", async () => {
  const run = fixture();
  for (let i = 0; i < 100; i++) run.workflow.reviewers[`role-${i}`] = { required: true };
  run.workflow.reviewers.spec.after = Object.keys(run.workflow.reviewers).filter(role => role !== "spec");
  let reads = 0, handlers;
  const gate = { runtime: { wait: (_, read) => read() }, ctx: {
    storage: { get: () => { reads++; return run; }, scan: () => ({ entries: [] }) },
    session: { get: () => ({ location: { directory: run.directory }, parentID: run.root }) },
  } };
  await registerDeck({ rpc: { register: (_, methods) => { handlers = methods; } } }, gate, {});
  const full = await readDeckPageSet((offset, revision) => handlers.snapshot({
    sessionID: run.root, offset, revision,
  }, {}));
  assert.equal(full.rows.length, 105);
  assert.equal(full.rows.find(r => r.role === "spec").waits.length, 101);
  assert.equal(reads, 1);
  const strip = await handlers.snapshot({ sessionID: run.root, compact: true }, {});
  assert.deepEqual(strip.rows.map(r => r.role), ["orchestrator", "audit", "test"]);
  assert.equal(strip.total, 103);
  assert.equal(strip.next, null);
});

test("host stream disconnects, establishes a fresh baseline and releases its subscription", async () => {
  const ready = Promise.withResolvers();
  let attempts = 0, closes = 0, baseline = 0, lastSignal;
  const events = { async *subscribe({ signal }) {
    attempts++;
    yield { type: "server.connected" };
    if (attempts === 1) throw new Error("transport lost");
    lastSignal = signal;
    ready.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  } };
  const close = watchDeckStream(events, () => baseline++, () => closes++, () => {});
  try {
    await ready.promise;
    assert.equal(closes, 1);
    assert.equal(baseline, 2);
  } finally { close(); }
  assert.ok(lastSignal.aborted);
});

test("alert precedence, wave geometry, stable signatures and wall-clock formatting", () => {
  assert.equal(stateLabel({ phase: "BLOCKED" }, [{}]), "BLOCKED");
  assert.equal(stateLabel({ phase: "REVIEWING" }, [{}]), "INPUT NEEDED");
  assert.equal(waveFrame(12, 2, 4).filter(c => c === "fill").length, 6);
  assert.equal(waveFrame(12, 2, 4, 0.5)[6], "peak");
  assert.equal(scanPosition(0), scanPosition(6000));
  assert.equal(scanPosition(3000), 1);
  assert.equal(duration(null, 2400), "—");
  assert.equal(duration(500, 3659500), "1:00:59");
  const glyphs = Array.from({ length: 128 }, (_, i) => signature(`role-${i}`));
  assert.equal(new Set(glyphs).size, 16);
  assert.equal(signature("role-7"), glyphs[7]);
});

test("role-specific status distinguishes the worker from the coordinator", () => {
  const run = fixture();
  run.phase = "BUILDING";
  run.sessions.builder = "b";
  run.jobs.push({ id: "3", sessionID: "b", role: "builder", sent: true });
  const rows = () => Object.fromEntries(deckSnapshot(run, run.root).rows.map(row => [row.role, row.status]));
  assert.equal(rows().orchestrator, "Waiting for builder");
  assert.equal(rows().builder, "Building");
  run.phase = "REVIEWING";
  run.jobs[1].sent = true;
  assert.equal(rows().orchestrator, "Waiting for reviewers");
  assert.equal(rows().test, "Reviewing");
  assert.equal(rows().audit, "Approved");
});

test("bar keeps its width and report fill; alerts scan in sync and cancellation stops motion", () => {
  for (const width of [10, 64]) {
    const meter = (phase, requests = [], now = 3000, motion = true) => {
      const run = { phase, submitted: 1, total: 2, candidate: "c1" };
      return progressBar(run, stateLabel(run, requests), width, now, motion, false);
    };
    for (const phase of ["PLAN_REVIEW", "CLARIFYING", "BUILDING", "SELECTING", "TRIAGING", "REPORTING"]) {
      const bar = meter(phase);
      assert.equal(bar.cells.length, width);
      assert.ok(bar.cells.includes("peak"));
      assert.ok(!bar.cells.includes("fill"));
    }
    for (const phase of ["REVIEWING", "REVIEW_HANDOFF", "BLOCKED"]) {
      const bar = meter(phase, [{}]);
      assert.equal(bar.cells.at(-1), "peak");
      assert.equal(bar.accent, phase === "BLOCKED" ? "#ef5757" : "#e8b640");
      const still = meter(phase, [{}], 3000, false);
      assert.equal(still.cells.filter(c => c === "fill").length, width / 2);
      assert.deepEqual(still, meter(phase, [{}], 5000, false));
    }
    assert.deepEqual(meter("CANCELLED"), meter("CANCELLED", [], 1000));
    assert.equal(meter("CANCELLED").accent, "#808080");
  }
});

test("approval shimmers over a full green bar and stays solid with motion disabled", () => {
  for (const width of [10, 64]) {
    for (const light of [false, true]) {
      const frame = (now, motion = true) => progressBar({ phase: "APPROVED" }, "APPROVED", width, now, motion, light);
      const mid = frame(2100);
      assert.equal(frame(0).cells.indexOf("peak"), 0);
      assert.equal(mid.cells.indexOf("peak"), width / 2);
      assert.equal(mid.cells[width / 2 - 1], "tail");
      assert.ok(!mid.cells.includes("track"));
      assert.equal(new Set([mid.accent, mid.peak, mid.tail]).size, 3);
      assert.deepEqual(frame(4200), frame(0));
      assert.deepEqual(frame(0, false), frame(2100, false));
      assert.ok(frame(0, false).cells.every(cell => cell === "fill"));
    }
  }
});

test("the log follows the tail or keeps the selected row and viewport as signals arrive", () => {
  const list = Array.from({ length: 16 }, (_, i) => ({ id: String(i), at: 100, label: "Same" }));
  const before = list.slice(0, 14);
  assert.deepEqual(signalWindow([], null).visible, []);
  assert.deepEqual(signalWindow(before, null).visible, before.slice(2));
  assert.deepEqual(signalWindow(list, null).visible, list.slice(4));
  const anchor = before[12].id;
  assert.deepEqual(signalWindow(before, anchor, 10), signalWindow(list, anchor, 10));
  assert.equal(signalWindow(list, list[0].id).start, 0);
});

test("full run history is paged once, then refreshed by suffix, including stored native attention", async () => {
  const run = fixture();
  run.history = Array.from({ length: 70 }, (_, i) => ({ phase: "TRIAGED", at: 500 + i }));
  const records = new Map();
  let handlers;
  const storage = {
    get: () => run, set: (key, value) => records.set(key, value),
    scan: ({ prefix }) => ({ entries: [...records].filter(([key]) => key.startsWith(prefix)).map(([, value]) => ({ value })) }),
  };
  const ctx = { storage, rpc: { register: (_, methods) => {
    handlers = methods;
    return { events: { emit: () => {} } };
  } } };
  const gate = { key: "active", runtime: { wait: (_, read) => read() }, ctx: { storage,
    session: { get: () => ({ parentID: run.root, location: { directory: run.directory } }) } } };
  await registerDeck(ctx, gate, {});
  const pageSizes = [];
  const refresh = previous => readDeckPageSet(async (offset, revision, cursor) => {
    const page = await handlers.snapshot({ sessionID: run.root, offset, revision, ...cursor }, {});
    pageSizes.push(page.signals.length);
    return page;
  }, previous);
  const first = await refresh();
  assert.equal(first.signals.length, 73);
  assert.deepEqual(pageSizes.splice(0), [32, 32, 9]);
  // One panel is still paging the initial log when another refreshes its tail.
  const opening = await handlers.snapshot({ sessionID: run.root }, {});
  await refresh(first);
  assert.deepEqual(pageSizes.splice(0), [0]);
  const middle = await handlers.snapshot({ sessionID: run.root, offset: opening.next, revision: opening.revision }, {});
  assert.equal(middle.signals.length, 32);
  const event = { type: "permission.asked", id: "attention", created: 800,
    data: { sessionID: "a" }, location: { directory: run.directory } };
  await gate.recordDeckAttention(event);
  await gate.recordDeckAttention(event);
  await gate.recordDeckAttention({ ...event, id: "unrelated", data: { sessionID: "other" } });
  const next = await refresh(first);
  assert.deepEqual(pageSizes.splice(0), [1]);
  assert.equal(next.signals.at(-1).label, "Requested permission");
  assert.equal(next.signals.length, 74);
  assert.equal((await refresh(next)).signals, next.signals);
  assert.deepEqual(pageSizes.splice(0), [0]);
  await gate.recordDeckAttention({ ...event, type: "form.created", data: { form: { sessionID: run.root } },
    id: "late", created: 300 });
  const repaired = await refresh(next);
  assert.equal(repaired.signals.length, 75);
  assert.equal(repaired.signals[2].label, "Asked a question");
  assert.deepEqual(pageSizes, [32, 32, 11]);
  assert.deepEqual((await handlers.snapshot({ sessionID: run.root, compact: true }, {})).signals, []);
  const fleet = await handlers.snapshot({ sessionID: run.root, compact: true, latestSignal: true }, {});
  assert.deepEqual(fleet.signals, [repaired.signals.at(-1)]);
});

test("review signals include compact severity summaries and reviewReport preserves multi-round findings with live status", async () => {
  const r1AdvReport = {
    candidate: "1:aaa", verdict: "changes_requested", summary: "Two issues and one blocker.",
    evidence: "Ran edge-case probes.", decisions: [],
    findings: [
      { id: "missing-test", severity: "minor", kind: "coverage", location: "src/app.js:12",
        description: "Missing regression test.", expected: "Test covers empty input.", actual: "No test.",
        reproduction: "Inspect test suite.", recommendation: "Add a unit test." },
      { id: "stale-session", severity: "major", kind: "defect", location: "src/app.js:48",
        description: "Session check skipped on retry.", expected: "Verify session.", actual: "Reuses stale ID.",
        reproduction: "Retry after session move.", recommendation: "Validate session against current run." },
      { id: "auth-bypass", severity: "blocker", kind: "defect", location: "src/auth.js:9",
        description: "Missing proof check.", expected: "Require proof header.", actual: "Accepts cookie only.",
        reproduction: "Send cookie without header.", recommendation: "Enforce proof check." },
    ],
  };
  const r1TestReport = {
    candidate: "1:aaa", verdict: "blocked", summary: "Local test database unavailable.",
    evidence: "Connection refused on port 5432.", findings: [], decisions: [],
  };
  const r1SpecReport = {
    candidate: "1:aaa", verdict: "approve", summary: "Spec met.", evidence: "Checked.", findings: [], decisions: [],
  };
  const r2AdvReport = {
    candidate: "2:bbb", verdict: "changes_requested", summary: "Session check still broken.",
    evidence: "Retested retry path.", findings: [],
    decisions: [
      { findingID: "audit:missing-test", outcome: "resolved", reason: "Unit test passes." },
      { findingID: "audit:stale-session", outcome: "rejected", reason: "Empty session still passes validation." },
    ],
  };
  const r3AdvReport = {
    candidate: "3:ccc", verdict: "approve", summary: "All issues verified.",
    evidence: "Retested empty-session and auth paths.", findings: [],
    decisions: [
      { findingID: "audit:stale-session", outcome: "resolved", reason: "Trimmed check works." },
      { findingID: "audit:auth-bypass", outcome: "resolved", reason: "Proof header enforced." },
    ],
  };
  const staleTriageR1 = { action: "fix", reason: "Validate session.", round: 1 };
  const staleProposalR1 = { action: "fixed", reason: "Added basic check." };
  const staleTriageR2 = { action: "fix", reason: "Reject empty and whitespace session IDs.", round: 2 };
  const staleProposalR2 = { action: "fixed", reason: "Trimmed and validated session ID." };
  const run = {
    id: "run", root: "root", directory: "/repo", phase: "REVIEWING", startedAt: 100,
    plan: { path: "/repo/plans/check.md", content: "secret-plan" }, round: 3, maxRounds: 5,
    workflow: { reviewers: { audit: { required: true }, test: { required: true }, spec: { required: true } } },
    selectedReviewers: [],
    sessions: { audit: "a", test: "t", spec: "s" },
    candidate: { id: "3:ccc" },
    reports: { audit: r3AdvReport },
    history: [
      { at: 450, candidate: { id: "1:aaa" }, reports: { audit: r1AdvReport, test: r1TestReport, spec: r1SpecReport } },
      { at: 650, candidate: { id: "2:bbb" }, reports: { audit: r2AdvReport } },
    ],
    findings: [
      { ...r1AdvReport.findings[0], id: "audit:missing-test", reviewer: "audit", round: 1, status: "resolved",
        triage: { action: "fix", reason: "Add test.", round: 1 },
        proposal: { action: "fixed", reason: "Added unit test." },
        decisions: [{ round: 2, findingID: "audit:missing-test", outcome: "resolved", reason: "Unit test passes.",
          triage: { action: "fix", reason: "Add test.", round: 1 },
          proposal: { action: "fixed", reason: "Added unit test." } }] },
      { ...r1AdvReport.findings[1], id: "audit:stale-session", reviewer: "audit", round: 1, status: "resolved",
        triage: staleTriageR2,
        proposal: staleProposalR2,
        decisions: [
          { round: 2, findingID: "audit:stale-session", outcome: "rejected", reason: "Empty session still passes validation.",
            triage: staleTriageR1, proposal: staleProposalR1 },
          { round: 3, findingID: "audit:stale-session", outcome: "resolved", reason: "Trimmed check works.",
            triage: staleTriageR2, proposal: staleProposalR2 },
        ] },
      { ...r1AdvReport.findings[2], id: "audit:auth-bypass", reviewer: "audit", round: 1, status: "resolved",
        triage: { action: "fix", reason: "Enforce proof header.", round: 2 },
        proposal: { action: "fixed", reason: "Added proof check." },
        decisions: [{ round: 3, findingID: "audit:auth-bypass", outcome: "resolved", reason: "Proof header enforced.",
          triage: { action: "fix", reason: "Enforce proof header.", round: 2 },
          proposal: { action: "fixed", reason: "Added proof check." } }] },
    ],
    jobs: [
      { id: "r1_adv", sessionID: "a", role: "audit", round: 1, candidate: "1:aaa", sent: true, startedAt: 200,
        finished: true, text: "secret-prompt", submission: { at: 300, verdict: "changes_requested", findings: 3, candidate: "1:aaa" } },
      { id: "r1_test", sessionID: "t", role: "test", round: 1, candidate: "1:aaa", sent: true, startedAt: 210,
        finished: true, submission: { at: 320, verdict: "blocked", findings: 0, candidate: "1:aaa" } },
      { id: "r1_spec", sessionID: "s", role: "spec", round: 1, candidate: "1:aaa", sent: true, startedAt: 220,
        finished: true, submission: { at: 340, verdict: "approve", findings: 0, candidate: "1:aaa" } },
      { id: "r2_adv", sessionID: "a", role: "audit", round: 2, candidate: "2:bbb", sent: true, startedAt: 500,
        finished: true, submission: { at: 600, verdict: "changes_requested", findings: 0, candidate: "2:bbb" } },
      { id: "r3_adv", sessionID: "a", role: "audit", round: 3, candidate: "3:ccc", sent: true, startedAt: 700,
        finished: true, submission: { at: 800, verdict: "approve", findings: 0, candidate: "3:ccc" } },
    ],
  };

  const view = deckSnapshot(run, "root");
  assert.equal(view.supportsReviewReports, true);
  assert.ok(!JSON.stringify(view).includes("secret-plan"));
  assert.ok(!JSON.stringify(view).includes("secret-prompt"));
  assert.ok(!JSON.stringify(view).includes("Session check skipped"));

  const sig = id => view.signals.find(s => s.id === id);
  assert.deepEqual(sig("report:r1_adv").report, {
    verdict: "changes_requested", round: 1, candidate: "1:aaa", findings: 3, unresolved: 0,
    severities: { blocker: 1, major: 1, minor: 1 },
  });
  assert.deepEqual(sig("report:r1_test").report, {
    verdict: "blocked", round: 1, candidate: "1:aaa", findings: 0, unresolved: 0, severities: {},
  });
  assert.equal(sig("report:r1_spec").report, undefined);
  assert.equal(sig("report:r2_adv").label, "Changes requested · 2 unresolved");
  assert.deepEqual(sig("report:r2_adv").report, {
    verdict: "changes_requested", round: 2, candidate: "2:bbb", findings: 0, unresolved: 2,
    severities: { blocker: 1, major: 1 },
  });

  let handlers, rootDir = run.directory;
  const gate = { runtime: { wait: (_, read) => read() }, ctx: {
    storage: { get: () => run, scan: () => ({ entries: [] }) },
    session: { get: ({ sessionID }) => ({ location: { directory: sessionID === "root" ? rootDir : run.directory },
      parentID: sessionID === "root" ? undefined : "root" }) },
  } };
  await registerDeck({ rpc: { register: (_, methods) => { handlers = methods; return { events: { emit: () => {} } }; } } }, gate, {});

  const round1 = await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:r1_adv" }, {});
  assert.equal(round1.source, "ledger");
  assert.equal(round1.round, 1);
  assert.equal(round1.candidate, "1:aaa");
  assert.equal(round1.summary, "Two issues and one blocker.");
  assert.deepEqual(round1.findings.map(f => [f.shortID, f.severity, f.status, f.resolvedInRound]), [
    ["auth-bypass", "blocker", "resolved", 3],
    ["stale-session", "major", "resolved", 3],
    ["missing-test", "minor", "resolved", 2],
  ]);
  // Historical Round 1 view retains Round 1 triage/proposal and does not leak Round 2 responses.
  assert.equal(round1.findings[0].triage, null);
  assert.equal(round1.findings[0].proposal, null);
  assert.equal(round1.findings[1].triage.reason, staleTriageR1.reason);
  assert.equal(round1.findings[1].proposal.reason, staleProposalR1.reason);
  assert.equal(round1.findings[2].triage.action, "fix");
  assert.equal(round1.findings[2].proposal.action, "fixed");

  const round2 = await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:r2_adv" }, {});
  assert.equal(round2.round, 2);
  assert.equal(round2.findings.length, 0);
  assert.equal(round2.decisions.length, 2);
  assert.equal(round2.decisions[1].outcome, "rejected");
  assert.equal(round2.decisions[1].reason, "Empty session still passes validation.");
  assert.equal(round2.decisions[1].finding.location, "src/app.js:48");
  // Round 2 rejection keeps the Round 1->2 triage/proposal snapshot alongside live Round 3 resolution status.
  assert.equal(round2.decisions[1].finding.status, "resolved");
  assert.equal(round2.decisions[1].finding.resolvedInRound, 3);
  assert.equal(round2.decisions[1].finding.triage.reason, staleTriageR1.reason);
  assert.equal(round2.decisions[1].finding.proposal.reason, staleProposalR1.reason);
  assert.deepEqual(round2.priorOpen.map(f => [f.id, f.triage, f.proposal]), [["audit:auth-bypass", null, null]]);

  const round3 = await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:r3_adv" }, {});
  assert.equal(round3.decisions[0].finding.triage.reason, staleTriageR2.reason);
  assert.equal(round3.decisions[0].finding.proposal.reason, staleProposalR2.reason);

  const blocked = await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:r1_test" }, {});
  assert.equal(blocked.verdict, "blocked");
  assert.equal(blocked.findings.length, 0);
  assert.equal(blocked.evidence, "Connection refused on port 5432.");

  // Isolation & validation checks.
  assert.equal(await handlers.reviewReport({ sessionID: "a", runID: "run", signalID: "report:r1_adv" }, {}), null);
  assert.equal(await handlers.reviewReport({ sessionID: "root", runID: "other", signalID: "report:r1_adv" }, {}), null);
  assert.equal(await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "enrolled" }, {}), null);
  assert.equal(await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:unknown" }, {}), null);
  rootDir = "/moved";
  assert.equal(await handlers.reviewReport({ sessionID: "root", runID: "run", signalID: "report:r1_adv" }, {}), null);
});

test("carried-open findings preserve the builder response for each reviewed candidate across later rounds", () => {
  const run = {
    id: "run_carry", root: "root", directory: "/repo", phase: "BUILDING", startedAt: 100,
    plan: { path: "/repo/plans/p.md", content: "# Plan" }, round: 0, maxRounds: 5,
    workflow: { reviewers: { audit: { required: true } } }, selectedReviewers: [],
    sessions: { builder: "b", audit: "a" }, jobs: [], findings: [], reports: {}, history: [], candidate: null,
  };
  const deliver = (digest, responses = []) => {
    if (run.candidate) run.history.push({ at: 100 * run.round, candidate: run.candidate, reports: run.reports });
    candidate(run, { summary: `cand ${digest}`, evidence: "ok", ui: { changes: "none", evidence: "none" }, responses }, { digest });
    run.phase = "REVIEWING";
  };
  const review = (jobID, input) => {
    report(run, "audit", { candidate: run.candidate.id, ...input });
    run.jobs.push({
      id: jobID, sessionID: "a", role: "audit", round: run.round, candidate: run.candidate.id,
      sent: true, startedAt: run.round * 100, finished: true,
      submission: { at: run.round * 100 + 50, verdict: input.verdict, findings: input.findings.length, candidate: run.candidate.id },
    });
  };
  const doTriage = (reqID, decisions) => {
    run.phase = "TRIAGING";
    run.triageRequest = { id: reqID, candidate: run.candidate.id };
    triage(run, { request: reqID, candidate: run.candidate.id, summary: reqID, decisions });
  };

  // Round 1: raise stale-session.
  deliver("aaa");
  review("r1", {
    verdict: "changes_requested", summary: "R1", evidence: "E1", decisions: [],
    findings: [{ id: "stale", severity: "major", kind: "defect", location: "a.js:1", description: "d",
      expected: "e", actual: "a", reproduction: "r", recommendation: "fix" }],
  });
  doTriage("t1", [{ findingID: "audit:stale", action: "fix", reason: "Triage R1" }]);

  // Round 2: reject Round 1's repair.
  deliver("bbb", [{ findingID: "audit:stale", action: "fixed", reason: "Proposal R2" }]);
  review("r2", {
    verdict: "changes_requested", summary: "R2", evidence: "E2", findings: [],
    decisions: [{ findingID: "audit:stale", outcome: "rejected", reason: "Still broken in R2" }],
  });
  doTriage("t2", [{ findingID: "audit:stale", action: "fix", reason: "Triage R2" }]);

  // Round 3: builder submits a new repair, reviewer leaves audit:stale undecided (carried open).
  deliver("ccc", [{ findingID: "audit:stale", action: "fixed", reason: "Proposal R3" }]);
  review("r3", {
    verdict: "changes_requested", summary: "R3", evidence: "E3", decisions: [],
    findings: [{ id: "other", severity: "minor", kind: "coverage", location: "b.js:2", description: "d2",
      expected: "e2", actual: "a2", reproduction: "r2", recommendation: "add test" }],
  });

  // Even on a legacy ledger without proposals[], Round 3 must show Proposal R3, not rejected Proposal R2.
  const legacyRun = structuredClone(run);
  delete legacyRun.findings[0].proposals;
  const r3Legacy = reviewReportData(legacyRun, "report:r3");
  assert.equal(r3Legacy.priorOpen[0].triage.reason, "Triage R2");
  assert.equal(r3Legacy.priorOpen[0].proposal.reason, "Proposal R3");

  // Round 4: another triage + repair resolves both findings.
  doTriage("t3", [
    { findingID: "audit:stale", action: "fix", reason: "Triage R3" },
    { findingID: "audit:other", action: "fix", reason: "Triage other" },
  ]);
  deliver("ddd", [
    { findingID: "audit:stale", action: "fixed", reason: "Proposal R4" },
    { findingID: "audit:other", action: "fixed", reason: "Proposal other" },
  ]);
  review("r4", {
    verdict: "approve", summary: "R4", evidence: "E4", findings: [],
    decisions: [
      { findingID: "audit:stale", outcome: "resolved", reason: "Verified R4" },
      { findingID: "audit:other", outcome: "resolved", reason: "Verified other" },
    ],
  });

  const r1 = reviewReportData(run, "report:r1");
  const r2 = reviewReportData(run, "report:r2");
  const r3 = reviewReportData(run, "report:r3");
  const r4 = reviewReportData(run, "report:r4");

  assert.equal(r1.findings[0].triage.reason, "Triage R1");
  assert.equal(r1.findings[0].proposal.reason, "Proposal R2");
  assert.equal(r2.decisions[0].finding.triage.reason, "Triage R1");
  assert.equal(r2.decisions[0].finding.proposal.reason, "Proposal R2");
  assert.equal(r3.priorOpen[0].status, "resolved");
  assert.equal(r3.priorOpen[0].resolvedInRound, 4);
  assert.equal(r3.priorOpen[0].triage.reason, "Triage R2");
  assert.equal(r3.priorOpen[0].proposal.reason, "Proposal R3");
  assert.equal(r4.decisions[0].finding.triage.reason, "Triage R3");
  assert.equal(r4.decisions[0].finding.proposal.reason, "Proposal R4");
});

test("deck snapshot, initialPlan and reviewReport support archived finished runs with live session filtering", async () => {
  const archived = {
    id: "run_old", root: "ses_old", directory: "/repo", phase: "APPROVED", startedAt: 100,
    title: "Previous swarm", plan: { path: "/repo/plans/old.md", content: "# Archived plan" },
    round: 1, maxRounds: 5, workflow: { reviewers: { audit: { required: true } } }, selectedReviewers: [],
    sessions: { builder: "ses_old_b", audit: "ses_old_a" },
    candidate: { id: "1:old" },
    htmlReport: { candidate: "1:old", path: "/repo/.swarms/old.html" },
    reports: { audit: { candidate: "1:old", verdict: "changes_requested", summary: "Archived issue.",
      evidence: "Checked.", decisions: [], findings: [{ id: "f1", severity: "major", kind: "defect",
        location: "x.js:1", description: "Old bug.", expected: "e", actual: "a", reproduction: "r", recommendation: "fix" }] } },
    findings: [{ id: "audit:f1", reviewer: "audit", round: 1, status: "open", severity: "major", kind: "defect",
      location: "x.js:1", description: "Old bug.", expected: "e", actual: "a", reproduction: "r", recommendation: "fix", decisions: [] }],
    history: [{ phase: "APPROVED", at: 400 }],
    jobs: [
      { id: "j_b", sessionID: "ses_old_b", role: "builder", round: 1, sent: true, startedAt: 120, endedAt: 180, finished: true },
      { id: "j_a", sessionID: "ses_old_a", role: "audit", round: 1, candidate: "1:old", sent: true, startedAt: 200,
        endedAt: 350, finished: true, submission: { at: 300, verdict: "changes_requested", findings: 1, candidate: "1:old" } },
    ],
  };
  const current = fixture();
  const store = new Map([["active", current], ["active/run_old", archived]]);
  let handlers;
  const gate = {
    key: "active",
    runtime: { wait: (_, read) => read() },
    ctx: {
      storage: { get: key => structuredClone(store.get(key)), scan: () => ({ entries: [] }) },
      session: {
        get: ({ sessionID }) => {
          if (sessionID === "ses_old") throw Object.assign(new Error("gone"), { _tag: "SessionNotFoundError" });
          if (sessionID === "ses_old_a") return { location: { directory: "/repo" }, parentID: "ses_old" };
          if (sessionID === "ses_old_b") return { location: { directory: "/moved" }, parentID: "ses_old" };
          return { location: { directory: "/repo" }, parentID: sessionID === current.root ? undefined : current.root };
        },
      },
    },
  };
  await registerDeck({ rpc: { register: (_, methods) => { handlers = methods; return { events: { emit: () => {} } }; } } }, gate, {});

  // Child sessions cannot read archived runs; root session can read even if its live session was deleted.
  assert.equal(await handlers.snapshot({ sessionID: "ses_old_a", runID: "run_old" }, {}), null);
  const view = await handlers.snapshot({ sessionID: "ses_old", runID: "run_old" }, {});
  assert.equal(view.id, "run_old");
  assert.equal(view.archived, true);
  assert.equal(view.endedAt, 400);
  // Deleted root and moved builder have sessionID nulled out; live reviewer in same checkout stays visible.
  assert.equal(view.rows.find(r => r.role === "orchestrator").sessionID, null);
  assert.equal(view.rows.find(r => r.role === "builder").sessionID, null);
  assert.equal(view.rows.find(r => r.role === "audit").sessionID, "ses_old_a");

  assert.deepEqual(await handlers.initialPlan({ sessionID: "ses_old", runID: "run_old" }, {}), { content: "# Archived plan" });
  const detail = await handlers.reviewReport({ sessionID: "ses_old", runID: "run_old", signalID: "report:j_a" }, {});
  assert.equal(detail.summary, "Archived issue.");
  assert.equal(detail.findings[0].shortID, "f1");
  // Path traversal or non-archived keys rejected.
  assert.equal(await handlers.snapshot({ sessionID: "ses_old", runID: "../other" }, {}), null);
  assert.equal(await handlers.initialPlan({ sessionID: "ses_old_a", runID: "run_old" }, {}), null);

  // Active-run notifications invalidate active cache entries without disrupting archived pagination.
  archived.history = Array.from({ length: 70 }, (_, i) => ({ phase: i === 69 ? "APPROVED" : "TRIAGED", at: 400 + i }));
  current.history = Array.from({ length: 70 }, (_, i) => ({ phase: "TRIAGED", at: 500 + i }));
  const activeFirst = await handlers.snapshot({ sessionID: current.root }, {});
  const archivedFirst = await handlers.snapshot({ sessionID: "ses_old", runID: "run_old" }, {});
  assert(activeFirst.next && archivedFirst.next);
  gate.notifyDeck(current.root);
  assert.equal(await handlers.snapshot({
    sessionID: current.root, offset: activeFirst.next, revision: activeFirst.revision,
  }, {}), null);
  const archivedSecond = await handlers.snapshot({
    sessionID: "ses_old", runID: "run_old", offset: archivedFirst.next, revision: archivedFirst.revision,
  }, {});
  assert.equal(archivedSecond.signals.length, 32);
  const fullArchived = await readDeckPageSet((offset, revision) =>
    handlers.snapshot({ sessionID: "ses_old", runID: "run_old", offset, revision }, {}));
  assert.equal(fullArchived.signals.length, 74);
});
