import path from "node:path";
import { approvedReviews, requiredReviewers, requirementsDigest, sha256 } from "./protocol.js";
import { reviewerDependencies } from "./workflow.js";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { matchesIdentity } from "./file-stat.js";

const verdicts = { approve: "Approved", changes_requested: "Changes requested", blocked: "Blocked" };
const phaseNames = {
  PLAN_REVIEWED: "Plan reviewed", HANDOFF: "Builder delivered candidate",
  REVIEWERS_SELECTED: "Reviewers selected", TRIAGING: "Triaging findings",
  TRIAGED: "Findings triaged", REPORTING: "Preparing report",
  BLOCKED: "Run blocked", CANCELLED: "Run cancelled", APPROVED: "HTML report ready",
  SUBAGENT_RETRY: "Retrying assignment", REPORT_RECOVERY: "Recovering reviewer report",
};
const clean = value => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 512);

function recentSignals(run, reportReady) {
  const signals = [];
  const add = (at, role, sessionID, label) => {
    if (Number.isFinite(at)) signals.push({ at, role, sessionID: sessionID ?? null, label: clean(label) });
  };
  add(run.startedAt, "orchestrator", run.root, "Plan enrolled");
  for (const entry of run.history ?? []) {
    if (!phaseNames[entry.phase]) continue;
    const role = entry.role ?? (entry.phase === "HANDOFF" ? "builder" : "orchestrator");
    const job = run.jobs.find(job => job.id === entry.dispatch);
    const sessionID = role === "orchestrator" ? run.root : job?.sessionID ??
      run.jobs.findLast(job => job.role === role && job.created <= entry.at)?.sessionID;
    const label = entry.phase === "APPROVED" && (!reportReady || entry.candidate !== run.candidate?.id)
      ? "Reviews approved" : phaseNames[entry.phase];
    add(entry.at, role, sessionID, entry.decision === "clarify" ? "Plan question pending" : label);
  }
  const batches = new Map();
  for (const job of run.jobs) {
    if (job.role === "orchestrator") continue;
    if (job.startedAt) {
      const key = job.batchAt ?? job.startedAt;
      const batch = batches.get(key) ?? [];
      batch.push(job);
      batches.set(key, batch);
    }
    if (job.submission) {
      const { at, verdict, findings } = job.submission;
      add(at, job.role, job.sessionID, `${verdicts[verdict] ?? verdict}${findings ? ` · ${findings} finding(s)` : ""}`);
    }
  }
  for (const batch of batches.values()) {
    const first = batch[0];
    if (batch.length === 1) add(first.startedAt, first.role, first.sessionID, "Assignment started");
    else add(Math.max(...batch.map(job => job.startedAt)), "orchestrator", run.root,
      `Dispatched ${batch.length} reviewers`);
  }
  return signals.sort((a, b) => a.at - b.at).slice(-3);
}

export function deckSnapshot(run, sessionID, compact = false) {
  if (!run) return null;
  const jobs = run.jobs;
  const spawned = new Set(jobs.filter(job => job.sessionCreated || job.sent || job.consumed)
    .map(job => job.sessionID));
  if (run.root !== sessionID && !spawned.has(sessionID)) return null;
  const reviewers = requiredReviewers(run);
  const candidate = run.candidate?.id ?? null;
  const approved = run.phase === "APPROVED" && candidate && run.htmlReport?.candidate === candidate &&
    Boolean(run.htmlReport.path);
  const currentReport = role => candidate && run.reports?.[role]?.candidate === candidate
    ? run.reports[role] : null;
  const latest = new Map(jobs.map(job => [job.role, job]));
  const roles = ["orchestrator", "builder", ...reviewers];
  const rows = roles.filter(role => !compact || role === "orchestrator" || spawned.has(run.sessions?.[role])).map(role => {
    if (role === "orchestrator") return { role, sessionID: run.root, waits: [],
      status: approved ? "Report ready" : run.phase.replaceAll("_", " ").toLowerCase() };
    const id = run.sessions?.[role];
    const last = latest.get(role);
    const job = last && last.sessionID === id && (role === "builder" || last.round === run.round) ? last : null;
    const waits = compact || role === "builder" || run.phase !== "REVIEWING" || job ? [] :
      reviewerDependencies(run.workflow, role, reviewers).filter(dep =>
        !currentReport(dep) || !latest.get(dep)?.finished || latest.get(dep)?.cancelled);
    const report = currentReport(role);
    let status = "Queued";
    const failure = job?.cancelled && run.stopFailures?.find(item => item.sessionID === id);
    const stopping = job?.cancelled && !job.finished && (failure || run.stopsPending);
    if (stopping) status = failure ? `Stop unconfirmed: ${clean(failure.reason)}` : "Stop requested";
    else if (report) status = verdicts[report.verdict] ?? "Submitted";
    else if (job?.done && role === "builder" && job.submittedDispatch) status = "Candidate delivered";
    else if (job?.cancelled) status = "Stopped";
    else if (waits.length) status = "Waiting";
    else if (job?.sent) status = role === "builder" ? "Building" : "Reviewing";
    return { role, sessionID: spawned.has(id) ? id : null, status, waits, verdict: report?.verdict ?? null,
      startedAt: job?.startedAt ?? null, endedAt: job?.endedAt ?? null,
      active: Boolean(job?.sent && !job.finished && (!job.cancelled || stopping)) };
  });
  const file = run.plan?.path;
  const relative = file && path.relative(run.directory, file);
  return {
    id: run.id, root: run.root, phase: run.phase, title: clean(run.title || run.id),
    plan: file ? clean(relative.startsWith(`..${path.sep}`) ? file : relative) : null,
    startedAt: run.startedAt ?? null, round: run.round, maxRounds: run.maxRounds,
    endedAt: approved ? run.history?.findLast(entry => entry.phase === "APPROVED")?.at ?? null : null,
    reason: clean(run.reason), questions: run.phase === "CLARIFYING" ? run.planReview?.questions?.length ?? 0 : 0,
    planRequest: run.phase === "CLARIFYING" ? run.planReview?.request ?? null : null,
    planQuestions: run.phase === "CLARIFYING" ? (run.planReview?.questions ?? []).map(clean) : [],
    report: approved ? run.htmlReport.path : null, candidate,
    total: reviewers.length, submitted: reviewers.filter(currentReport).length,
    open: (run.findings ?? []).filter(f => f.status === "open").length,
    resolved: (run.findings ?? []).filter(f => f.status === "resolved").length,
    retries: run.subagentRetriesUsed ?? 0, maxRetries: run.maxSubagentRetries ?? 0,
    recovery: recoveryHint(run),
    rows, signals: compact ? [] : recentSignals(run, approved),
  };
}

function recoveryHint(run) {
  if (run.phase !== "BLOCKED") return "";
  if (run.operatorStop || run.rootStopRequired || run.stopFailures?.length)
    return "Inspect participant stops; retry oc2-swarms interrupt/cancel to confirm the stop.";
  if (!run.plan?.sha256 || !run.plan.content) return "Start a new /swarm --plan <path> run.";
  if (run.round < run.maxRounds) return "Resolve the blocker, then use /swarm-resume.";
  if (run.reportRequest?.candidate === run.candidate?.id && run.candidate &&
      run.reportRequest?.requirements === requirementsDigest(run) && approvedReviews(run))
    return "Use /swarm-resume to retry reporting if the approved candidate is unchanged.";
  return "Use /swarm-continue for one extra round, or /swarm-resume to renew the full allowance.";
}

async function verifyReport(run, artifacts) {
  const { path: file, bytes, sha256: digest } = run.htmlReport;
  const directory = path.join(await fs.realpath(run.directory), ".swarms");
  const record = artifacts.find(item => item.kind === "report" &&
    item.file === `.swarms/${path.basename(file)}` && item.sha256 === digest);
  if (path.dirname(file) !== directory || !record || !(await fs.lstat(directory)).isDirectory())
    throw new Error("Report directory or provenance changed.");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== bytes || (stat.mode & 0o777) !== 0o600 ||
        !matchesIdentity(record.identity, stat) || sha256(await handle.readFile()) !== digest)
      throw new Error("The approved report was replaced or modified.");
  } finally { await handle.close(); }
}

// Limit both dimensions: a large dependency fan-in is split across fragments.
function graphFragments(rows) {
  const fragments = [];
  for (const row of rows) {
    for (let i = 0; i < Math.max(1, row.waits.length); i += 32)
      fragments.push({ ...row, waits: row.waits.slice(i, i + 32) });
  }
  return fragments;
}

export async function registerDeck(ctx, gate, definition) {
  const cache = new Map();
  const read = context => gate.runtime.wait("deck inspect", () => gate.ctx.storage.get(gate.key), undefined, context.signal);
  const liveMember = async (run, sessionID, context) => {
    try {
      const session = await gate.runtime.wait("deck session", () => gate.ctx.session.get({ sessionID }), undefined, context.signal);
      return !session.time?.archived && session.location?.directory === (run.location ?? run.directory) &&
        (sessionID === run.root || session.parentID === run.root);
    } catch (error) {
      if (error?._tag === "SessionNotFoundError") return false;
      throw error;
    }
  };
  const scoped = async (input, context) => {
    const run = await read(context);
    const view = deckSnapshot(run, input.sessionID, input.compact);
    if (!view || !await liveMember(run, run.root, context) ||
        (input.sessionID !== run.root && !await liveMember(run, input.sessionID, context))) return null;
    return { run, view };
  };
  const registration = await ctx.rpc.register(definition, {
    async snapshot(input, context) {
      const key = `${input.sessionID}:${Boolean(input.compact)}`;
      let saved = input.offset && cache.get(key);
      if (saved) {
        if (input.revision !== saved.revision || !await liveMember(saved.run, input.sessionID, context) ||
            (saved.run.root !== input.sessionID && !await liveMember(saved.run, saved.run.root, context))) return null;
      } else {
        const data = await scoped(input, context);
        if (!data || input.offset) return null;
        const fragments = graphFragments(data.view.rows);
        const revision = fragments.length > 32 ? sha256(JSON.stringify(data.view)) : null;
        saved = { run: { root: data.run.root, location: data.run.location ?? data.run.directory },
          view: data.view, fragments, revision };
        if (revision) {
          if (cache.size >= 8) cache.delete(cache.keys().next().value);
          cache.set(key, saved);
        } else cache.delete(key);
      }
      const { run, view, fragments, revision } = saved;
      const offset = input.offset ?? 0;
      const rows = fragments.slice(offset, offset + 32);
      const targets = [...new Set([...rows, ...view.signals].map(item => item.sessionID)
        .filter(id => id && id !== run.root && id !== input.sessionID))];
      const unavailable = new Set(await Promise.all(targets.map(async id =>
        await liveMember(run, id, context) ? null : id)));
      const visible = item => unavailable.has(item.sessionID) ? { ...item, sessionID: null } : item;
      return { ...view, rows: rows.map(visible), signals: view.signals.map(visible), revision,
        next: offset + 32 < fragments.length ? offset + 32 : null };
    },
    async openReport(input, context) {
      const data = await scoped(input, context);
      const current = data?.view;
      if (!current?.report || current.id !== input.runID || current.candidate !== input.candidate)
        throw new Error("The approved report changed; reopen the deck.");
      await verifyReport(data.run, await gate.artifacts());
      await gate.openReport(current.report, context.signal);
      return { path: current.report };
    },
  });
  gate.notifyDeck = root => {
    cache.clear();
    void Promise.resolve().then(() => registration.events.emit("updated", { root })).catch(() => {});
  };
}
