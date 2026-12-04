import assert from "node:assert/strict";
import test from "node:test";
import { readWorkflow, validateWorkflow } from "../lib/workflow.js";

test("default workflow runs specification review after the other participating reviewers", () => {
  assert.deepEqual(readWorkflow(), {
    version: 1,
    reviewers: {
      "adversarial-reviewer": {
        required: true,
        description: "Find defects, regressions, security risks, and unnecessary complexity in the implementation.",
      },
      "test-engineer": {
        required: true,
        description: "Check test coverage and independently verify behavior, including browser behavior for web changes.",
      },
      "specification-reviewer": {
        required: true,
        after: ["adversarial-reviewer", "test-engineer", "ui-design-reviewer"],
        description: "Verify that the implementation and its evidence satisfy every task requirement.",
      },
      "ui-design-reviewer": {
        required: false,
        description: "Review web interface usability, visual design, and interaction quality in a browser.",
      },
    },
  });
});

test("workflow rejects unknown fields, invalid IDs, ambiguous flags and empty required sets", () => {
  for (const value of [
    null, [], {}, { version: 2, reviewers: { safety: { required: true, description: "Review safety." } } },
    { version: 1, reviewers: {} },
    { version: 1, reviewers: { safety: { required: false, description: "Review safety." } } },
    { version: 1, reviewers: { safety: { required: "true", description: "Review safety." } } },
    { version: 1, reviewers: { safety: { required: true, description: "Review safety.", stage: "final" } } },
    { version: 1, reviewers: { safety: { required: true, description: "Review safety." }, extra: null } },
    { version: 1, reviewers: { builder: { required: true, description: "Review builds." } } },
    { version: 1, reviewers: { constructor: { required: true, description: "Review safety." } } },
    { version: 1, reviewers: { "../reviewer": { required: true, description: "Review safety." } } },
    { version: 1, reviewers: { safety: { required: true, description: "Review safety." } }, after: [] },
    { version: 1, reviewers: { safety: { required: true, description: "  " } } },
  ]) assert.throws(() => validateWorkflow(value), /Invalid swarm workflow/);
  const input = { version: 1, reviewers: { safety: { required: true, description: "Review safety." } } };
  const copy = validateWorkflow(input);
  input.reviewers.safety.required = false;
  assert.equal(copy.reviewers.safety.required, true);
});

test("after validates lists, references, duplicates, self-dependencies and cycles", () => {
  const entry = after => ({ required: true, description: "Review.", after });
  for (const after of [null, "checks", {}, [1], ["unknown"], ["final"], ["checks", "checks"]]) {
    assert.throws(() => validateWorkflow({ version: 1, reviewers: {
      checks: entry([]), final: entry(after),
    } }), /Invalid swarm workflow/);
  }
  for (const reviewers of [
    { a: entry(["b"]), b: entry(["a"]) },
    { a: entry(["b"]), b: entry(["c"]), c: entry(["a"]) },
    { root: entry([]), a: { ...entry(["b"]), required: false }, b: entry(["a"]) },
  ]) assert.throws(() => validateWorkflow({ version: 1, reviewers }), /cycles/);
  const diamond = { version: 1, reviewers: {
    final: entry(["left", "right"]), left: entry(["root"]),
    right: entry(["root"]), root: entry([]),
  } };
  const copy = validateWorkflow(diamond);
  diamond.reviewers.final.after.push("unknown");
  assert.deepEqual(copy.reviewers.final.after, ["left", "right"]);
});
