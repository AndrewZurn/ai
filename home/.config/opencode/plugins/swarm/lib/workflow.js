import fs from "node:fs";

export const workflowFile = new URL("../workflow.json", import.meta.url);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateWorkflow(value) {
  const fail = message => { throw new Error(`Invalid swarm workflow: ${message}`); };
  if (!object(value) || value.version !== 1 ||
    Object.keys(value).some(key => !["version", "reviewers"].includes(key)) ||
    !object(value.reviewers)) fail("expected version 1 and reviewers.");
  const entries = Object.entries(value.reviewers);
  if (!entries.some(([, entry]) => entry?.required === true)) fail("at least one required reviewer is needed.");
  for (const [role, entry] of entries) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(role) ||
      ["builder", "orchestrator", "build", "plan", "constructor", "prototype"].includes(role)) {
      fail(`invalid reviewer ID ${role}.`);
    }
    if (!object(entry) || typeof entry.required !== "boolean" ||
      typeof entry.description !== "string" || !entry.description.trim() ||
      Object.keys(entry).some(key => !["required", "description", "after"].includes(key))) {
      fail(`${role} needs required (boolean) and a nonempty description.`);
    }
    if (entry.after !== undefined && (!Array.isArray(entry.after) ||
      entry.after.some(dependency => typeof dependency !== "string" ||
        !Object.hasOwn(value.reviewers, dependency) || dependency === role) ||
      new Set(entry.after).size !== entry.after.length)) {
      fail(`${role}.after must list unique, known reviewers other than itself.`);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = role => {
    if (visiting.has(role)) fail("reviewer dependencies must not contain cycles.");
    if (visited.has(role)) return;
    visiting.add(role);
    for (const dependency of value.reviewers[role].after ?? []) visit(dependency);
    visiting.delete(role);
    visited.add(role);
  };
  for (const [role] of entries) visit(role);
  return structuredClone(value);
}

// Skipped specialists are omitted from the candidate's graph, not auto-selected.
export function reviewerDependencies(workflow, role, participants) {
  return (workflow?.reviewers[role]?.after ?? []).filter(role => participants.includes(role));
}

export function reviewerAncestors(workflow, role, participants) {
  const ancestors = new Set();
  const visit = role => {
    for (const dependency of reviewerDependencies(workflow, role, participants)) {
      if (ancestors.has(dependency)) continue;
      ancestors.add(dependency);
      visit(dependency);
    }
  };
  visit(role);
  return [...ancestors];
}

// Strict JSON and no executable conditions. Read on plugin load; /reload applies
// edits for new runs. Active runs keep their persisted configuration.
export function readWorkflow(file = workflowFile) {
  return validateWorkflow(JSON.parse(fs.readFileSync(file, "utf8")));
}
