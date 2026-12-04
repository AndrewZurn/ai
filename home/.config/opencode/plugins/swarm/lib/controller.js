import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  candidate, inputs, report, requireThat, requiredReviewers, requirementsDigest,
  terminal, triage, uiReviewer, validate, validateExecutiveSummary,
} from "./protocol.js";
import { snapshot, trackedFiles } from "./snapshot.js";
import { files, skills, uniqueFiles, uniqueSkills } from "./attachments.js";
import { recoverReportTemps, writeReport } from "./html-report.js";
import { openReport } from "./browser.js";
import { readPlan } from "./plan.js";
import { readWorkflow, reviewerDependencies, validateWorkflow } from "./workflow.js";
import { ControllerRuntime } from "./runtime.js";
import { contextPage, contextReference, packet } from "./views.js";
import { validateCandidateIgnore } from "./candidate-ignore.js";
import { runTitle } from "./titles.js";
import { reportOnlyInstructions } from "./instructions.js";
import {
  diagnosticText, errorEvidence, failureKind, PlanReadError, policyEvidence,
} from "./plan-diagnostics.js";

const id = prefix => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const maxMismatchPaths = 20;

function snapshotChanges(previous, current, contentOnly = false) {
  if (!previous || !current) return [];
  const changes = [];
  if (!contentOnly && previous.head !== current.head) changes.push({ kind: "HEAD" });
  if (!contentOnly && previous.index !== current.index) changes.push({ kind: "index" });
  // A committed deletion and an unstaged deletion have the same file contents.
  const entries = manifest => (manifest.files ?? [])
    .filter(file => !contentOnly || file.kind !== "deleted").map(file => [file.path, file]);
  const before = new Map(entries(previous));
  const after = new Map(entries(current));
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(file);
    const next = after.get(file);
    if (!old) changes.push({ kind: "added", path: file });
    else if (!next) changes.push({ kind: "deleted", path: file });
    else {
      if (old.mode !== next.mode) changes.push({ kind: "mode", path: file });
      if (old.kind !== next.kind || old.digest !== next.digest)
        changes.push({ kind: "content", path: file });
    }
    if (changes.length >= maxMismatchPaths) break;
  }
  return changes;
}

function mismatchSummary(changes) {
  if (!changes.length) return "File-level details are unavailable.";
  const summary = changes.map(change =>
    change.path ? `${change.kind}: ${change.path}` : `${change.kind} changed`);
  return `${summary.join("; ")}${changes.length === maxMismatchPaths ? "; further changes omitted" : ""}`;
}

export class SwarmController {
  constructor(ctx, directory, options = {}) {
    this.directory = directory;
    this.key = `runs/${createHash("sha256").update(directory).digest("hex")}/active`;
    this.runtime = new ControllerRuntime(this.key, options.operationTimeout);
    this.ctx = this.runtime.context(ctx);
    this.snapshot = options.snapshot ?? snapshot;
    this.now = options.now ?? Date.now;
    this.maxRounds = options.maxRounds ?? 5;
    this.maxSubagentRetries = options.maxSubagentRetries === undefined ? 3 : options.maxSubagentRetries;
    this.timeout = options.timeout ?? 30 * 60 * 1000;
    this.writeReport = options.writeReport ?? writeReport;
    this.openReport = options.openReport ?? openReport;
    this.readPlan = options.readPlan ?? readPlan;
    this.planAuthorizations = new Map();
    // Invalid edits must reject new enrollment, not disable recovery/status for
    // an existing run whose workflow is already saved in durable storage.
    try {
      this.workflow = validateWorkflow(options.workflow ?? (options.readWorkflow ?? readWorkflow)());
    } catch (error) {
      this.workflowError = error;
    }
    try {
      this.candidateIgnore = validateCandidateIgnore(options.candidateIgnore);
    } catch (error) {
      this.candidateIgnoreError = error;
    }
    requireThat(Number.isInteger(this.maxRounds) && this.maxRounds > 0 &&
      Number.isSafeInteger(this.maxSubagentRetries) && this.maxSubagentRetries >= 0 &&
      Number.isFinite(this.timeout) && this.timeout > 0, "Invalid swarm limits.");
  }

  async locked(action, signal, enrollment = false) {
    return this.runtime.locked(async () => {
      const stored = await this.ctx.storage.get(this.key);
      this.run = stored ? structuredClone(stored) : null;
      this.runtime.bind(enrollment ? null : this.run?.id);
      return action();
    }, signal);
  }

  close() {
    this.runtime.close();
  }

  async save() {
    await this.ctx.storage.set(this.key, this.run);
  }

  async fingerprint(directory, options = {}) {
    const artifacts = await this.artifacts();
    if (artifacts.some(entry => entry.kind === "temporary")) {
      const protectedPaths = await trackedFiles(directory);
      for (const file of options.reviewedPaths ?? []) protectedPaths.add(file);
      await recoverReportTemps(directory, {
        artifacts, tracked: protectedPaths,
        record: entry => this.recordArtifact(entry),
      });
    }
    const artifactsNow = await this.artifacts();
    return this.runtime.wait("candidate fingerprint",
      () => this.snapshot(directory, artifactsNow, {
        candidateIgnore: this.run?.candidateIgnore ?? [], ...options,
      }));
  }

  async artifacts() {
    return await this.ctx.storage.get(`${this.key}/artifacts`) ?? [];
  }

  async recordArtifact(entry) {
    const artifacts = (await this.artifacts()).filter(record => record.file !== entry.file);
    if (!entry.remove) artifacts.push(entry);
    await this.ctx.storage.set(`${this.key}/artifacts`, artifacts);
  }

  role(sessionID) {
    if (!this.run) return null;
    if (sessionID === this.run.root) return "orchestrator";
    return Object.keys(this.run.sessions).find(role => this.run.sessions[role] === sessionID) ?? null;
  }

  async authorize(sessionID, expected, historical = false) {
    const role = this.role(sessionID);
    requireThat(role && expected.includes(role), "This session cannot perform this transition.");
    const session = await this.ctx.session.get({ sessionID });
    requireThat((historical && role === "orchestrator") || session.agent === role,
      "The registered session's agent has changed.");
    requireThat(session.location?.directory === this.run.location,
      "A managed session moved to another location.");
    requireThat(role === "orchestrator" || session.parentID === this.run.root,
      "Reviewer/builder session does not belong to this orchestrator.");
    return session;
  }

  job(role) {
    return this.run.jobs.findLast(job => job.role === role);
  }

  async messages(sessionID, type) {
    return [...await this.ctx.session.context({ sessionID })].reverse()
      .filter(message => !type || message.type === type);
  }

  async outcome(job) {
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    if (session.time.busy > (session.time.idle ?? 0)) return;
    // Record the previous idle ID before admitting each prompt. Sessions are
    // never reused while still running, so a different durable idle marker
    // belongs to this turn even if compaction removed the original prompt.
    const idle = (await this.messages(job.sessionID, "idle"))[0];
    if (job.sent && idle?.id !== job.priorIdleID) return idle;
  }

  async retryParticipant(job, completion) {
    // Never repeat committed submissions or mistake a user stop for an error.
    const error = completion.error;
    const transientStatus = error?.status === 408 || error?.status === 429 ||
      (error?.status >= 500 && error?.status <= 599);
    const stopped = /abort|cancel|interrupt|permission|denied|auth/i.test(error?.type ?? "");
    const permanentStatus = error?.status >= 400 && error?.status < 500 && !transientStatus;
    if (job.kind === "report_only" || job.done || stopped || permanentStatus ||
      (completion.outcome === "interrupted" && !transientStatus)) return false;
    // Legacy runs keep their original fail-closed behavior. Limits are frozen
    // at enrollment and resume never replenishes the shared budget.
    const used = this.run.subagentRetriesUsed ?? 0;
    if (used >= (this.run.maxSubagentRetries ?? 0)) return false;
    if (this.runtime.pending(job.sessionID).length) return false;
    await this.authorize(job.sessionID, [job.role]);
    await this.authorizeReviewers([job.role]);
    await this.checkCandidate();
    if (terminal(this.run.phase) || this.now() >= job.deadline) return false;
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    if (session.time.busy > (session.time.idle ?? 0) ||
      this.runtime.pending(job.sessionID).length) return false;
    job.finished = true;
    job.cancelled = true;
    job.completionID = completion.id;
    job.failure = {
      outcome: completion.outcome,
      ...(error ? { type: diagnosticText(error.type, 128),
        message: diagnosticText(error.message, 600), status: error.status } : {}),
    };
    this.run.subagentRetriesUsed = used + 1;
    await this.enqueue(job.role);
    const retry = this.job(job.role);
    retry.retryOf = job.id;
    retry.deadline = job.deadline;
    retry.text += `\nExecution retry ${used + 1}/${this.run.maxSubagentRetries}: the previous turn ${completion.outcome}. Continue from the saved ledger and current files; preserve partial work and do not repeat external side effects.`;
    this.run.history.push({
      at: this.now(), phase: "SUBAGENT_RETRY", role: job.role,
      dispatch: job.id, retryDispatch: retry.id, attempt: used + 1,
      reason: `${job.role} ${completion.outcome}.`, error: job.failure,
    });
    // Reserve budget and the replacement prompt together before any dispatch.
    await this.save();
    return true;
  }

  async recoverReport(job, completion) {
    if (this.run.reportRecoveryEnabled !== true || this.run.phase !== "REVIEWING" ||
      !requiredReviewers(this.run).includes(job.role) || job.done ||
      this.run.reports[job.role] || this.run.operatorStop || this.run.rootStopRequired ||
      job.candidate !== this.run.candidate?.id || job.requirements !== this.requirementsDigest() ||
      this.run.jobs.some(previous => previous.role === job.role &&
        previous.candidate === job.candidate && previous.kind === "report_only")) return false;
    requireThat(this.runtime.pending(job.sessionID).length === 0,
      `${job.role} has an unsettled admission; stop it before report-only recovery.`);
    await this.authorize(job.sessionID, [job.role]);
    await this.authorizeReviewers([job.role]);
    await this.checkCandidate();
    if (terminal(this.run.phase)) return false;
    if (this.now() >= job.deadline) {
      await this.block(`${job.role} exceeded its deadline before report-only recovery.`);
      return false;
    }
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    requireThat(!(session.time.busy > (session.time.idle ?? 0)) &&
      this.runtime.pending(job.sessionID).length === 0,
    `${job.role} is busy or has an unsettled admission; stop it before report-only recovery.`);
    job.finished = true;
    job.completionID = completion.id;
    await this.enqueue(job.role, "report_only");
    const recovery = this.job(job.role);
    recovery.reportRecoveryOf = job.id;
    recovery.deadline = job.deadline;
    recovery.text = [
      `Swarm run ${this.run.id}. Role: ${job.role}. Candidate: ${job.candidate}.`,
      reportOnlyInstructions,
      `Original deadline: ${new Date(job.deadline).toISOString()}.`,
      `Context reference: ${JSON.stringify(contextReference(this.run))}.`,
    ].join("\n\n");
    this.run.history.push({
      at: this.now(), phase: "REPORT_RECOVERY", role: job.role,
      candidate: job.candidate, dispatch: job.id, recoveryDispatch: recovery.id,
      reason: "Reviewer execution succeeded without a structured report.",
    });
    // Persist the allowance and outbox together, before admitting a new turn.
    await this.save();
    return true;
  }

  async enqueue(role, kind = role === "orchestrator" ? "notification" : "work") {
    const sessionID = role === "orchestrator" ? this.run.root : this.run.sessions[role];
    const previous = this.job(role);
    const priorIdleID = previous
      ? (await this.messages(sessionID, "idle"))[0]?.id ?? previous.completionID ?? null
      : null;
    this.run.jobs.push({
      role, kind, sessionID, round: this.run.round, id: id("msg"), text: role === "orchestrator" &&
        !["triage", "html_report", "plan_review", "selection"].includes(kind)
        ? `Swarm: ${this.run.phase}. Call swarm_status and report the authoritative outcome. ${this.run.reason ?? ""}`
        : packet(this.run, role),
      ...(kind === "notification" && this.run.phase === "BLOCKED" && this.run.blockCause
        ? { blockCauseID: this.run.blockCause.id } : {}),
      sent: false, done: false, priorIdleID,
      ...(requiredReviewers(this.run).includes(role) ? {
        candidate: this.run.candidate?.id, requirements: this.requirementsDigest(),
      } : {}),
      created: this.now(), deadline: this.now() + this.timeout,
    });
  }

  async requestTriage() {
    const fingerprint = await this.fingerprint(this.directory);
    this.run.phase = "TRIAGING";
    this.run.triage = null;
    this.run.triageRequest = {
      id: id("triage"), candidate: this.run.candidate.id, digest: fingerprint.digest,
      manifest: fingerprint.manifest,
    };
    this.run.history.push({
      at: this.now(), phase: "TRIAGING", request: this.run.triageRequest,
    });
    await this.enqueue("orchestrator", "triage");
  }

  async dispatchReviews() {
    this.run.phase = "REVIEWING";
    await this.dispatchReadyReviews();
  }

  async dispatchReadyReviews() {
    const participants = requiredReviewers(this.run);
    for (const reviewer of participants) {
      if (this.job(reviewer)?.round === this.run.round) continue;
      const ready = reviewerDependencies(this.run.workflow, reviewer, participants).every(role => {
        const job = this.job(role);
        return this.run.reports[role]?.candidate === this.run.candidate.id &&
          job?.round === this.run.round && job.done && job.finished && !job.cancelled;
      });
      if (ready) await this.enqueue(reviewer);
    }
  }

  async authorizeReviewers(roles) {
    for (const role of roles) {
      await this.ctx.agent.get({ agentID: role });
      await this.ctx.permission.assert({
        sessionID: this.run.root, agent: "orchestrator", action: "subagent", resources: [role],
      });
    }
  }

  async requestSelection() {
    const specialists = Object.values(this.run.workflow?.reviewers ?? {}).some(entry => !entry.required);
    if (!specialists) {
      await this.authorizeReviewers(requiredReviewers(this.run));
      await this.checkCandidate();
      if (this.run.phase === "HANDOFF") await this.dispatchReviews();
      return;
    }
    this.run.phase = "SELECTING";
    this.run.selectionRequest = {
      id: id("select"), candidate: this.run.candidate.id, requirements: this.requirementsDigest(),
    };
    await this.enqueue("orchestrator", "selection");
  }

  async selectReviewers(input) {
    requireThat(this.run.phase === "SELECTING", "The run is not accepting reviewer selection.");
    requireThat(input.request === this.run.selectionRequest.id &&
      input.candidate === this.run.candidate.id &&
      this.run.selectionRequest.requirements === this.requirementsDigest(), "Stale reviewer selection.");
    const specialists = Object.entries(this.run.workflow.reviewers)
      .filter(([, entry]) => !entry.required).map(([role]) => role);
    const roles = input.decisions.map(decision => decision.reviewer);
    requireThat(new Set(roles).size === roles.length && roles.length === specialists.length &&
      specialists.every(role => roles.includes(role)),
    "Select invoke/skip exactly once for every specialist, and no mandatory or unknown reviewers.");
    for (const decision of input.decisions) {
      requireThat(decision.action === "invoke" || !this.run.selectedReviewers.includes(decision.reviewer),
        "Previously selected specialists remain required for all repair rounds.");
    }
    await this.authorizeReviewers([...new Set([
      ...requiredReviewers(this.run),
      ...input.decisions.filter(decision => decision.action === "invoke").map(decision => decision.reviewer),
    ])]);
    // A permission prompt can outlive the candidate or this turn's deadline.
    await this.checkCandidate();
    requireThat(this.run.phase === "SELECTING", "The run is not accepting reviewer selection.");
    if (this.now() >= this.job("orchestrator").deadline) {
      await this.block("Orchestrator reviewer selection finished after its deadline.");
      return;
    }
    // Validate and authorize the complete selection before changing durable state.
    for (const { reviewer, action } of input.decisions) {
      if (action === "invoke" && !this.run.selectedReviewers.includes(reviewer)) {
        this.run.selectedReviewers.push(reviewer);
        this.run.sessions[reviewer] = id("ses");
      }
    }
    this.run.candidate.reviewers = requiredReviewers(this.run);
    this.run.candidate.selection = input.decisions;
    this.run.history.push({ at: this.now(), phase: "REVIEWERS_SELECTED", ...input });
    this.job("orchestrator").done = true;
    this.job("orchestrator").finished = true;
    await this.dispatchReviews();
  }

  requirementsDigest() {
    return requirementsDigest(this.run);
  }

  observePlanPermission(event) {
    const pending = this.planAuthorizations.get(event.metadata?.swarmPlanRead);
    if (!pending || event.sessionID !== pending.sessionID || event.action !== "read" ||
      event.resources.length !== 1 || event.resources[0] !== pending.path) return;
    // This is only the decision seen at entry to this plugin's hook. Configured
    // denies bypass hooks, and later hooks/policies can still change the result.
    pending.hook = { observed: true, point: "swarm-hook-entry", effect: event.effect };
  }

  // Enrollment is the only disk read of the plan. Every later operation uses
  // run.plan's durable text/hash, even if the source disappears or access changes.
  async loadPlan(reference, sessionID) {
    const diagnostic = {
      id: id("plan_read"), at: this.now(), trigger: "enrollment",
      run: null, phase: "ENROLLMENT",
      sessionID, agent: "orchestrator", action: "read",
      reference: path.resolve(this.directory, reference), path: null,
      hook: { observed: false }, attribution: "unknown",
    };
    let stage = "resolve";
    this.planAuthorizations.set(diagnostic.id, diagnostic);
    try {
      return await this.readPlan(this.directory, reference, async file => {
        diagnostic.path = file;
        stage = "authorize";
        await this.ctx.permission.assert({
          sessionID, agent: "orchestrator", action: "read", resources: [file],
          metadata: { swarmPlanRead: diagnostic.id, operation: diagnostic.trigger,
            run: diagnostic.run, phase: diagnostic.phase },
        });
        stage = "read";
      });
    } catch (error) {
      // Do not commit from a cancelled/unloaded transaction, even if the SDK
      // reports a generic error or ignores its cancellation signal.
      this.runtime.guard();
      const cause = error instanceof PlanReadError ? error.cause : error;
      diagnostic.stage = error instanceof PlanReadError ? error.stage : stage;
      diagnostic.kind = failureKind(cause, diagnostic.stage);
      diagnostic.error = errorEvidence(cause) ?? { name: "UnknownThrownValue" };
      try {
        if (diagnostic.stage === "authorize") {
          const signal = AbortSignal.timeout(1000);
          const evidence = await Promise.allSettled([
            this.ctx.session.get({ sessionID }, { signal }),
            this.ctx.agent.get({ agentID: "orchestrator" }, { signal }),
          ]);
          this.runtime.guard();
          diagnostic.policy = {
            capturedAfterFailure: true,
            session: evidence[0].status === "fulfilled"
              ? policyEvidence(evidence[0].value.permissions) : { available: false },
            agent: evidence[1].status === "fulfilled"
              ? policyEvidence(evidence[1].value.permissions) : { available: false },
            savedApprovals: "Not exposed by the documented plugin inspection API.",
            limitation: "Policy snapshots are not proof of the winning rule; final hook/policy attribution is unavailable.",
          };
        }
      } catch {
        this.runtime.guard();
        diagnostic.policy = { available: false };
      }
      // The error evidence is an allowlist, never the original error/config.
      // Canonical and requested paths are useful but must be bounded as well.
      diagnostic.reference = diagnosticText(diagnostic.reference, 1024);
      diagnostic.path = diagnosticText(diagnostic.path, 1024) ?? null;
      this.lastPlanFailure = diagnostic;
      try {
        await this.ctx.storage.set(`${this.key}/planFailure`, diagnostic);
      } catch {
        this.runtime.guard();
      }
      // Keep typed permission rejection/interruption semantics at the SDK
      // boundary. The persisted record supplies detail without mutating errors.
      throw error;
    } finally {
      this.planAuthorizations.delete(diagnostic.id);
    }
  }

  async enrollmentDiagnostic(sessionID, signal) {
    return this.locked(async () => {
      const diagnostic = await this.ctx.storage.get(`${this.key}/planFailure`);
      // Enrollment restores the prior agent on failure, so ownership is the
      // recorded caller and location, not an orchestrator role or active run.
      requireThat(diagnostic?.sessionID === sessionID,
        "No failed enrollment diagnostic belongs to this session.");
      const session = await this.ctx.session.get({ sessionID });
      requireThat(session.location?.directory === this.directory,
        "The enrollment session moved to another location.");
      return diagnostic;
    }, signal);
  }

  async requestPlan(dispatch = true) {
    for (const job of this.run.jobs.filter(job => job.role === "orchestrator" && !job.done)) {
      job.done = true;
      job.cancelled = true;
    }
    this.run.phase = "PLAN_REVIEW";
    this.run.planReview = {
      request: id("plan"), requirements: this.requirementsDigest(),
      questions: this.run.planReview?.questions ?? [],
      answers: this.run.planReview?.answers ?? [],
    };
    await this.enqueue("orchestrator", "plan_review");
    // An admitted clarification already starts a root turn. Do not queue a
    // second prompt from inside its admission hook.
    if (!dispatch) this.job("orchestrator").sent = true;
  }

  async acceptPlan(input) {
    requireThat(["PLAN_REVIEW", "CLARIFYING"].includes(this.run.phase), "The run is not accepting plan review.");
    requireThat(input.request === this.run.planReview.request &&
      this.run.planReview.requirements === this.requirementsDigest(), "Stale plan review request.");
    const pending = this.run.planReview.questions;
    const answered = input.answers.map(answer => answer.question);
    requireThat(new Set(answered).size === answered.length && answered.length === pending.length &&
      pending.every(question => answered.includes(question)), "Answer every pending plan question exactly once.");
    requireThat(new Set(input.questions).size === input.questions.length &&
      (input.decision === "ready" ? input.questions.length === 0 : input.questions.length > 0),
    "Ready requires no new questions; clarify requires specific unique questions.");
    this.run.planReview.answers.push(...input.answers);
    if (input.answers.length) {
      this.run.requirements += `\n\nPlan clarification answers:\n${JSON.stringify(input.answers)}`;
    }
    this.run.planReview.questions = input.questions;
    this.run.planReview.requirements = this.requirementsDigest();
    this.run.history.push({ at: this.now(), phase: "PLAN_REVIEWED", ...input });
    this.job("orchestrator").done = true;
    this.job("orchestrator").finished = true;
    if (input.decision === "clarify") {
      this.run.phase = "CLARIFYING";
      this.run.planReview.request = id("plan");
    } else {
      this.run.planReview.approved = this.requirementsDigest();
      if (this.run.findings.some(finding => finding.status === "open") ||
        Object.values(this.run.reports).some(report => report.verdict === "changes_requested")) {
        await this.requestTriage();
      } else {
        this.run.phase = "BUILDING";
        this.run.reports = {};
        await this.enqueue("builder");
      }
    }
  }

  approvedReviews() {
    return this.run.candidate && requiredReviewers(this.run).every(role =>
      this.run.reports[role]?.verdict === "approve" &&
      this.run.reports[role].candidate === this.run.candidate.id) &&
      !this.run.findings.some(finding => finding.status === "open");
  }

  async requestReport() {
    requireThat(this.approvedReviews(), "HTML reporting requires all required matching reviewer approvals.");
    this.run.phase = "REPORTING";
    this.run.reportRequest = {
      id: id("html"), candidate: this.run.candidate.id,
      requirements: this.requirementsDigest(), created: this.now(),
    };
    this.run.reportDraft = null;
    this.run.reportError = null;
    this.run.htmlReport = null;
    this.run.history.push({
      at: this.now(), phase: "REPORTING", candidate: this.run.candidate.id,
      request: this.run.reportRequest.id,
    });
    await this.enqueue("orchestrator", "html_report");
  }

  async renderReport(input, signal) {
    signal?.throwIfAborted();
    requireThat(["REPORTING", "APPROVED"].includes(this.run.phase),
      "The run is not accepting an HTML report.");
    requireThat(input.request === this.run.reportRequest?.id &&
      input.candidate === this.run.candidate.id &&
      this.run.reportRequest.requirements === this.requirementsDigest(),
    "Stale HTML report request or candidate.");
    requireThat(this.approvedReviews(), "HTML reporting requires all required matching reviewer approvals.");
    validateExecutiveSummary(this.run, input);
    if (this.run.reportDraft) {
      requireThat(JSON.stringify(this.run.reportDraft) === JSON.stringify(input),
        "The report narrative is already recorded; retry with the same content.");
    }
    if (this.run.phase === "APPROVED" && this.run.htmlReport?.request === input.request) return;
    this.run.reportDraft = input;
    await this.save(); // Freeze the narrative and generation time before file I/O.
    let artifact;
    try {
      signal?.throwIfAborted();
      artifact = await this.writeReport(structuredClone(this.run), input, {
        artifacts: await this.artifacts(), record: entry => this.recordArtifact(entry),
      });
      signal?.throwIfAborted();
    } catch (error) {
      this.run.reportError = error.message;
      await this.save();
      throw error;
    }
    await this.checkCandidate();
    if (this.run.phase !== "REPORTING") return;
    if (this.now() >= this.job("orchestrator").deadline) {
      await this.block("Orchestrator HTML reporting finished after its deadline.");
      return;
    }
    this.run.htmlReport = { ...artifact, request: input.request, browser: { state: "requested" } };
    this.run.reportError = null;
    this.run.phase = "APPROVED";
    this.job("orchestrator").done = true;
    this.job("orchestrator").finished = true;
    this.run.history.push({
      at: this.now(), phase: "APPROVED", candidate: this.run.candidate.id, report: artifact.path,
    });
    // At-most-once launch attempt: a retry must not open duplicate browser tabs.
    await this.save();
    try {
      await this.openReport(artifact.path, signal);
      this.run.htmlReport.browser = { state: "opened" };
    } catch (error) {
      this.run.htmlReport.browser = { state: "failed", error: error.message };
    }
    await this.save();
  }

  async stopParticipants({ rootInboxConfirmed = false } = {}) {
    if (this.runtime.pending(this.run.root).length) this.run.rootStopRequired = true;
    const participants = [...new Set(this.run.jobs
      .filter(job => job.role !== "orchestrator").map(job => job.sessionID)
      .concat(this.run.rootStopRequired ? [this.run.root] : []))];
    const results = await Promise.allSettled(participants.map(async sessionID => {
      requireThat(this.runtime.pending(sessionID).length === 0,
        `Session ${sessionID} has an unsettled admission; retry stopping it after the request settles.`);
      let session;
      try {
        session = await this.ctx.session.get({ sessionID });
      } catch (error) {
        if (error?._tag === "SessionNotFoundError") return;
        throw error;
      }
      if (sessionID === this.run.root) {
        // A root tool may be the caller. Do not deadlock by interrupting its own
        // turn: the operator must interrupt the root before retrying recovery.
        requireThat(!(session.time.busy > (session.time.idle ?? 0)),
          "The orchestrator has an uncertain admission; interrupt its session before retrying.");
        requireThat(rootInboxConfirmed,
          "The orchestrator inbox is unconfirmed; use oc2-swarms interrupt/cancel to clear queued input.");
        this.run.rootStopRequired = false;
        return;
      }
      await this.ctx.session.interrupt({ sessionID, resume: false });
      requireThat(this.runtime.pending(sessionID).length === 0,
        `Session ${sessionID} has an unsettled admission; retry stopping it after the request settles.`);
      const stopped = await this.ctx.session.get({ sessionID });
      requireThat(!(stopped.time.busy > (stopped.time.idle ?? 0)),
        `Session ${sessionID} is still running.`);
    }));
    return results.flatMap((result, index) => result.status === "rejected"
      ? [{ sessionID: participants[index], reason: result.reason?.message ?? String(result.reason) }]
      : []);
  }

  async block(reason, phase = "BLOCKED", notify = true) {
    const wasBlocked = this.run.phase === "BLOCKED";
    const priorReason = this.run.reason;
    this.run.phase = phase;
    this.run.reason = reason;
    if (phase === "BLOCKED" && (!wasBlocked || !this.run.blockCause)) {
      this.run.blockCause = {
        id: id("block"), at: this.now(), reason: wasBlocked ? priorReason ?? reason : reason,
        candidate: this.run.candidate?.id ?? null, notify,
      };
    }
    if (phase === "BLOCKED" && !notify && this.run.blockCause) {
      this.run.blockCause.notify = false;
    }
    const blockCauseID = phase === "BLOCKED" ? this.run.blockCause?.id : null;
    const hasBlockNotice = this.run.jobs.some(job =>
      job.role === "orchestrator" && job.kind === "notification" &&
      job.blockCauseID === blockCauseID && !job.cancelled);
    this.run.history.push({
      at: this.now(), phase, reason, candidate: this.run.candidate, reports: this.run.reports,
    });
    // Persist the failure before cancellation: late reports can never approve.
    for (const job of this.run.jobs) {
      if (hasBlockNotice && job.blockCauseID === blockCauseID) continue;
      job.done = true;
      job.cancelled = true;
    }
    if (this.runtime.pending(this.run.root).length) this.run.rootStopRequired = true;
    const root = notify && !hasBlockNotice && !this.run.rootStopRequired
      ? await this.ctx.session.get({ sessionID: this.run.root }).catch(() => null) : null;
    if (notify && root?.agent === "orchestrator" && root.location.directory === this.run.location) {
      await this.enqueue("orchestrator");
    }
    await this.save();
    this.run.stopFailures = await this.stopParticipants();
    await this.save();
  }

  async ensureBlockNotification() {
    if (this.run.phase !== "BLOCKED" || this.run.blockCause?.notify === false ||
      this.run.rootStopRequired ||
      this.runtime.pending(this.run.root).length) return;
    if (!this.run.blockCause) {
      this.run.blockCause = {
        id: id("block"), at: this.now(),
        reason: this.run.reason ?? "The run is blocked.",
        candidate: this.run.candidate?.id ?? null, notify: true,
      };
    }
    const notice = this.run.jobs.find(job =>
      job.role === "orchestrator" && job.kind === "notification" && !job.cancelled &&
      (!job.blockCauseID || job.blockCauseID === this.run.blockCause.id));
    if (notice) {
      notice.blockCauseID = this.run.blockCause.id;
      return;
    }
    const root = await this.ctx.session.get({ sessionID: this.run.root }).catch(() => null);
    if (root?.agent === "orchestrator" && root.location?.directory === this.run.location) {
      await this.enqueue("orchestrator");
    }
  }

  async checkCandidate() {
    if (!this.run?.candidate ||
      !["HANDOFF", "SELECTING", "REVIEWING", "REVIEW_HANDOFF", "TRIAGING", "REPORTING", "APPROVED"].includes(this.run.phase)) return;
    try {
      const approved = this.run.phase === "APPROVED";
      const expected = this.run.phase === "TRIAGING" ? this.run.triageRequest : this.run.candidate;
      const reviewedPaths = approved
        ? expected.manifest?.files?.map(file => file.path) ?? expected.files ?? [] : [];
      const current = await this.fingerprint(this.directory, {
        reviewedPaths, approved,
      });
      const changes = snapshotChanges(expected.manifest, current.manifest, approved);
      // Preserve the original review provenance. Only completed approvals may
      // ignore Git bookkeeping; legacy candidates without manifests stay strict.
      const sameContents = approved && expected.manifest?.files && current.manifest?.files &&
        changes.length === 0;
      if (current.digest !== expected.digest && !sameContents) {
        this.run.candidateInvalidation = {
          at: this.now(), expected: expected.digest, actual: current.digest,
          changes: changes.slice(0, maxMismatchPaths),
        };
        await this.block(
          `Candidate contents changed; the controller blocked the run and attempted to stop active participants (not a reviewer verdict). ${mismatchSummary(changes)}. Resume to build and obtain new approvals from all required reviewers.`,
        );
      }
    } catch (error) {
      await this.block(`Candidate cannot be verified: ${error.message}`);
    }
  }

  async flush() {
    await this.ensureBlockNotification();
    // Retry and report-recovery reservations survive reload. Revalidate before
    // admission; a saved reservation is not proof that permission is current.
    for (const job of this.run.jobs.filter(job =>
      (job.retryOf || job.reportRecoveryOf) && !job.sent && !job.finished && !job.cancelled)) {
      try {
        if (job.reportRecoveryOf) {
          requireThat((this.run.phase === "REVIEWING" ||
            (job.done && this.run.phase === "REVIEW_HANDOFF")) && !this.run.operatorStop &&
            !this.run.rootStopRequired && job.candidate === this.run.candidate?.id &&
            job.requirements === this.requirementsDigest() &&
            (job.done ? this.run.reports[job.role]?.candidate === job.candidate : !this.run.reports[job.role]),
          "Report-only recovery no longer matches the active review.");
        }
        requireThat(this.runtime.pending(job.sessionID).length === 0,
          `${job.role} has an unsettled admission; stop it before retry dispatch.`);
        await this.authorize(job.sessionID, [job.role]);
        if ((await this.messages(job.sessionID, "user")).some(message => message.id === job.id)) {
          // Admission succeeded before the sent-flag write. Observe the existing
          // execution instead of queuing its prompt again, even if it is busy.
          job.sent = true;
          continue;
        }
        requireThat(!job.done,
          `${job.role} submitted without verifiable prompt admission; do not resend submitted work.`);
        await this.authorizeReviewers([job.role]);
        await this.checkCandidate();
        if (terminal(this.run.phase)) return;
        const session = await this.ctx.session.get({ sessionID: job.sessionID });
        requireThat(!(session.time.busy > (session.time.idle ?? 0)) &&
          this.runtime.pending(job.sessionID).length === 0,
        `${job.role} is busy or has an unsettled admission; stop it before retry dispatch.`);
        requireThat(this.now() < job.deadline,
          `${job.role} exceeded its deadline before retry dispatch.`);
      } catch (error) {
        this.runtime.guard();
        await this.block(`Retry dispatch failed: ${error.message}`);
        return;
      }
    }
    // Session IDs and prompt IDs are saved before dispatch. Both create and
    // prompt are idempotent in V2, including after a crash between send/save.
    const pending = this.run.jobs.filter(job => !job.sent && !job.done);
    const results = await Promise.allSettled(pending.map(async job => {
      if (job.role !== "orchestrator") {
        await this.ctx.session.create({
          id: job.sessionID, parentID: this.run.root, agent: job.role,
          title: `${job.role}: ${this.run.title ?? this.run.id}`,
          // Preserve user session restrictions. The orchestrator's agent-only
          // read-only rules are not copied; child rules and gate hooks apply.
          permissions: this.run.permissions,
          metadata: { reviewGate: this.run.id, role: job.role },
        });
      } else {
        const root = await this.ctx.session.get({ sessionID: job.sessionID }).catch(() => null);
        if (root?.agent !== "orchestrator" || root.location.directory !== this.run.location) {
          job.done = true;
          job.cancelled = true;
          return;
        }
      }
      if (job.role === "orchestrator") {
        requireThat(!this.run.rootStopRequired && this.runtime.pending(job.sessionID).length === 0,
          "The orchestrator has an unsettled admission; stop it before another dispatch.");
      }
      try {
        if (job.retryOf || job.reportRecoveryOf) {
          // Permissions and session creation can wait while identity changes.
          // Revalidate agent, parent and location at the admission boundary.
          const session = await this.authorize(job.sessionID, [job.role]);
          requireThat(!(session.time.busy > (session.time.idle ?? 0)) &&
            this.runtime.pending(job.sessionID).length === 0,
          `${job.role} is busy or has an unsettled admission; stop it before retry prompt admission.`);
        }
        requireThat(!(job.retryOf || job.reportRecoveryOf) || this.now() < job.deadline,
          `${job.role} exceeded its deadline before retry prompt admission.`);
        await this.ctx.session.prompt({
          sessionID: job.sessionID, id: job.id, text: job.text,
            ...(job.role === "orchestrator" && job.kind !== "plan_review" ? {} : {
            files: this.run.files, skills: this.run.skills,
          }),
          metadata: { reviewGateInternal: true, run: this.run.id },
          delivery: "queue",
        });
      } catch (error) {
        if (job.role === "orchestrator") this.run.rootStopRequired = true;
        throw error;
      }
      job.sent = true;
    }));
    await this.save();
    const failure = results.find(result => result.status === "rejected");
    if (failure && !terminal(this.run.phase)) {
      await this.block(`Dispatch failed: ${failure.reason.message}`);
      // Leave the notification in the outbox for status/recovery to retry.
    }
  }

  async start(sessionID, task, attachments = {}, plan, signal) {
    return this.locked(async () => {
      validate(inputs.start, { task, plan });
      const root = await this.ctx.session.get({ sessionID });
      requireThat(root.agent === "orchestrator",
        "Start from an orchestrator session or use /swarm.");
      requireThat(root.location.directory === this.directory,
        "Start the swarm from the canonical repository root, not a nested directory.");
      requireThat(!this.run || terminal(this.run.phase),
        "This checkout already has an active run. Cancel it before starting another.");
      requireThat(!this.run?.operatorStop,
        "An operator stop is awaiting confirmation. Retry oc2-swarms interrupt/cancel first.");
      if (this.workflowError) throw this.workflowError;
      if (this.candidateIgnoreError) throw this.candidateIgnoreError;
      const document = await this.loadPlan(plan, sessionID);
      const workflow = structuredClone(this.workflow);
      for (const role of Object.keys(workflow.reviewers))
        await this.ctx.agent.get({ agentID: role });
      const mandatory = Object.entries(workflow.reviewers)
        .filter(([, entry]) => entry.required).map(([role]) => role);
      // Fail before dispatch if one of the required agents is unavailable or denied.
      for (const agent of ["builder", ...mandatory]) {
        await this.ctx.agent.get({ agentID: agent });
        await this.ctx.permission.assert({
          sessionID, agent: "orchestrator", action: "subagent", resources: [agent],
        });
      }
      // Preflight uses the new policy, not the policy of an archived run.
      await this.fingerprint(this.directory, { candidateIgnore: this.candidateIgnore });
      const users = (await this.messages(sessionID, "user")).reverse()
        .filter(message => !message.metadata?.reviewGateInternal);
      const context = users.map(message => ({
        text: message.text,
        files: (message.files ?? []).map(({ name, description, source }) => ({
          name: name ?? "attachment", ...(description ? { description } : {}),
          ...(source ? { source } : {}),
        })),
        skills: skills(message.skills),
      }));
      if (this.run) {
        this.run.stopFailures = await this.stopParticipants();
        await this.save();
        requireThat(this.run.stopFailures.length === 0,
          "Cannot start a new run: prior child turns could not be confirmed stopped.");
        await this.ctx.storage.set(`${this.key}/${this.run.id}`, this.run);
      }
      this.run = {
        version: 2, id: id("run"), root: sessionID, directory: this.directory,
        title: runTitle(task, document), titleError: null,
        location: root.location.directory,
        requirements: task, context, plan: document,
        files: uniqueFiles([...users.flatMap(user => files(user.files)), ...files(attachments.files)]),
        skills: uniqueSkills([...users.flatMap(user => skills(user.skills)), ...skills(attachments.skills)]),
        permissions: root.permissions ?? [],
        phase: "PLAN_REVIEW", round: 0, maxRounds: this.maxRounds,
        maxSubagentRetries: this.maxSubagentRetries, subagentRetriesUsed: 0,
        reportRecoveryEnabled: true,
        workflow, candidateIgnore: [...this.candidateIgnore],
        selectedReviewers: [], selectionRequest: null,
        sessions: Object.fromEntries(["builder", ...mandatory].map(role => [role, id("ses")])),
        jobs: [], findings: [], reports: {}, history: [], candidate: null,
        triageRequest: null, triage: null, reportRequest: null, htmlReport: null,
        candidateInvalidation: null, blockCause: null,
        rootIdleID: (await this.messages(sessionID, "idle"))[0]?.id ?? null,
      };
      this.runtime.bind(this.run.id);
      await this.requestPlan();
      await this.save();
      // Cosmetic, once per enrollment. Recovery/resume must not overwrite a
      // later manual rename or retry an uncertain title update after reload.
      try {
        await this.ctx.session.update({ sessionID, title: `Swarm: ${this.run.title}` }, {
          signal: AbortSignal.timeout(5_000),
        });
      } catch (error) {
        this.runtime.guard();
        this.run.titleError = error.message;
        await this.save();
      }
      await this.flush();
      return this.run;
    }, signal, true);
  }

  async tool(name, input, sessionID, signal) {
    validate(inputs[name], input);
    if (name === "start") return this.start(sessionID, input.task, {}, input.plan, signal);
    // Tool calls can already be queued behind a resume transaction when their
    // old execution is interrupted. Bind them before acquiring the lock.
    const admitted = ["candidate", "report"].includes(name)
      ? (await this.ctx.storage.get(this.key))?.jobs.findLast(job => job.sessionID === sessionID)?.id
      : null;
    return this.locked(async () => {
      requireThat(this.run,
        "No swarm run exists in this checkout. Use /swarm-plan-diagnostic for failed enrollment evidence.");
      await this.authorize(sessionID, name === "candidate" ? ["builder"]
        : name === "report" ? requiredReviewers(this.run) : ["triage", "report_html", "plan", "select"].includes(name) ? ["orchestrator"]
        : ["orchestrator", "builder", ...requiredReviewers(this.run)], ["status", "context"].includes(name));
      const role = this.role(sessionID);
      await this.checkCandidate();
      if (name === "context") {
        const page = contextPage(this.run, input, role);
        await this.save();
        await this.flush();
        return page;
      }
      if (["candidate", "report"].includes(name)) {
        requireThat(admitted && admitted === this.job(role)?.id && !this.job(role).cancelled,
          "Stale dispatch: this call belongs to a previous or undispatched turn.");
      }
      if (name === "select") {
        requireThat(this.run.phase === "SELECTING", "The run is not accepting reviewer selection.");
      } else if (name === "plan") {
        requireThat(["PLAN_REVIEW", "CLARIFYING"].includes(this.run.phase), "The run is not accepting plan review.");
      } else if (name === "report_html") {
        requireThat(["REPORTING", "APPROVED"].includes(this.run.phase),
          "The run is not accepting an HTML report.");
      } else if (name === "triage") {
        requireThat(this.run.phase === "TRIAGING", "The run is not accepting triage.");
      }
      const job = this.job(role);
      if (name === "report") {
        requireThat(job.round === undefined || job.round === this.run.round,
          "This reviewer has not been dispatched for the current round.");
      }
      if (name !== "status" && job && !job.finished && !job.cancelled &&
        this.now() >= job.deadline) {
        await this.block(`${role} submitted after its deadline.`);
        await this.flush();
        return this.run;
      }
      if (name === "select") {
        await this.selectReviewers(input);
      } else if (name === "plan") {
        await this.acceptPlan(input);
      } else if (name === "report_html") {
        await this.renderReport(input, signal);
      } else if (name === "triage") {
        const next = structuredClone(this.run);
        triage(next, input);
        this.run = next;
        this.job("orchestrator").done = true;
        this.job("orchestrator").finished = true;
        this.run.history.push({ at: this.now(), phase: "TRIAGED", ...input });
        await this.enqueue("builder");
      } else if (name === "candidate") {
        // Mutate a copy: a rejected response must not partially change the ledger.
        const next = structuredClone(this.run);
        next.history.push({
          at: this.now(), candidate: next.candidate, reports: next.reports,
        });
        candidate(next, input, await this.fingerprint(this.directory));
        if (!next.workflow && requiredReviewers(next).includes(uiReviewer) && !next.sessions[uiReviewer]) {
          await this.ctx.agent.get({ agentID: uiReviewer });
          await this.ctx.permission.assert({
            sessionID: this.run.root, agent: "orchestrator", action: "subagent", resources: [uiReviewer],
          });
          next.sessions[uiReviewer] = id("ses");
        }
        this.run = next;
        this.job("builder").done = true;
        this.run.history.push({ at: this.now(), phase: "HANDOFF", candidate: next.candidate.id });
      } else if (name === "report") {
        const next = structuredClone(this.run);
        report(next, role, input);
        this.run = next;
        this.job(role).done = true;
        if (this.job(role).kind === "report_only") {
          this.run.history.push({
            at: this.now(), phase: "REPORT_RECOVERY_REPORT", role,
            candidate: input.candidate, dispatch: this.job(role).id, verdict: input.verdict,
          });
        }
        if (input.verdict === "blocked") {
          await this.block(`${role} blocked the candidate: ${input.summary}`);
        } else if (requiredReviewers(this.run).every(reviewer => this.run.reports[reviewer])) {
          // Do not reuse any child session until its submitted turn ends.
          // A fast dismissal round could otherwise overtake a prior reviewer.
          this.run.phase = "REVIEW_HANDOFF";
        }
      }
      await this.save();
      await this.flush();
      return this.run;
    }, signal);
  }

  async control(sessionID, command, { runID, signal, operatorID } = {}) {
    signal?.throwIfAborted();
    let cancelling;
    if (["cancel", "interrupt"].includes(command)) {
      // Authorize before preemption, without waiting for the controller queue.
      const run = await this.ctx.storage.get(this.key);
      requireThat(run?.root === sessionID, "This session cannot cancel this run.");
      requireThat(!runID || run.id === runID, "The run changed; select the current run and retry.");
      cancelling = run.id;
      const session = await this.ctx.session.get({ sessionID });
      requireThat(session.location?.directory === run.location, "A managed session moved to another location.");
      signal?.throwIfAborted();
      this.runtime.interrupt(cancelling);
    }
    return this.locked(async () => {
      requireThat(this.run, "No swarm run exists in this checkout.");
      requireThat(!runID || this.run.id === runID, "The run changed; select the current run and retry.");
      requireThat(!cancelling || this.run.id === cancelling,
        "The run changed while cancellation was being authorized; select the current run and retry.");
      await this.authorize(sessionID, ["orchestrator"], ["cancel", "interrupt"].includes(command));
      if (operatorID) {
        requireThat(!this.run.operatorStop || this.run.operatorStop.id === operatorID,
          "Another operator stop is in progress; inspect and retry.");
        this.run.operatorStop = { id: operatorID, action: command, created: this.now() };
      }
      if (command === "cancel") {
        await this.block("Cancelled by the user. No approval was issued.", "CANCELLED", false);
      } else if (command === "interrupt") {
        requireThat(!terminal(this.run.phase) || this.run.phase === "BLOCKED",
          "Only an active or blocked run can be interrupted.");
        await this.block("Interrupted by the operator. Resume explicitly after checking stopped sessions.",
          "BLOCKED", false);
      } else if (command === "resume") {
        requireThat(!this.run.operatorStop,
          "An operator stop is awaiting confirmation. Retry oc2-swarms interrupt/cancel first.");
        requireThat(this.run.phase === "BLOCKED", "Only a blocked run can resume.");
        requireThat(typeof this.run.plan?.content === "string" && this.run.plan.content.trim() &&
          this.run.plan.sha256, "This run has no saved plan snapshot. Start a new /swarm --plan <path> run.");
        const reportResume = this.run.reportRequest && this.approvedReviews() &&
          this.run.reportRequest.candidate === this.run.candidate.id &&
          this.run.reportRequest.requirements === this.requirementsDigest() &&
          (await this.fingerprint(this.directory)).digest === this.run.candidate.digest;
        requireThat(reportResume || this.run.round < this.run.maxRounds,
          "Round limit reached. Start a new run explicitly.");
        this.run.stopFailures = await this.stopParticipants();
        await this.save();
        requireThat(this.run.stopFailures.length === 0,
          "Cannot resume: prior child turns could not be confirmed stopped. Retry after resolving stopFailures.");
        this.run.reason = null;
        this.run.blockCause = null;
        this.run.planReadFailure = null;
        this.run.rootIdleID = (await this.messages(sessionID, "idle"))[0]?.id ?? null;
        if (this.run.plan && this.run.planReview?.approved !== this.requirementsDigest()) {
          await this.requestPlan();
        } else if (reportResume) {
          await this.requestReport();
        } else if (this.run.findings.some(finding => finding.status === "open") ||
          Object.values(this.run.reports).some(report => report.verdict === "changes_requested")) {
          await this.requestTriage();
        } else {
          this.run.phase = "BUILDING";
          this.run.reports = {};
          await this.enqueue("builder");
        }
      }
      await this.checkCandidate();
      await this.save();
      await this.flush();
      return this.run;
    }, signal);
  }

  async externalPrompt(sessionID, messageID, prompt, metadata) {
    if (metadata?.reviewGateInternal) return;
    // Explicit side questions stay in chat, not in the workflow requirements.
    if (/^\s*(?:btw|question):/i.test(prompt.text ?? "")) return;
    // Bind input before waiting for the lock: reporting can finish or a new run
    // can start while it waits. Only messages received after completion are ignored.
    const admitted = await this.ctx.storage.get(this.key);
    if (!admitted || admitted.root !== sessionID ||
      ["APPROVED", "CANCELLED"].includes(admitted.phase)) return;
    return this.locked(async () => {
      if (!this.run || this.run.id !== admitted.id ||
        this.run.root !== sessionID || this.run.phase === "CANCELLED") return;
      const root = await this.ctx.session.get({ sessionID });
      if (root.agent !== "orchestrator" || root.location.directory !== this.run.location) {
        if (!terminal(this.run.phase)) await this.block("The primary session left the workflow.");
        return;
      }
      if (this.run.history.some(entry => entry.messageID === messageID)) return;
      this.run.requirements += `\n\nUser clarification:\n${prompt.text}`;
      this.run.files = uniqueFiles([...this.run.files, ...files(prompt.files)]);
      this.run.skills = uniqueSkills([...this.run.skills, ...skills(prompt.skills)]);
      this.run.history.push({ at: this.now(), messageID, clarification: prompt.text });
      if (["PLAN_REVIEW", "CLARIFYING"].includes(this.run.phase)) {
        this.job("orchestrator").done = true;
        this.job("orchestrator").finished = true;
        await this.requestPlan(false);
        await this.save();
        return;
      }
      await this.block("New user input invalidated the candidate. Use /swarm-resume after clarifying requirements.");
      await this.flush();
    });
  }

  async reconcile() {
    return this.locked(async () => {
      if (!this.run) return;
      const root = await this.ctx.session.get({ sessionID: this.run.root });
      if (!terminal(this.run.phase) && root.outcome === "interrupted" &&
        !(root.time.busy > (root.time.idle ?? 0))) {
        const idle = (await this.messages(this.run.root, "idle"))[0];
        if (idle && idle.id !== this.run.rootIdleID) {
          await this.block("Orchestrator interrupted. Resume explicitly after checking the stopped participants.",
            "BLOCKED", false);
          return;
        }
      }
      if (!terminal(this.run.phase) && (root.agent !== "orchestrator" ||
        root.location.directory !== this.run.location)) {
        await this.block("The orchestrator changed agent or location.");
      }
      await this.checkCandidate();
      await this.flush();
      if (this.run.phase === "APPROVED" && this.run.htmlReport?.browser?.state === "requested") {
        this.run.htmlReport.browser = {
          state: "unknown", error: "Browser launch was interrupted; open the report file manually.",
        };
        await this.save();
      }
      if (terminal(this.run.phase)) return;
      const triageJob = this.job("orchestrator");
      if (["PLAN_REVIEW", "SELECTING", "TRIAGING", "REPORTING"].includes(this.run.phase) &&
        ["plan_review", "selection", "triage", "html_report"].includes(triageJob?.kind) &&
        !triageJob.done && this.now() >= triageJob.deadline) {
        await this.block(`Orchestrator ${this.run.phase.toLowerCase()} exceeded its deadline.`);
      }
      for (const job of this.run.jobs.filter(job =>
        job.role !== "orchestrator" && !job.finished && !job.cancelled)) {
        const completion = await this.outcome(job);
        if (completion && (!Number.isFinite(completion.time?.created) ||
          completion.time.created >= job.deadline)) {
          await this.block(`${job.role} completed after its deadline or has unverifiable timing.`);
          break;
        }
        if (!completion && this.now() >= job.deadline) {
          await this.block(`${job.role} exceeded its deadline.`);
          break;
        }
        const outcome = completion?.outcome;
        if (completion && job.kind === "report_only" && !job.completionID) {
          job.completionID = completion.id;
          this.run.history.push({
            at: this.now(), phase: "REPORT_RECOVERY_FINISHED", role: job.role,
            candidate: job.candidate, dispatch: job.id, outcome, submitted: Boolean(job.done),
          });
        }
        if (outcome === "failed" || outcome === "interrupted") {
          if (await this.retryParticipant(job, completion)) continue;
          if (terminal(this.run.phase)) break;
          const exhausted = (this.run.maxSubagentRetries ?? 0) > 0 &&
            this.run.subagentRetriesUsed >= this.run.maxSubagentRetries;
          const recovery = job.kind === "report_only" ? " report-only recovery" : "";
          await this.block(`${job.role}${recovery} ${outcome}.${exhausted ? " Subagent retry budget exhausted." : ""}`);
          break;
        }
        if (outcome === "succeeded") {
          if (!job.done) {
            if (await this.recoverReport(job, completion)) continue;
            if (terminal(this.run.phase)) break;
            await this.block(job.kind === "report_only"
              ? `${job.role} report-only recovery stopped without the required structured submission.`
              : `${job.role} stopped without the required structured submission.`);
            break;
          }
          job.finished = true;
          job.completionID = completion.id;
        }
      }
      if (this.run.phase === "HANDOFF" && this.job("builder").finished) {
        await this.requestSelection();
      }
      // Recover older runs without changing their enrolled reviewer membership.
      if (!this.run.workflow && this.run.phase === "REVIEWING" &&
        requiredReviewers(this.run).includes(uiReviewer) &&
        this.job(uiReviewer)?.round !== this.run.round) {
        await this.enqueue(uiReviewer);
      }
      if (this.run.workflow && this.run.phase === "REVIEWING") await this.dispatchReadyReviews();
      if (this.run.phase === "REVIEW_HANDOFF" &&
        requiredReviewers(this.run).every(role => this.job(role)?.finished)) {
        if (this.approvedReviews()) {
          await this.checkCandidate();
          if (this.run.phase === "REVIEW_HANDOFF") {
            await this.requestReport();
          }
        } else if (this.run.round >= this.run.maxRounds) {
          await this.block("Review round limit reached with outstanding changes.");
        } else {
          await this.requestTriage();
        }
      }
      await this.save();
      await this.flush();
    });
  }

  async inspect(sessionID) {
    // Hooks can run during a locked dispatch or permission assertion. A durable
    // read avoids re-entering that lock and never observes uncommitted changes.
    const run = await this.ctx.storage.get(this.key);
    const role = run && (run.root === sessionID ? "orchestrator"
      : Object.keys(run.sessions).find(role => run.sessions[role] === sessionID));
    if (role === "orchestrator") {
      const session = await this.ctx.session.get({ sessionID });
      if (session.agent !== "orchestrator" || session.location.directory !== run.location) {
        return { phase: run.phase };
      }
    }
    return {
      role, phase: run?.phase,
      ...(role ? { contextRef: contextReference(run) } : {}),
      submitted: role ? run.jobs.findLast(job => job.role === role)?.done : false,
      reportOnly: Boolean(role && run.jobs.findLast(job => job.role === role)?.kind === "report_only"),
      dispatchTargets: run ? ["builder", ...(run.workflow
        ? Object.keys(run.workflow.reviewers) : [...requiredReviewers(run), uiReviewer])] : [],
    };
  }

  async fail(error) {
    return this.locked(async () => {
      if (this.run && !terminal(this.run.phase)) {
        await this.block(`Controller error: ${error.message}`);
        await this.flush();
      }
    });
  }
}
