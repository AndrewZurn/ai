// Diagnostics are evidence, not a second permission evaluator. Never infer the
// winning rule from the captured policy or an error's human-readable message.
export function diagnosticText(value, limit = 400) {
  if (typeof value !== "string") return undefined;
  return value.slice(0, 8192)
    .replace(/((?:["']?[\w-]*(?:password|token|secret|api[_-]?key|authorization)["']?)\s*[=:]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|(?:(?:Bearer|Basic)\s+)?[^\s,;}]+)/gi, "$1[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, "[redacted authorization]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, limit);
}

function field(value, key) {
  try { return value?.[key]; } catch { return undefined; }
}

export function errorEvidence(error, depth = 0, seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error) || depth === 3) return undefined;
  seen.add(error);
  const result = {};
  for (const key of ["name", "_tag", "code", "message"]) {
    const value = diagnosticText(field(error, key));
    if (value !== undefined) result[key] = value;
  }
  const cause = errorEvidence(field(error, "cause"), depth + 1, seen);
  if (cause) result.cause = cause;
  return result;
}

export class PlanReadError extends Error {
  constructor(stage, cause) {
    super(`Plan ${stage} failed.`, { cause });
    this.name = "PlanReadError";
    this.stage = stage;
  }
}

export function failureKind(error, stage) {
  const code = field(error, "code");
  if (code === "SWARM_TIMEOUT" || field(error, "name") === "TimeoutError") return "timeout";
  if (code === "SWARM_RELOAD") return "reload";
  if (code === "SWARM_CANCELLED" || field(error, "name") === "AbortError") return "cancelled";
  // The stage establishes the boundary, not the denying rule or hook. Original
  // SDK tags/codes are preserved as evidence without guessing their meaning.
  if (stage === "authorize") return "authorization";
  if (stage === "validate") return "validation";
  if (["resolve", "open", "stat", "read", "close"].includes(stage)) return "filesystem";
  return "unknown";
}

export function policyEvidence(rules) {
  if (!Array.isArray(rules)) return { available: false };
  const relevant = rules.filter(rule => typeof rule?.action === "string" &&
    (rule.action === "read" || /[*?]/.test(rule.action)));
  return {
    available: true, total: relevant.length, truncated: relevant.length > 32,
    rules: relevant.slice(-32).map(rule => ({
      action: diagnosticText(rule.action, 128), resource: diagnosticText(rule.resource, 512),
      effect: ["allow", "ask", "deny"].includes(rule.effect) ? rule.effect : "unknown",
    })),
  };
}

export function planFailureSummary(diagnostic) {
  const guidance = {
    authorization: "Inspect current permission policy and denial evidence; the denying rule/hook is not exposed.",
    filesystem: "Check the plan path and filesystem access.",
    validation: "Repair the plan text or size.",
    timeout: "Check pending permission requests and service health before explicit resume.",
    cancelled: "The operation was interrupted; retry explicitly when ready.",
    reload: "The plugin was reloaded; retry explicitly after reload.",
    unknown: "Inspect the recorded error evidence before retrying.",
  };
  return `Plan cannot be read (${diagnostic.kind}, ${diagnostic.stage}; ${diagnostic.id}): ` +
    `${diagnostic.path ?? diagnostic.reference}. ${guidance[diagnostic.kind]}`;
}
