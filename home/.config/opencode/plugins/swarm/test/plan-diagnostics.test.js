import assert from "node:assert/strict";
import test from "node:test";
import {
  diagnosticText, errorEvidence, failureKind, policyEvidence,
} from "../lib/plan-diagnostics.js";

test("diagnostics allowlist bounded error causes and redact common credential forms", () => {
  const cause = Object.assign(new Error("Authorization: Bearer synthetic-token token=synthetic-secret"), {
    _tag: "ToolError", code: "DENIED", secret: "private-field", data: { body: "private-body" },
  });
  const error = new Error("https://user:synthetic-password@localhost/path", { cause });
  cause.cause = error;
  const evidence = errorEvidence(error);
  const text = JSON.stringify(evidence);
  assert.equal(evidence.cause._tag, "ToolError");
  assert.equal(evidence.cause.code, "DENIED");
  assert.doesNotMatch(text, /synthetic-|private-|stack/);
  assert.equal(evidence.cause.cause, undefined);
  assert.equal(diagnosticText("x".repeat(2000)).length, 400);
  assert.equal(diagnosticText({ toString() { throw new Error("unsafe"); } }), undefined);
  assert.doesNotMatch(diagnosticText('Rejected {"access_token": "synthetic secret with spaces"}'), /synthetic/);
  assert.doesNotMatch(diagnosticText("Bearer synthetic-token"), /synthetic/);
  assert.deepEqual(errorEvidence({ get message() { throw new Error("unsafe getter"); } }), {});
  for (const value of ['prefix"padding synthetic-secret', 'Bearer prefix"padding synthetic-secret',
    "prefix\\\"padding synthetic-secret", "prefix'padding synthetic-secret"]) {
    const message = JSON.stringify({ password: value });
    assert.doesNotMatch(JSON.stringify(errorEvidence(new Error(message))), /synthetic-secret/);
    assert.doesNotMatch(diagnosticText(diagnosticText(message)), /synthetic-secret/);
  }
  assert.doesNotMatch(diagnosticText('password="prefix\\"padding synthetic-secret'), /synthetic-secret/);
  assert.doesNotMatch(diagnosticText("password='prefix\\'padding synthetic-secret'"), /synthetic-secret/);
});

test("classification uses stages and typed codes, never message matching", () => {
  assert.equal(failureKind(new Error("Permission denied: read"), "open"), "filesystem");
  assert.equal(failureKind(new Error("Plugin reloaded"), "authorize"), "authorization");
  for (const [code, expected] of [
    ["SWARM_TIMEOUT", "timeout"], ["SWARM_RELOAD", "reload"], ["SWARM_CANCELLED", "cancelled"],
  ]) assert.equal(failureKind({ code }, "authorize"), expected);
  assert.equal(failureKind({ name: "AbortError" }, "authorize"), "cancelled");
  assert.equal(failureKind({}, "validate"), "validation");
  assert.equal(failureKind({}, "unexpected"), "unknown");
});

test("policy evidence retains order, reports truncation, and never claims a winner", () => {
  const rules = Array.from({ length: 40 }, (_, index) => ({
    action: "read", resource: `/repo/${index}`, effect: "deny", secret: "private-field",
  }));
  rules.push({ action: "shell", resource: "token=secret", effect: "allow" });
  const evidence = policyEvidence(rules);
  assert.equal(evidence.total, 40);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.rules.length, 32);
  assert.equal(evidence.rules[0].resource, "/repo/8");
  assert.doesNotMatch(JSON.stringify(evidence), /private-field|token/);
  assert.deepEqual(policyEvidence(undefined), { available: false });
});
