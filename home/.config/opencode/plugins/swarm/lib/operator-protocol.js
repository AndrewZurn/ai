// Shared contract: safe to load in clients without importing the controller.
const string = { type: "string" };
const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const snapshotSchema = {
  anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }],
};
const errors = { conflict: object({ reason: string }) };
export const operatorProtocolVersion = 2;

export const operatorDefinition = {
  id: "swarm-operator",
  events: {},
  methods: {
    beginStop: {
      input: object({ runID: string, operationID: string }),
      output: snapshotSchema,
      errors,
    },
    inspect: {
      errors: {},
      input: { type: "object", additionalProperties: false },
      output: snapshotSchema,
    },
    control: {
      output: snapshotSchema,
      input: {
        ...object({
          runID: { type: "string", minLength: 1 },
          protocolVersion: { type: "integer", const: operatorProtocolVersion },
          action: { type: "string", enum: ["resume", "interrupt", "cancel"] },
          clarification: string, expectedBlockID: { type: ["string", "null"] },
          expectedStopRevision: { type: "integer", minimum: 0 },
          continueAfterStop: { type: "boolean" },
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
          continuation: { ...object({ clarification: string }), required: [] },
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
