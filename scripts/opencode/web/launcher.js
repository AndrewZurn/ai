import { authFetch } from "/auth.js";
import { closeOperator, openOperator, submissionID } from "/operator.js";

// Keep the selection and instructions outside the live fleet's render cycle.
const dialog = document.createElement("dialog");
dialog.className = "launcher";
dialog.setAttribute("aria-labelledby", "launcher-title");
document.body.append(dialog);
let controller;

export function closeLauncher() {
  controller?.abort();
  if (dialog.open) {
    closeOperator();
    dialog.close();
  }
  dialog.replaceChildren();
}
window.addEventListener("hashchange", closeLauncher);
dialog.addEventListener("cancel", event => { event.preventDefault(); closeLauncher(); });
dialog.addEventListener("close", () => {
  if (!document.querySelector("#display")?.inert)
    document.querySelector('[data-key="launch"]')?.focus({ preventScroll: true });
});

export function openLauncher(onStarted) {
  if (dialog.open) return;
  controller = new AbortController();
  const { signal } = controller;
  dialog.innerHTML = `
    <header><div><div class="kicker">Flight operations</div><h2 id="launcher-title">New swarm</h2></div>
      <button class="refresh">Refresh</button></header>
    <div class="selection">
      <label>OpenCode project<select disabled autofocus></select></label>
      <div class="path"></div>
      <label>Plan<input type="search" placeholder="Search plans…" autocomplete="off" disabled></label>
      <div class="plans" role="radiogroup" aria-label="Markdown plans"></div>
      <small class="hint"></small>
      <label>Additional instructions <span class="muted">(optional)</span>
        <textarea maxlength="8192" placeholder="Add constraints or acceptance criteria."></textarea>
      </label>
    </div>
    <div class="progress" hidden><strong></strong><div class="path"></div></div>
    <p role="status"></p>
    <div class="toolbar">
      <button class="close">Cancel</button>
      <button class="permission" hidden>Review permission…</button>
      <button class="primary" disabled>Start swarm</button>
    </div>`;
  const get = selector => dialog.querySelector(selector);
  const project = get("select"), search = get("input"), list = get(".plans");
  const start = get(".primary"), refresh = get(".refresh"), permission = get(".permission");
  const status = get('[role="status"]'), selection = get(".selection"), close = get(".close");
  const progress = get(".progress");
  let projects = [], selected, timer;
  signal.addEventListener("abort", () => clearTimeout(timer));
  close.onclick = closeLauncher;

  function filter() {
    list.replaceChildren();
    start.disabled = !selected?.launch;
    const query = search.value.trim().toLowerCase();
    for (const plan of selected?.plans ?? []) {
      if (!plan.path.toLowerCase().includes(query)) continue;
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "plan";
      radio.value = plan.key;
      radio.onchange = () => { start.disabled = false; };
      label.append(radio, document.createTextNode(plan.path));
      list.append(label);
    }
    list.hidden = !list.childElementCount || Boolean(selected?.launch);
    get(".hint").textContent = selected?.launch ? "A swarm is starting in this checkout." :
      [selected?.issue, list.childElementCount ? "" : query ? "No matching plans." :
        selected && !selected.issue ? "No Markdown files found under plans/." : ""].filter(Boolean).join(" ");
  }

  function select() {
    selected = projects.find(p => p.id === project.value);
    get(".path").textContent = selected?.directory ?? "";
    search.value = "";
    search.disabled = !selected?.plans.length || Boolean(selected?.launch);
    get("textarea").disabled = Boolean(selected?.launch);
    start.textContent = selected?.launch ? "Check launch" : "Start swarm";
    filter();
  }
  project.onchange = () => {
    get("textarea").value = "";
    status.textContent = "";
    select();
  };
  search.oninput = filter;

  async function load() {
    const previous = selected?.id;
    project.disabled = refresh.disabled = start.disabled = true;
    selection.inert = true;
    status.textContent = "Looking for project plans…";
    try {
      const response = await authFetch("/projects", { signal });
      if (!response.ok) throw new Error();
      const rows = await response.json();
      if (signal.aborted) return;
      projects = rows;
      project.replaceChildren();
      for (const p of projects) {
        const count = p.plans.length;
        project.add(new Option(`${p.name} · ${p.launch ? "Starting" : `${count} plan${count === 1 ? "" : "s"}`}`, p.id));
      }
      if (projects.some(p => p.id === previous)) project.value = previous;
      else get("textarea").value = "";
      select();
      project.disabled = !projects.length;
      selection.inert = false;
      status.textContent = projects.length ? "" : "No projects found. Open a Git checkout in OpenCode first.";
    } catch {
      if (!signal.aborted) status.textContent = "Cannot load OpenCode projects. Check the service and refresh.";
    } finally { refresh.disabled = false; }
  }

  function failed(message) {
    closeOperator();
    permission.hidden = true;
    refresh.disabled = false;
    selection.hidden = false;
    progress.hidden = true;
    start.hidden = false;
    close.textContent = "Cancel";
    status.textContent = message;
    selected.launch = null;
    select();
  }

  async function check(launch) {
    try {
      const response = await authFetch(`/launch?${new URLSearchParams({ submission: launch })}`, { signal });
      if (signal.aborted) return;
      if (response.status === 404) return failed("Launch unavailable. Check the fleet before trying again.");
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (signal.aborted) return;
      if (result.error) return failed(result.error);
      if (result.id) {
        closeLauncher();
        onStarted(result);
        return;
      }
      const { root, request } = result;
      if (result.path) get(".progress .path").textContent = result.path;
      permission.hidden = !request;
      if (request) permission.onclick = () => {
        openOperator({ root, launch, title: selected.name }, "permission", request, () => {});
      };
      status.textContent = request ? request.label :
        result.message ? `${result.message} ${root}` : "Waiting for OpenCode to enroll the plan…";
    } catch {
      if (signal.aborted) return;
      status.textContent = "Waiting for the connection to return. The launch will not be sent again.";
    }
    timer = setTimeout(() => check(launch), 1500);
  }

  start.onclick = async () => {
    const plan = list.querySelector(":checked")?.value;
    if (!selected || (!selected.launch && !plan)) return;
    selection.hidden = true;
    progress.hidden = false;
    get(".progress strong").textContent = selected.name;
    get(".progress .path").textContent = selected.plans.find(p => p.key === plan)?.path ?? selected.directory;
    start.hidden = refresh.disabled = true;
    close.textContent = "Close";
    close.focus();
    status.textContent = "Starting swarm…";
    if (selected.launch) return check(selected.launch);
    const submission = submissionID();
    try {
      const response = await authFetch("/action", { method: "POST", signal,
        headers: { "Content-Type": "application/json", "X-Swarm-Action": "confirm" },
        body: JSON.stringify({ action: "launch", project: selected.id, plan, task: get("textarea").value, submission }) });
      if (!response.ok) {
        const reply = await response.json();
        if (!signal.aborted) failed(reply.message || "Launch failed.");
        return;
      }
    } catch { /* A lost reply can still mean OpenCode received the command. */ }
    if (!signal.aborted) void check(submission);
  };
  refresh.onclick = load;
  dialog.showModal();
  void load();
}
