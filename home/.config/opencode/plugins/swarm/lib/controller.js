import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  approvedReviews, candidate, coversExactly, dismissible, inputs, openFindings, report, requireThat, requiredReviewers,
  requirementsDigest, sha256, terminal, triage, uiReviewer, validate, validateExecutiveSummary, workflowRoles,
} from "./protocol.js";
import { snapshot, trackedFiles } from "./snapshot.js";
import { files, skills, uniqueFiles, uniqueSkills } from "./attachments.js";
import { recoverReportTemps, writeReport } from "./html-report.js";
import { openReport } from "./browser.js";
import { readPlan } from "./plan.js";
import { checkoutIdentity } from "./file-stat.js";
import { branchState, requireCleanBranch } from "./web-checkout.js";
import { readWorkflow, reviewerDependencies, validateWorkflow } from "./workflow.js";
import { ControllerRuntime } from "./runtime.js";
import { contextPage, contextReference, packet, participantRole } from "./views.js";
import { validateCandidateIgnore } from "./candidate-ignore.js";
import { runTitle } from "./titles.js";
import { reportOnlyInstructions } from "./instructions.js";
import {
  diagnosticText, errorEvidence, failureKind, PlanReadError, policyEvidence,
} from "./plan-diagnostics.js";

const id = prefix => `${prefix}_${randomUUID().replaceAll("-", "")}`;
export const isBusy = session => session.time.busy > (session.time.idle ?? 0);
const finishJob = job => Object.assign(job, { done: true, finished: true });
const cancelJob = job => Object.assign(job, { done: true, cancelled: true });
const maxMismatchPaths = 20;
const orchestratorTurns = {
  plan: { phases: ["PLAN_REVIEW", "CLARIFYING"], label: "plan review", method: "acceptPlan" },
  select: { phases: ["SELECTING"], label: "reviewer selection", method: "selectReviewers" },
  triage: { phases: ["TRIAGING"], label: "triage", method: "acceptTriage" },
  report_html: { phases: ["REPORTING", "APPROVED"], label: "an HTML report", method: "renderReport" },
};

function requireTurnPhase(turn, phase) {
  requireThat(turn.phases.includes(phase), `The run is not accepting ${turn.label}.`);
}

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
    if (changes.length > maxMismatchPaths) break;
  }
  return changes;
}

function mismatchSummary(changes) {
  if (!changes.length) return "File-level details are unavailable.";
  const summary = changes.slice(0, maxMismatchPaths).map(change =>
    change.path ? `${change.kind}: ${change.path}` : `${change.kind} changed`);
  return `${summary.join("; ")}${changes.length > maxMismatchPaths ? "; further changes omitted" : ""}`;
}

export class SwarmController {
  constructor(ctx, directory, options = {}) {
    this.directory = directory;
    this.key = `runs/${sha256(directory)}/active`;
    this.runtime = new ControllerRuntime(this.key, options.operationTimeout);
    this.ctx = this.runtime.context(ctx);
    this.snapshot = options.snapshot ?? snapshot;
    this.now = options.now ?? Date.now;
    this.maxRounds = options.maxRounds ?? 8;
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
    requireThat(Number.isSafeInteger(this.maxRounds) && this.maxRounds > 0 &&
      Number.isSafeInteger(this.maxSubagentRetries) && this.maxSubagentRetries >= 0 &&
      Number.isFinite(this.timeout) && this.timeout > 0, "Invalid swarm limits.");
  }

  async locked(action, signal, enrollment = false) {
    return this.runtime.locked(async () => {
      const stored = await this.ctx.storage.get(this.key);
      this.run = stored ? structuredClone(stored) : null;
      this.runtime.bind(enrollment ? null : this.run?.id, this.run?.stopRevision ?? 0,
        this.run?.phase === "BLOCKED" ? this.run.blockCause?.id ?? "legacy-blocked" : null);
      return action();
    }, signal);
  }

  close() {
    this.runtime.close();
  }

  settled(sessionID) {
    return this.runtime.pending(sessionID).length === 0;
  }

  unverifiedAdmission(job) {
    return !job.inboxConfirmed && (job.admissionUncertain ||
      (!job.consumed && job.admissionAttempted !== false));
  }

  isActiveOrchestrator(session, run = this.run) {
    return session?.agent === "orchestrator" && session.location?.directory === run.location;
  }

  requireIdleAndSettled(session, sessionID, role, stage) {
    requireThat(!isBusy(session) && this.settled(sessionID),
      `${role} is busy or has an unsettled admission; stop it before ${stage}.`);
  }

  async save() {
    this.runtime.refreshBound(this.run?.id, this.run?.stopRevision ?? 0,
      this.run?.phase === "BLOCKED" ? this.run.blockCause?.id ?? "legacy-blocked" : null);
    await this.ctx.storage.set(this.key, this.run);
    // The deck is an observer. A disconnected TUI cannot affect a commit.
    this.notifyDeck?.(this.run.root);
  }

  async commit(result = this.run) {
    await this.save();
    await this.flush();
    return result;
  }

  async fingerprint(directory, options = {}) {
    const artifacts = await this.artifacts();
    if (artifacts.some(entry => entry.kind === "temporary")) {
      const protectedPaths = await trackedFiles(directory);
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

  async authorize(sessionID, expected, historical = false) {
    const role = participantRole(this.run, sessionID);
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

  // Delivery is durable evidence even if compaction removes the prompt before
  // our next context read. Never clear an existing stop requirement here.
  async observeDelivery({ sessionID, inboxID }) {
    return this.locked(async () => {
      const job = this.run?.jobs.find(job => job.sessionID === sessionID && job.id === inboxID);
      if (!job?.sent || job.consumed || job.inboxConfirmed || job.admissionUncertain) return;
      job.consumed = true;
      await this.save();
    });
  }

  async messages(sessionID, type) {
    const messages = [...await this.ctx.session.context({ sessionID })].reverse();
    // Reuse host observations already needed for completion/enqueue recovery.
    // Do not add an optional history dependency to an acknowledged submission.
    const consumed = new Set(messages.filter(message => message.type === "user").map(message => message.id));
    for (const job of this.run?.jobs ?? []) {
      if (job.sessionID === sessionID && consumed.has(job.id)) job.consumed = true;
    }
    return messages.filter(message => !type || message.type === type);
  }

  async idleMessage(sessionID) {
    return (await this.messages(sessionID, "idle"))[0];
  }

  async outcome(job) {
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    if (isBusy(session)) return;
    // Record the previous idle ID before admitting each prompt. Sessions are
    // never reused while still running, so a different durable idle marker
    // belongs to this turn even if compaction removed the original prompt.
    const idle = await this.idleMessage(job.sessionID);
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
    if (used >= (this.run.maxSubagentRetries ?? 0) || !this.settled(job.sessionID)) return false;
    await this.authorize(job.sessionID, [job.role]);
    await this.authorizeDispatch([job.role]);
    await this.checkCandidate();
    if (terminal(this.run.phase) || this.now() >= job.deadline) return false;
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    if (isBusy(session) || !this.settled(job.sessionID)) return false;
    job.cancelled = true;
    job.failure = {
      outcome: completion.outcome,
      ...(error ? { type: diagnosticText(error.type, 128),
        message: diagnosticText(error.message, 600), status: error.status } : {}),
    };
    this.run.subagentRetriesUsed = used + 1;
    const retry = await this.replaceJob(job, completion);
    retry.retryOf = job.id;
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
    requireThat(this.settled(job.sessionID),
      `${job.role} has an unsettled admission; stop it before report-only recovery.`);
    await this.authorize(job.sessionID, [job.role]);
    await this.authorizeDispatch([job.role]);
    await this.checkCandidate();
    if (terminal(this.run.phase)) return false;
    if (this.now() >= job.deadline) {
      await this.block(`${job.role} exceeded its deadline before report-only recovery.`);
      return false;
    }
    const session = await this.ctx.session.get({ sessionID: job.sessionID });
    this.requireIdleAndSettled(session, job.sessionID, job.role, "report-only recovery");
    const recovery = await this.replaceJob(job, completion, "report_only");
    recovery.reportRecoveryOf = job.id;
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

  async replaceJob(job, completion, kind) {
    job.finished = true;
    job.completionID = completion.id;
    const replacement = await this.enqueue(job.role, kind);
    replacement.deadline = job.deadline;
    return replacement;
  }

  async enqueue(role, kind = role === "orchestrator" ? "notification" : "work") {
    const sessionID = role === "orchestrator" ? this.run.root : this.run.sessions[role];
    const previous = this.job(role);
    const priorIdleID = previous
      ? (await this.idleMessage(sessionID))?.id ?? previous.completionID ?? null
      : null;
    const job = {
      role, kind, sessionID, round: this.run.round, id: id("msg"), text: role === "orchestrator" &&
        !["triage", "html_report", "plan_review", "selection"].includes(kind)
        ? `Swarm: ${this.run.phase}. Call swarm_status and report the authoritative outcome. ${this.run.reason ?? ""}`
        : packet(this.run, role),
      ...(kind === "notification" && this.run.phase === "BLOCKED" && this.run.blockCause
        ? { blockCauseID: this.run.blockCause.id } : {}),
      sent: false, done: false, admissionAttempted: false, priorIdleID,
      ...(requiredReviewers(this.run).includes(role) ? {
        candidate: this.run.candidate?.id, requirements: this.requirementsDigest(),
      } : {}),
      created: this.now(), deadline: this.now() + this.timeout,
    };
    this.run.jobs.push(job);
    return job;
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

  async authorizeDispatch(roles, sessionID = this.run.root) {
    for (const role of roles) {
      await this.ctx.agent.get({ agentID: role });
      await this.ctx.permission.assert({
        sessionID, agent: "orchestrator", action: "subagent", resources: [role],
      });
    }
  }

  async requestSelection() {
    if (!workflowRoles(this.run.workflow, false).length) {
      await this.authorizeDispatch(requiredReviewers(this.run));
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
    requireThat(input.request === this.run.selectionRequest.id &&
      input.candidate === this.run.candidate.id &&
      this.run.selectionRequest.requirements === this.requirementsDigest(), "Stale reviewer selection.");
    const specialists = workflowRoles(this.run.workflow, false);
    requireThat(coversExactly(specialists, input.decisions.map(decision => decision.reviewer)),
    "Select invoke/skip exactly once for every specialist, and no mandatory or unknown reviewers.");
    for (const decision of input.decisions) {
      requireThat(decision.action === "invoke" || !this.run.selectedReviewers.includes(decision.reviewer),
        "Previously selected specialists remain required for all repair rounds.");
    }
    await this.authorizeDispatch([...new Set([
      ...requiredReviewers(this.run),
      ...input.decisions.filter(decision => decision.action === "invoke").map(decision => decision.reviewer),
    ])]);
    // A permission prompt can outlive the candidate or this turn's deadline.
    await this.checkCandidate();
    requireTurnPhase(orchestratorTurns.select, this.run.phase);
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
    finishJob(this.job("orchestrator"));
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
  async loadPlan(reference, sessionID, revision) {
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
      }, revision);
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
          const [session, agent] = await Promise.allSettled([
            this.ctx.session.get({ sessionID }, { signal }),
            this.ctx.agent.get({ agentID: "orchestrator" }, { signal }),
          ]);
          this.runtime.guard();
          const policy = entry => entry.status === "fulfilled"
            ? policyEvidence(entry.value.permissions) : { available: false };
          diagnostic.policy = {
            capturedAfterFailure: true, session: policy(session), agent: policy(agent),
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
    for (const job of this.run.jobs.filter(job => job.role === "orchestrator" && !job.done)) cancelJob(job);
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
    requireThat(input.request === this.run.planReview.request &&
      this.run.planReview.requirements === this.requirementsDigest(), "Stale plan review request.");
    requireThat(coversExactly(this.run.planReview.questions, input.answers.map(answer => answer.question)),
      "Answer every pending plan question exactly once.");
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
    finishJob(this.job("orchestrator"));
    if (input.decision === "clarify") {
      this.run.phase = "CLARIFYING";
      this.run.planReview.request = id("plan");
    } else {
      this.run.planReview.approved = this.requirementsDigest();
      await this.buildOrTriage();
    }
  }

  async buildOrTriage() {
    if (openFindings(this.run).length ||
      Object.values(this.run.reports).some(report => report.verdict === "changes_requested")) {
      return this.requestTriage();
    }
    this.run.phase = "BUILDING";
    this.run.reports = {};
    await this.enqueue("builder");
  }

  async acceptTriage(input) {
    const next = structuredClone(this.run);
    triage(next, input);
    this.run = next;
    finishJob(this.job("orchestrator"));
    this.run.history.push({ at: this.now(), phase: "TRIAGED", ...input });
    // Resume can re-request triage after content or requirements changed, or after
    // a reviewer turn failed. Such reviews cannot complete the run.
    const reviewsCurrent = this.run.triageRequest.digest === this.run.candidate.digest &&
      requiredReviewers(this.run).every(role => {
        const job = this.job(role);
        return job?.finished && job.requirements === this.requirementsDigest();
      });
    if (reviewsCurrent && approvedReviews(this.run)) await this.requestReport();
    else if (this.run.round >= this.run.maxRounds) await this.blockExhaustedRounds();
    else await this.enqueue("builder");
  }

  async blockExhaustedRounds() {
    await this.block("Review round allowance exhausted with outstanding changes. " +
      "Use /swarm-resume [clarification] to grant another full allowance.");
  }

  async requestReport() {
    requireThat(approvedReviews(this.run), "HTML reporting requires all required matching reviewer approvals.");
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
    requireThat(input.request === this.run.reportRequest?.id &&
      input.candidate === this.run.candidate.id &&
      this.run.reportRequest.requirements === this.requirementsDigest(),
    "Stale HTML report request or candidate.");
    requireThat(approvedReviews(this.run), "HTML reporting requires all required matching reviewer approvals.");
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
    finishJob(this.job("orchestrator"));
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

  async stopParticipants({
    rootInboxConfirmed = false, participantInboxesConfirmed = false, idleOnly = false, requirePresent = false,
  } = {}) {
    const rootJobs = this.run.jobs.filter(job =>
      job.sessionID === this.run.root && this.unverifiedAdmission(job));
    if (!this.settled(this.run.root)) this.run.rootStopRequired = true;
    const rootAlreadyRequired = this.run.rootStopRequired;
    // Fence before any root lookup can fail. Successful consumption observation
    // may clear this provisional fence, but lookup failure must retain it.
    if (rootJobs.length) this.run.rootStopRequired = true;
    const participants = [...new Set(this.run.jobs
      .filter(job => job.role !== "orchestrator").map(job => job.sessionID)
      .concat(this.run.rootStopRequired || rootJobs.length ? [this.run.root] : []))];
    const results = await Promise.allSettled(participants.map(async sessionID => {
      requireThat(this.settled(sessionID),
        `Session ${sessionID} has an unsettled admission; retry stopping it after the request settles.`);
      let session;
      try {
        session = await this.ctx.session.get({ sessionID });
      } catch (error) {
        if (!requirePresent && error?._tag === "SessionNotFoundError") {
          for (const job of this.run.jobs.filter(job => job.sessionID === sessionID)) job.inboxConfirmed = true;
          return;
        }
        throw error;
      }
      const uncertain = this.run.jobs.filter(job =>
        job.sessionID === sessionID && this.unverifiedAdmission(job));
      if (sessionID === this.run.root) {
        if (!rootAlreadyRequired && !rootInboxConfirmed) {
          try {
            const messages = await this.messages(sessionID, "user");
            for (const job of uncertain) if (messages.some(message => message.id === job.id)) {
              job.consumed = true;
              job.admissionUncertain = false;
            }
          } catch { this.runtime.guard(); }
          if (!uncertain.some(job => this.unverifiedAdmission(job))) {
            this.run.rootStopRequired = false;
            return;
          }
        }
        this.run.rootStopRequired = true;
        // A root tool may be the caller. Do not deadlock by interrupting its own
        // turn: the operator must interrupt the root before retrying recovery.
        requireThat(!isBusy(session), this.run.phase === "APPROVED"
          ? "The previous orchestrator is still running. Wait for it to finish before rechecking."
          : "The orchestrator has an uncertain admission; interrupt its session before retrying.");
        requireThat(rootInboxConfirmed, this.run.phase === "APPROVED"
          ? `The orchestrator inbox is unconfirmed; use oc2-swarms recheck ${this.run.id}.`
          : "The orchestrator inbox is unconfirmed; use oc2-swarms interrupt/cancel to clear queued input.");
        for (const job of uncertain) job.inboxConfirmed = true;
        this.run.rootStopRequired = false;
        return;
      }
      // Native confirmation already stopped this participant. Do not issue a
      // fresh interrupt that could outlive the acknowledgement and hit new work.
      if (!participantInboxesConfirmed && !idleOnly) await this.ctx.session.interrupt({ sessionID, resume: false });
      requireThat(this.settled(sessionID),
        `Session ${sessionID} has an unsettled admission; retry stopping it after the request settles.`);
      const stopped = await this.ctx.session.get({ sessionID });
      requireThat(!isBusy(stopped), `Session ${sessionID} is still running.`);
      for (const job of this.run.jobs) {
        if (job.sessionID === sessionID && job.startedAt && !job.endedAt)
          job.endedAt = this.now();
      }
      // Always attempt to stop execution first. Missing history must prevent
      // reuse, not prevent an interrupt of a busy participant.
      if (uncertain.length && !participantInboxesConfirmed) {
        const messages = await this.messages(sessionID, "user");
        for (const job of uncertain) {
          if (messages.some(message => message.id === job.id)) {
            job.sent = true;
            job.consumed = true;
            job.admissionUncertain = false;
          }
        }
        requireThat(!uncertain.some(job => this.unverifiedAdmission(job)), this.run.phase === "APPROVED"
          ? `Session ${sessionID} has an uncertain inbox; use oc2-swarms recheck ${this.run.id}.`
          : `Session ${sessionID} has an uncertain inbox; use oc2-swarms interrupt/cancel to confirm queued input is cleared.`);
      }
      if (participantInboxesConfirmed) for (const job of uncertain) job.inboxConfirmed = true;
    }));
    return results.flatMap((result, index) => result.status === "rejected"
      ? [{ sessionID: participants[index], reason: result.reason?.message ?? String(result.reason) }]
      : []);
  }

  async confirmParticipantStops(message, options) {
    await this.completeParticipantStops(options);
    requireThat(this.run.stopFailures.length === 0, message);
  }

  async completeParticipantStops(options) {
    this.run.stopFailures = await this.stopParticipants(options);
    this.run.stopsPending = false;
    await this.save();
  }

  async block(reason, phase = "BLOCKED", notify = true) {
    const continuing = this.run.phase === "BLOCKED";
    const firstReason = continuing ? this.run.reason ?? reason : reason;
    this.run.phase = phase;
    this.run.reason = reason;
    this.run.history.push({
      at: this.now(), phase, reason, candidate: this.run.candidate, reports: this.run.reports,
    });
    if (!this.settled(this.run.root)) this.run.rootStopRequired = true;
    const notice = await this.ensureBlockNotification({ continuing, reason: firstReason, notify });
    // Persist the failure before cancellation: late reports can never approve.
    for (const job of this.run.jobs) if (job !== notice) cancelJob(job);
    this.run.stopsPending = true;
    await this.save();
    await this.completeParticipantStops();
  }

  async ensureBlockNotification(block) {
    if (this.run.phase !== "BLOCKED") return;
    if (block?.continuing === false || !this.run.blockCause) {
      this.run.blockCause = {
        id: id("block"), at: this.now(), reason: block?.reason ?? this.run.reason ?? "The run is blocked.",
        candidate: this.run.candidate?.id ?? null, notify: true,
      };
    }
    if (block?.notify === false) this.run.blockCause.notify = false;
    // Only recovery adopts an untagged legacy notice. A new stop cancels it.
    const notice = this.run.jobs.find(job =>
      job.role === "orchestrator" && job.kind === "notification" &&
      (!job.cancelled || job.admissionAttempted === true ||
        ["deadline", "uncertain", "unavailable"].includes(job.rejection?.code)) &&
      (job.blockCauseID === this.run.blockCause.id || (!block && !job.blockCauseID)));
    if (notice) {
      notice.blockCauseID = this.run.blockCause.id;
      return notice;
    }
    if (this.run.blockCause.notify === false || this.run.rootStopRequired || !this.settled(this.run.root)) return;
    try {
      const root = await this.ctx.session.get({ sessionID: this.run.root });
      if (this.isActiveOrchestrator(root)) return await this.enqueue("orchestrator");
    } catch {
      this.runtime.guard();
      // Notice preparation is best-effort. It must never prevent the block's
      // cancellation/save/stop sequence or replay full block history on a sweep.
      this.run.blockCause.noticeUnavailable ??= { at: this.now(), code: "unavailable" };
    }
  }

  async checkCandidate() {
    if (!this.run?.candidate ||
      !["HANDOFF", "SELECTING", "REVIEWING", "REVIEW_HANDOFF", "TRIAGING", "REPORTING"].includes(this.run.phase)) return;
    try {
      const expected = this.run.phase === "TRIAGING" ? this.run.triageRequest : this.run.candidate;
      const current = await this.fingerprint(this.directory);
      if (current.digest !== expected.digest) {
        const changes = snapshotChanges(expected.manifest, current.manifest);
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

  async verifyApproved(run, signal) {
    const expected = run.candidate;
    const result = { runID: run.id, candidate: expected.id, changes: [], reason: null };
    try {
      const current = await this.runtime.wait("candidate fingerprint", async workSignal => {
        // Read the artifact ledger without running report recovery or writing to it.
        const artifacts = await this.ctx.storage.get(`${this.key}/artifacts`, { signal: workSignal }) ?? [];
        return this.snapshot(this.directory, artifacts, {
          approved: true,
          reviewedPaths: expected.manifest?.files?.map(file => file.path) ?? expected.files ?? [],
          candidateIgnore: run.candidateIgnore ?? [],
          signal: workSignal,
        });
      }, undefined, signal);
      const changes = snapshotChanges(expected.manifest, current.manifest, true);
      // Legacy candidates without file manifests must match the original digest.
      const sameContents = expected.manifest?.files && current.manifest?.files && changes.length === 0;
      if (current.digest === expected.digest || sameContents) return { ...result, status: "matches" };
      return {
        ...result, status: "changed", changes: changes.slice(0, maxMismatchPaths), reason: mismatchSummary(changes),
      };
    } catch (error) {
      return { ...result, status: "unverified", reason: error.message };
    }
  }

  dispatchRejection(job) {
    const phases = {
      plan_review: "PLAN_REVIEW", selection: "SELECTING",
      triage: "TRIAGING", html_report: "REPORTING", notification: "BLOCKED",
    };
    const current = this.job(job.role) === job && job.round === this.run.round &&
      !job.done && !job.cancelled && !job.finished;
    const matches = job.role === "orchestrator"
      ? this.run.phase === phases[job.kind] &&
        (job.kind !== "notification" || (job.blockCauseID === this.run.blockCause?.id &&
          this.run.blockCause?.notify !== false))
      : !this.run.operatorStop && !this.run.rootStopRequired &&
        (job.role === "builder" ? this.run.phase === "BUILDING"
          : this.run.phase === "REVIEWING" && requiredReviewers(this.run).includes(job.role) &&
            job.candidate === this.run.candidate?.id && job.requirements === this.requirementsDigest() &&
            !this.run.reports[job.role]);
    if (!current || !matches) return "obsolete";
    if (!Number.isFinite(job.deadline) || this.now() >= job.deadline) return "deadline";
  }

  recordDispatchRejection(job, code) {
    // Fixed fields only: no prompt, source, permission payload or SDK error.
    if (!job.rejection) {
      job.rejection = { at: this.now(), code, phase: this.run.phase };
      this.run.history.push({
        at: job.rejection.at, phase: "DISPATCH_REJECTED",
        role: job.role, dispatch: job.id, reason: code,
      });
    }
    cancelJob(job);
  }

  async rejectDispatch(job, code) {
    this.recordDispatchRejection(job, code);
    if (!terminal(this.run.phase) &&
      (code === "deadline" || (job.role !== "orchestrator" && this.job(job.role) === job))) {
      await this.block(code === "deadline"
        ? `${job.role} exceeded its deadline before prompt admission.`
        : `${job.role} dispatch no longer matches the active work.`);
    } else await this.save();
  }

  async uncertainAdmission(job) {
    job.admissionUncertain = true;
    if (job.role === "orchestrator") this.run.rootStopRequired = true;
    this.recordDispatchRejection(job, "uncertain");
    if (!terminal(this.run.phase)) {
      const unsettled = this.settled(job.sessionID) ? "" : "has an unsettled admission; ";
      await this.block(`${job.role} ${unsettled}prompt admission is uncertain; confirm its native inbox before explicit recovery.`);
    } else {
      // A blocked notice is inactive until explicit inbox confirmation. Do not
      // repeat full block snapshots and participant stops on every sweep.
      await this.save();
    }
  }

  async inspectDispatch(job) {
    requireThat(this.settled(job.sessionID),
      `${job.role} has an unsettled admission; stop it before dispatch.`);
    if (job.role === "orchestrator" && this.run.rootStopRequired) return "paused";
    if (job.role !== "orchestrator") {
      if (!job.retryOf && !job.reportRecoveryOf && job.kind !== "report_only") {
        await this.ctx.session.create({
          id: job.sessionID, parentID: this.run.root, agent: job.role,
          title: `${job.role}: ${this.run.title ?? this.run.id}`,
          permissions: this.run.permissions,
          metadata: { reviewGate: this.run.id, role: job.role },
        });
      }
      await this.authorize(job.sessionID, [job.role]);
      job.sessionCreated = true;
    } else if (!this.isActiveOrchestrator(await this.ctx.session.get({ sessionID: job.sessionID }))) {
      return "inactive";
    }
    if (job.done && job.consumed && job.submittedDispatch === job.id) return "sent";
    // Never-attempted work needs no history read. A context miss is meaningful
    // only as uncertainty, never as proof that an attempted prompt was absent.
    if (job.admissionAttempted !== false) {
      if ((await this.messages(job.sessionID, "user")).some(message => message.id === job.id)) return "sent";
      return "uncertain";
    }
    requireThat(!job.done, `${job.role} submitted without verifiable prompt admission.`);
    return "new";
  }

  async flush() {
    // Status/other tool commits can run before the recovery sweep. No prompt
    // may pass a block whose durable participant-stop work is still pending.
    if (this.run.stopsPending) return;
    await this.ensureBlockNotification();
    const ready = [];
    // Reconcile every saved outbox entry before deadline/state checks. A prompt
    // admitted before a lost sent-flag write is existing work, not a new dispatch.
    for (const job of this.run.jobs.filter(job => !job.sent && !job.finished && !job.cancelled)) {
      if (job.cancelled) continue;
      // A notice from a previous blocked episode has no authority over resumed
      // work. Retire it before any fallible session/history inspection.
      if (job.role === "orchestrator" && job.kind === "notification") {
        const rejection = this.dispatchRejection(job);
        if (rejection === "obsolete" || (rejection === "deadline" && job.admissionAttempted === false)) {
          await this.rejectDispatch(job, rejection);
          continue;
        }
      }
      let inspection;
      try {
        inspection = await this.inspectDispatch(job);
      } catch (error) {
        this.runtime.guard();
        if (this.unverifiedAdmission(job)) await this.uncertainAdmission(job);
        else if (terminal(this.run.phase) && job.kind === "notification") {
          await this.rejectDispatch(job, "unavailable");
        }
        else await this.block(`Dispatch failed: ${error.message}`);
        return;
      }
      // State transitions stay outside the inspection catch. A failed block
      // write must not be caught and saved as a partially completed transition.
      if (inspection === "paused") continue;
      if (inspection === "inactive") {
        if (job.kind === "notification") {
          if (job.admissionAttempted === false && this.dispatchRejection(job) === "deadline") {
            await this.rejectDispatch(job, "deadline");
          }
          continue;
        }
        this.recordDispatchRejection(job, "obsolete");
        if (!terminal(this.run.phase)) await this.block("The orchestrator changed agent or location.");
        else await this.save();
        continue;
      }
      if (inspection === "sent") {
        job.sent = true;
        job.consumed = true;
        continue;
      }
      if (inspection === "uncertain") {
        await this.uncertainAdmission(job);
        return;
      }
      let rejection = this.dispatchRejection(job);
      if (rejection) {
        await this.rejectDispatch(job, rejection);
        if (terminal(this.run.phase) && job.kind !== "notification") return;
        continue;
      }
      try {
        if (job.role !== "orchestrator") await this.authorizeDispatch([job.role]);
      } catch (error) {
        this.runtime.guard();
        await this.block(`Dispatch failed: ${error.message}`);
        return;
      }
      rejection = this.dispatchRejection(job);
      if (rejection) {
        await this.rejectDispatch(job, rejection);
        if (terminal(this.run.phase) && job.kind !== "notification") return;
      } else ready.push(job);
    }
    // Permissions are per role, but the checkout is shared. Verify it once for
    // the batch, then recheck each identity and deadline at its prompt boundary.
    if (ready.some(job =>
      job.role !== "orchestrator" && !job.sent && !job.done && !job.cancelled)) {
      await this.checkCandidate();
      if (terminal(this.run.phase)) return;
    }
    const pending = ready.filter(job => !job.sent && !job.done && !job.cancelled);
    if (pending.length) {
      for (const job of pending) job.admissionAttempted = true;
      // Persist IDs and uncertain-admission reservations before any prompt call,
      // including notices created by recovery rather than by a normal commit.
      await this.save();
    }
    const batchAt = pending.length ? this.now() : null;
    const results = await Promise.allSettled(pending.map(async job => {
      let admitting = false;
      try {
        // All prerequisite waits have finished. Recheck identity and allowance
        // immediately before prompt submission, including ordinary work.
        const session = await this.authorize(job.sessionID, [job.role]);
        if (job.role !== "orchestrator") {
          this.requireIdleAndSettled(session, job.sessionID, job.role, "prompt admission");
        } else {
          requireThat(!this.run.rootStopRequired && this.settled(job.sessionID),
            "The orchestrator has an unsettled admission; stop it before another dispatch.");
        }
        await this.ctx.session.prompt({
          sessionID: job.sessionID, id: job.id, text: job.text,
            ...(job.role === "orchestrator" && job.kind !== "plan_review" ? {} : {
            files: this.run.files, skills: this.run.skills,
          }),
          metadata: { reviewGateInternal: true, run: this.run.id },
          delivery: "queue",
        }, {
          // The runtime defers SDK calls. Guard inside that callback so sibling
          // microtasks cannot consume the remaining allowance before host entry.
          before: () => {
            const rejection = this.dispatchRejection(job);
            if (rejection) {
              job.admissionAttempted = false;
              this.recordDispatchRejection(job, rejection);
              throw new Error(`${job.role} rejected before prompt admission: ${rejection}.`);
            }
            admitting = true;
          },
        });
      } catch (error) {
        if (job.role === "orchestrator" && admitting) this.run.rootStopRequired = true;
        if (!admitting) job.admissionAttempted = false;
        throw error;
      }
      job.sent = true;
      job.startedAt = this.now();
      job.batchAt = batchAt;
    }));
    const failure = results.find(result => result.status === "rejected");
    if (failure && !terminal(this.run.phase)) {
      // Never persist a cancelled required job while its run is still active.
      // The rejection and BLOCKED transition must share the first durable write.
      await this.block(`Dispatch failed: ${failure.reason.message}`);
      // Leave the notification in the outbox for status/recovery to retry.
    } else await this.save();
  }

  async start(sessionID, task, attachments = {}, plan, signal, web) {
    const verifyCheckout = async () => {
      requireThat(await checkoutIdentity(this.directory) === web.checkout,
        "The selected checkout changed. Refresh the project list and select the plan again.");
      const state = await branchState(this.directory);
      requireCleanBranch(state, web.branch);
      return state.branch;
    };
    return this.locked(async () => {
      validate(inputs.start, { task, plan });
      const root = await this.ctx.session.get({ sessionID });
      requireThat(root.agent === "orchestrator",
        "Start from an orchestrator session or use /swarm.");
      requireThat(root.location.directory === this.directory,
        "Start the swarm from the canonical repository root, not a nested directory.");
      requireThat(!this.run || terminal(this.run.phase),
        "This checkout already has an active run. Cancel it before starting another.");
      if (web && this.run) {
        requireThat(this.run.phase !== "BLOCKED" && !this.run.stopsPending && !this.run.stopFailures?.length,
          "Resolve the previous swarm or its pending stop before starting from the dashboard.");
      }
      requireThat(!this.run?.operatorStop,
        "An operator stop is awaiting confirmation. Retry oc2-swarms interrupt/cancel first.");
      if (this.workflowError) throw this.workflowError;
      if (this.candidateIgnoreError) throw this.candidateIgnoreError;
      const branch = web ? await verifyCheckout() : null;
      const document = await this.loadPlan(plan, sessionID, web?.revision);
      if (web) await verifyCheckout();
      const workflow = structuredClone(this.workflow);
      for (const role of Object.keys(workflow.reviewers))
        await this.ctx.agent.get({ agentID: role });
      const mandatory = workflowRoles(workflow, true);
      // Fail before dispatch if one of the required agents is unavailable or denied.
      await this.authorizeDispatch(["builder", ...mandatory], sessionID);
      if (web) await verifyCheckout();
      // Preflight uses the new policy, not the policy of an archived run.
      await this.fingerprint(this.directory, { candidateIgnore: this.candidateIgnore });
      const users = (await this.messages(sessionID, "user")).reverse()
        .filter(message => !message.metadata?.reviewGateInternal || message.metadata.swarmOperatorPrompt);
      const context = users.map(message => ({
        text: message.text,
        files: (message.files ?? []).map(({ name, description, source }) => ({
          name: name ?? "attachment", ...(description ? { description } : {}),
          ...(source ? { source } : {}),
        })),
        skills: skills(message.skills),
      }));
      if (this.run) {
        // A completed run's sessions may now be doing unrelated work.
        const approved = this.run.phase === "APPROVED";
        const message = approved
          ? `Cannot confirm the previous approved run's sessions and inboxes. Run oc2-swarms recheck ${this.run.id} when idle, then retry.`
          : `Cannot start a new run: prior child turns could not be confirmed stopped. Run oc2-swarms inspect ${this.run.id}.`;
        await this.confirmParticipantStops(message, { idleOnly: approved || Boolean(web) });
        await this.ctx.storage.set(`${this.key}/${this.run.id}`, this.run);
      }
      this.run = {
        version: 2, id: id("run"), root: sessionID, directory: this.directory, startedAt: this.now(),
        title: runTitle(task, document), titleError: null,
        location: root.location.directory, branch,
        requirements: task, context, plan: document,
        files: uniqueFiles([...users.flatMap(user => files(user.files)), ...files(attachments.files)]),
        skills: uniqueSkills([...users.flatMap(user => skills(user.skills)), ...skills(attachments.skills)]),
        permissions: root.permissions ?? [],
        phase: "PLAN_REVIEW", round: 0, maxRounds: this.maxRounds, roundBudget: this.maxRounds,
        maxSubagentRetries: this.maxSubagentRetries, subagentRetriesUsed: 0,
        reportRecoveryEnabled: true,
        workflow, candidateIgnore: [...this.candidateIgnore],
        selectedReviewers: [], selectionRequest: null,
        sessions: Object.fromEntries(["builder", ...mandatory].map(role => [role, id("ses")])),
        jobs: [], findings: [], reports: {}, history: [], candidate: null,
        triageRequest: null, triage: null, reportRequest: null, htmlReport: null,
        candidateInvalidation: null, blockCause: null,
        rootIdleID: (await this.idleMessage(sessionID))?.id ?? null,
      };
      this.runtime.bind(this.run.id);
      await this.requestPlan();
      if (web) await verifyCheckout();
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
      const turn = orchestratorTurns[name];
      const expectedRoles = turn ? ["orchestrator"]
        : name === "candidate" ? ["builder"]
        : name === "report" ? requiredReviewers(this.run)
        : ["orchestrator", "builder", ...requiredReviewers(this.run)];
      await this.authorize(sessionID, expectedRoles, ["status", "context"].includes(name));
      const role = participantRole(this.run, sessionID);
      if (["candidate", "report"].includes(name)) {
        requireThat(admitted && admitted === this.job(role)?.id && !this.job(role).cancelled,
          "Stale dispatch: this call belongs to a previous or undispatched turn.");
        requireThat(this.job(role).sent || this.job(role).admissionAttempted !== false,
          "Stale dispatch: this turn has not attempted prompt admission.");
        if (!this.job(role).sent && !this.job(role).consumed &&
          !(this.job(role).done && this.job(role).submittedDispatch === admitted)) {
          const observed = (await this.messages(sessionID, "user")).some(message => message.id === admitted);
          requireThat(observed,
            "Unverifiable dispatch: prompt admission has not been observed in host context.");
          if (observed) this.job(role).consumed = true;
        }
      }
      if (name === "candidate") {
        const builder = this.job("builder");
        requireThat(this.run.phase === "BUILDING" && !builder.done && !builder.finished,
          "A candidate can only be submitted while BUILDING by an active builder.");
      }
      await this.checkCandidate();
      if (name === "context") return this.commit(contextPage(this.run, input, role));
      if (turn) requireTurnPhase(turn, this.run.phase);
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
      if (turn) {
        await this[turn.method](input, signal);
      } else if (name === "candidate") {
        // Mutate a copy: a rejected response must not partially change the ledger.
        const next = structuredClone(this.run);
        next.history.push({
          at: this.now(), candidate: next.candidate, reports: next.reports,
        });
        const fingerprint = await this.fingerprint(this.directory);
        if (this.now() >= job.deadline) {
          await this.block("builder submitted after its deadline during candidate fingerprinting.");
          await this.flush();
          return this.run;
        }
        candidate(next, input, fingerprint);
        if (!next.workflow && requiredReviewers(next).includes(uiReviewer) && !next.sessions[uiReviewer]) {
          await this.authorizeDispatch([uiReviewer]);
          next.sessions[uiReviewer] = id("ses");
        }
        if (this.now() >= job.deadline) {
          await this.block("builder submitted after its deadline during candidate authorization.");
          await this.flush();
          return this.run;
        }
        this.run = next;
        this.job("builder").done = true;
        this.job("builder").submittedDispatch = admitted;
        this.run.history.push({ at: this.now(), phase: "HANDOFF", candidate: next.candidate.id });
      } else if (name === "report") {
        const next = structuredClone(this.run);
        report(next, role, input);
        this.run = next;
        this.job(role).done = true;
        this.job(role).submittedDispatch = admitted;
        this.job(role).submission ??= {
          at: this.now(), verdict: input.verdict, findings: input.findings.length, candidate: input.candidate,
        };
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
      return this.commit();
    }, signal);
  }

  requireResumePlan(run) {
    requireThat(typeof run.plan?.content === "string" && run.plan.content.trim() && run.plan.sha256,
      "This run has no saved plan snapshot. Start a new /swarm --plan <path> run.");
  }

  // Called inside the workflow lock. Continuation is reached only from the
  // exact native-stop confirmation transaction, never through control().
  async resumeStopped(sessionID, { prompt, stopsConfirmed = false, idleOnly = false } = {}) {
    const hasClarification = prompt?.text?.trim() || prompt?.files?.length || prompt?.skills?.length;
    requireThat(!this.run.operatorStop,
      "An operator stop is awaiting confirmation. Retry oc2-swarms interrupt/cancel first.");
    requireThat(this.run.phase === "BLOCKED", "Only a blocked run can resume.");
    this.requireResumePlan(this.run);
    const reportResume = !hasClarification && this.run.reportRequest && approvedReviews(this.run) &&
      this.run.reportRequest.candidate === this.run.candidate.id &&
      this.run.reportRequest.requirements === this.requirementsDigest() &&
      (await this.fingerprint(this.directory)).digest === this.run.candidate.digest;
    if (!stopsConfirmed) {
      await this.completeParticipantStops({ idleOnly });
      if (this.run.stopFailures.length) throw Object.assign(new Error(
        "Cannot resume: prior child turns could not be confirmed stopped. Retry after resolving stopFailures."
      ), { code: "SWARM_STOP_REQUIRED" });
    }
    if (!reportResume && this.run.round >= this.run.maxRounds) {
      const roundBudget = this.run.roundBudget ?? this.maxRounds;
      const maxRounds = this.run.round + roundBudget;
      requireThat(Number.isSafeInteger(maxRounds), "Review round limit exceeds the safe integer range.");
      this.run.history.push({
        at: this.now(), phase: "ROUND_BUDGET_EXTENDED", round: this.run.round,
        previousMaxRounds: this.run.maxRounds, maxRounds, roundBudget,
      });
      this.run.roundBudget = roundBudget;
      this.run.maxRounds = maxRounds;
    }
    this.run.reason = null;
    this.run.blockCause = null;
    this.run.planReadFailure = null;
    this.run.rootIdleID = (await this.idleMessage(sessionID))?.id ?? null;
    if (hasClarification) this.recordClarification(prompt);
    if (this.run.plan && this.run.planReview?.approved !== this.requirementsDigest()) {
      await this.requestPlan();
    } else if (reportResume) {
      await this.requestReport();
    } else {
      await this.buildOrTriage();
    }
  }

  async control(sessionID, command, {
    runID, signal, operatorID, prompt, expectedPhase, expectedBlockID, expectedStopRevision, continueAfterStop = false, idleOnly = false,
  } = {}) {
    signal?.throwIfAborted();
    requireThat(["resume", "interrupt", "cancel"].includes(command),
      "Continuation requires the exact native-stop confirmation transaction.");
    requireThat(!continueAfterStop || (command === "interrupt" && expectedBlockID !== undefined &&
      Number.isSafeInteger(expectedStopRevision) && expectedStopRevision >= 0 && operatorID),
      "Continuation requires a guarded operator stop.");
    const hasClarification = command === "resume" &&
      (prompt?.text?.trim() || prompt?.files?.length || prompt?.skills?.length);
    if (hasClarification && !runID) {
      // Bind user requirements before waiting for the lock; an enrollment
      // already in progress can replace the run in the same root session.
      const admitted = await this.ctx.storage.get(this.key);
      requireThat(admitted, "No swarm run exists in this checkout.");
      runID = admitted.id;
    }
    let cancelling;
    if (["cancel", "interrupt"].includes(command)) {
      // Authorize before preemption, without waiting for the controller queue.
      const run = await this.ctx.storage.get(this.key);
      requireThat(run?.root === sessionID, "This session cannot cancel this run.");
      requireThat(!runID || run.id === runID, "The run changed; select the current run and retry.");
      requireThat(expectedPhase === undefined || run.phase === expectedPhase, "Run phase changed; inspect and retry.");
      if (expectedBlockID !== undefined) requireThat(run.phase === "BLOCKED" &&
        (run.blockCause?.id ?? null) === expectedBlockID, "The blocked run changed; inspect and retry.");
      if (expectedStopRevision !== undefined) requireThat((run.stopRevision ?? 0) === expectedStopRevision,
        "A later stop superseded this command; inspect and retry.");
      cancelling = run.id;
      const session = await this.ctx.session.get({ sessionID });
      requireThat(session.location?.directory === run.location, "A managed session moved to another location.");
      requireThat(!continueAfterStop || this.isActiveOrchestrator(session, run),
        "Switch the root session back to Orchestrator before continuing.");
      signal?.throwIfAborted();
      // Check the active operation's identity synchronously. This permits
      // preemption of a stuck queue without letting a stale dialog abort a
      // newer revision or a resumed turn from a previous blocked episode.
      this.runtime.interrupt(cancelling, expectedStopRevision,
        expectedBlockID === null ? "legacy-blocked" : expectedBlockID);
    }
    return this.locked(async () => {
      requireThat(this.run, "No swarm run exists in this checkout.");
      requireThat(!runID || this.run.id === runID, "The run changed; select the current run and retry.");
      requireThat(!cancelling || this.run.id === cancelling,
        "The run changed while cancellation was being authorized; select the current run and retry.");
      requireThat(expectedPhase === undefined || this.run.phase === expectedPhase, "Run phase changed; inspect and retry.");
      if (expectedBlockID !== undefined) requireThat(this.run.phase === "BLOCKED" &&
        (this.run.blockCause?.id ?? null) === expectedBlockID, "The blocked run changed; inspect and retry.");
      if (expectedStopRevision !== undefined) requireThat((this.run.stopRevision ?? 0) === expectedStopRevision,
        "A later stop superseded this command; inspect and retry.");
      const session = await this.authorize(sessionID, ["orchestrator"],
        ["cancel", "interrupt"].includes(command) && !continueAfterStop);
      if (idleOnly && (isBusy(session) || this.run.operatorStop))
        throw Object.assign(new Error("Participant stops need confirmation."), { code: "SWARM_STOP_REQUIRED" });
      if (["cancel", "interrupt"].includes(command)) {
        const revision = (this.run.stopRevision ?? 0) + 1;
        requireThat(Number.isSafeInteger(revision), "Stop revision exceeds the safe integer range.");
        this.run.stopRevision = revision;
        this.runtime.bind(this.run.id, revision);
      }
      if (operatorID) {
        requireThat(!this.run.operatorStop || this.run.operatorStop.id === operatorID,
          "Another operator stop is in progress; inspect and retry.");
        const active = this.run.operatorStop?.nativeStops ?? [];
        requireThat(active.length < 32, "Outstanding native stop attempts need explicit completion before more retries.");
        const token = id("stop");
        this.run.operatorStop = {
          id: token, action: command, created: this.now(), inspectionReady: false,
          // The native-effects lease is reserved only after the client has
          // received this token and explicitly calls beginStop.
          nativeStops: [...active],
          continueAfterStop,
          nativeStarted: false,
        };
      }
      if (command === "cancel") {
        await this.block("Cancelled by the user. No approval was issued.", "CANCELLED", false);
      } else if (command === "interrupt") {
        requireThat(!terminal(this.run.phase) || this.run.phase === "BLOCKED",
          "Only an active or blocked run can be interrupted.");
        await this.block("Interrupted by the operator. Resume explicitly after checking stopped sessions.",
          "BLOCKED", false);
      } else if (command === "resume") {
        await this.resumeStopped(sessionID, { prompt, idleOnly });
      }
      if (operatorID && ["cancel", "interrupt"].includes(command)) {
        this.run.operatorStop.inspectionReady = [this.run.root, ...this.run.jobs.map(job => job.sessionID)]
          .every(session => this.settled(session));
        this.run.operatorStop.blockID = this.run.blockCause?.id ?? null;
      }
      await this.checkCandidate();
      return this.commit();
    }, signal);
  }

  recordClarification(prompt, messageID) {
    const text = prompt.text ?? "";
    this.run.requirements += `\n\nUser clarification:\n${text}`;
    this.run.files = uniqueFiles([...this.run.files, ...files(prompt.files)]);
    this.run.skills = uniqueSkills([...this.run.skills, ...skills(prompt.skills)]);
    this.run.history.push({ at: this.now(), ...(messageID ? { messageID } : {}), clarification: text });
  }

  async applyPromptClarification(messageID, prompt) {
    this.recordClarification(prompt, messageID);
    if (["PLAN_REVIEW", "CLARIFYING"].includes(this.run.phase)) {
      finishJob(this.job("orchestrator"));
      await this.requestPlan(false);
      await this.save();
      return;
    }
    await this.block("New user input invalidated the candidate. Use /swarm-resume after clarifying requirements.");
    await this.flush();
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
      if (!this.isActiveOrchestrator(root)) {
        if (!terminal(this.run.phase)) await this.block("The primary session left the workflow.");
        return;
      }
      if (this.run.history.some(entry => entry.messageID === messageID)) return;
      await this.applyPromptClarification(messageID, prompt);
    });
  }

  async reconcile() {
    return this.locked(async () => {
      if (!this.run) return;
      if (terminal(this.run.phase) && this.run.stopsPending) {
        await this.completeParticipantStops();
      }
      const root = await this.ctx.session.get({ sessionID: this.run.root });
      if (!terminal(this.run.phase) && root.outcome === "interrupted" && !isBusy(root)) {
        const idle = await this.idleMessage(this.run.root);
        if (idle && idle.id !== this.run.rootIdleID) {
          await this.block("Orchestrator interrupted. Resume explicitly after checking the stopped participants.",
            "BLOCKED", false);
          return;
        }
      }
      if (!terminal(this.run.phase) && !this.isActiveOrchestrator(root)) {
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
        if (Number.isFinite(completion?.time?.created)) job.endedAt = completion.time.created;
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
        if (approvedReviews(this.run)) {
          await this.checkCandidate();
          if (this.run.phase === "REVIEW_HANDOFF") {
            await this.requestReport();
          }
        } else if (this.run.round >= this.run.maxRounds &&
          !(openFindings(this.run).length && openFindings(this.run).every(dismissible))) {
          await this.blockExhaustedRounds();
        } else {
          // At the limit, triage can still finish the run by dismissal alone.
          await this.requestTriage();
        }
      }
      await this.commit();
    });
  }

  async inspect(sessionID) {
    // Hooks can run during a locked dispatch or permission assertion. A durable
    // read avoids re-entering that lock and never observes uncommitted changes.
    const run = await this.ctx.storage.get(this.key);
    const role = run && participantRole(run, sessionID);
    if (role === "orchestrator" &&
      !this.isActiveOrchestrator(await this.ctx.session.get({ sessionID }), run)) {
      return { phase: run.phase };
    }
    const job = role ? run.jobs.findLast(entry => entry.role === role) : null;
    return {
      role, phase: run?.phase,
      ...(role ? { contextRef: contextReference(run) } : {}),
      submitted: job?.done ?? false,
      reportOnly: job?.kind === "report_only",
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
