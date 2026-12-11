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
  const crest = progress === null ? -4 : Math.min(width - 1, Math.floor(width * progress));
  return Array.from({ length: width }, (_, i) => {
    if (i === crest) return "peak";
    if (i < crest && crest - i <= 2) return "tail";
    return i < filled ? "fill" : "track";
  });
}

export function scanPosition(ms) {
  return (1 - Math.cos((ms % 6000) * Math.PI / 3000)) / 2;
}

const runningColors = ["#42d5df", "#be98ff", "#64a9ff"];
const lightRunningColors = ["#087c89", "#7a46ae", "#265fbe"];

export function progressBar(run, state, width, now, motion, light, reportWave = null) {
  if (state === "APPROVED") {
    const green = light ? "#27754f" : "#49bd87";
    return { cells: waveFrame(width, 1, 1, motion ? (now % 4200) / 4200 : null),
      accent: green, track: green, tail: light ? "#32865b" : "#78dba5", peak: light ? "#399667" : "#acf2c8" };
  }
  const alert = state === "BLOCKED" || state === "INPUT NEEDED";
  const cancelled = state === "CANCELLED";
  const measured = ["REVIEWING", "REVIEW_HANDOFF"].includes(run.phase) ||
    ((alert || cancelled) && !!run.candidate);
  const moving = motion && !cancelled;
  const cycle = Math.floor(now / 3000);
  const progress = !moving ? null : alert ? scanPosition(now) : measured ? reportWave : now / 3000 - cycle;
  const cells = waveFrame(width, measured ? run.submitted : 0, run.total, progress);
  const palette = light ? lightRunningColors : runningColors;
  const activityColor = moving && !measured ? cycle : Math.max(0, run.submitted - 1);
  const accent = cancelled ? "#808080" : state === "BLOCKED" ? "#ef5757" :
    state === "INPUT NEEDED" ? "#e8b640" : palette[activityColor % 3];
  // Tint the entire alert track, including an alert before any review exists.
  const track = state === "BLOCKED" ? "#ad4646" : state === "INPUT NEEDED" ? "#ac892f" :
    !measured && !cancelled ? accent : light ? "#6c7180" : "#697388";
  return { cells, accent, track, tail: accent, peak: alert || light ? accent : "#ffffff" };
}

const signalWindowSize = 12;

// An absent anchor follows the tail. Stable IDs keep reading position when
// events arrive, even if two signals have the same timestamp and text.
export function signalWindow(signals, anchor, slot = 0) {
  const last = signals.length - 1;
  const index = anchor == null ? -1 : signals.findIndex(s => s.id === anchor);
  const cursor = index < 0 ? last : index;
  const start = Math.max(0, Math.min(cursor - slot, signals.length - signalWindowSize));
  return { cursor, start, visible: signals.slice(start, start + signalWindowSize) };
}
