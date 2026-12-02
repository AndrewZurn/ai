// Small, anchored path globs: *, ?, and ** as a complete path segment.
// No dependencies, negation, brace expansion, or Git-ignore rule precedence.
export function validateCandidateIgnore(value = []) {
  const fail = () => { throw new Error(
    "Invalid swarm candidateIgnore: expected an array of repository-relative globs using *, ?, and ** path segments.",
  ); };
  if (!Array.isArray(value) || value.length > 256) fail();
  for (const pattern of value) {
    if (typeof pattern !== "string" || !pattern || pattern.length > 512 ||
      pattern !== pattern.trim() || /[\\\x00-\x1f\x7f!{}[\]:]/.test(pattern) ||
      !/[^/*?]/.test(pattern)) fail();
    const parts = pattern.replace(/\/$/, "").split("/");
    if (parts.some(part => !part || part === "." || part === ".." ||
      (part.includes("**") && part !== "**"))) fail();
  }
  return [...value];
}

export function candidateIgnoreMatcher(patterns = []) {
  const expressions = validateCandidateIgnore(patterns).map(pattern => {
    const parts = (pattern.endsWith("/") ? `${pattern}**` : pattern).split("/");
    const expression = parts.map((part, index) => {
      const last = index === parts.length - 1;
      if (part === "**") return last ? ".*" : "(?:[^/]+/)*";
      const segment = [...part].map(character => character === "*" ? "[^/]*"
        : character === "?" ? "[^/]" : character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
      return segment + (last ? "" : "/");
    }).join("");
    return new RegExp(`^${expression}$`);
  });
  return file => expressions.some(expression => expression.test(file));
}
