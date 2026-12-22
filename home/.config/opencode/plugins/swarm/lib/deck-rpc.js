// Shared with the terminal client. Keep the server controller out of its imports.
const string = { type: "string" };
const fields = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

export const deckDefinition = {
  id: "swarm-deck",
  events: { updated: { schema: fields({ root: string }) } },
  methods: {
    snapshot: {
      input: { ...fields({ sessionID: string }), properties: {
        sessionID: string, runID: string, offset: { type: "integer", minimum: 0 }, revision: string, compact: { type: "boolean" },
        signalCount: { type: "integer", minimum: 0 }, signalDigest: string, latestSignal: { type: "boolean" },
      } },
      output: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
      errors: {},
    },
    initialPlan: {
      input: fields({ sessionID: string, runID: string }),
      output: { anyOf: [{ type: "null" }, fields({ content: string })] },
      errors: {},
    },
    reviewReport: {
      input: fields({ sessionID: string, runID: string, signalID: string }),
      output: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
      errors: {},
    },
    htmlReport: {
      input: fields({ sessionID: string, runID: string }),
      output: { anyOf: [
        { type: "null" },
        fields({ path: string, content: string }),
        fields({ path: string, error: string }),
      ] },
      errors: {},
    },
    openReport: {
      input: fields({ sessionID: string, runID: string, candidate: string }),
      output: fields({ path: string }),
      errors: {},
    },
  },
};
