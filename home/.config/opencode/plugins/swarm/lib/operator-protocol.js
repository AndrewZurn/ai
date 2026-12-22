// Shared contract: safe to load in clients without importing the controller.
const string = { type: "string" };
const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const snapshotSchema = {
  anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }],
};
const errors = { conflict: object({ reason: string }) };
const commitTarget = { runID: string, root: string, candidate: string, checkout: string };
export const operatorProtocolVersion = 3;

export const operatorDefinition = {
  id: "swarm-operator",
  events: {
    resumeRequested: { schema: object({
      request: string, root: string, runID: string, blockID: { type: ["string", "null"] },
      stopRevision: { type: "integer" },
    }) },
  },
  methods: {
    commitPreview: {
      input: object(commitTarget),
      output: object({ branch: string, revision: string,
        files: { type: "array", items: object({ code: string, path: string }) } }),
      errors,
    },
    commit: {
      input: object({ ...commitTarget, revision: string, message: string }),
      output: object({ hash: string, branch: string }),
      errors,
    },
    prompt: {
      input: { ...object({ runID: string, root: string, messageID: string, text: string, expectedPhase: string,
        planRequest: string, expectedBlockID: { type: ["string", "null"] }, expectedStopRevision: { type: "integer" } }),
        required: ["runID", "root", "messageID", "text", "expectedPhase", "expectedBlockID", "expectedStopRevision"] },
      output: object({ messageID: string }), errors,
    },
    releaseResume: {
      input: object({ request: string, client: string }), output: snapshotSchema, errors,
    },
    beginStop: {
      input: object({ runID: string, operationID: string }),
      output: snapshotSchema,
      errors,
    },
    inspect: {
      errors: {},
      input: { ...object({ request: string }), required: [] },
      output: snapshotSchema,
    },
    history: {
      errors: {},
      input: { ...object({ runID: string }), required: [] },
      output: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    recheck: {
      input: object({
        runID: string, expectedStopRevision: { type: "integer", minimum: 0 },
        inboxesChecked: { type: "boolean", const: true },
      }),
      output: snapshotSchema, errors,
    },
    verify: {
      input: object({ runID: string }),
      output: object({
        runID: string, candidate: string,
        status: { type: "string", enum: ["matches", "changed", "unverified"] },
        changes: { type: "array", items: {
          ...object({ kind: string, path: string }), required: ["kind"],
        } },
        reason: { type: ["string", "null"] },
      }),
      errors,
    },
    control: {
      output: snapshotSchema,
      input: {
        ...object({
          runID: { type: "string", minLength: 1 },
          protocolVersion: { type: "integer", const: operatorProtocolVersion },
          action: { type: "string", enum: ["resume", "interrupt", "cancel"] },
          clarification: string, expectedPhase: string, expectedBlockID: { type: ["string", "null"] },
          expectedStopRevision: { type: "integer", minimum: 0 },
          continueAfterStop: { type: "boolean" },
          request: string,
          client: string,
          inboxesChecked: { type: "boolean", const: true },
        }),
        required: ["runID", "action", "protocolVersion"],
      },
      errors,
    },
    confirm: {
      input: {
        ...object({
          runID: string, operationID: string,
          rootInboxEmpty: { type: "boolean", const: true },
          participantInboxesEmpty: { type: "boolean", const: true },
          continuation: object({ request: string }),
        }),
        required: ["runID", "operationID", "rootInboxEmpty", "participantInboxesEmpty"],
      },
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
