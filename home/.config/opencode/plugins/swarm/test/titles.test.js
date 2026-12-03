import assert from "node:assert/strict";
import test from "node:test";
import { runTitle } from "../lib/titles.js";

test("explicit task details take precedence and use only the first nonempty line", () => {
  assert.equal(runTitle("\n Implement   partner sync\nAcceptance: keep compatibility", {
    content: "# Different plan heading", path: "/repo/PLAN.md",
  }), "Implement partner sync");
});

test("default tasks use a plan heading outside fenced examples", () => {
  const content = "```md\n# Example only\n```\n\n# Partner pipeline ###\n\nImplementation details";
  assert.equal(runTitle("Implement the referenced plan.", { content }), "Partner pipeline");
  assert.equal(runTitle("Implement the referenced plan", { content: "## Nested heading" }), "Nested heading");
});

test("heading-free plans use a readable filename", () => {
  assert.equal(runTitle("Implement the referenced plan.", {
    content: "Plain text instructions", path: "/repo/plans/partner-pipeline_plan.md",
  }), "partner pipeline plan");
  assert.equal(runTitle("", { content: "Plain text" }), "Plan");
});

test("titles remove control characters and bound Unicode without broken surrogate pairs", () => {
  assert.equal(runTitle("Build\tpartner\u0000sync", {}), "Build partner sync");
  const title = runTitle("😀".repeat(100), {});
  assert.equal([...title].length, 80);
  assert.equal(title, `${"😀".repeat(79)}…`);
});
