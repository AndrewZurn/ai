import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import path from "node:path";
import { readPlan } from "../../home/.config/opencode/plugins/swarm/lib/plan.js";
import { checkoutIdentity } from "../../home/.config/opencode/plugins/swarm/lib/file-stat.js";
import { discover, parallel } from "./opencode-swarms.mjs";
import { isPlanForm, pendingRequests, readDeckPageSet } from "../../home/.config/opencode/plugins/swarm/lib/deck-client.js";
import { stateLabel } from "../../home/.config/opencode/plugins/swarm/lib/deck-display.js";
import { commitAction, controlState, manageRun, replyToRequest, requestDetails } from "./swarm-web-actions.mjs";
import { swarmLauncher } from "./swarm-launch.mjs";
import { createAuth, resolveLanCredentials, selectLanHost } from "./swarm-web-auth.mjs";
import { toolSynopsis } from "./tool-synopsis.mjs";

const execute = promisify(execFile);
const assets = new Map([
  ["/", ["./web/index.html", "text/html"]],
  ["/mark.svg", ["./web/mark.svg", "image/svg+xml"]],
  ["/monitor.css", ["./web/monitor.css", "text/css"]],
  ["/monitor.js", ["./web/monitor.js", "text/javascript"]],
  ["/auth.js", ["./web/auth.js", "text/javascript"]],
  ["/agent-feed.js", ["./web/agent-feed.js", "text/javascript"]],
  ["/agent-outputs.js", ["./web/agent-outputs.js", "text/javascript"]],
  ["/operator.js", ["./web/operator.js", "text/javascript"]],
  ["/launcher.js", ["./web/launcher.js", "text/javascript"]],
  ["/plan-viewer.js", ["./web/plan-viewer.js", "text/javascript"]],
  ["/findings-viewer.js", ["./web/findings-viewer.js", "text/javascript"]],
  ["/report-viewer.js", ["./web/report-viewer.js", "text/javascript"]],
  ["/markdown-it.min.js", ["./web/vendor/markdown-it/markdown-it.min.js", "text/javascript"]],
  ["/deck-display.js", ["../../home/.config/opencode/plugins/swarm/lib/deck-display.js", "text/javascript"]],
]);

async function* assistantPages(api, directory, sessionID, signal) {
  const visited = new Set();
  let cursor;
  do {
    signal?.throwIfAborted();
    const page = cursor ? `cursor=${encodeURIComponent(cursor)}&limit=8` : "order=desc&limit=8";
    const messages = await api("get", `/api/session/${encodeURIComponent(sessionID)}/message?type=assistant&${page}`, { directory, signal });
    if (!messages.data.length) return;
    yield messages.data;
    cursor = messages.cursor?.next;
    if (cursor && visited.has(cursor)) throw new Error("Session history pagination did not advance.");
    visited.add(cursor);
  } while (cursor);
}

// Project public assistant text and a bounded summary of each tool call.
async function workFeed(pages, deck, row) {
  const entries = [];
  const toolStates = { streaming: "Preparing", running: "Running", completed: "Completed", error: "Failed" };
  const start = row.startedAt ?? deck.startedAt;
  const end = row.endedAt ?? deck.endedAt;
  const unknownWindow = (!Number.isFinite(start) && row.role === "orchestrator") ||
    (!Number.isFinite(end) && ["CANCELLED", "APPROVED"].includes(deck.phase) && row.role === "orchestrator");
  const recent = [];
  if (!unknownWindow) for await (const messages of pages) {
    const eligible = messages.filter(message => message.type === "assistant" &&
      message.time.created >= (start ?? 0) && message.time.created <= (end ?? Infinity));
    recent.push(...eligible.slice(0, 8 - recent.length));
    if (recent.length === 8 || messages.at(-1).time?.created < start) break;
  }
  const model = recent.find(message => message.model)?.model;
  const measured = recent.filter(message => message.tokens);
  const stats = { start, end, ticking: row.active || (row.role === "orchestrator" && !["CANCELLED", "APPROVED"].includes(deck.phase)),
    model: model ? `${model.providerID}/${model.id}` : null, steps: recent.length, tools: 0,
    input: measured.length ? measured.reduce((sum, m) => sum + m.tokens.input, 0) : null,
    output: measured.length ? measured.reduce((sum, m) => sum + m.tokens.output, 0) : null };
  for (const message of recent) {
    for (const part of message.content.toReversed()) {
      if (part.type === "text" && part.text.trim()) {
        const text = part.text.trim();
        entries.push({ kind: "message", label: "Agent message", at: message.time.created,
          text: text.length > 1600 ? `${text.slice(0, 1599)}…` : text });
      } else if (part.type === "tool" && Object.hasOwn(toolStates, part.state.status)) {
        stats.tools++;
        entries.push({ kind: "tool", label: toolStates[part.state.status], text: toolSynopsis(part),
          at: part.time.completed ?? part.time.ran ?? part.time.created });
      }
    }
  }
  return { entries: entries.filter(entry => entry.at <= (end ?? Infinity)).sort((a,b) => b.at - a.at).slice(0, 16),
    stats, unknownWindow };
}

// A submitted report can precede several closing assistant steps. Search back
// to enrollment and keep the newest public message as a progress fallback.
async function latestOutput(pages, deck, row) {
  const start = deck.startedAt ?? row.startedAt;
  const end = Math.min(row.endedAt ?? Infinity, deck.endedAt ?? Infinity);
  if (!Number.isFinite(start) || (!Number.isFinite(end) && ["CANCELLED", "APPROVED"].includes(deck.phase)))
    return { kind: "unavailable" };
  const builder = row.role === "builder";
  const receipts = deck.signals.filter(s => s.sessionID === row.sessionID && s.role === row.role &&
    (builder ? s.id.startsWith("history:") && s.label === "Builder delivered candidate" : s.id.startsWith("report:")));
  let progress;
  for await (const messages of pages) {
    for (const message of messages) {
      if (message.type !== "assistant") continue;
      const at = message.time.created;
      if (at < start) return progress ?? { kind: "empty" };
      if (at > end) continue;
      for (const part of message.content.toReversed()) {
        if (part.type !== "tool" || part.name !== (builder ? "swarm_candidate" : "swarm_report") ||
            part.state.status !== "completed") continue;
        const input = part.state.input;
        if (typeof input?.summary !== "string") continue;
        const when = part.time.completed ?? at;
        const began = part.time.ran ?? part.time.created;
        // A late submission can return a normal BLOCKED acknowledgment without
        // recording anything. Only the ledger's handoff/submission is a receipt.
        if (when > end || !receipts.some(s => s.at >= began && s.at <= when)) continue;
        let ack;
        try { ack = JSON.parse(part.state.content?.find(c => c.type === "text")?.text); }
        catch { continue; }
        if (ack?.id !== deck.id || ack.operation !== (builder ? "candidate" : "report") ||
            !ack.candidate?.id || (!builder && input.candidate !== ack.candidate.id)) continue;
        const sections = [];
        const add = (title, text) => { if (typeof text === "string" && text.trim()) sections.push({ title, text }); };
        add("Summary", input.summary);
        for (const finding of input.findings ?? []) {
          add(`${finding.severity} · ${finding.id}`, [finding.location, finding.description,
            finding.expected && `Expected: ${finding.expected}`, finding.actual && `Actual: ${finding.actual}`,
            finding.reproduction && `Reproduction: ${finding.reproduction}`,
            finding.recommendation && `Requested change: ${finding.recommendation}`].filter(Boolean).join("\n\n"));
        }
        for (const decision of input.decisions ?? input.responses ?? [])
          add(`${decision.findingID} · ${decision.outcome ?? decision.action}`, decision.reason);
        add("Verification", input.evidence);
        add("UI evidence", input.ui?.evidence);
        return { kind: builder ? "candidate" : "report", at: when, verdict: input.verdict,
          candidate: ack.candidate.id, earlier: when < row.startedAt || deck.candidate !== ack.candidate.id, sections };
      }
      if (!progress && at >= (row.startedAt ?? start)) {
        const text = message.content.filter(p => p.type === "text").map(p => p.text).join("\n\n").trim();
        if (text) progress = { kind: "progress", at, sections: [{ title: "Latest public message", text }] };
      }
    }
  }
  return progress ?? { kind: "empty" };
}

const severityRank = level => {
  const rank = ["blocker", "major", "minor", "nit"].indexOf(level);
  return rank < 0 ? 4 : rank;
};

// Older swarm plugins do not expose the reviewReport RPC. Recover the exact
// swarm_report tool submission matching the signal's ledger receipt.
async function fallbackReviewReport(pages, deck, entry) {
  const start = deck.startedAt;
  const end = deck.endedAt ?? Infinity;
  if (!Number.isFinite(start) || (!Number.isFinite(end) && ["CANCELLED", "APPROVED"].includes(deck.phase)))
    return null;
  for await (const messages of pages) {
    for (const message of messages) {
      if (message.type !== "assistant") continue;
      const at = message.time.created;
      if (at < start) return null;
      if (at > end) continue;
      for (const part of message.content.toReversed()) {
        if (part.type !== "tool" || part.name !== "swarm_report" || part.state.status !== "completed") continue;
        const input = part.state.input;
        if (typeof input?.summary !== "string") continue;
        const when = part.time.completed ?? at;
        const began = part.time.ran ?? part.time.created;
        if (when > end || entry.at < began || entry.at > when) continue;
        let ack;
        try { ack = JSON.parse(part.state.content?.find(c => c.type === "text")?.text); }
        catch { continue; }
        if (ack?.id !== deck.id || ack.operation !== "report" || !ack.candidate?.id ||
            input.candidate !== ack.candidate.id) continue;
        const roundMatch = /^(\d+):/.exec(ack.candidate.id);
        const round = roundMatch ? Number(roundMatch[1]) : null;
        const findings = (input.findings ?? []).map(finding => {
          const fullID = typeof finding.id === "string" && finding.id.startsWith(`${entry.role}:`)
            ? finding.id : `${entry.role}:${finding.id}`;
          const shortID = fullID.startsWith(`${entry.role}:`) ? fullID.slice(entry.role.length + 1) : fullID;
          return {
            id: fullID, shortID,
            severity: finding.severity ?? "minor",
            kind: finding.kind ?? "defect",
            location: String(finding.location ?? ""),
            description: String(finding.description ?? ""),
            expected: String(finding.expected ?? ""),
            actual: String(finding.actual ?? ""),
            reproduction: String(finding.reproduction ?? ""),
            recommendation: String(finding.recommendation ?? ""),
            status: null,
            reportedInRound: round,
            resolvedInRound: null,
            triage: null,
            proposal: null,
          };
        }).sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
        const decisions = (input.decisions ?? []).map(decision => ({
          findingID: decision.findingID,
          outcome: decision.outcome,
          reason: String(decision.reason ?? ""),
          currentStatus: null,
          finding: null,
        }));
        return {
          source: "session",
          signalID: entry.id,
          role: entry.role,
          verdict: input.verdict,
          round,
          candidate: ack.candidate.id,
          at: entry.at,
          summary: String(input.summary ?? ""),
          evidence: String(input.evidence ?? ""),
          findings,
          decisions,
          priorOpen: [],
        };
      }
    }
  }
  return null;
}

export function monitorData(api, isRepository, { worktreeBase } = {}) {
  const launcher = swarmLauncher(api, isRepository, worktreeBase);
  const keyOf = (root, id) => JSON.stringify([root, id]);
  let targets = new Map();
  let loading;
  const nativePlans = new Map();
  const histories = new Map();
  const checkoutPins = new Map();
  const operating = new Set();
  const answeredPlans = new Map();
  let historyEpoch = 0;

  function resetHistory() {
    historyEpoch++;
    histories.clear();
  }

  async function targetSnapshot(target, runKey, root, id, rpc) {
    let deck = await rpc("snapshot", { sessionID: root, ...(target.archived && { runID: id }), compact: true });
    if ((!deck || deck.id !== id || deck.root !== root) && !target.archived && target.supportsHistory) {
      const archivedDeck = await rpc("snapshot", { sessionID: root, runID: id, compact: true });
      if (archivedDeck?.root === root && archivedDeck.id === id && archivedDeck.archived) {
        target = { ...target, archived: true };
        targets.set(runKey, target);
        deck = archivedDeck;
      }
    }
    return { target, deck };
  }

  async function view(target, compact, detailRequests = !compact) {
    const { root, runID } = target;
    const archived = Boolean(target.archived);
    const runKey = keyOf(root, runID);
    const directory = target.rootDirectory ?? target.directory;
    const epoch = historyEpoch;
    const previous = compact ? null : histories.get(runKey);
    const run = await readDeckPageSet(async (offset, revision, cursor) => {
      const input = { sessionID: root, ...(archived && { runID }), offset, compact,
        ...(compact && { latestSignal: true }), ...(revision && { revision }), ...cursor };
      const snapshot = () => api("post", "/api/rpc/swarm-deck/snapshot", { directory, data: { input } });
      let result;
      try { result = await snapshot(); }
      catch (error) {
        // Older decks still provide fleet state, but omit the latest signal.
        if (!compact || !/invalid.input|latestSignal/i.test(error.message)) throw error;
        delete input.latestSignal;
        result = await snapshot();
      }
      return result.output;
    }, previous?.id === runID ? previous : null);
    if (!run || run.id !== runID || run.root !== root) return null;
    const isArchived = Boolean(archived || run.archived);
    let requests = [];
    let runningSessions = {};
    if (!isArchived && !run.report && run.phase !== "CANCELLED") {
      const [{ data: forms }, { data: permissions }, status] = await Promise.all([
        api("get", "/api/form", { directory }), api("get", "/api/permission/request", { directory }),
        run.questions || !compact ? api("get", "/api/session/active") : null,
      ]);
      runningSessions = status?.data ?? {};
      if (forms.some(form => isPlanForm(run, form))) nativePlans.set(runKey, run.planRequest);
      requests = pendingRequests(run, {
        permission: { list: id => permissions.filter(p => p.sessionID === id) },
        form: { list: id => forms.filter(f => f.sessionID === id) },
        status: id => runningSessions[id] ? "running" : "idle",
      }, directory, nativePlans.get(runKey));
      if (detailRequests) requests = requests.map(item => requestDetails(item, forms, permissions, run));
    }
    const common = { id: runID, root, directory, branch: target.branch, title: run.title, phase: run.phase,
      archived: isArchived, startedAt: run.startedAt ?? target.startedAt ?? null,
      endedAt: run.endedAt ?? target.endedAt ?? null,
      pendingStop: isArchived ? false : controlState(target).pendingStop,
      state: isArchived ? run.phase : run.phase === "APPROVED" && !run.report ? "AWAITING REPORT" : stateLabel(run, requests),
      round: run.round, submitted: run.submitted, total: run.total, candidate: run.candidate,
      reason: run.reason, requests, confirmed: Date.now(), latest: run.signals.at(-1) ?? null };
    if (!compact && epoch === historyEpoch) {
      histories.delete(runKey);
      if (histories.size >= 8) histories.delete(histories.keys().next().value);
      histories.set(runKey, run);
    }
    if (compact) return common;
    const waitingForInput = new Set(requests.map(request => request.session));
    const rows = run.rows.map(row => ({ ...row, running: !isArchived && Boolean(runningSessions[row.sessionID]) &&
      !waitingForInput.has(row.sessionID) }));
    const controls = isArchived
      ? { block: null, revision: target.stopRevision ?? 0, phase: run.phase, archived: true,
        webPrompts: false, webCommits: false, canRecheck: false, pendingStop: false }
      : controlState(target);
    return { ...common, maxRounds: run.maxRounds, rows, signals: run.signals,
      plan: run.plan, recovery: run.recovery, report: run.report, controls };
  }

  async function fleet() {
    const found = await discover(api, isRepository, { includeArchived: true });
    const rows = await parallel(found, async target => {
      if (target.runID) {
        const key = keyOf(target.root, target.runID);
        if (!target.archived) {
          if (!checkoutPins.has(key)) checkoutPins.set(key, await checkoutIdentity(target.directory));
          target.checkoutIdentity = checkoutPins.get(key);
        }
        try { return await view(target, true); }
        catch {
          if (target.archived) {
            return { directory: target.rootDirectory ?? target.directory, unavailable: true, archived: true,
              id: target.runID, root: target.root, phase: target.phase, state: target.phase,
              startedAt: target.startedAt ?? null, endedAt: target.endedAt ?? null };
          }
          /* Keep unavailable checkouts distinct from empty ones. */
        }
      }
      return { directory: target.rootDirectory ?? target.directory, unavailable: true,
        ...(target.runID && { id: target.runID, root: target.root }) };
    });
    const unavailable = new Set(found.filter(t => !t.runID).map(t => t.directory));
    const historyUnavailable = new Set(found.filter(t => t.historyError).map(t => t.rootDirectory ?? t.directory));
    const previous = [...targets.values()].filter(t => !t.archived && unavailable.has(t.rootDirectory ?? t.directory));
    const preservedArchived = [...targets.values()].filter(t =>
      t.archived && (unavailable.has(t.rootDirectory ?? t.directory) || historyUnavailable.has(t.rootDirectory ?? t.directory)));
    // If discovery itself failed, preserve the identity of the last confirmed run
    // for a stale card. A newly discovered run must never inherit its predecessor.
    for (const target of previous) {
      const row = rows.find(r => r?.unavailable && !r.archived && r.directory === (target.rootDirectory ?? target.directory));
      if (row && !row.id) Object.assign(row, { root: target.root, id: target.runID });
    }
    for (const target of preservedArchived) {
      rows.push({
        directory: target.rootDirectory ?? target.directory, unavailable: true, archived: true,
        id: target.runID, root: target.root, phase: target.phase, state: target.phase,
        startedAt: target.startedAt ?? null, endedAt: target.endedAt ?? null,
      });
    }
    targets = new Map([...previous, ...preservedArchived, ...found.filter(t => t.runID)].map(t => [keyOf(t.root, t.runID), t]));
    for (const key of nativePlans.keys()) if (!targets.has(key)) nativePlans.delete(key);
    for (const key of answeredPlans.keys()) if (!targets.has(key)) answeredPlans.delete(key);
    for (const key of histories.keys()) if (!targets.has(key)) histories.delete(key);
    return rows.filter(Boolean);
  }

  return {
    resetHistory,
    projects: launcher.list,
    checkout: launcher.checkout,
    launchStatus: launcher.status,
    fleet: () => loading ??= fleet().finally(() => { loading = null; }),
    async act(input) {
      const { root, id, action } = input;
      if (action === "createWorktree") return launcher.create(input);
      if (action === "launch") return launcher.start(input);
      if (input.launch) return launcher.reply(input);
      const runKey = keyOf(root, id);
      const target = targets.get(runKey);
      if (!target || target.runID !== id) throw new Error("This run is no longer selected. Refresh the fleet.");
      if (target.archived) throw new Error("Archived runs are read-only.");
      if (operating.has(root)) throw new Error("Another action is in progress for this run.");
      operating.add(root);
      try {
        const directory = target.rootDirectory ?? target.directory;
        const { output: snapshot } = await api("post", "/api/rpc/swarm-operator/inspect", { directory, data: { input: {} } });
        if (snapshot?.root !== root || snapshot.runID !== id) throw new Error("The run was replaced.");
        if (action === "commitPreview" || action === "commit") {
          if (snapshot.directory !== target.directory || directory !== target.directory ||
              await checkoutIdentity(directory) !== target.checkoutIdentity)
            throw new Error("The checkout changed. Refresh the fleet.");
          return await commitAction(api, snapshot, target.checkoutIdentity, input);
        }
        if (["resume", "cancel", "interrupt", "prompt", "recheck"].includes(action)) return await manageRun(api, snapshot, input);
        const run = await view(snapshot, true, true);
        const request = run?.requests.find(r => r.id === input.request && r.session === input.session);
        const planKey = JSON.stringify([id, request?.planRequest, request?.questions]);
        if (request?.kind === "plan" && answeredPlans.get(runKey) === planKey)
          throw new Error("The answer for this plan request was already sent.");
        const result = await replyToRequest(api, directory, request, input, snapshot);
        if (request.kind === "plan") answeredPlans.set(runKey, planKey);
        return result;
      } finally { operating.delete(root); }
    },
    async detail(root, id) {
      const runKey = keyOf(root, id);
      const target = targets.get(runKey);
      if (!target || target.runID !== id) return null;
      const directory = target.rootDirectory ?? target.directory;
      if (target.archived) return view(target, false);
      const { output: current } = await api("post", "/api/rpc/swarm-operator/inspect", { directory, data: { input: {} } });
      if (current?.runID === id && current.root === root) {
        const result = await view(current, false);
        if (result && current.phase && result.phase !== current.phase)
          throw new Error("The run changed during refresh.");
        return result;
      }
      if (current?.supportsHistory) {
        const { output: history } = await api("post", "/api/rpc/swarm-operator/history", { directory, data: { input: { runID: id } } });
        const archived = (Array.isArray(history) ? history : []).find(item => item.runID === id && item.root === root);
        if (archived) {
          const nextTarget = { ...archived, archived: true };
          targets.set(runKey, nextTarget);
          return view(nextTarget, false);
        }
      }
      return null;
    },
    async plan(root, id, signal) {
      const runKey = keyOf(root, id);
      const initial = targets.get(runKey);
      if (!initial || initial.runID !== id) return null;
      const directory = initial.rootDirectory ?? initial.directory;
      const rpc = async (method, input) => (await api("post", `/api/rpc/swarm-deck/${method}`, {
        directory, data: { input }, signal,
      })).output;
      const { target, deck } = await targetSnapshot(initial, runKey, root, id, rpc);
      if (deck?.root !== root || deck.id !== id || !deck.plan) return null;
      if (deck.supportsInitialPlan) {
        const plan = await rpc("initialPlan", { sessionID: root, runID: id });
        return plan && { content: plan.content, source: "enrollment" };
      }
      if (target.archived) return null;
      // Older decks expose only a display path. Never accept a client-supplied
      // path or follow a replacement symlink when previewing the checkout copy.
      // Legacy display labels replace control characters with spaces and are
      // truncated to 512 UTF-16 units. Only invert lossless labels.
      if (deck.plan.includes(" ") || deck.plan.length >= 512 || !/\.(md|markdown)$/i.test(deck.plan) ||
          path.isAbsolute(deck.plan)) return null;
      const checkout = target.directory;
      if (!target.checkoutIdentity || await checkoutIdentity(checkout) !== target.checkoutIdentity) return null;
      const file = path.resolve(checkout, deck.plan);
      if (!file.startsWith(checkout + path.sep)) return null;
      const plan = await readPlan(checkout, file, canonical => {
        if (canonical !== file) throw new Error("The plan path has changed.");
      });
      if (await checkoutIdentity(checkout) !== target.checkoutIdentity) return null;
      return { content: plan.content, source: "checkout" };
    },
    async activity(root, id, role, sessionID, signal, output = false) {
      const target = targets.get(keyOf(root, id));
      if (!sessionID || !role || !target || target.runID !== id || (output && role === "orchestrator")) return null;
      const directory = target.rootDirectory ?? target.directory;
      // Check the current graph, including the deck's live membership check.
      // A role may have a different session after a retry or a new run.
      const deck = await readDeckPageSet(async (offset, revision) => {
        const input = {
          sessionID: target.archived ? root : sessionID,
          ...(target.archived && { runID: id }),
          compact: !output, offset, ...(revision && { revision }),
        };
        return (await api("post", "/api/rpc/swarm-deck/snapshot", { directory, data: { input }, signal })).output;
      });
      const row = deck?.rows.find(row => row.role === role && row.sessionID === sessionID);
      if (!row || deck.id !== id || deck.root !== root) return null;
      const pages = assistantPages(api, directory, sessionID, signal);
      return output ? latestOutput(pages, deck, row) : workFeed(pages, deck, row);
    },
    async report(root, id, signalID, signal) {
      const runKey = keyOf(root, id);
      const initial = targets.get(runKey);
      if (!initial || initial.runID !== id || typeof signalID !== "string" || !signalID.startsWith("report:")) return null;
      const directory = initial.rootDirectory ?? initial.directory;
      const rpc = async (method, input) => (await api("post", `/api/rpc/swarm-deck/${method}`, {
        directory, data: { input }, signal,
      })).output;
      const { target, deck: compact } = await targetSnapshot(initial, runKey, root, id, rpc);
      if (compact?.root !== root || compact.id !== id) return null;
      if (compact.supportsReviewReports) {
        return rpc("reviewReport", { sessionID: root, runID: id, signalID });
      }
      const deck = await readDeckPageSet(async (offset, revision) =>
        rpc("snapshot", { sessionID: root, ...(target.archived && { runID: id }), offset, ...(revision && { revision }) }));
      if (deck?.root !== root || deck.id !== id) return null;
      const entry = deck.signals.find(item => item.id === signalID);
      if (!entry?.sessionID || entry.role === "orchestrator") return null;
      return fallbackReviewReport(assistantPages(api, directory, entry.sessionID, signal), deck, entry);
    },
    async htmlReport(root, id, signal) {
      const runKey = keyOf(root, id);
      const initial = targets.get(runKey);
      if (!initial || initial.runID !== id) return null;
      const directory = initial.rootDirectory ?? initial.directory;
      const rpc = async (method, input) => (await api("post", `/api/rpc/swarm-deck/${method}`, {
        directory, data: { input }, signal,
      })).output;
      const { deck } = await targetSnapshot(initial, runKey, root, id, rpc);
      if (deck?.root !== root || deck.id !== id || !deck.report) return null;
      if (!deck.supportsHtmlReport) return { unsupported: true, path: deck.report };
      return rpc("htmlReport", { sessionID: root, runID: id });
    },
  };
}

// Relay invalidations only. The service's raw events can contain private session content.
const changes = new Set(["rpc.swarm-deck.updated", "permission.asked", "permission.replied",
  "form.created", "form.replied", "form.cancelled", "session.moved", "session.archived", "session.deleted"]);

export function observeService(notify) {
  const binary = process.env.OPENCODE_SWARMS_BIN || "opencode2";
  let stopped = false, child, retry;
  async function connect() {
    try {
      const { stdout } = await execute(binary, ["service", "status"], { timeout: 5000 });
      if (!/^https?:\/\//.test(stdout.trim())) throw new Error("Service unavailable");
      if (stopped) return;
      child = spawn(binary, ["api", "get", "/api/event"], { stdio: ["ignore", "pipe", "ignore"] });
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      lines.on("line", line => {
        if (!line.startsWith("data:")) return;
        try {
          const event = JSON.parse(line.slice(5));
          if (event.type === "server.connected") notify({ type: "connected" });
          else if (changes.has(event.type)) notify({ type: "refresh", membershipChanged: event.type.startsWith("session."),
            directory: event.location?.directory,
            root: event.type === "rpc.swarm-deck.updated" ? event.data.root : undefined });
        } catch { /* Ignore stream keepalives and non-event frames. */ }
      });
      await closed;
    } catch { /* Re-discover the service on the next connection. */ }
    if (!stopped) {
      notify({ type: "offline" });
      retry = setTimeout(connect, 2500);
    }
  }
  void connect();
  return () => { stopped = true; clearTimeout(retry); child?.kill(); };
}

async function readJsonBody(req, maxBytes) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) return { error: 413 };
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks)); }
  catch { return { error: 400 }; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: 400 };
  return { input };
}

export function monitorServer(data, observe = observeService, options = {}) {
  const auth = options.auth ? createAuth(options.auth, { now: options.now, deriveKey: options.deriveKey }) : null;
  const clients = new Set();
  let stop, connected = false;
  const send = (res, message) => res.write(`data: ${JSON.stringify(message)}\n\n`);
  function closeSessionStreams(sessionKey) {
    for (const client of [...clients]) {
      if (client.sessionKey !== sessionKey) continue;
      clients.delete(client);
      client.res.end();
    }
    if (!clients.size) { stop?.(); stop = null; connected = false; }
  }
  const server = createServer(async (req, res) => {
    const address = server.address();
    const host = address.family === "IPv6" ? `[${address.address}]:${address.port}` : `${address.address}:${address.port}`;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const end = (status, type, body, extraHeaders = {}) =>
      res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, ...extraHeaders }).end(body);
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        req.headers["sec-fetch-site"] === "cross-site")
      return end(403, "text/plain", auth ? "Dashboard access only" : "Local access only");
    try {
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === "/auth/status") {
        if (req.method !== "GET") return end(405, "text/plain", "Method not allowed");
        if (!auth) return end(200, "application/json", JSON.stringify({ required: false, authenticated: true }));
        const sessionKey = auth.sessionFor(req);
        return end(200, "application/json", JSON.stringify(sessionKey
          ? { required: true, authenticated: true, username: auth.username }
          : { required: true, authenticated: false }));
      }
      if (url.pathname === "/auth/login") {
        if (!auth) return end(404, "text/plain", "Not found");
        if (req.method !== "POST") return end(405, "text/plain", "Method not allowed");
        if (req.headers.origin !== `http://${host}` || req.headers["x-swarm-action"] !== "confirm" ||
            req.headers["content-type"] !== "application/json")
          return end(403, "text/plain", "Dashboard access only");
        const parsed = await readJsonBody(req, 4096);
        if (parsed.error === 413) return end(413, "application/json", JSON.stringify({ message: "Sign-in request is too large." }));
        if (parsed.error) return end(400, "application/json", JSON.stringify({ message: "Invalid sign-in request." }));
        const result = await auth.login(req, parsed.input.username, parsed.input.password, closeSessionStreams);
        if (!result.ok) {
          return end(result.status, "application/json", JSON.stringify({ message: result.message }),
            result.retryAfter ? { "Retry-After": String(result.retryAfter) } : {});
        }
        return end(200, "application/json", JSON.stringify({
          authenticated: true, username: result.username, proof: result.proof,
        }), { "Set-Cookie": result.cookie });
      }
      if (url.pathname === "/auth/logout") {
        if (!auth) return end(404, "text/plain", "Not found");
        if (req.method !== "POST") return end(405, "text/plain", "Method not allowed");
        if (req.headers.origin !== `http://${host}` || req.headers["x-swarm-action"] !== "confirm")
          return end(403, "text/plain", "Dashboard access only");
        const result = auth.logout(req, closeSessionStreams);
        if (!result.ok) return end(result.status, "application/json", JSON.stringify({ message: result.message }));
        return end(200, "application/json", JSON.stringify({ authenticated: false }), { "Set-Cookie": result.cookie });
      }
      if (req.method === "GET" && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        return end(200, type, await readFile(new URL(file, import.meta.url)));
      }
      if (req.method === "POST" && url.pathname === "/action") {
        if (req.headers.origin !== `http://${host}` || req.headers["x-swarm-action"] !== "confirm" ||
            req.headers["content-type"] !== "application/json")
          return end(403, "text/plain", auth ? "Dashboard access only" : "Local dashboard only");
        const sessionKey = auth ? auth.sessionFor(req) : null;
        if (auth && !sessionKey)
          return end(401, "application/json", JSON.stringify({ message: "Sign in required." }));
        const parsed = await readJsonBody(req, 65536);
        if (parsed.error === 413) return end(413, "text/plain", "Action is too large.");
        if (parsed.error) return end(400, "text/plain", "Invalid action");
        if (auth && !auth.isActive(sessionKey))
          return end(401, "application/json", JSON.stringify({ message: "Sign in required." }));
        try { return end(200, "application/json", JSON.stringify(await data.act(parsed.input))); }
        catch (error) { return end(409, "application/json", JSON.stringify({ message: error.message.slice(0, 600) })); }
      }
      if (req.method !== "GET") return end(405, "text/plain", "Method not allowed");
      const sessionKey = auth ? auth.sessionFor(req) : null;
      if (auth && !sessionKey)
        return end(401, "application/json", JSON.stringify({ message: "Sign in required." }));
      if (url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const client = { res, sessionKey };
        clients.add(client);
        send(res, { type: connected ? "connected" : "offline" });
        stop ??= observe(message => {
          if (message.type !== "refresh" || message.membershipChanged) data.resetHistory?.();
          if (message.type !== "refresh") connected = message.type === "connected";
          for (const current of [...clients]) {
            if (auth && !auth.isActive(current.sessionKey)) {
              clients.delete(current);
              current.res.end();
              continue;
            }
            send(current.res, message);
          }
          if (!clients.size) { stop?.(); stop = null; connected = false; }
        });
        res.on("close", () => {
          clients.delete(client);
          if (!clients.size) { stop?.(); stop = null; connected = false; }
        });
        return;
      }
      if (url.pathname === "/fleet") return end(200, "application/json", JSON.stringify(await data.fleet()));
      if (url.pathname === "/projects") return end(200, "application/json", JSON.stringify(await data.projects()));
      if (url.pathname === "/checkout") {
        try {
          const row = await data.checkout(url.searchParams.get("project"), url.searchParams.get("tree"));
          return end(200, "application/json", JSON.stringify(row));
        } catch (error) {
          return end(409, "application/json", JSON.stringify({ message: error.message.slice(0, 600) }));
        }
      }
      if (url.pathname === "/launch") {
        const status = await data.launchStatus(url.searchParams.get("submission"));
        return end(status ? 200 : 404, "application/json", JSON.stringify(status));
      }
      if (url.pathname === "/run") {
        if (!connected) data.resetHistory?.();
        const run = await data.detail(url.searchParams.get("root"), url.searchParams.get("id"));
        return end(run ? 200 : 404, "application/json", JSON.stringify(run));
      }
      if (["/plan", "/activity", "/output", "/report", "/html-report"].includes(url.pathname)) {
        const query = url.searchParams;
        const controller = new AbortController();
        res.once("close", () => controller.abort());
        if (url.pathname === "/plan") {
          const plan = await data.plan(query.get("root"), query.get("id"), controller.signal);
          return end(plan ? 200 : 404, "application/json", JSON.stringify(plan));
        }
        if (url.pathname === "/report") {
          const report = await data.report(query.get("root"), query.get("id"), query.get("signal"), controller.signal);
          return end(report ? 200 : 404, "application/json", JSON.stringify(report));
        }
        if (url.pathname === "/html-report") {
          const html = await data.htmlReport(query.get("root"), query.get("id"), controller.signal);
          if (!html) return end(404, "application/json", JSON.stringify(null));
          return end(html.error ? 409 : 200, "application/json", JSON.stringify(html));
        }
        const feed = await data.activity(query.get("root"), query.get("id"), query.get("role"), query.get("session"),
          controller.signal, url.pathname === "/output");
        return end(feed ? 200 : 404, "application/json", JSON.stringify(feed));
      }
      end(404, "text/plain", "Not found");
    } catch { end(503, "text/plain", "OpenCode data unavailable"); }
  });
  return server;
}

export async function launchMonitor(api, isRepository, output, options = {}) {
  const bindHost = options.lan ? selectLanHost(options.lanIP, options.interfaces) : "127.0.0.1";
  const auth = options.lan ? await resolveLanCredentials({
    username: options.username,
    env: options.env,
    stdin: options.stdin,
    stderr: options.stderr,
  }) : null;
  const server = monitorServer(monitorData(api, isRepository), options.observe ?? observeService, { auth });
  const port = options.port ?? 43117;
  server.listen(port, bindHost);
  await once(server, "listening");
  const actualPort = server.address().port;
  const url = `http://${bindHost}:${actualPort}/`;
  if (auth) {
    output(`Swarm Command (LAN): ${url} · Sign in as "${auth.username}" · Ctrl+C to stop`);
    output("LAN sign-in is enabled (plain HTTP on your local network only).");
  } else {
    output(`Swarm Command: ${url} · Ctrl+C to stop`);
  }
  if (options.openBrowser !== false) {
    execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], error => {
      if (error) output(`Open ${url} in your browser.`);
    });
  }
  return server;
}
