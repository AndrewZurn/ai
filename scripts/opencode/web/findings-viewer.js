import { authFetch } from "/auth.js";

const SEVERITIES = ["blocker", "major", "minor", "nit"];
const STATUSES = new Set(["open", "resolved", "dismissed"]);
const VERDICTS = {
  changes_requested: { kicker: "Review findings", title: "Changes requested", tone: "changes" },
  blocked: { kicker: "Review findings", title: "Review blocked", tone: "blocked" },
  approve: { kicker: "Review findings", title: "Approved review", tone: "approved" },
};

const dialog = document.createElement("dialog");
dialog.className = "findings-viewer";
dialog.setAttribute("aria-labelledby", "findings-heading");
dialog.innerHTML = `<header><div class="findings-head-text"><div class="kicker"></div><h2 id="findings-heading"></h2>
  <div class="findings-subtitle path"></div></div>
  <div class="findings-head-actions"><button type="button" class="findings-refresh">Refresh</button>
  <button type="button" class="findings-close" autofocus>Close</button></div></header>
  <div class="findings-summary-bar"><div class="findings-summary-wrap" hidden><div class="kicker">Review summary</div>
  <p class="findings-summary"></p></div><div class="findings-pills"></div><small role="status"></small></div>
  <article tabindex="0" aria-label="Requested changes and findings"><div class="findings-content"></div></article>`;
document.body.append(dialog);

const kickerEl = dialog.querySelector("header .kicker");
const headingEl = dialog.querySelector("#findings-heading");
const subtitleEl = dialog.querySelector(".findings-subtitle");
const summaryWrapEl = dialog.querySelector(".findings-summary-wrap");
const summaryEl = dialog.querySelector(".findings-summary");
const pillsEl = dialog.querySelector(".findings-pills");
const statusEl = dialog.querySelector('[role="status"]');
const articleEl = dialog.querySelector("article");
const contentEl = dialog.querySelector(".findings-content");
const refreshButton = dialog.querySelector(".findings-refresh");
const closeButton = dialog.querySelector(".findings-close");

let activeRun = null;
let activeSignal = null;
let loadedVersion = null;
let inFlightVersion = null;
let manualPending = false;
let triggerKey = null;
let controller = null;
let renderedPayload = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function safeSeverity(value) {
  return SEVERITIES.includes(value) ? value : "minor";
}

function severityRank(value) {
  const rank = SEVERITIES.indexOf(value);
  return rank < 0 ? SEVERITIES.length : rank;
}

function safeStatus(value) {
  return STATUSES.has(value) ? value : null;
}

function formatClock(ms) {
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : "";
}

function countLabel(findingsCount, unresolvedCount) {
  const parts = [];
  if (findingsCount > 0) parts.push(`${findingsCount} ${findingsCount === 1 ? "finding" : "findings"}`);
  if (unresolvedCount > 0) parts.push(`${unresolvedCount} unresolved`);
  return parts.join(" · ");
}

function runVersion(run) {
  if (!run) return "";
  const reviewSignals = (run.signals ?? []).filter(s =>
    s.id?.startsWith("report:") || s.label === "Findings triaged" || s.label === "Builder delivered candidate").length;
  return JSON.stringify([
    run.phase, run.round, run.candidate, run.submitted, reviewSignals,
    (run.rows ?? []).map(row => [row.role, row.status, row.verdict]),
  ]);
}

function renderPills(items) {
  pillsEl.replaceChildren();
  for (const level of SEVERITIES) {
    const count = items.filter(item => item?.severity === level).length;
    if (!count) continue;
    pillsEl.append(el("span", `severity-pill severity-${level}`, `${count} ${level}`));
  }
}

function buildField(label, value, className = "finding-block") {
  if (typeof value !== "string" || !value.trim()) return null;
  const wrap = el("div", className);
  wrap.append(el("div", "finding-label", label), el("p", "", value.trim()));
  return wrap;
}

function buildDetails(summaryText, children, defaultOpen, key, expanded) {
  const items = children.filter(Boolean);
  if (!items.length) return null;
  const details = el("details", "finding-details");
  details.dataset.detailKey = key;
  if (expanded?.has(key) ? expanded.get(key) : defaultOpen) details.open = true;
  details.append(el("summary", "", summaryText), ...items);
  return details;
}

function renderFindingCard(finding, extra = {}) {
  const severity = safeSeverity(finding.severity);
  const status = safeStatus(finding.status);
  const card = el("section", `finding-card severity-${severity}`);
  const cardKey = extra.key ?? `finding:${finding.id || finding.shortID || "item"}`;
  const expanded = extra.expanded;

  const head = el("div", "finding-head");
  head.append(el("span", `severity-pill severity-${severity}`, severity));
  head.append(el("strong", "finding-id", finding.shortID || finding.id || "finding"));
  if (finding.kind) head.append(el("span", "finding-kind", finding.kind));
  if (extra.originNote) head.append(el("span", "finding-kind", extra.originNote));
  if (status) {
    const statusText = status === "open" ? "Open" :
      `${status === "resolved" ? "Resolved" : "Dismissed"}${finding.resolvedInRound ? ` · R${finding.resolvedInRound}` : ""}`;
    head.append(el("span", `finding-status status-${status}`, statusText));
  }
  card.append(head);

  if (finding.location) card.append(el("div", "finding-location path", finding.location));

  if (extra.rejectionReason) {
    const rejection = buildField("Reviewer rejection reason", extra.rejectionReason, "finding-callout finding-rejection");
    if (rejection) card.append(rejection);
  }

  const description = buildField("Description", finding.description);
  if (description) card.append(description);

  const requested = buildField("Requested change", finding.recommendation, "finding-callout");
  if (requested) card.append(requested);

  const expectedActual = buildDetails("Expected vs. actual behavior", [
    buildField("Expected", finding.expected),
    buildField("Actual", finding.actual),
  ], false, `${cardKey}:expected`, expanded);
  if (expectedActual) card.append(expectedActual);

  const reproduction = buildDetails("Reproduction steps", [
    buildField("Reproduction", finding.reproduction),
  ], false, `${cardKey}:reproduction`, expanded);
  if (reproduction) card.append(reproduction);

  if (finding.triage || finding.proposal) {
    const history = buildDetails("Triage & builder response", [
      finding.triage && buildField(
        `Orchestrator triage (${finding.triage.action}${finding.triage.round ? ` · Round ${finding.triage.round}` : ""})`,
        finding.triage.reason,
      ),
      finding.proposal && buildField(
        `Builder response (${finding.proposal.action})`,
        finding.proposal.reason,
      ),
    ], false, `${cardKey}:history`, expanded);
    if (history) card.append(history);
  }

  return card;
}

function renderReport(report, resetScroll) {
  const scrollTop = articleEl.scrollTop;
  const expanded = resetScroll ? null : new Map(
    [...contentEl.querySelectorAll("details[data-detail-key]")].map(node => [node.dataset.detailKey, node.open]),
  );

  const verdictInfo = VERDICTS[report.verdict] ?? VERDICTS.changes_requested;
  dialog.dataset.verdict = verdictInfo.tone;
  kickerEl.textContent = verdictInfo.kicker;
  headingEl.textContent = verdictInfo.title;

  const findings = Array.isArray(report.findings) ? report.findings : [];
  const decisions = Array.isArray(report.decisions) ? report.decisions : [];
  const priorOpen = Array.isArray(report.priorOpen) ? report.priorOpen : [];
  const rejected = decisions.filter(decision => decision.outcome === "rejected");
  const verified = decisions.filter(decision => decision.outcome !== "rejected");
  const unresolvedItems = [
    ...rejected.map(decision => ({
      type: "rejected",
      severity: decision.finding?.severity ?? "major",
      decision,
    })),
    ...priorOpen.map(finding => ({
      type: "prior",
      severity: finding.severity,
      finding,
    })),
  ].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const unresolvedCount = unresolvedItems.length;

  subtitleEl.textContent = [
    report.role,
    report.round ? `Round ${report.round}` : null,
    countLabel(findings.length, unresolvedCount) || (report.verdict === "blocked" ? "Blocked" : null),
    formatClock(report.at),
  ].filter(Boolean).join(" · ");

  summaryWrapEl.hidden = false;
  summaryEl.textContent = report.summary || "No review summary provided.";
  renderPills([...findings, ...rejected.map(d => d.finding).filter(Boolean), ...priorOpen]);
  statusEl.textContent = report.source === "session"
    ? "Loaded from reviewer session · reload the swarm plugin to see live resolution status."
    : "";

  const nodes = [];

  if (findings.length) {
    if (unresolvedCount || verified.length) {
      nodes.push(el("h3", "findings-section-title", `Requested findings (${findings.length})`));
    }
    for (const finding of findings) {
      nodes.push(renderFindingCard(finding, { key: `finding:${finding.id || finding.shortID}`, expanded }));
    }
  }

  if (unresolvedCount) {
    nodes.push(el("h3", "findings-section-title", `Unresolved from earlier rounds (${unresolvedCount})`));
    for (const item of unresolvedItems) {
      if (item.type === "rejected") {
        const { decision } = item;
        if (decision.finding) {
          nodes.push(renderFindingCard(decision.finding, {
            key: `rejected:${decision.findingID}`,
            expanded,
            originNote: decision.finding.reportedInRound ? `Round ${decision.finding.reportedInRound}` : "Earlier round",
            rejectionReason: decision.reason,
          }));
        } else {
          const fallbackCard = el("section", "finding-card severity-major");
          const head = el("div", "finding-head");
          head.append(el("span", "severity-pill severity-major", "rejected"), el("strong", "finding-id", decision.findingID));
          fallbackCard.append(head);
          const reason = buildField("Reviewer rejection reason", decision.reason, "finding-callout finding-rejection");
          if (reason) fallbackCard.append(reason);
          nodes.push(fallbackCard);
        }
      } else {
        const { finding } = item;
        nodes.push(renderFindingCard(finding, {
          key: `prior:${finding.id || finding.shortID}`,
          expanded,
          originNote: finding.reportedInRound ? `Carried from Round ${finding.reportedInRound}` : "Carried open",
        }));
      }
    }
  }

  if (!findings.length && !unresolvedCount) {
    nodes.push(el("p", "muted findings-empty",
      "No structured findings were attached to this review. Check the summary and verification evidence."));
  }

  if (verified.length) {
    const list = el("div", "findings-decisions");
    for (const decision of verified) {
      const row = el("div", "finding-decision");
      const status = safeStatus(decision.outcome) ?? "resolved";
      row.append(
        el("span", `finding-status status-${status}`, decision.outcome),
        el("strong", "finding-id", decision.findingID),
      );
      if (decision.reason) row.append(el("p", "", decision.reason));
      list.append(row);
    }
    const section = buildDetails(
      `Verified in this review (${verified.length})`, [list], !findings.length && !unresolvedCount,
      "section:verified", expanded,
    );
    if (section) nodes.push(section);
  }

  if (typeof report.evidence === "string" && report.evidence.trim()) {
    const evidence = buildDetails(
      "Verification evidence", [el("p", "findings-evidence", report.evidence.trim())],
      !findings.length && !unresolvedCount, "section:evidence", expanded,
    );
    if (evidence) nodes.push(evidence);
  }

  contentEl.replaceChildren(...nodes);
  articleEl.scrollTop = resetScroll ? 0 : scrollTop;
}

async function load(resetScroll = false, silent = false, version = runVersion(activeRun)) {
  if (!activeRun || !activeSignal) return;
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  inFlightVersion = version;
  if (!silent) {
    manualPending = true;
    statusEl.textContent = renderedPayload ? "Refreshing review findings…" : "Loading review findings…";
    refreshButton.disabled = true;
  }
  try {
    const query = new URLSearchParams({ root: activeRun.root, id: activeRun.id, signal: activeSignal.id });
    const response = await authFetch(`/report?${query}`, { signal });
    if (signal.aborted || !dialog.open) return;
    if (response.status === 404) {
      loadedVersion = version;
      renderedPayload = null;
      summaryWrapEl.hidden = true;
      summaryEl.textContent = "";
      subtitleEl.textContent = [
        activeSignal.role,
        activeSignal.report?.round ? `Round ${activeSignal.report.round}` : null,
        formatClock(activeSignal.at),
      ].filter(Boolean).join(" · ");
      contentEl.replaceChildren();
      pillsEl.replaceChildren();
      statusEl.textContent = "Detailed findings are not available for this review signal.";
      return;
    }
    if (!response.ok) throw new Error("Review findings unavailable");
    const report = await response.json();
    if (signal.aborted || !dialog.open) return;
    loadedVersion = version;
    const serialized = JSON.stringify(report);
    if (serialized !== renderedPayload) {
      renderedPayload = serialized;
      renderReport(report, resetScroll);
    } else {
      statusEl.textContent = report.source === "session"
        ? "Loaded from reviewer session · reload the swarm plugin to see live resolution status."
        : "";
    }
  } catch {
    if (!signal.aborted && dialog.open && (manualPending || !silent || !renderedPayload)) {
      statusEl.textContent = "Could not load review findings. Select Refresh to retry.";
    }
  } finally {
    if (!signal.aborted) {
      manualPending = false;
      inFlightVersion = null;
      refreshButton.disabled = false;
    }
  }
}

function clearFindings() {
  controller?.abort();
  controller = null;
  activeRun = null;
  activeSignal = null;
  loadedVersion = null;
  inFlightVersion = null;
  manualPending = false;
  renderedPayload = null;
  delete dialog.dataset.verdict;
  kickerEl.textContent = "";
  headingEl.textContent = "";
  subtitleEl.textContent = "";
  summaryWrapEl.hidden = true;
  summaryEl.textContent = "";
  pillsEl.replaceChildren();
  statusEl.textContent = "";
  contentEl.replaceChildren();
  refreshButton.disabled = false;
}

export function openFindings(run, signalEntry) {
  if (!run || !signalEntry) return;
  const meta = signalEntry.report;
  const verdict = meta?.verdict ?? (/^Blocked\b/.test(signalEntry.label ?? "") ? "blocked" : "changes_requested");
  const verdictInfo = VERDICTS[verdict] ?? VERDICTS.changes_requested;
  clearFindings();
  activeRun = run;
  activeSignal = signalEntry;
  triggerKey = `log:${signalEntry.id}`;
  dialog.dataset.verdict = verdictInfo.tone;
  kickerEl.textContent = verdictInfo.kicker;
  headingEl.textContent = verdictInfo.title;
  subtitleEl.textContent = [
    signalEntry.role,
    meta?.round ? `Round ${meta.round}` : null,
    countLabel(meta?.findings ?? 0, meta?.unresolved ?? 0) || null,
    formatClock(signalEntry.at),
  ].filter(Boolean).join(" · ");
  if (!dialog.open) dialog.showModal();
  void load(true, false, runVersion(run));
}

export function syncFindings(next) {
  if (!dialog.open) return;
  if (!next || !activeRun || next.root !== activeRun.root || next.id !== activeRun.id) {
    closeFindings();
    return;
  }
  activeRun = next;
  activeSignal = next.signals?.find(item => item.id === activeSignal?.id) ?? activeSignal;
  const version = runVersion(next);
  if (version !== loadedVersion && version !== inFlightVersion) {
    void load(false, true, version);
  }
}

export function closeFindings() {
  if (dialog.open) dialog.close();
  clearFindings();
}

refreshButton.onclick = () => void load(false, false);
closeButton.onclick = () => dialog.close();
window.addEventListener("hashchange", closeFindings);
dialog.addEventListener("close", () => {
  const restore = triggerKey;
  triggerKey = null;
  clearFindings();
  if (!document.querySelector("#display")?.inert && restore) {
    const target = document.querySelector(`[data-key="${CSS.escape(restore)}"]:not(:disabled)`) ??
      document.querySelector("#signals button:not(:disabled)");
    target?.focus({ preventScroll: true });
  }
});
