import { PROOF_KEY, authFetch, checkAuth, requireSignIn, signOut } from "/auth.js";
import { signalWindow, signature } from "/deck-display.js";
import { mountAgentFeed } from "/agent-feed.js";
import { closeOperator, openOperator } from "/operator.js";
import { closeLauncher, openLauncher } from "/launcher.js";
import { closePlan, openPlan } from "/plan-viewer.js";
import { closeOutputs, openOutputs, syncOutputs } from "/agent-outputs.js";
import { closeFindings, openFindings, syncFindings } from "/findings-viewer.js";
import { closeHtmlReport, openHtmlReport, syncHtmlReport } from "/report-viewer.js";

const display = document.querySelector("#display");
const link = document.querySelector("#link");
const fleetHeader = document.querySelector("#fleet-header").innerHTML;
const icons = {
  all: "M12 3 2 8l10 5 10-5Z M2 12l10 5 10-5 M2 16l10 5 10-5",
  attention: "M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z M12 9v4m0 3.5v.1",
  working: "M2 12h5l3-9 4 18 3-9h5",
  finished: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M7.5 12l3 3 6-6",
  unavailable: "M3 3l18 18M6 6Q3 7 2 8m7-3q7-2 13 3M5 12q2-2 5-2m5 0 4 2m-11 4q4-4 8 0m-4 4v.1",
  next: "m9 6 6 6-6 6",
};
const icon = name => `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const esc = value => String(value ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const clock = ms => ms ? new Date(ms).toLocaleTimeString([], { hour12: false }) : "—";
const tone = state => ({ BLOCKED: "blocked", "INPUT NEEDED": "input", APPROVED: "approved", CANCELLED: "cancelled" })[state] ?? "";
const chip = state => `<span class="chip ${tone(state)}">${esc(state)}</span>`;
const route = () => new URLSearchParams(location.hash.slice(1));
const href = (run, role = "") => "#" + new URLSearchParams({ root: run.root, id: run.id, ...(role && { role }) });
const button = (action, text, extra = "") => `<button data-action="${action}" data-key="${action}" ${extra}>${esc(text)}</button>`;
const attention = row => row.pendingStop || ["BLOCKED", "INPUT NEEDED"].includes(row.state);
const finished = row => !row.pendingStop && ["APPROVED", "CANCELLED"].includes(row.state);
const checkoutLabel = row => esc(row.branch ? `${row.branch} · ${row.directory}` : row.directory);
let fleet = [], run = null, missing = false, loaded = false;
let online = false, fresh = false, generation = 0, busy = false, queued = false, needFleet = true;
let connectionEpoch = 0;
let filter = "all", selected = "", only = false, anchor = null, slot = 0;
let seen = null, pulse = null, pulseTimer, lastConfirmed = null;
let rendered = "";
let receipt = "";
let authRequired = false, locked = false, reauthenticating = false, checkingSession = false;
let streamController = null, pollTimer = null, refreshTimer = null, signOutButton = null;

function fleetRow(row) {
  const latest = row.latest;
  const request = row.requests?.[0];
  const cue = row.pendingStop ? "Stop unconfirmed" : row.state === "BLOCKED" ? row.reason : request ? `${request.role} · ${request.label}` :
    ["REVIEWING", "REVIEW_HANDOFF"].includes(row.phase) ? `${row.submitted} of ${row.total} reports received` :
      row.archived ? (row.round ? `Archived · Round ${row.round}` : "Archived") : "";
  return `<article class="run-row">
    <div>${row.id ? `<a class="run-title" data-key="run:${esc(row.root)}:${esc(row.id)}" href="${esc(href(row))}">${esc(row.title || row.id)}</a>` :
      "<b>Checkout unavailable</b>"}<div class="path">${checkoutLabel(row)}</div></div>
    <div>${chip(row.state ?? "UNAVAILABLE")} ${row.unavailable ? `<small>Stale · ${clock(row.confirmed)}</small>` : ""}
    <div>${esc(cue)}</div>${request ? `<a class="text-button" data-key="request:${esc(row.root)}:${esc(row.id)}" href="${esc(href(row, request.role))}">Inspect request ↗</a>` : ""}</div>
    <div class="latest">${latest ? `<time>${clock(latest.at)}</time><div>${esc(latest.label)}</div>` : '<span class="muted">No signal yet</span>'}</div>
    ${row.id ? icon("next") : ""}
  </article>`;
}

function fleetView() {
  const finishedRows = fleet.filter(finished).sort((a, b) =>
    ((b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0)) ||
    a.directory.localeCompare(b.directory) || String(b.id ?? "").localeCompare(String(a.id ?? "")));
  const groups = [
    { key: "attention", title: "Needs attention", rows: fleet.filter(attention), empty: "No swarms need your attention." },
    { key: "working", title: "In progress", rows: fleet.filter(r => !attention(r) && !finished(r) && !r.unavailable), empty: "No runs in progress." },
    { key: "unavailable", title: "Unavailable", rows: fleet.filter(r => r.unavailable && !attention(r) && !finished(r)) },
    { key: "finished", title: "Finished", rows: finishedRows, empty: "Approved and cancelled runs appear here." },
  ];
  const stats = [{ key: "all", title: "Tracked runs", rows: fleet.filter(r => r.id) }, ...groups.filter(g => g.key !== "unavailable")];

  function group({ key, title, rows, empty }) {
    if (!rows.length && !empty) return "";
    return `<section class="group"><div class="heading ${key}">${icon(key)}<h2>${title}</h2><span class="count">${rows.length}</span></div>
      ${rows.map(fleetRow).join("") || `<p class="empty">${empty}</p>`}</section>`;
  }
  const header = `${fleetHeader}<div class="stats" role="group" aria-label="Filter runs">
    ${stats.map(({ key, title, rows }) => `<button class="stat ${key}" data-filter="${key}" data-key="${key}" aria-pressed="${filter === key}">
      <span>${title}</span><strong>${loaded ? rows.length : "—"}</strong>${icon(key)}</button>`).join("")}</div>`;
  if (!loaded) return header + `<p class="empty">${online ? "Reading fleet telemetry…" : "Fleet data unavailable · waiting for OpenCode."}</p>`;
  if (!fleet.length && filter === "all") return header + `<section class="panel standby">${icon("all")}<h2>No runs yet</h2>
    <p class="muted">Select New swarm to start from a project plan.</p></section>`;
  return header + groups.filter(g => filter === "all" || filter === g.key).map(group).join("");
}

function stations() {
  const rows = run.rows;
  const active = rows.find(row => row.role === selected);
  const waits = active?.waits ?? [];
  const points = new Map(rows.map((row, i) => {
    const angle = 2 * Math.PI * (i - 1) / Math.max(1, rows.length - 1) - Math.PI / 2;
    return [row.role, i ? [50 + 36 * Math.cos(angle), 50 + 38 * Math.sin(angle)] : [50, 50]];
  }));
  function edge(from, to, style) {
    if (!points.has(from) || !points.has(to)) return "";
    const [x1, y1] = points.get(from), [x2, y2] = points.get(to);
    return `<line class="edge ${style}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  }
  return `<section class="panel"><div class="heading"><div><div class="kicker">01 / Topology</div><h2>Agent orbit</h2></div><span class="count">${rows.length}</span></div>
    <div class="orbit ${rows.length > 9 ? "dense" : ""}"><svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
    <ellipse class="ring" cx="50" cy="50" rx="36" ry="38"/><ellipse class="ring" cx="50" cy="50" rx="21" ry="22"/>
    ${rows.slice(1).map(row => edge("orchestrator", row.role, row.active ? "active" : "")).join("")}
    ${waits.map(role => edge(selected, role, "trace")).join("")}</svg>
    ${rows.map(row => {
      const [x, y] = points.get(row.role);
      return `<button class="station ${fresh && row.running ? "running" : ""} ${row.sessionID ? "" : "unspawned"} ${waits.includes(row.role) ? "related" :
        selected && selected !== row.role ? "dim" : ""} ${pulse?.role === row.role ? "pulse" : ""}"
        data-role="${esc(row.role)}" data-key="node:${esc(row.role)}" aria-pressed="${selected === row.role}" style="--x:${x}%;--y:${y}%">
        <span class="icon" aria-hidden="true">${signature(row.role)}</span>${esc(row.role)}<small>${esc(row.status)}</small></button>`;
    }).join("")}</div>
    <div class="inspector">${active ? `<strong>${esc(active.role)}</strong> · ${esc(active.status)}
      ${waits.length ? `<p>Waiting for: ${waits.map(esc).join(", ")}</p>` : ""}
      ${active.sessionID ? "" : '<p class="muted">Session not spawned</p>'}
      <div id="agent-feed"${active.role === "orchestrator" ? ` data-round="${esc(run.round ?? "—")} of ${esc(run.maxRounds ?? "—")}"` : ""}></div>` :
      '<p class="muted">Select a station to trace its dependencies and signals.</p>'}</div></section>`;
}

const SEVERITY_ORDER = ["blocker", "major", "minor", "nit"];
function reportSignalMeta(signal) {
  if (!signal?.id?.startsWith("report:")) return null;
  if (signal.report && ["changes_requested", "blocked"].includes(signal.report.verdict)) return signal.report;
  const match = /^(Changes requested|Blocked)(?:\s*·\s*(\d+)\s+(?:findings?|unresolved))?$/.exec(signal.label ?? "");
  if (!match) return null;
  const isUnresolved = /unresolved$/.test(signal.label ?? "");
  const count = match[2] ? Number(match[2]) : 0;
  return {
    verdict: match[1] === "Blocked" ? "blocked" : "changes_requested",
    round: null,
    findings: isUnresolved ? 0 : count,
    unresolved: isUnresolved ? count : 0,
    severities: {},
  };
}

function htmlReportSignalMeta(signal) {
  if (!run?.report) return null;
  if (signal?.htmlReport) return signal.htmlReport;
  if (signal?.label === "HTML report ready") {
    return { round: run.round ?? null, findings: 0, resolved: 0 };
  }
  return null;
}

function renderSignal(s) {
  const classes = `signal ${s.role === selected ? "related" : ""} ${pulse?.id === s.id ? "pulse" : ""}`;
  const htmlMeta = htmlReportSignalMeta(s);
  if (htmlMeta) {
    const summary = htmlMeta.findings > 0
      ? `${htmlMeta.resolved} of ${htmlMeta.findings} ${htmlMeta.findings === 1 ? "finding" : "findings"} resolved`
      : "All required reviews approved";
    return `<button class="${classes} signal-alert approved"
      data-signal="${esc(s.id)}" data-html-report-signal="${esc(s.id)}" data-key="log:${esc(s.id)}"
      aria-pressed="${s.id === anchor}" aria-haspopup="dialog">
      <time>${clock(s.at)}</time>
      <span class="signal-lane"><span class="signal-card">
        <span class="signal-card-top">
          <strong class="signal-verdict">${icon("finished")}HTML report ready</strong>
          <span class="signal-count">Approved</span>
        </span>
        <small class="signal-role">${esc(s.role)}${htmlMeta.round ? ` · Round ${esc(htmlMeta.round)}` : ""}</small>
        <span class="signal-card-foot">
          <span class="signal-severities">${esc(summary)}</span>
          <span class="signal-action">View report →</span>
        </span>
      </span></span></button>`;
  }
  const meta = reportSignalMeta(s);
  if (!meta) {
    return `<button class="${classes}" data-signal="${esc(s.id)}" data-key="log:${esc(s.id)}" aria-pressed="${s.id === anchor}">
      <time>${clock(s.at)}</time><span>${esc(s.label)}<small>${esc(s.role)}</small></span></button>`;
  }
  const blocked = meta.verdict === "blocked";
  const countParts = [];
  if (meta.findings > 0) countParts.push(`${meta.findings} ${meta.findings === 1 ? "finding" : "findings"}`);
  if (meta.unresolved > 0) countParts.push(`${meta.unresolved} unresolved`);
  const countText = countParts.join(" · ");
  const severities = SEVERITY_ORDER
    .filter(level => Number(meta.severities?.[level]) > 0)
    .map(level => `${meta.severities[level]} ${level}`)
    .join(" · ");
  const cue = meta.findings > 0 || meta.unresolved > 0 ? "View findings →" : "View details →";
  return `<button class="${classes} signal-alert ${blocked ? "blocked" : "changes"}"
    data-signal="${esc(s.id)}" data-report-signal="${esc(s.id)}" data-key="log:${esc(s.id)}"
    aria-pressed="${s.id === anchor}" aria-haspopup="dialog">
    <time>${clock(s.at)}</time>
    <span class="signal-lane"><span class="signal-card">
      <span class="signal-card-top">
        <strong class="signal-verdict">${icon("attention")}${blocked ? "Blocked" : "Changes requested"}</strong>
        ${countText ? `<span class="signal-count">${esc(countText)}</span>` : ""}
      </span>
      <small class="signal-role">${esc(s.role)}${meta.round ? ` · Round ${esc(meta.round)}` : ""}</small>
      <span class="signal-card-foot">
        <span class="signal-severities">${esc(severities)}</span>
        <span class="signal-action">${cue}</span>
      </span>
    </span></span></button>`;
}

const visibleSignals = () => only && selected ? run.signals.filter(s => s.role === selected) : run.signals;
function signalLog() {
  const signals = visibleSignals();
  const { visible, cursor } = signalWindow(signals, anchor, slot);
  const unseen = seen ? run.signals.filter(s => !seen.has(s.id)).length : 0;
  const at = anchor && signals[cursor]?.at;
  return `<section class="panel" id="signals"><div class="heading"><div><div class="kicker">02 / Timeline</div>
    <h2>Signal log</h2></div><span class="count">${signals.length}</span></div>
    <div class="toolbar">${button("previous", "← Older", cursor < 1 ? "disabled" : "")}
    ${button("next", "Newer →", cursor >= signals.length - 1 ? "disabled" : "")}
    ${button("only", "Only this agent", `aria-pressed="${only}" ${selected ? "" : "disabled"}`)}
    ${anchor ? button("latest", `${unseen ? `${unseen} new · ` : ""}Return to latest`) : ""}</div>
    <div class="body-pad micro">${at ? `SELECTED EVENT · ${clock(at)} · MAP SHOWS CURRENT STATE` : "FOLLOWING LATEST"}</div>
    ${visible.toReversed().map(renderSignal).join("") ||
    '<p class="empty">No signals for this selection.</p>'}</section>`;
}

function detailView() {
  const back = '<a class="text-button" href="#" data-key="back">← Fleet overview</a>';
  if (!run) return `${back}<h1>Run telemetry</h1><p>${missing ? "This run is no longer available in this checkout." :
    online && !loaded ? "Reading fleet…" : !online || !fresh ? "Waiting for confirmed run data…" : "Loading…"}</p>`;
  const measured = ["REVIEWING", "REVIEW_HANDOFF"].includes(run.phase) ||
    (run.candidate && ["BLOCKED", "INPUT NEEDED", "CANCELLED"].includes(run.state));
  const progress = run.report ? 100 : measured && run.total ? Math.min(100, 100 * run.submitted / run.total) : 0;
  const work = !measured && !tone(run.state);
  return `<div class="deck ${tone(run.state)}">${back}<div class="hero"><div class="kicker">Run telemetry / Round ${esc(run.round)}</div>
    <h1>${esc(run.title)}</h1><div class="path">${checkoutLabel(run)}${run.plan ? ` · ${button("plan", run.plan, 'class="text-button" aria-haspopup="dialog" title="Read initial plan"')}` : ""}</div>
    <div class="meta">${chip(run.state)}${run.archived ? '<span class="micro">ARCHIVED · READ-ONLY</span>' : ""}${measured ? `${run.submitted} of ${run.total} reports received` : ""}</div>
    <div class="meter ${tone(run.state)} ${work ? "working" : ""}"><i style="width:${progress}%"></i></div>
    ${run.report ? `<div class="path">${button("html-report", `Approved report · ${run.report}`, 'class="text-button report-link" aria-haspopup="dialog" title="Open approved HTML report"')}</div>` : ""}
    ${run.pendingStop ? '<div class="alert">Stop unconfirmed. Check the sessions before reusing this checkout.</div>' : ""}
    ${run.state === "BLOCKED" || run.requests.length ? `<div class="alert ${tone(run.state)}">
      ${run.state === "BLOCKED" ? `<b>${esc(run.reason || "Run blocked")}</b><p>${esc(run.recovery)}</p>` : "<b>Input needed in OpenCode</b>"}
      ${run.requests.map((r, index) => `<div class="requests"><button data-request="${index}" data-key="request:${esc(r.id)}">${esc(r.role)} · ${esc(r.label)} ↗</button>
        <span class="path">${esc(r.session)}</span></div>`).join("")}</div>` : ""}</div>
    <div class="toolbar"><span class="micro">${run.archived ? "ARCHIVED RUN" : "RUN CONTROLS"}</span>
      ${button("outputs", "Agent outputs…", 'aria-haspopup="dialog"')}
      ${!run.archived && run.report && run.phase === "APPROVED" && !run.controls?.pendingStop ?
        button("commit", "Commit…", run.controls?.webCommits ? 'aria-haspopup="dialog"' :
          'disabled title="Update or reload the swarm plugin to enable commits"') : ""}
      ${!run.archived && !["APPROVED", "CANCELLED"].includes(run.phase) && !run.controls?.pendingStop ?
        button("prompt", "Send prompt…", run.controls?.webPrompts === false ? 'disabled title="Update the swarm plugin to enable guarded prompts"' : "") : ""}
      ${!run.archived && run.phase === "BLOCKED" ? button("resume", "Resume…") : ""}
      ${!run.archived && run.controls?.canRecheck ? button("recheck", "Recheck stop…", 'aria-haspopup="dialog"') : ""}
      ${!run.archived && !["APPROVED", "CANCELLED"].includes(run.phase) ? button("interrupt", "Interrupt…") + button("cancel", "Cancel run…") : ""}
      ${!run.archived && run.phase === "CANCELLED" && run.controls?.pendingStop ? button("cancel", "Retry cancel…") : ""}
      ${receipt ? `<span role="status">${esc(receipt)}</span>` : ""}</div>
    <div class="columns">${stations()}${signalLog()}</div></div>`;
}

function render() {
  if (locked) return;
  const focus = document.activeElement?.dataset.key;
  const live = online && fresh;
  link.className = live ? "live" : "";
  link.textContent = live ? "LIVE" : `STALE${lastConfirmed ? ` · last confirmed ${clock(lastConfirmed)}` : " · connecting"}`;
  display.classList.toggle("stale", !live);
  const html = route().has("root") ? detailView() : fleetView();
  if (html === rendered) return;
  display.innerHTML = rendered = html;
  mountAgentFeed(display.querySelector("#agent-feed"), run, run?.rows.find(row => row.role === selected));
  if (focus) {
    const target = display.querySelector(`[data-key="${CSS.escape(focus)}"]:not(:disabled)`) ??
      display.querySelector(run ? '[data-action="previous"]:not(:disabled), .station' : '.stat[aria-pressed="true"]');
    target?.focus({ preventScroll: true });
  }
}

function follow() { anchor = null; seen = null; slot = 0; }
function selectSignal(signal, position) {
  if (!signal) return;
  seen ??= new Set(run.signals.map(s => s.id));
  anchor = signal.id;
  selected = signal.role;
  slot = Math.max(0, Math.min(11, position));
}
function step(delta) {
  const signals = visibleSignals();
  const { cursor, start } = signalWindow(signals, anchor, slot);
  const index = Math.max(0, Math.min(signals.length - 1, cursor + delta));
  selectSignal(signals[index], index - start);
}
function clearSelection() { selected = ""; only = false; follow(); }
display.addEventListener("click", event => {
  const el = event.target.closest("button");
  if (!el) return;
  if (el.dataset.action === "launch") { openLauncher(target => { location.hash = href(target); }); return; }
  if (el.dataset.action === "plan") { openPlan(run); return; }
  if (el.dataset.action === "html-report") { openHtmlReport(run, "html-report"); return; }
  if (el.dataset.action === "outputs") { openOutputs(run, selected); return; }
  const request = el.dataset.request !== undefined && run?.requests[Number(el.dataset.request)];
  if (request || ["interrupt", "cancel", "resume", "prompt", "commit", "recheck"].includes(el.dataset.action)) {
    const root = run.root, id = run.id;
    openOperator(run, request?.kind || el.dataset.action, request, message => {
      if (run?.root === root && run.id === id) {
        receipt = message;
        if (message && el.dataset.action === "prompt") { clearSelection(); selected = "orchestrator"; }
        render();
      }
      void refresh(true);
    });
    return;
  }
  if (el.dataset.role) { selected = el.dataset.role; follow(); }
  if (el.dataset.signal) {
    const signals = visibleSignals(), index = signals.findIndex(s => s.id === el.dataset.signal);
    const chosen = signals[index];
    selectSignal(chosen, index - signalWindow(signals, anchor, slot).start);
    if (el.dataset.htmlReportSignal && chosen) {
      render();
      openHtmlReport(run, `log:${chosen.id}`);
      return;
    }
    if (el.dataset.reportSignal && chosen) {
      render();
      openFindings(run, chosen);
      return;
    }
  }
  if (el.dataset.filter) filter = filter === el.dataset.filter ? "all" : el.dataset.filter;
  switch (el.dataset.action) {
    case "only": only = !only; follow(); break;
    case "latest": follow(); if (!only) selected = ""; break;
    case "previous": step(-1); break;
    case "next": step(1); break;
  }
  render();
});
display.addEventListener("keydown", event => {
  if (!run) return;
  if (event.key === "Escape") { clearSelection(); render(); return; }
  if (!event.target.closest("#signals")) return;
  const directions = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, End: -Infinity };
  if (event.key === "Home") follow();
  else if (Object.hasOwn(directions, event.key)) step(directions[event.key]);
  else return;
  event.preventDefault(); render();
  display.querySelector(`[data-key="${CSS.escape(anchor ? `log:${anchor}` : "previous")}"]`)?.focus();
});

async function json(path) {
  const res = await authFetch(path);
  if (res.status === 401) throw new Error("Unauthorized");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Telemetry unavailable");
  return res.json();
}
async function refresh(discovery = false) {
  if (locked) return;
  needFleet ||= discovery;
  queued = true;
  if (busy) return;
  busy = true;
  try {
    while (queued && !locked) {
      queued = false;
      const epoch = generation, connection = connectionEpoch, params = route();
      try {
        if (needFleet || !params.has("root")) {
          needFleet = false;
          const data = await json("/fleet");
          if (locked || epoch !== generation) continue;
          const rowKey = r => r.id ? JSON.stringify([r.directory, r.root, r.id]) : r.directory;
          const previous = new Map(fleet.map(r => [rowKey(r), r]));
          fleet = data.map(row => {
            const old = previous.get(rowKey(row));
            return row.unavailable && old?.id === row.id && old?.root === row.root ? { ...old, ...row } : row;
          })
            .sort((a, b) => a.directory.localeCompare(b.directory) ||
              Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
              ((b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0)));
          loaded = true;
        }
        if (params.has("root")) {
          const next = await json(`/run?${params}`);
          if (locked || epoch !== generation) continue;
          const latest = next?.latest;
          if (run && latest && !run.signals.some(s => s.id === latest.id)) {
            pulse = latest; clearTimeout(pulseTimer);
            pulseTimer = setTimeout(() => { pulse = null; render(); }, 1200);
          }
          run = next; missing = !next;
          syncOutputs(next);
          syncFindings(next);
          syncHtmlReport(next);
          if (missing) closePlan();
          if (anchor && !run?.signals.some(s => s.id === anchor)) follow();
        }
        // A reconnect does not invalidate same-route content. Only the LIVE
        // indicator needs a snapshot from the current connection.
        fresh = connection === connectionEpoch;
        lastConfirmed = Date.now();
      } catch {
        if (locked || epoch !== generation) continue;
        fresh = false; needFleet = true;
      }
      render();
    }
  } finally { busy = false; }
}
function navigate() {
  if (locked) return;
  generation++; clearSelection(); selected = route().get("role") ?? ""; run = null; missing = false;
  fresh = false; lastConfirmed = null; pulse = null; receipt = ""; render(); void refresh(true);
}
function stopLive() {
  streamController?.abort(); streamController = null;
  clearInterval(pollTimer); pollTimer = null;
  clearTimeout(refreshTimer); refreshTimer = null;
  clearTimeout(pulseTimer); pulseTimer = null;
  mountAgentFeed(null);
  closePlan();
  closeOutputs();
  closeFindings();
  closeHtmlReport();
  closeLauncher();
  closeOperator();
}
function lockDisplay(message = "Sign in to open Swarm Command.") {
  locked = true;
  generation++;
  stopLive();
  fleet = []; run = null; missing = false; loaded = false;
  online = false; fresh = false; lastConfirmed = null; pulse = null; receipt = "";
  clearSelection();
  if (signOutButton) signOutButton.hidden = true;
  link.className = "";
  link.textContent = "LOCKED";
  display.classList.add("stale");
  display.inert = true;
  display.innerHTML = rendered = `<h1>Sign in required</h1><p class="muted">${esc(message)}</p>`;
}
function mountSignOut() {
  if (!signOutButton) {
    signOutButton = document.createElement("button");
    signOutButton.type = "button";
    signOutButton.className = "sign-out";
    signOutButton.textContent = "Sign out";
    signOutButton.onclick = async () => {
      signOutButton.disabled = true;
      lockDisplay("Signing out…");
      try {
        await signOut();
        void unlockFlow("Signed out.", { statusTone: "info" });
      } catch (error) {
        const detail = (error.message || "Could not confirm sign-out on the server.").replace(/([^.!?])$/, "$1.");
        void unlockFlow(
          `${detail} Reloading may restore access until sign-out succeeds.`,
          { retrySignOut: true },
        );
      } finally {
        signOutButton.disabled = false;
      }
    };
    document.querySelector(".mast .wrap")?.append(signOutButton);
  }
  signOutButton.hidden = false;
}
async function verifySession() {
  if (!authRequired || locked || checkingSession) return;
  checkingSession = true;
  try {
    const status = await checkAuth();
    if (!status.stale && status.required && !status.authenticated) void unlockFlow("Session ended. Sign in again.");
  } catch { /* Keep the offline state until the server returns. */ }
  finally { checkingSession = false; }
}
async function unlockFlow(message = "", options = {}) {
  if (reauthenticating) return;
  reauthenticating = true;
  lockDisplay();
  try {
    await requireSignIn(message, options);
  } finally {
    reauthenticating = false;
  }
  locked = false;
  display.inert = false;
  rendered = "";
  if (authRequired) mountSignOut();
  startLive();
}
function waitAbortable(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
async function streamEvents(onMessage, onOffline, signal) {
  while (!signal.aborted) {
    try {
      const response = await authFetch("/events", {
        headers: { Accept: "text/event-stream" },
        signal,
      });
      if (response.status === 401) {
        if (locked) return;
        // Stale proof was replaced by a newer login in another tab; retry with current proof.
        await waitAbortable(250, signal);
        continue;
      }
      if (!response.ok || !response.body) throw new Error("Stream unavailable");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const raw of lines) {
          const line = raw.replace(/\r$/, "");
          if (!line.startsWith("data:")) continue;
          try { onMessage(JSON.parse(line.slice(5))); } catch {}
        }
      }
    } catch {
      if (signal.aborted) return;
    }
    if (signal.aborted) return;
    onOffline();
    await waitAbortable(2500, signal);
  }
}
function startLive() {
  if (locked) return;
  stopLive();
  streamController = new AbortController();
  function offline() {
    if (locked) return;
    online = false; fresh = false; needFleet = true; render();
    if (authRequired) void verifySession();
  }
  void streamEvents(event => {
    if (locked) return;
    if (event.type === "offline") return offline();
    if (event.type === "connected") {
      connectionEpoch++; online = true; fresh = false; render(); void refresh(true); return;
    }
    if (run && ((event.directory && event.directory !== run.directory) || (event.root && event.root !== run.root))) return;
    if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, 200);
  }, offline, streamController.signal);
  pollTimer = setInterval(() => void refresh(true), 15000);
  navigate();
}
window.addEventListener("hashchange", navigate);
window.addEventListener("swarm-unauthorized", () => {
  if (authRequired && !reauthenticating) void unlockFlow("Session ended. Sign in again.");
});
window.addEventListener("storage", event => {
  if (authRequired && event.key === PROOF_KEY && !event.newValue && !reauthenticating)
    void unlockFlow("Signed out.", { statusTone: "info" });
});
async function boot() {
  display.inert = true;
  try {
    let status = await checkAuth();
    if (status.stale) status = await checkAuth();
    authRequired = Boolean(status.required);
    if (authRequired) {
      const label = document.querySelector(".instrument");
      if (label) label.textContent = "LAN telemetry";
      if (!status.authenticated) {
        await unlockFlow();
        return;
      }
      mountSignOut();
    }
    display.inert = false;
    startLive();
  } catch {
    display.inert = false;
    link.className = "";
    link.textContent = "OFFLINE";
    display.innerHTML = rendered = '<h1>Connection error</h1><p class="muted">Could not verify Swarm Command status. Reload the page to retry.</p>';
  }
}
void boot();
