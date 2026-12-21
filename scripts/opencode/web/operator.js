import { authFetch } from "/auth.js";

const dialog = document.createElement("dialog");
document.body.append(dialog);
let sending = false;
dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); });
dialog.addEventListener("close", () => { dialog.replaceChildren(); });
window.addEventListener("hashchange", () => { if (dialog.open && !sending) dialog.close(); });
export function closeOperator() {
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
}
export function submissionID() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const node = (tag, text) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
};

async function postAction(input) {
  const response = await authFetch("/action", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Swarm-Action": "confirm" },
    body: JSON.stringify(input) });
  const reply = await response.json();
  if (!response.ok) throw new Error(reply.message ?? "Action failed.");
  return reply;
}

async function previewCommit(form, result, confirm, base) {
  confirm.disabled = true;
  result.textContent = "Verifying the approved checkout…";
  try {
    const preview = await postAction({ ...base, action: "commitPreview" });
    if (!form.isConnected) return;
    const count = preview.files.length;
    if (!count) {
      result.textContent = `Nothing to commit on ${preview.branch}.`;
      return;
    }
    const list = node("ul");
    list.className = "commit-files";
    list.tabIndex = 0;
    list.setAttribute("aria-label", "Files to commit");
    const labels = { A: "New", D: "Deleted", M: "Modified", T: "Type change" };
    for (const file of preview.files) {
      const row = node("li");
      row.append(node("code", labels[file.code] ?? file.code), node("span", file.path));
      list.append(row);
    }
    form.insertBefore(node("strong", `${preview.branch} · ${count} changed ${count === 1 ? "file" : "files"}`), form.firstChild);
    form.insertBefore(list, form.querySelector("label"));
    base.revision = preview.revision;
    result.textContent = "";
    confirm.disabled = false;
  } catch (error) {
    if (form.isConnected) result.textContent = error.message || "Could not verify this checkout.";
  }
}

function fieldsEditor(form, fields) {
  const editors = new Map();
  for (const field of fields) {
    const label = node("label", field.title ?? field.key);
    if (field.description) label.append(node("small", field.description));
    form.append(label);
    if (field.type === "external") {
      label.append(node("p", "This question requires an external interaction. Complete it in the owning OpenCode session."));
      return null;
    }
    const options = field.options ?? [];
    let input, value;
    if (field.type === "multiselect" || (options.length && !field.custom)) {
      input = node("select");
      input.multiple = field.type === "multiselect";
      if (!input.multiple) input.add(new Option("Choose…", ""));
      for (const option of options) {
        const el = new Option(option.label, option.value);
        el.title = option.description ?? "";
        el.selected = input.multiple ? field.default?.includes(option.value) ?? false : field.default === option.value;
        input.add(el);
      }
      let custom;
      if (field.custom) {
        custom = node("textarea");
        custom.placeholder = "Additional choices, one per line";
        label.append(custom);
      }
      value = () => input.multiple ? [...new Set([...input.selectedOptions].map(o => o.value)
        .concat(custom?.value.split("\n").map(s => s.trim()).filter(Boolean) ?? []))] : input.value || undefined;
    } else if (field.type === "boolean") {
      input = node("select");
      for (const [title, val] of [["Choose…", ""], ["Yes", "true"], ["No", "false"]]) input.add(new Option(title, val));
      input.value = field.default === undefined ? "" : String(field.default);
      value = () => input.value === "" ? undefined : input.value === "true";
    } else if (["number", "integer"].includes(field.type)) {
      input = node("input");
      input.type = "number";
      input.step = field.type === "integer" ? "1" : "any";
      if (Number.isFinite(field.minimum)) input.min = field.minimum;
      if (Number.isFinite(field.maximum)) input.max = field.maximum;
      input.value = field.default ?? "";
      value = () => input.value === "" ? undefined : input.valueAsNumber;
    } else if (field.type === "string") {
      input = node("textarea");
      input.value = field.default ?? "";
      input.placeholder = field.placeholder ?? "";
      if (field.minLength !== undefined) input.minLength = field.minLength;
      if (field.maxLength !== undefined) input.maxLength = field.maxLength;
      if (options.length) {
        const presets = node("select");
        presets.add(new Option("Choose a suggestion or type below", ""));
        for (const opt of options) presets.add(new Option(opt.label, opt.value));
        presets.onchange = () => { input.value = presets.value; refresh(); };
        label.append(presets);
      }
      value = () => input.value || undefined;
    } else return null;
    label.append(input);
    editors.set(field.key, { field, label, input, value });
  }
  function refresh() {
    const applicable = new Map();
    function appliesTo(key, ancestors = new Set()) {
      if (applicable.has(key)) return applicable.get(key);
      const editor = editors.get(key);
      if (!editor || ancestors.has(key)) return false;
      const path = new Set(ancestors).add(key);
      const active = (editor.field.when ?? []).every(condition => {
        if (!appliesTo(condition.key, path)) return false;
        const current = editors.get(condition.key).value();
        return condition.op === "eq" ? current === condition.value : current !== condition.value;
      });
      applicable.set(key, active);
      return active;
    }
    for (const { field, label, input } of editors.values()) {
      const applies = appliesTo(field.key);
      label.hidden = field.hidden || !applies;
      input.disabled = !applies;
      input.required = Boolean(field.required && !label.hidden && !field.custom);
    }
  }
  form.addEventListener("input", refresh);
  refresh();
  return () => Object.fromEntries([...editors].filter(([, f]) => !f.input.disabled && f.value() !== undefined)
    .map(([key, f]) => [key, f.value()]));
}

export function openOperator(run, action, request, onChange) {
  if (dialog.open || sending) return;
  const form = node("form"), result = node("p"), buttons = node("div");
  buttons.className = "toolbar";
  result.setAttribute("role", "status");
  const titles = { permission: "Review permission", form: "Answer question", plan: "Answer plan questions", recheck: "Recheck stop",
    resume: "Resume run", interrupt: "Interrupt run", cancel: "Cancel run", prompt: "Send prompt", commit: "Commit changes" };
  const title = node("h2", titles[action]);
  title.id = "operator-title";
  dialog.setAttribute("aria-labelledby", title.id);
  dialog.replaceChildren(title, node("p", [run.title, request?.role, run.branch, run.directory].filter(Boolean).join(" · ")), form);
  const base = { action, root: run.root, id: run.id, launch: run.launch };
  let values = () => ({});
  const choices = [];
  if (request) {
    Object.assign(base, { request: request.id, session: request.session });
    form.append(node("p", request.label), node("small", `Session: ${request.session}`));
    if (action === "permission") {
      if (request.message) form.append(node("p", request.message));
      const resources = node("ul");
      for (const resource of request.resources) resources.append(node("li", resource));
      form.append(resources);
      if (request.save?.length) {
        form.append(node("small", "Allow always saves these patterns for this project:"));
        const patterns = node("ul");
        patterns.id = "permission-save-patterns";
        for (const pattern of request.save) patterns.append(node("li", pattern));
        form.append(patterns);
      } else form.append(node("small", "No reusable permission patterns are listed for this request."));
      choices.push(["Allow once", "once"], ["Allow always", "always"], ["Deny", "reject"]);
      values = decision => ({ decision });
    } else if (action === "form") {
      const read = fieldsEditor(form, request.fields);
      if (read) { values = () => ({ answer: read() }); choices.push(["Send answer"]); }
    } else {
      const read = fieldsEditor(form, request.questions.map((text, i) => ({
        type: "string", key: String(i), title: text, required: true,
      })));
      values = () => ({ planRequest: request.planRequest, answers: Object.values(read()) });
      choices.push(["Send answers"]);
    }
  } else {
    base.expected = run.controls;
    if (action === "commit") {
      base.candidate = run.candidate;
      form.append(node("p", "Commit the current files locally, including unstaged edits and changes from before this run. " +
        "Ignored new files and generated swarm reports are excluded. Nothing will be pushed."));
      values = fieldsEditor(form, [{ key: "message", type: "string", title: "Commit message",
        required: true, default: run.title, maxLength: 4096 }]);
    } else if (action === "recheck") {
      form.append(node("p", "Verify that all sessions are idle and their inboxes are empty. " +
        "This clears a stale stop failure without interrupting sessions, discarding input or changing the run outcome."));
    } else if (action === "prompt") {
      base.submission = submissionID();
      form.append(node("p", "The orchestrator receives this message. Side questions leave requirements unchanged. " +
        "Updating requirements after implementation starts invalidates the candidate and blocks the run until you resume."));
      values = fieldsEditor(form, [
        { key: "mode", type: "string", title: "Prompt type", required: true, default: "question",
          options: [{ value: "question", label: "Ask a side question" }, { value: "requirements", label: "Update requirements" }] },
        { key: "text", type: "string", title: "Message to orchestrator", required: true },
      ]);
    } else if (action === "resume") {
      const read = fieldsEditor(form, [{ key: "context", type: "string", title: "Additional context (optional)",
        placeholder: "Clarify what should change when the swarm resumes." }]);
      values = read;
    } else form.append(node("p", action === "interrupt" ?
      "Stop the root and its descendants, cancel queued input, and block the run until resumed?" :
      "End this run and cancel queued input for its sessions? Code and history are kept. A cancelled run cannot resume."));
    choices.push([action === "commit" ? "Commit all changes" : titles[action]]);
  }
  // Dismiss has initial focus; pressing Enter on opening a stop dialog must not confirm it.
  const close = node("button", "Close");
  close.type = "button";
  close.onclick = () => dialog.close();
  for (const [label, decision] of choices) {
    const button = node("button", label);
    button.type = "submit";
    button.value = decision ?? "";
    if (decision === "always" && request.save?.length) {
      button.title = request.save.join("\n");
      button.setAttribute("aria-describedby", "permission-save-patterns");
    }
    buttons.append(button);
  }
  close.className = "dialog-close";
  buttons.append(close);
  form.append(result, buttons);
  if (action === "commit") void previewCommit(form, result, buttons.firstElementChild, base);
  form.onsubmit = async event => {
    event.preventDefault();
    if (sending || !choices.length || (action === "commit" && !base.revision)) return;
    sending = true;
    form.inert = true;
    result.textContent = action === "commit" ? "Committing…" : "Sending…";
    try {
      const reply = await postAction({ ...base, ...values(event.submitter?.value) });
      if (!dialog.open) return;
      dialog.close();
      onChange(reply.message);
    } catch (error) {
      if (!dialog.open) return;
      result.textContent = error.message || "Could not confirm the action. Check the run before retrying.";
      if (action === "commit") {
        delete base.revision;
        buttons.firstElementChild.disabled = true;
        result.textContent += " Check Git history and reopen Commit before retrying.";
      }
      if (action === "prompt") {
        try {
          const fleet = await authFetch("/fleet");
          if (!dialog.open) return;
          if (fleet.ok) {
            const response = await authFetch(`/run?${new URLSearchParams({ root: run.root, id: run.id })}`);
            if (!dialog.open) return;
            const current = response.ok ? await response.json() : null;
            if (current?.controls && !["APPROVED", "CANCELLED"].includes(current.phase) &&
                JSON.stringify(current.controls) !== JSON.stringify(base.expected)) {
              base.expected = current.controls;
              result.textContent = `The run is now ${current.phase}. Your draft is preserved. Review it and press Send prompt again to confirm.`;
            }
          }
        } catch { /* Preserve the draft and the original error while disconnected. */ }
      }
      onChange("");
    } finally { sending = false; form.inert = false; }
  };
  dialog.showModal();
  close.focus();
}
