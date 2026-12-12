import path from "node:path";
import { approvedReviews, requiredReviewers, requirementsDigest, sha256 } from "./protocol.js";
import { reviewerDependencies } from "./workflow.js";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { matchesIdentity } from "./file-stat.js";

const verdicts = { approve: "Approved", changes_requested: "Changes requested", blocked: "Blocked" };
const orchestratorStatus = {
  PLAN_REVIEW: "Reviewing plan", CLARIFYING: "Waiting for clarification",
  BUILDING: "Waiting for builder", HANDOFF: "Waiting for builder to finish",
  SELECTING: "Selecting reviewers", REVIEWING: "Waiting for reviewers",
  REVIEW_HANDOFF: "Waiting for reviewers to finish", TRIAGING: "Triaging findings",
  REPORTING: "Preparing report", BLOCKED: "Blocked", CANCELLED: "Cancelled", APPROVED: "Approved",
};
const phaseNames = {
  PLAN_REVIEWED: "Plan reviewed", HANDOFF: "Builder delivered candidate",
  REVIEWERS_SELECTED: "Reviewers selected", TRIAGING: "Triaging findings",
  TRIAGED: "Findings triaged", REPORTING: "Preparing report",
  BLOCKED: "Run blocked", CANCELLED: "Run cancelled", APPROVED: "HTML report ready",
  SUBAGENT_RETRY: "Retrying assignment", REPORT_RECOVERY: "Recovering reviewer report",
  ROUND_BUDGET_EXTENDED: "Review round allowance renewed", DISPATCH_REJECTED: "Dispatch rejected",
  REPORT_RECOVERY_REPORT: "Recovery report submitted", REPORT_RECOVERY_FINISHED: "Report recovery finished",
};
const clean = value => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 512);

function runSignals(run, reportReady) {
  const signals = [];
  const add = (id, at, role, sessionID, label) => {
    if (Number.isFinite(at)) signals.push({ id, at, role, sessionID: sessionID ?? null, label: clean(label) });
  };
  add("enrolled", run.startedAt, "orchestrator", run.root, "Plan enrolled");
  for (const [index, entry] of (run.history ?? []).entries()) {
    const phase = phaseNames[entry.phase] ?? (entry.clarification !== undefined ? "Clarification recorded" : null);
    if (!phase) continue;
    const role = entry.role ?? (entry.phase === "HANDOFF" ? "builder" : "orchestrator");
    const job = run.jobs.find(job => job.id === entry.dispatch);
    const sessionID = role === "orchestrator" ? run.root : job?.sessionID ??
      run.jobs.findLast(job => job.role === role && job.created <= entry.at)?.sessionID;
    const label = entry.phase === "APPROVED" && (!reportReady || entry.candidate !== run.candidate?.id)
      ? "Reviews approved" : phase;
    add(`history:${index}`, entry.at, role, sessionID, entry.decision === "clarify" ? "Plan question pending" : label);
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
      add(`report:${job.id}`, at, job.role, job.sessionID,
        `${verdicts[verdict] ?? verdict}${findings ? ` · ${findings} finding${findings === 1 ? "" : "s"}` : ""}`);
    }
  }
  for (const batch of batches.values()) {
    const first = batch[0];
    const id = `batch:${first.id}`;
    if (batch.length === 1) add(id, first.startedAt, first.role, first.sessionID, "Assignment started");
    else add(id, Math.max(...batch.map(job => job.startedAt)), "orchestrator", run.root,
      `Dispatched ${batch.length} reviewers`);
  }
  return signals.sort((a, b) => a.at - b.at);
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
    if (role === "orchestrator") {
      let waits = [];
      if (!compact && ["BUILDING", "HANDOFF"].includes(run.phase)) waits = ["builder"];
      if (!compact && ["REVIEWING", "REVIEW_HANDOFF"].includes(run.phase))
        waits = reviewers.filter(reviewer => !currentReport(reviewer) || !latest.get(reviewer)?.finished);
      return { role, sessionID: run.root, waits,
        status: approved ? "Report ready" : orchestratorStatus[run.phase] ?? "Coordinating" };
    }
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
    startedAt: run.startedAt ?? null, round: run.round, maxRounds: run.maxRounds, supportsInitialPlan: true,
    endedAt: approved || run.phase === "CANCELLED" ? run.history?.findLast(entry => entry.phase === run.phase)?.at ?? null : null,
    reason: clean(run.reason), questions: run.phase === "CLARIFYING" ? run.planReview?.questions?.length ?? 0 : 0,
    planRequest: run.phase === "CLARIFYING" ? run.planReview?.request ?? null : null,
    planQuestions: run.phase === "CLARIFYING" ? (run.planReview?.questions ?? []).map(clean) : [],
    report: approved ? run.htmlReport.path : null, candidate,
    total: reviewers.length, submitted: reviewers.filter(currentReport).length,
    open: (run.findings ?? []).filter(f => f.status === "open").length,
    resolved: (run.findings ?? []).filter(f => f.status === "resolved").length,
    retries: run.subagentRetriesUsed ?? 0, maxRetries: run.maxSubagentRetries ?? 0,
    recovery: recoveryHint(run),
    rows, signals: compact ? [] : runSignals(run, approved),
  };
}

function recoveryHint(run) {
  if (run.phase !== "BLOCKED") return "";
  if (run.operatorStop || run.rootStopRequired || run.stopFailures?.length)
    return "Use /swarm-resume in the root TUI to confirm the stop and resume.";
  if (!run.plan?.sha256 || !run.plan.content) return "Start a new /swarm --plan <path> run.";
  if (run.round < run.maxRounds) return "Resolve the blocker, then use /swarm-resume.";
  if (run.reportRequest?.candidate === run.candidate?.id && run.candidate &&
      run.reportRequest?.requirements === requirementsDigest(run) && approvedReviews(run))
    return "Use /swarm-resume to retry reporting if the approved candidate is unchanged.";
  return "Use /swarm-resume to renew the full allowance.";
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
  const signalPrefix = id => `${gate.key}/${id}/deck-signals/`;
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
      const pageKey = revision => `${input.sessionID}:${Boolean(input.compact)}:${Boolean(input.latestSignal)}:${revision}`;
      let saved;
      if (input.offset) {
        saved = cache.get(pageKey(input.revision));
        if (!saved || !await liveMember(saved.run, input.sessionID, context) ||
            (saved.run.root !== input.sessionID && !await liveMember(saved.run, saved.run.root, context))) return null;
      } else {
        const data = await scoped(input, context);
        if (!data) return null;
        if (!input.compact || input.latestSignal) {
          if (input.compact) data.view.signals = runSignals(data.run, Boolean(data.view.report)).slice(-1);
          let after;
          do {
            const page = await gate.runtime.wait("deck signals", () => gate.ctx.storage.scan({
              prefix: signalPrefix(data.run.id), ...(after ? { after } : {}), limit: 128,
            }), undefined, context.signal);
            data.view.signals.push(...page.entries.map(entry => entry.value));
            if (input.compact) data.view.signals = data.view.signals.sort((a, b) => a.at - b.at).slice(-1);
            after = page.next;
          } while (after);
        }
        if (!input.compact) {
          // Send the suffix only when the client's entire prefix still matches.
          // Late native events and edits to dispatch batches can change older rows.
          const signals = data.view.signals;
          signals.sort((a, b) => a.at - b.at);
          const digest = entries => sha256(JSON.stringify([data.run.id, entries]));
          const count = input.signalCount ?? 0;
          data.view.signalDigest = digest(signals);
          data.view.signalBase = 0;
          if (count > 0 && count <= signals.length && input.signalDigest ===
              (count === signals.length ? data.view.signalDigest : digest(signals.slice(0, count)))) {
            data.view.signalBase = count;
            data.view.signals = signals.slice(count);
          }
        }
        const fragments = graphFragments(data.view.rows);
        const revision = Math.max(fragments.length, data.view.signals.length) > 32 ? sha256(JSON.stringify(data.view)) : null;
        saved = { run: { root: data.run.root, location: data.run.location ?? data.run.directory },
          view: data.view, fragments, revision };
        if (revision) {
          const key = pageKey(revision);
          if (!cache.has(key) && cache.size >= 8) cache.delete(cache.keys().next().value);
          cache.set(key, saved);
        }
      }
      const { run, view, fragments, revision } = saved;
      const offset = input.offset ?? 0;
      const rows = fragments.slice(offset, offset + 32);
      const signals = view.signals.slice(offset, offset + 32);
      const targets = [...new Set([...rows, ...signals].map(item => item.sessionID)
        .filter(id => id && id !== run.root && id !== input.sessionID))];
      const unavailable = new Set(await Promise.all(targets.map(async id =>
        await liveMember(run, id, context) ? null : id)));
      const visible = item => unavailable.has(item.sessionID) ? { ...item, sessionID: null } : item;
      return { ...view, rows: rows.map(visible), signals: signals.map(visible), revision,
        next: offset + 32 < Math.max(fragments.length, view.signals.length) ? offset + 32 : null };
    },
    async initialPlan(input, context) {
      const run = await read(context);
      if (!run || run.id !== input.runID || input.sessionID !== run.root || !run.plan?.content ||
          !await liveMember(run, run.root, context)) return null;
      return { content: run.plan.content };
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
  // Native attention can arrive while the workflow lock is waiting on a
  // permission. Store by host event ID, independently of the controller queue.
  gate.recordDeckAttention = async (event, signal) => {
    const sessionID = event.type === "permission.asked" ? event.data.sessionID : event.data.form.sessionID;
    const run = await read({ signal });
    if (!run || event.location?.directory !== (run.location ?? run.directory) || event.created < run.startedAt ||
        ["APPROVED", "CANCELLED"].includes(run.phase)) return;
    const role = sessionID === run.root ? "orchestrator" : run.jobs.findLast(job => job.sessionID === sessionID)?.role;
    if (!role) return;
    await gate.runtime.wait("deck attention write", () => ctx.storage.set(signalPrefix(run.id) + event.id,
      { id: event.id, at: event.created, role, sessionID,
        label: event.type === "permission.asked" ? "Requested permission" : "Asked a question" }), undefined, signal);
    gate.notifyDeck(run.root);
  };
}
