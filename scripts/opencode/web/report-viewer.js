import { authFetch } from "/auth.js";

const dialog = document.createElement("dialog");
dialog.className = "report-viewer";
dialog.setAttribute("aria-labelledby", "report-viewer-heading");
dialog.innerHTML = `<header><div class="report-head-text"><div class="kicker">Approved report</div>
  <h2 id="report-viewer-heading">HTML completion report</h2><div class="report-path path"></div></div>
  <div class="report-head-actions"><button type="button" class="report-expand" aria-pressed="false">Expand</button>
  <button type="button" class="report-refresh">Refresh</button>
  <button type="button" class="report-close" autofocus>Close</button></div></header>
  <div class="report-status-bar"><small role="status"></small></div>
  <iframe class="report-frame" title="Approved HTML completion report" sandbox="" hidden></iframe>`;
document.body.append(dialog);

const pathEl = dialog.querySelector(".report-path");
const statusBarEl = dialog.querySelector(".report-status-bar");
const statusEl = dialog.querySelector('[role="status"]');
const frameEl = dialog.querySelector(".report-frame");
const expandButton = dialog.querySelector(".report-expand");
const refreshButton = dialog.querySelector(".report-refresh");
const closeButton = dialog.querySelector(".report-close");

let activeRun = null;
let triggerKey = null;
let controller = null;
let loadedContent = null;

function setStatus(text, tone = "") {
  statusEl.textContent = text;
  statusEl.className = tone;
  statusBarEl.hidden = !text;
}

function prepareSrcdoc(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const anchor of doc.querySelectorAll('a[href^="#"]')) {
    anchor.setAttribute("href", `about:srcdoc${anchor.getAttribute("href")}`);
  }
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

function clearFrame() {
  loadedContent = null;
  frameEl.hidden = true;
  frameEl.removeAttribute("srcdoc");
}

async function load() {
  if (!activeRun) return;
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  refreshButton.disabled = true;
  setStatus(loadedContent ? "Refreshing HTML report…" : "Verifying and loading HTML report…");
  try {
    const query = new URLSearchParams({ root: activeRun.root, id: activeRun.id });
    const response = await authFetch(`/html-report?${query}`, { signal });
    if (signal.aborted || !dialog.open) return;
    if (response.status === 404) {
      clearFrame();
      setStatus("No approved HTML report is available for this run.", "error");
      return;
    }
    if (response.status === 409) {
      const payload = await response.json().catch(() => ({}));
      if (signal.aborted || !dialog.open) return;
      clearFrame();
      if (payload.path) pathEl.textContent = payload.path;
      setStatus(payload.error || "The approved HTML report could not be verified.", "error");
      return;
    }
    if (!response.ok) throw new Error("Report unavailable");
    const payload = await response.json();
    if (signal.aborted || !dialog.open) return;
    if (payload.path) pathEl.textContent = payload.path;
    if (payload.unsupported) {
      clearFrame();
      setStatus("Reload the swarm plugin in OpenCode (/reload) to view HTML reports in the browser.", "error");
      return;
    }
    if (typeof payload.content !== "string") throw new Error("Invalid report");
    if (payload.content !== loadedContent) {
      loadedContent = payload.content;
      frameEl.srcdoc = prepareSrcdoc(payload.content);
    }
    frameEl.hidden = false;
    setStatus("");
  } catch {
    if (!signal.aborted && dialog.open) {
      clearFrame();
      setStatus("Could not load the approved HTML report. Select Refresh to retry.", "error");
    }
  } finally {
    if (!signal.aborted) refreshButton.disabled = false;
  }
}

function clearReport() {
  controller?.abort();
  controller = null;
  activeRun = null;
  loadedContent = null;
  pathEl.textContent = "";
  setStatus("");
  frameEl.hidden = true;
  frameEl.removeAttribute("srcdoc");
  dialog.classList.remove("expanded");
  expandButton.setAttribute("aria-pressed", "false");
  expandButton.textContent = "Expand";
  refreshButton.disabled = false;
}

export function openHtmlReport(run, restoreKey = "html-report") {
  if (!run?.report) return;
  clearReport();
  activeRun = run;
  triggerKey = restoreKey;
  pathEl.textContent = run.report;
  if (!dialog.open) dialog.showModal();
  void load();
}

export function syncHtmlReport(next) {
  if (!dialog.open) return;
  if (!next || !activeRun || next.root !== activeRun.root || next.id !== activeRun.id || !next.report) {
    closeHtmlReport();
    return;
  }
  activeRun = next;
  pathEl.textContent = next.report;
}

export function closeHtmlReport() {
  if (dialog.open) dialog.close();
  clearReport();
}

expandButton.onclick = () => {
  const expanded = dialog.classList.toggle("expanded");
  expandButton.setAttribute("aria-pressed", String(expanded));
  expandButton.textContent = expanded ? "Default size" : "Expand";
};
refreshButton.onclick = () => void load();
closeButton.onclick = () => dialog.close();
window.addEventListener("hashchange", closeHtmlReport);
dialog.addEventListener("close", () => {
  const restore = triggerKey;
  triggerKey = null;
  clearReport();
  if (!document.querySelector("#display")?.inert && restore) {
    const target = document.querySelector(`[data-key="${CSS.escape(restore)}"]:not(:disabled)`) ??
      document.querySelector('[data-key="html-report"]:not(:disabled), #signals button:not(:disabled)');
    target?.focus({ preventScroll: true });
  }
});
