import { choice, object, requireThat, text } from "./protocol.js";
import { isBusy } from "./controller.js";
import { randomUUID } from "node:crypto";

const snapshotSchema = {
  anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }],
};
const string = { type: "string" };
const errors = { conflict: object({ reason: string }) };

export const operatorDefinition = {
  id: "swarm-operator",
  events: {},
  methods: {
    inspect: {
      errors: {},
      input: { type: "object", additionalProperties: false },
      output: snapshotSchema,
    },
    control: {
      output: snapshotSchema,
      input: object({ runID: text, action: choice(["resume", "interrupt", "cancel"]) }),
      errors,
    },
    confirm: {
      input: object({
        runID: string, operationID: string,
        rootInboxEmpty: { type: "boolean", const: true },
        participantInboxesEmpty: { type: "boolean", const: true },
      }),
      output: snapshotSchema,
      errors,
    },
    finishStop: {
      input: object({
        runID: string, operationID: string, requestsSettled: { type: "boolean", const: true },
      }),
      output: snapshotSchema,
      errors,
    },
  },
};

// This is an authenticated operator surface, not an agent tool. Inspection does
// not acquire the workflow queue, recheck candidates, or enqueue model turns.
export function registerOperator(ctx, gate, definition) {
  const read = signal => gate.runtime.wait("operator inspect",
    () => gate.ctx.storage.get(gate.key), undefined, signal);
  const view = run => {
    if (!run) return null;
    return {
      runID: run.id, root: run.root, directory: run.directory,
      phase: run.phase, reason: run.reason ?? null, round: run.round,
      maxRounds: run.maxRounds, rootStopRequired: run.rootStopRequired ?? false,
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
    control: handle(async (input, context) => {
      requireThat(input && typeof input.runID === "string" &&
        ["resume", "interrupt", "cancel"].includes(input.action), "Invalid operator action.");
      const run = await read(context.signal);
      requireThat(run?.id === input.runID, "The run changed; select the current run and retry.");
      const receipt = await gate.control(run.root, input.action, {
        runID: input.runID, signal: context.signal,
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
      await gate.locked(async () => {
        requireThat(gate.run?.id === input.runID && gate.run.operatorStop,
          "The run or operator stop changed; inspect and retry.");
        // Old attempts may finish after a newer retry, but the fence stays until
        // every issued native pass has finished. Never expire these implicitly.
        gate.run.operatorStop.nativeStops = (gate.run.operatorStop.nativeStops ?? [])
          .filter(token => token !== input.operationID);
        await gate.save();
      }, context.signal);
    }),
    confirm: handle(async (input, context) => {
      requireThat(input.rootInboxEmpty === true,
        "Native root inbox inspection must confirm that no queued input remains.");
      requireThat(input.participantInboxesEmpty === true,
        "Native descendant inbox inspection must confirm that no queued input remains.");
      await gate.locked(async () => {
        requireThat(gate.run?.id === input.runID &&
          gate.run.operatorStop?.id === input.operationID,
        "The run or operator stop changed; inspect and retry.");
        requireThat(gate.run.operatorStop.inspectionReady === true,
          "Admissions were pending at the operator fence; retry interrupt/cancel before fresh native inbox inspection.");
        requireThat(!gate.run.operatorStop.nativeStops?.length,
          "Native stop attempts are still outstanding; finish them before confirmation or resume.");
        const root = await gate.ctx.session.get({ sessionID: gate.run.root });
        requireThat(!isBusy(root), "The orchestrator is still running; retry interrupt.");
        // The Promise plugin API has no inbox methods. This authenticated
        // operator acknowledgement follows the CLI's root/descendant inbox
        // inspection; ordinary resume cannot clear an uncertain inbox fence.
        await gate.confirmParticipantStops("Participant stops are not confirmed; retry interrupt.",
          { rootInboxConfirmed: true, participantInboxesConfirmed: true });
        delete gate.run.operatorStop;
        await gate.save();
      }, context.signal);
    }),
  });
}
