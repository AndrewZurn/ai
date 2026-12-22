import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  dismissalReviewInstructions, orchestratorInstructions, triagePolicyInstructions,
} from "../lib/instructions.js";
import { inputs, requirementsDigest, reviewers, validate } from "../lib/protocol.js";
import {
  acknowledgment, contextDocument, contextPage, contextPageLimit, contextReference,
  packet, participantRole, statusView,
} from "../lib/views.js";

function largeRun() {
  const files = Array.from({ length: 354 }, (_, index) =>
    `service/src/main/kotlin/example/partner/pipeline/contracts/${"package/".repeat(5)}Contract${index}.kt`);
  const candidate = {
    id: "5:candidate-digest", digest: "candidate-digest", files,
    manifest: { head: "private-head-hash", index: "private-index-hash", files: files.map(path => ({
      path, kind: "file", mode: 420, digest: "private-file-hash".repeat(4),
    })) },
    summary: "Implement compatible contracts.", evidence: "Independent checks passed.\n".repeat(100),
    ui: { changes: "none", evidence: "Only transport-neutral contracts changed." },
    reviewers,
  };
  const reports = Object.fromEntries(reviewers.map(reviewer => [reviewer, {
    candidate: candidate.id, verdict: "approve", summary: `${reviewer}: no new findings`,
    evidence: `Independent ${reviewer} evidence.\n`.repeat(100), findings: [], decisions: [],
  }]));
  return {
    id: "run_test", root: "ses_root", directory: "/repo", phase: "SELECTING", round: 5, maxRounds: 5,
    requirements: "Keep original compatibility.\n".repeat(1000),
    context: [{ text: "Original unabridged user constraints.\n".repeat(500), files: [], skills: [] }],
    files: [{ uri: "file:///repo/spec.pdf" }], skills: [{ id: "requirements-skill" }],
    permissions: [{ action: "shell", resource: "*", effect: "deny" }],
    plan: { path: "/repo/PLAN.md", content: "Complete pinned plan.\n".repeat(2000), sha256: "plan-hash" },
    planReview: { request: "plan_current", questions: ["Real question?"], answers: [
      { question: "Earlier question?", answer: "Real answer." },
    ] },
    workflow: { version: 1, reviewers: {
      ...Object.fromEntries(reviewers.map(role => [role, { required: true, description: `Review ${role}.` }])),
      specialist: { required: false, description: "Review specialist concerns." },
    } },
    selectedReviewers: [], selectionRequest: { id: "select_current", candidate: candidate.id },
    triageRequest: { id: "triage_current", candidate: candidate.id, manifest: candidate.manifest },
    triage: { request: "triage_current", candidate: candidate.id, summary: "Address general feedback.", decisions: [] },
    reportRequest: { id: "html_current", candidate: candidate.id },
    reportDraft: { title: "Frozen report", summary: "Retry this exact recorded narrative." },
    sessions: { builder: "ses_builder", ...Object.fromEntries(reviewers.map(role => [role, `ses_${role}`])) },
    jobs: reviewers.map(role => ({ role, round: 5, done: false, finished: false, text: "PRIVATE OUTBOX" })),
    candidate, reports,
    findings: Array.from({ length: 100 }, (_, index) => ({
      id: `${reviewers[index % 3]}:finding-${index}`, reviewer: reviewers[index % 3],
      round: 1, status: index < 50 ? "open" : "resolved", severity: "major", kind: "defect",
      description: `Unabridged finding ${index}.\n`.repeat(30), location: `contract.kt:${index}`,
      expected: "Required behavior", actual: "Missing behavior", reproduction: "Run the regression",
      recommendation: "Repair the contract", decisions: [],
    })),
    history: Array.from({ length: 5 }, (_, index) => ({
      at: index, phase: "BLOCKED", reason: "Infrastructure unavailable.",
      candidate: { ...candidate, id: `${index + 1}:candidate-digest` },
      reports: Object.fromEntries(Object.entries(reports).map(([role, report]) =>
        [role, { ...report, candidate: `${index + 1}:candidate-digest` }])),
      request: { id: `triage_${index}`, candidate: candidate.id, manifest: candidate.manifest },
    })),
  };
}

test("plan diagnostics are compact in status and detailed only in owner history", () => {
  const run = largeRun();
  const diagnostic = {
    id: "plan_read_test", kind: "authorization", stage: "authorize", trigger: "recovery",
    path: "/repo/PLAN.md", reference: "/repo/plan-link.md", agent: "orchestrator", action: "read",
    sessionID: "ses_root", attribution: "unknown", privateField: "private-value",
    error: { name: "Error", message: "Denied", data: "private-value" },
    policy: { session: { available: true, rules: [{ action: "read", resource: "*", effect: "deny" }] } },
  };
  run.planReadFailure = diagnostic;
  run.history.push({ at: 5, phase: "PLAN_READ_FAILED", diagnostic });
  assert.equal(statusView(run).planReadFailure.id, diagnostic.id);
  assert.equal(statusView(run).planReadFailure.policy, undefined);
  assert.equal(acknowledgment(run, "status", "orchestrator").planReadFailure.id, diagnostic.id);
  const detailed = contextDocument(run, "history", "orchestrator").events.at(-1).diagnostic;
  assert.deepEqual(detailed.policy.session.rules, diagnostic.policy.session.rules);
  assert.equal(detailed.reference, "/repo/plan-link.md");
  assert.doesNotMatch(JSON.stringify(detailed), /private-value/);
  assert.equal(contextDocument(run, "history", reviewers[0]).events.at(-1).diagnostic.policy, undefined);
  delete run.planReadFailure;
  assert.equal(statusView(run).planReadFailure, null);
});

test("status explains exhausted allowances and exposes renewed budget counters", () => {
  const run = largeRun();
  run.phase = "BLOCKED";
  run.roundBudget = 8;
  let status = statusView(run);
  assert.equal(status.roundsRemaining, 0);
  assert.equal(status.roundBudget, 8);
  assert.match(status.nextAction, /\/swarm-resume .*renew the full allowance/);
  run.maxRounds = 13;
  run.phase = "TRIAGING";
  status = statusView(run);
  assert.equal(status.round, 5);
  assert.equal(status.maxRounds, 13);
  assert.equal(status.roundsRemaining, 8);
  assert.equal(acknowledgment(run, "triage", "orchestrator").roundsRemaining, 8);
  assert.equal(contextDocument(run, "workflow", "orchestrator").roundBudget, 8);
});

function readAll(run, section, role = "orchestrator") {
  const pages = [];
  let cursor = "";
  do {
    const input = { run: run.id, section, cursor };
    validate(inputs.context, input);
    const page = contextPage(run, input, role);
    assert(Buffer.byteLength(JSON.stringify(page)) <= contextPageLimit);
    assert.equal(page.offset, pages.reduce((sum, previous) => sum + previous.text.length, 0));
    pages.push(page);
    cursor = page.nextCursor;
    assert(pages.length < 500, "pagination must make progress");
  } while (cursor);
  const text = pages.map(page => page.text).join("");
  assert.equal(createHash("sha256").update(text).digest("hex"), pages[0].reference.sha256);
  return { pages, document: JSON.parse(text) };
}

test("retry usage and dispatch evidence are available without exposing private outbox text", () => {
  const run = largeRun();
  run.maxSubagentRetries = 3;
  run.subagentRetriesUsed = 2;
  run.history.push({
    phase: "SUBAGENT_RETRY", role: "builder", dispatch: "msg_old",
    retryDispatch: "msg_new", attempt: 2, reason: "builder failed.",
    error: { outcome: "failed", type: "ProviderError", message: "Unavailable", status: 503 },
  });
  assert.deepEqual(statusView(run).subagentRetries, { used: 2, max: 3 });
  assert.deepEqual(acknowledgment(run, "status", "orchestrator").subagentRetries, { used: 2, max: 3 });
  assert.equal(contextDocument(run, "workflow", "builder").maxSubagentRetries, 3);
  const event = contextDocument(run, "history", "orchestrator").events.at(-1);
  assert.equal(event.retryDispatch, "msg_new");
  assert.equal(event.error.status, 503);
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE OUTBOX/);
});

test("large multi-round ledgers produce small reusable status, receipts and role handoffs", () => {
  const run = largeRun();
  const before = structuredClone(run);
  for (const phase of ["PLAN_REVIEW", "CLARIFYING", "BUILDING", "SELECTING", "REVIEWING",
    "TRIAGING", "REPORTING", "BLOCKED", "APPROVED", "CANCELLED"]) {
    for (const role of ["orchestrator", "builder", ...reviewers]) {
      const value = { ...run, phase };
      const status = statusView(value, role);
      assert.deepEqual(status.contextRef, contextReference(value));
      assert.equal(status.candidate.fileCount, 354);
      assert.equal(status.findings.total, 100);
      assert.equal(status.planReview.request, "plan_current");
      assert.equal(status.selectionRequest.id, "select_current");
      assert.equal(status.triageRequest.id, "triage_current");
      assert.equal(status.reportRequest.id, "html_current");
      assert(JSON.stringify(status).length < 6000);
      const handoff = packet(value, role);
      assert(handoff.length < 12_000);
      for (const output of [JSON.stringify(status), handoff,
        JSON.stringify(acknowledgment(value, "candidate", role))]) {
        assert.doesNotMatch(output, /private-(?:head|index|file)-hash|PRIVATE OUTBOX|Contract353/);
        assert.doesNotMatch(output, /Unabridged finding|Complete pinned plan/);
      }
      assert(JSON.stringify(acknowledgment(value, "report", role)).length < 2500);
    }
  }
  assert.deepEqual(run, before, "projections must not alter audit evidence or integrity data");
});

test("all detail sections are complete, paged and omit private fingerprint snapshots", () => {
  const run = largeRun();
  run.plan.content = '\"\\\u0000\n😀漢字'.repeat(6000);
  for (const section of inputs.context.properties.section.enum) {
    const { document } = readAll(run, section);
    assert.deepEqual(document, JSON.parse(JSON.stringify(contextDocument(run, section, "orchestrator"))));
    assert.doesNotMatch(JSON.stringify(document), /private-(?:head|index|file)-hash|PRIVATE OUTBOX/);
  }
  const requirements = readAll(run, "requirements");
  assert(requirements.pages.length > 2);
  assert.equal(requirements.document.plan.content, run.plan.content);
  assert.deepEqual(requirements.document.context, run.context);
  assert.deepEqual(requirements.document.planReview.answers, run.planReview.answers);
  const history = readAll(run, "history").document;
  assert.equal(history.rounds.length, 5);
  assert.equal(history.rounds[0].reports[reviewers[0]].evidence, run.reports[reviewers[0]].evidence);
  assert.equal(history.events[0].request.id, "triage_0");
});

test("detail cursors reject changed runs, requirements, candidates, sections, roles and content", () => {
  const run = largeRun();
  const first = contextPage(run, { run: run.id, section: "requirements", cursor: "" }, "orchestrator");
  assert(first.nextCursor);
  const next = { run: run.id, section: "requirements", cursor: first.nextCursor };
  assert.throws(() => contextPage(run, { ...next, run: "run_old" }, "orchestrator"), /Stale context run/);
  assert.throws(() => contextPage(run, { ...next, section: "history" }, "orchestrator"), /Stale context cursor/);
  assert.throws(() => contextPage(run, next, "builder"), /Stale context cursor/);
  for (const change of [
    copy => { copy.requirements += "New requirement."; },
    copy => { copy.candidate.id = "6:new-candidate"; },
    copy => { copy.planReview.answers.push({ question: "New?", answer: "Yes." }); },
  ]) {
    const copy = structuredClone(run);
    change(copy);
    assert.throws(() => contextPage(copy, next, "orchestrator"), /Stale context cursor/);
  }
  for (const cursor of ["not-json", "a".repeat(3000),
    Buffer.from(JSON.stringify({ revision: JSON.parse(Buffer.from(first.nextCursor, "base64url")).revision,
      offset: -1 })).toString("base64url")]) {
    assert.throws(() => contextPage(run, { ...next, cursor }, "orchestrator"), /Invalid context cursor/);
  }
  const copied = structuredClone(run);
  assert.deepEqual(contextPage(copied, next, "orchestrator"), contextPage(run, next, "orchestrator"),
    "references survive reconstruction from durable storage");
});

test("graph reviewers can read dependency ancestors but not unrelated or skipped peers", () => {
  const run = largeRun();
  const [root, middle, final] = reviewers;
  assert.equal(readAll(run, "findings", "builder").document.length, 100);
  assert.equal(readAll(run, "triage", "builder").document.triage.summary, "Address general feedback.");
  run.workflow.reviewers[middle].after = [root];
  run.workflow.reviewers[final].after = [middle, "specialist"];
  run.reports.specialist = { ...run.reports[root], evidence: "Skipped specialist evidence." };
  for (const [role, expected] of [[root, [root]], [middle, [root, middle]], [final, reviewers]]) {
    assert.deepEqual(Object.keys(readAll(run, "reports", role).document), expected);
    assert.deepEqual(readAll(run, "findings", role).document.map(finding => finding.id),
      run.findings.filter(finding => expected.includes(finding.reviewer)).map(finding => finding.id));
    for (const round of readAll(run, "history", role).document.rounds) {
      assert.deepEqual(Object.keys(round.reports), expected);
    }
  }
  run.workflow.reviewers[final].after = [];
  assert.deepEqual(Object.keys(readAll(run, "reports", final).document), [final]);
  run.workflow.reviewers[middle].after = ["specialist"];
  run.workflow.reviewers[final].after = [middle];
  assert.deepEqual(Object.keys(readAll(run, "reports", final).document), [middle, final],
    "a skipped reviewer is omitted rather than bridged to its own dependencies");
});

test("triage and dismissal review handoffs share the prioritization policy", () => {
  const run = largeRun();
  assert(orchestratorInstructions.includes(triagePolicyInstructions));
  assert(packet({ ...run, phase: "TRIAGING" }, "orchestrator").includes(triagePolicyInstructions));
  for (const reviewer of reviewers)
    assert(packet({ ...run, phase: "REVIEWING" }, reviewer).includes(dismissalReviewInstructions));
  assert(!packet({ ...run, phase: "BUILDING" }, "builder").includes(triagePolicyInstructions));
});

test("handoffs do not confuse a previous completed dispatch with the new assignment", () => {
  const run = largeRun();
  run.phase = "BUILDING";
  run.jobs.push({ role: "builder", done: true });
  assert.match(statusView(run, "builder").nextAction, /stop and wait/);
  assert.doesNotMatch(packet(run, "builder"), /Submission recorded; stop and wait/);
  assert.equal(participantRole(run, "ses_builder"), "builder");
  assert.equal(participantRole(run, "ses_other"), undefined);
  assert.equal(contextReference(run).requirements, requirementsDigest(run));
  run.jobs.forEach(job => { job.finished = true; job.done = true; job.round = 4; });
  run.reports = {};
  assert(statusView(run).participants.every(participant => !participant.submitted && !participant.finished),
    "old reviewer completions must not appear to be reports for a new candidate");
  assert.deepEqual(readAll(run, "reporting").document.draft, run.reportDraft);
});

test("large reviewer configurations and long diagnostics remain explicit but compact", () => {
  const run = largeRun();
  run.workflow.reviewers = Object.fromEntries(Array.from({ length: 30 }, (_, index) =>
    [`reviewer-${index}-${"x".repeat(1000)}`, { required: true, description: "Review." }]));
  run.reason = "Long diagnostic ".repeat(1000);
  run.reportError = "Long report error ".repeat(1000);
  run.blockCause = { id: "block_current", reason: run.reason };
  run.candidateInvalidation = { changes: Array.from({ length: 100 }, () =>
    ({ kind: "content", path: "long/path/".repeat(1000) })) };
  const status = statusView(run);
  assert(status.moreReviewers);
  assert.equal(status.reviewerCount, 30);
  assert(JSON.stringify(status).length < 12_000);
  assert.equal(readAll(run, "workflow").document.requiredReviewers.length, 30);
  run.reason = "\u0000😀漢字".repeat(2000);
  run.blockCause.reason = run.reason;
  run.reportError = run.reason;
  run.candidate.summary = run.reason;
  run.candidate.ui.evidence = run.reason;
  run.candidateInvalidation.changes.forEach(change => { change.path = run.reason; });
  assert(Buffer.byteLength(JSON.stringify(statusView(run))) < 12_000,
    "escaped diagnostics must stay compact, not just their unencoded strings");
});
