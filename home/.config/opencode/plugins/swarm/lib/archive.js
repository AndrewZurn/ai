const ARCHIVED_PHASES = new Set(["APPROVED", "CANCELLED"]);

export function runEndedAt(run) {
  if (!run || !ARCHIVED_PHASES.has(run.phase)) return null;
  return run.history?.findLast(entry => entry.phase === run.phase)?.at ?? null;
}

export function isArchivedRun(run, expectedID = null) {
  if (!run || typeof run !== "object") return false;
  if (typeof run.id !== "string" || !run.id || run.id.includes("/")) return false;
  if (expectedID !== null && run.id !== expectedID) return false;
  return ARCHIVED_PHASES.has(run.phase);
}

export async function readRunRecord(gate, runID, signal) {
  const active = await gate.runtime.wait("run inspect", () => gate.ctx.storage.get(gate.key), undefined, signal);
  if (!runID || active?.id === runID) return active ? { run: active, archived: false } : null;
  if (typeof runID !== "string" || !runID || runID.includes("/") || runID === "artifacts" || runID === "planFailure")
    return null;
  const archived = await gate.runtime.wait("archived run inspect",
    () => gate.ctx.storage.get(`${gate.key}/${runID}`), undefined, signal);
  if (!isArchivedRun(archived, runID)) return null;
  return { run: archived, archived: true };
}

export async function listArchivedRuns(gate, activeID, signal) {
  if (typeof gate.ctx.storage.scan !== "function") return [];
  const prefix = `${gate.key}/`;
  const runs = [];
  const visited = new Set();
  let after;
  do {
    const page = await gate.runtime.wait("archived runs scan", () => gate.ctx.storage.scan({
      prefix, ...(after ? { after } : {}), limit: 128,
    }), undefined, signal);
    for (const entry of page.entries ?? []) {
      const key = entry?.key;
      const suffix = typeof key === "string" && key.startsWith(prefix) ? key.slice(prefix.length) : null;
      if (!suffix || suffix.includes("/") || suffix === activeID) continue;
      if (!isArchivedRun(entry.value, suffix)) continue;
      runs.push(entry.value);
    }
    after = page.next;
    if (after && visited.has(after)) break;
    visited.add(after);
  } while (after);
  runs.sort((a, b) => {
    const diff = (runEndedAt(b) ?? b.startedAt ?? 0) - (runEndedAt(a) ?? a.startedAt ?? 0);
    return diff || String(b.id).localeCompare(String(a.id));
  });
  return runs;
}
