import { authFetch } from "/auth.js";

const dialog = document.createElement("dialog");
dialog.className = "output-viewer";
dialog.setAttribute("aria-labelledby", "outputs-heading");
dialog.innerHTML = `<header><div><div class="kicker">Run handoffs</div><h2 id="outputs-heading">Agent outputs</h2></div>
  <button type="button" autofocus>Close</button></header>
  <div class="plan-caption"><div class="kicker">Current work</div><div class="stage"></div></div>
  <div class="output-controls"><label>Subagent<select></select></label><button type="button">Refresh output</button></div>
  <article tabindex="0" aria-label="Selected agent output"><small role="status"></small><div class="output-sections"></div></article>`;
document.body.append(dialog);
const select = dialog.querySelector("select");
const status = dialog.querySelector('[role="status"]');
const sections = dialog.querySelector(".output-sections");
let run, version, controller, visibleSession, visibleContent;

async function load() {
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const row = run.rows.find(r => r.role === select.value);
  if (visibleSession !== row?.sessionID) {
    sections.replaceChildren();
    dialog.querySelector("article").scrollTop = 0;
    visibleContent = null;
    visibleSession = row?.sessionID;
  }
  if (!row?.sessionID) {
    status.textContent = row ? "This agent has no available session yet." : "No subagents in this run.";
    return;
  }
  if (!visibleContent) status.textContent = "Reading latest output…";
  try {
    const query = new URLSearchParams({ root: run.root, id: run.id, role: row.role, session: row.sessionID });
    const response = await authFetch(`/output?${query}`, { signal });
    if (signal.aborted || !dialog.open) return;
    if (!response.ok) throw new Error();
    const output = await response.json();
    if (signal.aborted) return;
    const label = { candidate: "Builder handoff", report: "Review report", progress: "Latest public message · no submitted output" };
    if (!label[output.kind]) {
      sections.replaceChildren();
      visibleContent = null;
      status.textContent = output.kind === "empty" ? "No public message or submitted output yet." : "Run timestamps unavailable.";
      return;
    }
    status.textContent = [label[output.kind], output.earlier && "Earlier assignment", output.verdict?.replaceAll("_", " "),
      output.candidate, new Date(output.at).toLocaleString()].filter(Boolean).join(" · ");
    const content = JSON.stringify(output.sections);
    if (content === visibleContent) return;
    visibleContent = content;
    sections.replaceChildren();
    for (const section of output.sections) {
      const heading = document.createElement("h3"), body = document.createElement("p");
      heading.textContent = section.title;
      body.textContent = section.text;
      sections.append(heading, body);
    }
  } catch {
    if (!signal.aborted) status.textContent = "Output unavailable. Refresh to retry.";
  }
}

export function syncOutputs(next, preferred = select.value) {
  if (!dialog.open) return;
  if (!next || (run && (run.root !== next.root || run.id !== next.id))) { dialog.close(); return; }
  run = next;
  const rows = run.rows.filter(row => row.role !== "orchestrator");
  const acting = run.rows.filter(row => row.running || row.active).map(row => `${row.role}: ${row.status}`);
  const requests = run.requests.map(r => `${r.role}: ${r.label}`);
  dialog.querySelector(".stage").textContent = [run.phase, `Round ${run.round}`, run.reason,
    ...(requests.length ? requests : acting.length ? acting : [run.rows.find(row => row.role === "orchestrator")?.status])]
    .filter(Boolean).join(" · ");
  const options = rows.map(row => `${row.role} · ${row.status}`);
  if (JSON.stringify(options) !== JSON.stringify(Array.from(select.options, opt => opt.text))) {
    select.replaceChildren(...rows.map((row, i) => new Option(options[i], row.role)));
  }
  select.value = rows.some(row => row.role === preferred) ? preferred :
    (rows.find(row => row.verdict) ?? rows.find(row => row.sessionID) ?? rows[0])?.role ?? "";
  const row = rows.find(row => row.role === select.value);
  const key = JSON.stringify([select.value, row?.sessionID, row?.status, row?.endedAt, run.round, run.candidate]);
  if (key !== version) { version = key; void load(); }
}

function clearOutputs() {
  controller?.abort();
  sections.replaceChildren();
  select.replaceChildren();
  dialog.querySelector(".stage").textContent = "";
  status.textContent = "";
  run = version = visibleSession = visibleContent = null;
}

export function openOutputs(current, preferred) {
  dialog.showModal();
  syncOutputs(current, preferred);
}
export function closeOutputs() {
  if (dialog.open) dialog.close();
  clearOutputs();
}
select.onchange = () => syncOutputs(run);
dialog.querySelector("header button").onclick = () => dialog.close();
dialog.querySelector(".output-controls button").onclick = load;
window.addEventListener("hashchange", () => { if (dialog.open) dialog.close(); });
dialog.addEventListener("close", () => {
  clearOutputs();
  if (!document.querySelector("#display")?.inert)
    document.querySelector('[data-key="outputs"]')?.focus({ preventScroll: true });
});
