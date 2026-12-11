// Palette order is part of the visual identity; collisions are intentional.
const signatures = [..."◈▣⌖∿◐≡◇⊕△□⌁⊙○✦⊞◎"];
export function signature(role, plain = false) {
  let hash = 2166136261;
  for (const char of role) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return plain ? (hash & 15).toString(16).toUpperCase() : signatures[hash & 15];
}

export function duration(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "—";
  const seconds = Math.floor(Math.max(0, end - start) / 1000);
  const pair = n => String(n).padStart(2, "0");
  return (seconds >= 3600 ? `${Math.floor(seconds / 3600)}:` : "") +
    `${pair(Math.floor(seconds / 60) % 60)}:${pair(seconds % 60)}`;
}

export function stateLabel(run, requests) {
  if (["BLOCKED", "CANCELLED"].includes(run.phase)) return run.phase;
  if (run.report) return "APPROVED";
  if (requests.length) return "INPUT NEEDED";
  return run.phase.replaceAll("_", " ");
}

export function waveFrame(width, received, total, progress = null) {
  const filled = total ? Math.min(width, Math.round(width * received / total)) : 0;
  const crest = progress === null ? -4 : Math.floor(width * progress);
  return Array.from({ length: width }, (_, i) => {
    if (i === crest) return "peak";
    if (i < crest && crest - i <= 2) return "tail";
    return i < filled ? "fill" : "track";
  });
}

export function scanPosition(ms) {
  return (1 - Math.cos((ms % 6000) * Math.PI / 3000)) / 2;
}
