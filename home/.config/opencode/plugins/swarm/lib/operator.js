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
      input: object({ runID: string, operationID: string, rootInboxEmpty: { type: "boolean", const: true } }),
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
  const inspect = async (_, context) => {
    const run = await read(context.signal);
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
  const handle = action => async (input, context) => {
    try {
      await action(input, context);
      return inspect({}, context);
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
      await gate.control(run.root, input.action, {
        runID: input.runID, signal: context.signal,
        ...(input.action === "resume" ? {} : {
          operatorID: run.operatorStop?.id ?? randomUUID(),
        }),
      });
    }),
    confirm: handle(async (input, context) => {
      requireThat(input.rootInboxEmpty === true,
        "Native root inbox inspection must confirm that no queued input remains.");
      await gate.locked(async () => {
        requireThat(gate.run?.id === input.runID &&
          gate.run.operatorStop?.id === input.operationID,
        "The run or operator stop changed; inspect and retry.");
        const root = await gate.ctx.session.get({ sessionID: gate.run.root });
        requireThat(!isBusy(root), "The orchestrator is still running; retry interrupt.");
        // The Promise plugin API has no inbox methods. This authenticated
        // operator acknowledgement follows the CLI's native inbox inspection;
        // ordinary status/resume paths cannot clear an uncertain root fence.
        await gate.confirmParticipantStops("Participant stops are not confirmed; retry interrupt.",
          { rootInboxConfirmed: true });
        delete gate.run.operatorStop;
        await gate.save();
      }, context.signal);
    }),
  });
}
