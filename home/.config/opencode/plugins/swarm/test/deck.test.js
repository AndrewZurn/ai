import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sha256 } from "../lib/protocol.js";
import { isPlanForm, pendingRequests, readDeckPageSet, watchDeckStream } from "../lib/deck-client.js";
import { deckSnapshot, registerDeck } from "../lib/deck.js";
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
  await assert.rejects(open({ runID: "stale" }));
  await assert.rejects(open({ sessionID: "s" }));
  await open({ path: "/elsewhere" });
  assert.deepEqual(opened, [run.htmlReport.path]);
  const view = await handlers.snapshot({ sessionID: "root" }, {});
  assert.equal(view.rows.find(r => r.role === "audit").sessionID, null);
  assert.equal(await handlers.snapshot({ sessionID: "a" }, {}), null);
  const initialPlan = (sessionID, runID = "run") => handlers.initialPlan({ sessionID, runID }, {});
  assert.deepEqual(await initialPlan("root"), { content: run.plan.content });
  assert.equal(await initialPlan("root", "old"), null);
  assert.equal(await initialPlan("a"), null);
  rootDir = "/elsewhere";
  assert.equal(await initialPlan("root"), null);
  await assert.rejects(open());
  rootDir = run.directory;
  await fs.writeFile(filename, "evil");
  await assert.rejects(open(), /modified/);
  await fs.rename(folder, folder + "-moved");
  await fs.symlink(folder + "-moved", folder);
  await assert.rejects(open(), /directory/);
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
