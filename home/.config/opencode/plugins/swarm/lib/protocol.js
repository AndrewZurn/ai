import { createHash } from "node:crypto";

// Compatibility for runs enrolled before configurable reviewer selection.
export const reviewers = ["adversarial-reviewer", "test-engineer", "specification-reviewer"];
export const uiReviewer = "ui-design-reviewer";
export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const workflowRoles = (workflow, required = true) => Object.entries(workflow?.reviewers ?? {})
  .filter(([, entry]) => entry.required === required).map(([role]) => role);
export const openFindings = (run, reviewer) => run.findings.filter(finding =>
  finding.status === "open" && (!reviewer || finding.reviewer === reviewer));
export function requiredReviewers(run) {
  if (run.workflow) {
    return Object.entries(run.workflow.reviewers).filter(([role, entry]) =>
      entry.required || run.selectedReviewers.includes(role)).map(([role]) => role);
  }
  return run.uiReviewRequired || (run.candidate?.ui && run.candidate.ui.changes !== "none")
    ? [...reviewers, uiReviewer] : reviewers;
}
export const terminal = phase => ["APPROVED", "BLOCKED", "CANCELLED"].includes(phase);

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export const text = { type: "string", minLength: 1 };
const list = items => ({ type: "array", items });
export const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
export const choice = values => ({ type: "string", enum: values });

export const inputs = {
  start: object({ task: text, plan: text }),
  status: object({}),
  context: object({
    run: text,
    section: choice(["requirements", "candidate", "workflow", "findings", "reports", "triage", "history", "reporting"]),
    cursor: { type: "string" },
  }),
  plan: object({
    request: text, decision: choice(["clarify", "ready"]), summary: text,
    questions: list(text),
    answers: list(object({ question: text, answer: text })),
  }),
  select: object({
    request: text, candidate: text,
    decisions: list(object({ reviewer: text, action: choice(["invoke", "skip"]), reason: text })),
  }),
  triage: object({
    request: text, candidate: text, summary: text,
    decisions: list(object({ findingID: text, action: choice(["fix", "dismiss"]), reason: text })),
  }),
  report_html: object({
    request: text, candidate: text, title: text, summary: text,
    executiveSummary: object({
      rounds: list(object({
        candidate: text, summary: text,
        reviewers: list(object({ reviewer: text, summary: text, findings: list(text) })),
      })),
      findings: text, verification: text, actions: text,
    }),
    limitations: text,
  }),
  candidate: object({
    summary: text, evidence: text,
    ui: object({ changes: choice(["none", "web", "non-web"]), evidence: text }),
    responses: list(object({ findingID: text, action: choice(["fixed", "dismiss"]), reason: text })),
  }),
  report: object({
    candidate: text, verdict: choice(["approve", "changes_requested", "blocked"]),
    summary: text, evidence: text,
    findings: list(object({
      id: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
      severity: choice(["blocker", "major", "minor", "nit"]),
      kind: choice(["defect", "coverage", "test-quality", "specification"]),
      location: text, description: text, expected: text, actual: text,
      reproduction: text, recommendation: text,
    })),
    decisions: list(object({
      findingID: text, outcome: choice(["resolved", "dismissed", "rejected"]), reason: text,
    })),
  }),
};

export function coversExactly(expected, supplied) {
  const unique = new Set(supplied);
  return unique.size === supplied.length && supplied.length === expected.length &&
    expected.every(value => unique.has(value));
}

export const dismissible = finding => ["minor", "nit"].includes(finding.severity);

// A changes_requested report passes only if the orchestrator closed a finding that
// this report raised or rejected. A dismissed older finding does not explain the
// verdict, so changes requested only in prose still need a builder.
const clearedByTriage = (run, role) => run.reports[role].verdict === "changes_requested" &&
  run.findings.some(finding => {
    const current = finding.decisions?.filter(decision => decision.round === run.round) ?? [];
    return finding.reviewer === role && current.some(decision => decision.by === "orchestrator") &&
      (finding.round === run.round || current.some(decision => decision.outcome === "rejected"));
  });

export function approvedReviews(run) {
  return run.candidate && requiredReviewers(run).every(role =>
    run.reports[role]?.candidate === run.candidate.id &&
    (run.reports[role].verdict === "approve" || clearedByTriage(run, role))) &&
    !openFindings(run).length;
}

export function triage(run, input) {
  requireThat(run.phase === "TRIAGING", "The run is not accepting triage.");
  requireThat(input.request === run.triageRequest.id &&
    input.candidate === run.candidate.id, "Stale triage request or candidate.");
  const open = openFindings(run);
  requireThat(coversExactly(open.map(finding => finding.id), input.decisions.map(decision => decision.findingID)),
  "Triage exactly once every open finding, and no other findings.");
  for (const finding of open) {
    finding.triage = {
      request: input.request, candidate: input.candidate, round: run.round,
      ...input.decisions.find(decision => decision.findingID === finding.id),
    };
    if (finding.triage.action === "dismiss" && dismissible(finding)) {
      finding.status = "dismissed";
      finding.decisions.push({
        round: run.round, findingID: finding.id, outcome: "dismissed", by: "orchestrator",
        reason: finding.triage.reason, triage: finding.triage,
      });
    }
  }
  run.triage = input;
  run.phase = "BUILDING";
}

export const requirementsDigest = run => sha256(JSON.stringify({
  requirements: run.requirements, context: run.context,
  files: run.files, skills: run.skills, plan: run.plan,
}));

export function validate(schema, value, at = "input") {
  if (schema.type === "object") {
    requireThat(value && typeof value === "object" && !Array.isArray(value), `${at}: expected object`);
    requireThat(Object.keys(value).every(key => Object.hasOwn(schema.properties, key)),
      `${at}: unexpected field`);
    for (const key of schema.required) {
      requireThat(Object.hasOwn(value, key), `${at}: missing ${key}`);
      validate(schema.properties[key], value[key], `${at}.${key}`);
    }
  } else if (schema.type === "array") {
    requireThat(Array.isArray(value), `${at}: expected array`);
    value.forEach((entry, index) => validate(schema.items, entry, `${at}[${index}]`));
  } else {
    requireThat(typeof value === "string", `${at}: expected string`);
    if (schema.minLength) requireThat(value.trim().length > 0, `${at}: cannot be empty`);
    if (schema.pattern) requireThat(new RegExp(schema.pattern).test(value), `${at}: invalid ID`);
    if (schema.enum) requireThat(schema.enum.includes(value), `${at}: invalid choice`);
  }
}

export function reviewRounds(run) {
  const rounds = new Map();
  for (const entry of [...run.history, { candidate: run.candidate, reports: run.reports }]) {
    if (entry.candidate && typeof entry.candidate === "object") {
      const previous = rounds.get(entry.candidate.id);
      // Resuming after new requirements can archive the same candidate with
      // empty/partial reports. Keep its recorded reviewer evidence.
      rounds.set(entry.candidate.id, {
        ...entry, reports: { ...previous?.reports, ...entry.reports },
      });
    }
  }
  return [...rounds.values()];
}

export function roundReviewers(round) {
  if (round.candidate.reviewers) return round.candidate.reviewers;
  return requiredReviewers({
    candidate: round.candidate, uiReviewRequired: Boolean(round.reports?.[uiReviewer]),
  });
}

export function validateExecutiveSummary(run, narrative) {
  validate(inputs.report_html.properties.executiveSummary, narrative.executiveSummary,
    "input.executiveSummary");
  const recorded = reviewRounds(run);
  const expected = recorded.map(entry => entry.candidate.id);
  const rounds = narrative.executiveSummary.rounds;
  requireThat(rounds.length === expected.length &&
    rounds.every((round, index) => round.candidate === expected[index]),
  "Executive summary must cover every review round exactly once in chronological order, including the final candidate.");
  for (const [index, round] of rounds.entries()) {
    const roles = roundReviewers(recorded[index]);
    requireThat(round.reviewers.length === roles.length &&
      round.reviewers.every((reviewer, position) => reviewer.reviewer === roles[position]),
    "Each executive-summary round must cover every required reviewer exactly once in reviewer order.");
    requireThat(round.reviewers.every(reviewer => reviewer.findings.length > 0),
      "Each executive-summary reviewer requires finding or verification bullets.");
  }
  const words = [
    narrative.summary, narrative.limitations, narrative.executiveSummary.findings,
    narrative.executiveSummary.verification, narrative.executiveSummary.actions,
    ...rounds.flatMap(round => [
      round.summary, ...round.reviewers.flatMap(reviewer => [reviewer.summary, ...reviewer.findings]),
    ]),
  ].join(" ").match(/\S+/gu)?.length ?? 0;
  requireThat(words <= 600, "Executive summary prose must not exceed 600 words; move detailed evidence to the ledger.");
  return words;
}

export function candidate(run, input, fingerprint) {
  requireThat(run.phase === "BUILDING", "A candidate can only be submitted while BUILDING.");
  requireThat(run.round < run.maxRounds, "Review round limit reached.");
  requireThat((!run.uiReviewRequired || input.ui.changes !== "none") &&
    (run.candidate?.ui?.changes !== "web" || input.ui.changes === "web"),
  "UI scope cannot be downgraded across repair rounds. Keep web for web UI tasks and at least non-web for other UI tasks.");
  const open = openFindings(run);
  requireThat(coversExactly(open.map(finding => finding.id), input.responses.map(response => response.findingID)),
    "Respond exactly once to every open finding.");
  const nextRound = run.round + 1;
  const nextCandidate = `${nextRound}:${fingerprint.digest}`;
  for (const finding of open) {
    const response = input.responses.find(response => response.findingID === finding.id);
    requireThat(finding.triage && finding.triage.request === run.triage?.request &&
      finding.triage.candidate === run.candidate?.id && finding.triage.round === run.round,
    "Each open finding requires current orchestrator triage before builder submission.");
    requireThat(response.action === (finding.triage.action === "fix" ? "fixed" : "dismiss"),
      "Builder responses must follow orchestrator triage; the builder cannot change fix/dismiss decisions.");
    finding.proposal = response;
    finding.proposals ??= [];
    finding.proposals.push({
      round: nextRound, candidate: nextCandidate,
      triage: finding.triage, proposal: response,
    });
  }
  run.round = nextRound;
  // Preserve full-task UI scope for independent checks on later repair rounds.
  run.uiReviewRequired ||= input.ui.changes !== "none";
  run.candidate = {
    id: nextCandidate, ...fingerprint,
    summary: input.summary, evidence: input.evidence, ui: input.ui,
    ...(run.workflow ? { reviewers: requiredReviewers(run) } : {}),
  };
  run.candidateInvalidation = null;
  run.reports = {};
  run.phase = "HANDOFF";
}

export function report(run, reviewer, input) {
  requireThat(run.phase === "REVIEWING", "The run is not accepting review reports.");
  requireThat(input.candidate === run.candidate.id, "Stale candidate.");
  if (run.reports[reviewer]) {
    requireThat(JSON.stringify(run.reports[reviewer]) === JSON.stringify(input),
      "This reviewer already submitted a different report.");
    return;
  }
  const owned = openFindings(run, reviewer);
  const decisionIDs = input.decisions.map(decision => decision.findingID);
  requireThat(new Set(decisionIDs).size === decisionIDs.length &&
    input.decisions.every(decision => owned.some(finding => finding.id === decision.findingID)),
  "Decisions must reference unique, open findings owned by this reviewer.");
  for (const decision of input.decisions) {
    const finding = owned.find(finding => finding.id === decision.findingID);
    requireThat(finding.proposal, "The builder has not responded to this finding.");
    requireThat(decision.outcome === "rejected" ||
      (decision.outcome === "resolved" && finding.proposal.action === "fixed") ||
      (decision.outcome === "dismissed" && finding.proposal.action === "dismiss"),
    "Decision does not match the builder's proposal.");
    finding.decisions.push({
      round: run.round, ...decision, proposal: finding.proposal, triage: finding.triage,
    });
    if (decision.outcome !== "rejected") finding.status = decision.outcome;
  }
  const newIDs = input.findings.map(finding => `${reviewer}:${finding.id}`);
  requireThat(new Set(newIDs).size === newIDs.length &&
    newIDs.every(id => !run.findings.some(finding => finding.id === id)),
  "New findings need unique IDs. Use decisions for existing findings.");
  run.findings.push(...input.findings.map(finding => ({
    ...finding, id: `${reviewer}:${finding.id}`, reviewer, round: run.round,
    status: "open", decisions: [],
  })));
  requireThat(input.verdict !== "approve" || !openFindings(run, reviewer).length,
    "Cannot approve while this reviewer has open findings.");
  run.reports[reviewer] = input;
}
