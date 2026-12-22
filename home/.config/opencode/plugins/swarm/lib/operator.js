import { requireThat } from "./protocol.js";
import { isBusy } from "./controller.js";
import { statusView } from "./views.js";
import { randomUUID } from "node:crypto";
import { operatorProtocolVersion } from "./operator-protocol.js";
import { approvedCommit } from "./git-commit.js";
import { listArchivedRuns, readRunRecord, runEndedAt } from "./archive.js";
export { operatorDefinition } from "./operator-protocol.js";

// This is an authenticated operator surface, not an agent tool. Inspection does
// not acquire the workflow queue, recheck candidates, or enqueue model turns.
export async function registerOperator(ctx, gate, definition) {
  // Keep attachments on the server. The first decision wins across all TUIs.
  let pending;
  const sameEpisode = run => pending && pending.runID === run.id &&
    pending.blockID === (run.blockCause?.id ?? null) && pending.stopRevision === (run.stopRevision ?? 0);
  const read = signal => gate.runtime.wait("operator inspect",
    () => gate.ctx.storage.get(gate.key), undefined, signal);
  const view = run => {
    if (!run) return null;
    return {
      runID: run.id, root: run.root, directory: run.directory, rootDirectory: run.location, branch: run.branch ?? null,
      protocolVersion: operatorProtocolVersion, webPrompts: true, guardedStop: true, webCommits: true,
      supportsHistory: true,
      phase: run.phase, reason: run.reason ?? null, round: run.round,
      maxRounds: run.maxRounds, startedAt: run.startedAt ?? null, endedAt: runEndedAt(run),
      rootStopRequired: run.rootStopRequired ?? false,
      stopsPending: run.stopsPending ?? false,
      resumeRequest: sameEpisode(run) ? pending.request : null,
      blockID: run.blockCause?.id ?? null,
      stopRevision: run.stopRevision ?? 0,
      operatorStop: run.operatorStop ?? null,
      stopFailures: run.stopFailures ?? [],
      sessions: [...new Set([run.root, ...run.jobs.map(job => job.sessionID)])].map(sessionID => ({
        sessionID,
        role: sessionID === run.root ? "orchestrator"
          : run.jobs.findLast(job => job.sessionID === sessionID)?.role,
        pendingAdmissions: gate.runtime.pending(sessionID),
      })),
    };
  };
  const archivedView = run => ({
    runID: run.id, root: run.root, directory: run.directory, rootDirectory: run.location, branch: run.branch ?? null,
    protocolVersion: operatorProtocolVersion, webPrompts: false, guardedStop: false, webCommits: false,
    supportsHistory: true, archived: true,
    phase: run.phase, reason: run.reason ?? null, round: run.round,
    maxRounds: run.maxRounds, startedAt: run.startedAt ?? null, endedAt: runEndedAt(run),
    rootStopRequired: false, stopsPending: false,
    resumeRequest: null, blockID: null, stopRevision: run.stopRevision ?? 0,
    operatorStop: null, stopFailures: [],
    sessions: [...new Set([run.root, ...(run.jobs ?? []).map(job => job.sessionID)])].map(sessionID => ({
      sessionID,
      role: sessionID === run.root ? "orchestrator"
        : (run.jobs ?? []).findLast(job => job.sessionID === sessionID)?.role,
      pendingAdmissions: [],
    })),
  });
  const inspect = async (input, context) => {
    const result = view(await read(context.signal));
    if (input.request && result?.resumeRequest === input.request) pending.acknowledge();
    return result;
  };
  const history = async (input, context) => {
    if (input?.runID) {
      const record = await readRunRecord(gate, input.runID, context.signal);
      return record?.archived ? [archivedView(record.run)] : [];
    }
    const active = await read(context.signal);
    return (await listArchivedRuns(gate, active?.id ?? null, context.signal)).map(archivedView);
  };
  const handle = action => async (input, context) => {
    try {
      const receipt = await action(input, context);
      return receipt ?? inspect({}, context);
    } catch (error) {
      return context.error("conflict", error.message, { reason: error.message });
    }
  };
  const commitAction = write => handle((input, context) => gate.locked(
    () => approvedCommit(gate, input, context.signal, write), context.signal));
  const registration = await ctx.rpc.register(definition, {
    inspect,
    history,
    commitPreview: commitAction(false),
    commit: commitAction(true),
    recheck: handle((input, context) => gate.locked(async () => {
      const run = gate.run;
      requireThat(run?.id === input.runID && (run.stopRevision ?? 0) === input.expectedStopRevision,
        "The run changed; inspect it and retry.");
      requireThat(["APPROVED", "CANCELLED"].includes(run.phase) && run.stopFailures?.length,
        "Only an approved run or cancelled run with unconfirmed stops can be rechecked.");
      requireThat(!run.operatorStop && !run.stopsPending, "A stop is already in progress.");
      requireThat(input.inboxesChecked === true, "Check all native inboxes before rechecking.");
      const revision = input.expectedStopRevision + 1;
      requireThat(Number.isSafeInteger(revision), "Stop revision exceeds the safe integer range.");
      // Finished runs cannot dispatch new work. The client has only read native
      // state, so no interrupt can outlive its acknowledgement. Save atomically
      // after the server has also checked every participant under the lock.
      const root = await gate.authorize(run.root, ["orchestrator"], true);
      gate.requireIdleAndSettled(root, run.root, "Orchestrator", "rechecking");
      const failures = await gate.stopParticipants({
        rootInboxConfirmed: true, participantInboxesConfirmed: true, requirePresent: true,
      });
      requireThat(!failures.length, failures[0]?.reason);
      run.stopFailures = [];
      run.stopRevision = revision;
      await gate.save();
      return view(run);
    }, context.signal)),
    verify: handle(async (input, context) => {
      const run = await read(context.signal);
      requireThat(run?.id === input.runID, "The run changed; select the current run and retry.");
      requireThat(run.phase === "APPROVED" && run.candidate, "Only an approved run can be verified.");
      return gate.verifyApproved(run, context.signal);
    }),
    prompt: handle((input, context) => gate.locked(async () => {
      const run = gate.run;
      requireThat(run?.id === input.runID && run.root === input.root &&
        run.phase === input.expectedPhase && !["APPROVED", "CANCELLED"].includes(run.phase) &&
        !run.operatorStop && !run.stopsPending && !run.stopFailures?.length &&
        (run.blockCause?.id ?? null) === input.expectedBlockID && (run.stopRevision ?? 0) === input.expectedStopRevision,
      "The run changed. Review its current state before sending.");
      requireThat(/^msg_[0-9a-f]{32}$/.test(input.messageID) && input.text.trim() && input.text.length <= 65536,
        "A message ID and nonempty prompt are required.");
      if (input.planRequest !== undefined) requireThat(run.phase === "CLARIFYING" &&
        run.planReview?.request === input.planRequest, "This plan question is no longer pending.");
      const session = await gate.ctx.session.get({ sessionID: run.root });
      requireThat(!session.time?.archived && gate.isActiveOrchestrator(session, run),
        "The root is no longer this run's active orchestrator.");
      // Make the new requirements durable before the native admission. An
      // uncertain or failed admission must never leave the old candidate valid.
      if (!/^\s*(btw|question):/i.test(input.text) && !run.history?.some(e => e.messageID === input.messageID))
        await gate.applyPromptClarification(input.messageID, { text: input.text });
      await gate.ctx.session.prompt({ sessionID: run.root, id: input.messageID, text: input.text, delivery: "steer",
        metadata: { reviewGateInternal: true, swarmOperatorPrompt: true, run: run.id } });
      return { messageID: input.messageID };
    }, context.signal)),
    releaseResume: handle(async input => {
      if (pending?.request === input.request && (!pending.client || pending.client === input.client)) {
        if (pending.transitioning) pending.releaseRequested = true;
        else pending = undefined;
      }
      return {};
    }),
    beginStop: handle(async (input, context) => gate.locked(async () => {
      requireThat(gate.run?.id === input.runID && gate.run.operatorStop?.id === input.operationID,
        "The run or operator stop changed; inspect and retry.");
      const active = gate.run.operatorStop.nativeStops ??= [];
      if (!active.includes(input.operationID)) {
        requireThat(gate.run.operatorStop.nativeStarted !== true,
          "This native stop pass already settled; start a fresh interrupt instead of replaying beginStop.");
        requireThat(active.length < 32, "Outstanding native stop attempts need explicit completion before more retries.");
        active.push(input.operationID);
      }
      gate.run.operatorStop.nativeStarted = true;
      await gate.save();
      return view(gate.run);
    }, context.signal)),
    control: handle(async (input, context) => {
      requireThat(input && typeof input.runID === "string" &&
        ["resume", "interrupt", "cancel"].includes(input.action), "Invalid operator action.");
      requireThat(input.protocolVersion === operatorProtocolVersion,
        "Unsupported recovery protocol; reload the swarm plugin and use the updated recovery client.");
      requireThat(input.clarification === undefined || typeof input.clarification === "string",
        "Clarification must be text.");
      requireThat(input.clarification === undefined || input.action === "resume",
        "Only continuation can carry a clarification.");
      requireThat(!input.continueAfterStop || (input.action === "interrupt" &&
        Object.hasOwn(input, "expectedBlockID") && Number.isSafeInteger(input.expectedStopRevision)),
      "Continuation must identify the blocked run and stop revision.");
      const run = await read(context.signal);
      requireThat(run?.id === input.runID, "The run changed; select the current run and retry.");
      const resuming = input.action === "resume";
      if (resuming) {
        requireThat(input.inboxesChecked === true && Object.hasOwn(input, "expectedBlockID") &&
          Number.isSafeInteger(input.expectedStopRevision), "Inspect native inboxes and the blocked episode before resume.");
        requireThat(!run.operatorStop, "An operator stop awaits confirmation. Run interrupt before resume.");
      }
      let accepted;
      if (input.continueAfterStop || (resuming && (input.request || sameEpisode(run)))) {
        requireThat(sameEpisode(run) && pending.request === input.request && !pending.client &&
          pending.blockID === input.expectedBlockID && pending.stopRevision === input.expectedStopRevision,
        "Resume request changed or was already decided; retry /swarm-resume.");
        accepted = pending;
        accepted.client = input.client ?? "terminal";
        accepted.transitioning = true;
      }
      try {
        const receipt = await gate.control(run.root, input.action, {
          runID: input.runID, signal: context.signal,
           expectedPhase: input.expectedPhase, expectedBlockID: input.expectedBlockID, expectedStopRevision: input.expectedStopRevision,
          prompt: accepted?.prompt ?? (input.clarification === undefined ? undefined : { text: input.clarification }),
          continueAfterStop: input.continueAfterStop, idleOnly: resuming,
          operatorID: resuming ? undefined : run.operatorStop?.id ?? randomUUID(),
        });
        if (accepted && input.continueAfterStop) accepted.operationID = receipt.operatorStop.id;
        if (accepted && resuming) {
          if (pending === accepted) pending = undefined;
          const added = receipt.maxRounds - run.maxRounds;
          await ctx.session.synthetic({ sessionID: run.root, text: JSON.stringify({
            ...statusView(receipt), ...(added > 0 ? { message: `Review rounds added: ${added}.` } : {}),
          }) });
        }
        return view(receipt);
      } catch (error) {
        if (resuming && error.code === "SWARM_STOP_REQUIRED") {
          if (accepted && pending === accepted) delete accepted.client;
          return { ...view(await read(context.signal)), needsStop: true };
        }
        if (accepted && pending === accepted) pending = undefined;
        throw error;
      } finally {
        if (accepted) {
          accepted.transitioning = false;
          if (accepted.releaseRequested && pending === accepted) pending = undefined;
        }
      }
    }),
    finishStop: handle(async (input, context) => {
      requireThat(input.requestsSettled === true, "Native stop requests must be settled before completion.");
      return gate.locked(async () => {
        requireThat(gate.run?.id === input.runID && gate.run.operatorStop,
          "The run or operator stop changed; inspect and retry.");
        // Old attempts may finish after a newer retry, but the fence stays until
        // every issued native pass has finished. Never expire these implicitly.
        gate.run.operatorStop.nativeStops = (gate.run.operatorStop.nativeStops ?? [])
          .filter(token => token !== input.operationID);
        await gate.save();
        return view(gate.run);
      }, context.signal);
    }),
    confirm: handle(async (input, context) => {
      requireThat(input.rootInboxEmpty === true,
        "Native root inbox inspection must confirm that no queued input remains.");
      requireThat(input.participantInboxesEmpty === true,
        "Native descendant inbox inspection must confirm that no queued input remains.");
      return gate.locked(async () => {
        requireThat(gate.run?.id === input.runID &&
          gate.run.operatorStop?.id === input.operationID,
        "The run or operator stop changed; inspect and retry.");
        requireThat(gate.run.operatorStop.inspectionReady === true,
          "Admissions were pending at the operator fence; retry interrupt/cancel before fresh native inbox inspection.");
        requireThat(gate.run.operatorStop.nativeStarted === true,
          "The native stop pass was not reserved; use the updated recovery client.");
        requireThat(!gate.run.operatorStop.nativeStops?.length,
          "Native stop attempts are still outstanding; finish them before confirmation or resume.");
        if (input.continuation) {
          requireThat(gate.run.operatorStop.continueAfterStop && gate.run.phase === "BLOCKED" &&
            gate.run.operatorStop.blockID === (gate.run.blockCause?.id ?? null),
          "This stop cannot continue the current blocked episode; retry /swarm-resume.");
          requireThat(pending && pending.request === input.continuation.request &&
            pending.operationID === input.operationID && pending.runID === gate.run.id &&
            pending.stopRevision + 1 === gate.run.stopRevision,
          "Resume request changed; retry /swarm-resume.");
          await gate.authorize(gate.run.root, ["orchestrator"]);
        }
        const root = await gate.ctx.session.get({ sessionID: gate.run.root });
        requireThat(!isBusy(root), "The orchestrator is still running; retry interrupt.");
        // The Promise plugin API has no inbox methods. This authenticated
        // operator acknowledgement follows the CLI's root/descendant inbox
        // inspection; ordinary resume cannot clear an uncertain inbox fence.
        await gate.confirmParticipantStops("Participant stops are not confirmed; retry interrupt.",
          { rootInboxConfirmed: true, participantInboxesConfirmed: true });
        if (input.continuation) requireThat(pending?.request === input.continuation.request,
          "Resume request changed; retry /swarm-resume.");
        delete gate.run.operatorStop;
        if (input.continuation) {
          const accepted = pending;
          accepted.transitioning = true;
          try {
            await gate.resumeStopped(gate.run.root, { prompt: accepted.prompt, stopsConfirmed: true });
            await gate.checkCandidate();
            await gate.commit();
          } finally {
            if (pending === accepted) pending = undefined;
          }
        } else await gate.save();
        // Keep the exact stop transaction's result; a later inspection can
        // describe a different block or operator stop by the time it is read.
        return view(gate.run);
      }, context.signal);
    }),
  });
  return async (sessionID, prompt) => {
    const previous = pending;
    const run = await read();
    requireThat(run?.phase === "BLOCKED", "Only a blocked run can resume.");
    requireThat(run.root === sessionID, "Open the swarm's root session first.");
    const root = await gate.ctx.session.get({ sessionID });
    requireThat(gate.isActiveOrchestrator(root, run), "Switch the root session back to Orchestrator before resuming.");
    gate.requireResumePlan(run);
    const { runID, blockID, stopRevision } = view(run);
    const current = await read();
    requireThat(current?.phase === "BLOCKED" && current.id === runID &&
      (current.blockCause?.id ?? null) === blockID && (current.stopRevision ?? 0) === stopRevision &&
      pending === previous, "The blocked run or resume request changed; retry /swarm-resume.");
    requireThat(!pending?.transitioning && !(pending?.client && (sameEpisode(current) ||
      (pending.runID === runID && stopRevision === pending.stopRevision + 1 && current.operatorStop?.continueAfterStop))),
    "A resume is already pending. Complete it in the root TUI or with oc2-swarms before retrying.");
    const event = { request: randomUUID(), root: sessionID, runID, blockID, stopRevision };
    const { promise, resolve } = Promise.withResolvers();
    const command = { ...event, prompt, acknowledge: resolve };
    pending = command;
    try {
      await registration.events.emit("resumeRequested", event);
    } catch (error) {
      if (pending?.request === event.request && !pending.client) pending = undefined;
      throw error;
    }
    // Do not enqueue a synthetic notice during native inbox inspection. A CLI
    // client can finish an unclaimed request with the same saved attachments.
    if (pending?.request === event.request) {
      let timer;
      try {
        await Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Resume pending. Repeat the original command in the root TUI or use oc2-swarms resume ${runID} --request ${event.request}. ` +
              `If an interrupt is needed, repeat /swarm-resume with its clarification and attachments after stopping.`));
          }, 1500);
        })]);
      } finally { clearTimeout(timer); }
    }
  };
}
