import { requireThat } from "./protocol.js";
import { isBusy } from "./controller.js";
import { randomUUID } from "node:crypto";
import { operatorProtocolVersion } from "./operator-protocol.js";
export { operatorDefinition } from "./operator-protocol.js";

// This is an authenticated operator surface, not an agent tool. Inspection does
// not acquire the workflow queue, recheck candidates, or enqueue model turns.
export function registerOperator(ctx, gate, definition) {
  const read = signal => gate.runtime.wait("operator inspect",
    () => gate.ctx.storage.get(gate.key), undefined, signal);
  const view = run => {
    if (!run) return null;
    return {
      runID: run.id, root: run.root, directory: run.directory, rootDirectory: run.location,
      protocolVersion: operatorProtocolVersion,
      phase: run.phase, reason: run.reason ?? null, round: run.round,
      maxRounds: run.maxRounds, rootStopRequired: run.rootStopRequired ?? false,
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
  const inspect = async (_, context) => view(await read(context.signal));
  const handle = action => async (input, context) => {
    try {
      const receipt = await action(input, context);
      return receipt ?? inspect({}, context);
    } catch (error) {
      return context.error("conflict", error.message, { reason: error.message });
    }
  };
  return ctx.rpc.register(definition, {
    inspect,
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
      const receipt = await gate.control(run.root, input.action, {
        runID: input.runID, signal: context.signal,
        ...(input.expectedBlockID !== undefined ? { expectedBlockID: input.expectedBlockID } : {}),
        ...(input.expectedStopRevision !== undefined ? { expectedStopRevision: input.expectedStopRevision } : {}),
        ...(input.clarification !== undefined ? { prompt: { text: input.clarification } } : {}),
        ...(input.continueAfterStop ? { continueAfterStop: true } : {}),
        ...(input.action === "resume" ? {} : {
          operatorID: run.operatorStop?.id ?? randomUUID(),
        }),
      });
      // Do not re-read outside the transaction: another retry may already have
      // issued a different native-stop token by the time this response is sent.
      return view(receipt);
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
          "This stop cannot continue the current blocked episode; retry /swarm-continue.");
          await gate.authorize(gate.run.root, ["orchestrator"]);
        }
        const root = await gate.ctx.session.get({ sessionID: gate.run.root });
        requireThat(!isBusy(root), "The orchestrator is still running; retry interrupt.");
        // The Promise plugin API has no inbox methods. This authenticated
        // operator acknowledgement follows the CLI's root/descendant inbox
        // inspection; ordinary resume cannot clear an uncertain inbox fence.
        await gate.confirmParticipantStops("Participant stops are not confirmed; retry interrupt.",
          { rootInboxConfirmed: true, participantInboxesConfirmed: true });
        delete gate.run.operatorStop;
        if (input.continuation) {
          await gate.resumeStopped(gate.run.root, "continue", {
            prompt: { text: input.continuation.clarification ?? "" }, stopsConfirmed: true,
          });
          await gate.checkCandidate();
          await gate.commit();
        } else await gate.save();
        // Keep the exact stop transaction's result; a later inspection can
        // describe a different block or operator stop by the time it is read.
        return view(gate.run);
      }, context.signal);
    }),
  });
}
