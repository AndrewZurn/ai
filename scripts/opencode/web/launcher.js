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
      <div class="checkout" hidden>
        <label hidden>Worktree<select></select></label>
        <div class="branch"><strong></strong><button class="new-tree" aria-expanded="false">New worktree…</button></div>
        <div class="path"></div>
        <small class="availability"></small>
        <div class="create-tree" hidden>
          <label>New branch name<input type="text" maxlength="200" autocomplete="off" spellcheck="false"></label>
          <small></small>
          <button class="create" disabled>Create worktree</button>
        </div>
      </div>
      <div class="instructions">
        <label>Plan<input type="search" placeholder="Search plans…" autocomplete="off" disabled></label>
        <div class="plans" role="radiogroup" aria-label="Markdown plans"></div>
        <small class="hint"></small>
        <label>Additional instructions <span class="muted">(optional)</span>
          <textarea maxlength="8192" placeholder="Add constraints or acceptance criteria."></textarea>
        </label>
      </div>
    </div>
    <div class="progress" hidden><strong></strong><div class="path directory"></div><div class="path plan"></div></div>
    <p role="status"></p>
    <div class="toolbar">
      <button class="close">Cancel</button>
      <button class="permission" hidden>Review permission…</button>
      <button class="primary" disabled>Start swarm</button>
    </div>`;
  const get = selector => dialog.querySelector(selector);
  const project = get("select"), search = get('[type="search"]'), list = get(".plans");
  const trees = get(".checkout select"), newTree = get(".new-tree"), form = get(".create-tree");
  const branch = get(".create-tree input"), create = get(".create");
  const start = get(".primary"), refresh = get(".refresh"), permission = get(".permission");
  const status = get('[role="status"]'), selection = get(".selection"), close = get(".close");
  const progress = get(".progress");
  let selected, timer;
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
      radio.disabled = Boolean(selected.blocked);
      radio.onchange = () => { start.disabled = Boolean(selected.blocked); };
      label.append(radio, document.createTextNode(plan.path));
      list.append(label);
    }
    list.hidden = !list.childElementCount || Boolean(selected?.launch);
    get(".hint").textContent = selected?.launch ? "A swarm is starting in this checkout." :
      [selected?.issue, list.childElementCount ? "" : query ? "No matching plans." :
        selected && !selected.issue ? "No Markdown files found under plans/." : ""].filter(Boolean).join(" ");
  }

  function creating(open) {
    form.hidden = !open;
    start.hidden = get(".instructions").hidden = open;
    newTree.setAttribute("aria-expanded", String(open));
    newTree.textContent = open ? "Back to plans" : "New worktree…";
    branch.value = "";
    create.disabled = true;
    if (open) branch.focus();
  }

  function select() {
    creating(false);
    get(".checkout").hidden = false;
    trees.replaceChildren(...selected.trees.map((t, i) =>
      new Option(`${i ? "" : "Main checkout · "}${t.branch || t.directory}`, t.key)));
    trees.value = selected.tree;
    trees.parentElement.hidden = selected.trees.length < 2;
    get(".branch strong").textContent = selected.branch;
    get(".path").textContent = selected.directory;
    const availability = get(".availability");
    availability.textContent = selected.launch ? "Enrollment in progress." : selected.blocked ||
      (selected.recheck ? "Clean · Start swarm will verify the previous stop." : "Clean · Available");
    availability.classList.toggle("warning", Boolean(selected.blocked || selected.recheck));
    newTree.disabled = selected.head === "(initial)";
    get(".create-tree small").textContent =
      `Start from ${selected.branch} at ${selected.head.slice(0, 10)}. Only committed files and plans carry over. The worktree stays after the run.`;
    search.value = "";
    search.disabled = !selected.plans.length || Boolean(selected.launch);
    get("textarea").disabled = Boolean(selected.launch);
    start.textContent = selected.launch ? "Check launch" : "Start swarm";
    filter();
  }
  project.onchange = () => loadCheckout();
  trees.onchange = () => loadCheckout(trees.value);
  search.oninput = filter;
  newTree.onclick = () => creating(form.hidden);
  branch.oninput = () => { create.disabled = !branch.value.trim(); };
  create.onclick = async () => {
    if (!selected || !branch.value.trim()) return;
    selection.inert = refresh.disabled = true;
    status.textContent = "Creating worktree…";
    try {
      const response = await authFetch("/action", { method: "POST", signal,
        headers: { "Content-Type": "application/json", "X-Swarm-Action": "confirm" },
        body: JSON.stringify({ action: "createWorktree", project: selected.id, tree: selected.tree,
          source: selected.source, branch: branch.value.trim() }) });
      const result = await response.json();
      if (signal.aborted) return;
      if (!response.ok) throw new Error(result.message || "Cannot create worktree.");
      await loadCheckout(result.tree);
    } catch (error) {
      if (!signal.aborted) status.textContent = `${error.message} Refresh before retrying.`;
    } finally { selection.inert = refresh.disabled = false; }
  };

  async function loadCheckout(tree) {
    selected = null;
    selection.inert = refresh.disabled = start.disabled = true;
    get(".checkout").hidden = true;
    if (!tree) get("textarea").value = "";
    creating(false);
    filter();
    status.textContent = "Checking branch and plans…";
    try {
      const query = new URLSearchParams({ project: project.value, ...(tree && { tree }) });
      const response = await authFetch(`/checkout?${query}`, { signal });
      if (response.status === 404) throw new Error("Restart oc2-swarms web to load worktree support.");
      const result = await response.json();
      if (signal.aborted) return;
      if (!response.ok) throw new Error(result.message || "Cannot inspect this checkout.");
      selected = result;
      select();
      status.textContent = "";
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message;
    } finally { selection.inert = refresh.disabled = false; }
  }

  async function load() {
    const previous = project.value;
    const tree = selected?.tree;
    project.disabled = refresh.disabled = start.disabled = true;
    selection.inert = true;
    status.textContent = "Looking for project plans…";
    try {
      const response = await authFetch("/projects", { signal });
      if (!response.ok) throw new Error();
      const rows = await response.json();
      if (signal.aborted) return;
      project.replaceChildren();
      for (const p of rows) {
        const count = p.plans.length;
        project.add(new Option(`${p.name} · ${p.launch ? "Starting" : `${count} plan${count === 1 ? "" : "s"}`}`, p.id));
      }
      if (rows.some(p => p.id === previous)) project.value = previous;
      project.disabled = !rows.length;
      if (rows.length) return await loadCheckout(project.value === previous ? tree : undefined);
      selected = null;
      get(".checkout").hidden = true;
      filter();
      selection.inert = false;
      status.textContent = "No projects found. Open a Git checkout in OpenCode first.";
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
    selected.launchBranch = null;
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
      if (result.path) get(".progress .plan").textContent = result.path;
      permission.hidden = !request;
      if (request) permission.onclick = () => {
        openOperator({ root, launch, title: selected.name, branch: selected.launchBranch ?? selected.branch,
          directory: selected.directory }, "permission", request, () => {});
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
    if (!selected || (!selected.launch && (!plan || selected.blocked))) return;
    selection.hidden = true;
    progress.hidden = false;
    get(".progress strong").textContent = `${selected.name} · ${selected.launchBranch ?? selected.branch}`;
    get(".progress .directory").textContent = selected.directory;
    get(".progress .plan").textContent = selected.plans.find(p => p.key === plan)?.path ?? "";
    start.hidden = refresh.disabled = true;
    close.textContent = "Close";
    close.focus();
    status.textContent = "Starting swarm…";
    if (selected.launch) return check(selected.launch);
    const submission = submissionID();
    try {
      const response = await authFetch("/action", { method: "POST", signal,
        headers: { "Content-Type": "application/json", "X-Swarm-Action": "confirm" },
        body: JSON.stringify({ action: "launch", project: selected.id, tree: selected.tree, plan,
          task: get("textarea").value, submission }) });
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
