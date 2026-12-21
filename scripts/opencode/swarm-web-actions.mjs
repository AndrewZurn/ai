import { operatorControl, recheckFinished, recoveryAPI } from "../../home/.config/opencode/plugins/swarm/lib/operator-client.js";
import { createHash } from "node:crypto";

export function controlState(snapshot) {
  return { block: snapshot.blockID, revision: snapshot.stopRevision, phase: snapshot.phase,
    webPrompts: snapshot.webPrompts === true, webCommits: snapshot.webCommits === true,
    canRecheck: Boolean(["APPROVED", "CANCELLED"].includes(snapshot.phase) && snapshot.stopFailures?.length &&
      !snapshot.operatorStop && !snapshot.stopsPending && !snapshot.sessions?.some(s => s.pendingAdmissions?.length)),
    pendingStop: Boolean(snapshot.operatorStop || snapshot.stopsPending || snapshot.stopFailures?.length) };
}

export async function commitAction(api, snapshot, checkout, input) {
  const { action, candidate, revision, message } = input;
  if (!snapshot.webCommits) throw new Error("Update or reload the swarm plugin to enable commits.");
  if (!checkout || snapshot.phase !== "APPROVED" || controlState(snapshot).pendingStop ||
      !candidate || typeof candidate !== "string" || !["commitPreview", "commit"].includes(action))
    throw new Error("Select the current approved run before committing.");
  const target = { runID: snapshot.runID, root: snapshot.root, candidate, checkout };
  if (action === "commit") {
    if (typeof message !== "string" || !message.trim() || message.length > 4096 || typeof revision !== "string")
      throw new Error("Review the changed files and enter a commit message.");
    Object.assign(target, { revision, message });
  }
  let result;
  try {
    result = (await api("post", `/api/rpc/swarm-operator/${action}`, {
      directory: snapshot.directory, timeout: 300_000, data: { input: target },
    })).output;
  } catch (error) {
    if (action === "commit" && error.uncertainNativeRequest)
      throw new Error("Commit status unknown. Check Git history before retrying.");
    throw error;
  }
  if (action === "commitPreview") return result;
  return { message: `Committed ${result.hash.slice(0, 12)} on ${result.branch}.` };
}

export function requestDetails(item, forms, permissions, run) {
  const matches = request => request.id === item.id && request.sessionID === item.session;
  const permission = permissions.find(matches);
  if (permission) return { ...item, kind: "permission", message: permission.message,
    resources: permission.resources ?? [], save: permission.save ?? [] };
  const form = forms.find(matches);
  if (form) return { ...item, kind: "form", fields: form.fields };
  return { ...item, kind: "plan", questions: run.planQuestions, planRequest: run.planRequest };
}

export async function manageRun(api, snapshot, input) {
  const { action, expected, context } = input;
  const current = controlState(snapshot);
  if (!expected || expected.phase !== current.phase || expected.block !== current.block ||
      expected.revision !== current.revision) throw new Error("The run changed. Review its current state before confirming.");
  if (action === "recheck") {
    if (!current.canRecheck) throw new Error("This run cannot be rechecked. Refresh and check its stop status.");
    await recheckFinished(recoveryAPI(api, snapshot.rootDirectory ?? snapshot.directory), snapshot);
    return { message: "Confirmed idle sessions and empty inboxes." };
  }
  if (!["cancel", "interrupt", "resume", "prompt"].includes(action)) throw new Error("Unknown run action.");
  if (["CANCELLED", "APPROVED"].includes(current.phase) &&
      !(action === "cancel" && current.phase === "CANCELLED" && current.pendingStop))
    throw new Error("This run has finished.");
  if (context !== undefined && (typeof context !== "string" || action !== "resume"))
    throw new Error("Only resume accepts text context.");
  if (action === "prompt") {
    if (current.pendingStop) throw new Error("Confirm the pending stop before sending a prompt.");
    if (!["question", "requirements"].includes(input.mode) || typeof input.text !== "string" || !input.text.trim() ||
        typeof input.submission !== "string" || !/^[0-9a-f-]{36}$/i.test(input.submission))
      throw new Error("Choose a prompt type and enter a message.");
    const text = input.text.trim();
    if (input.mode === "requirements" && /^(btw|question):/i.test(text))
      throw new Error("Remove the side-question prefix to update requirements, or choose Ask a side question.");
    const directory = snapshot.rootDirectory ?? snapshot.directory;
    if (!snapshot.webPrompts) throw new Error("This checkout needs the updated swarm plugin to accept dashboard prompts.");
    const key = JSON.stringify([snapshot.runID, snapshot.root, input.submission, input.mode, text]);
    const id = "msg_" + createHash("sha256").update(key).digest("hex").slice(0, 32);
    await api("post", "/api/rpc/swarm-operator/prompt", { directory, data: { input: {
      runID: snapshot.runID, root: snapshot.root, messageID: id, expectedPhase: current.phase,
      expectedBlockID: current.block, expectedStopRevision: current.revision,
      text: input.mode === "question" ? `question: ${text}` : text } } });
    return { message: input.mode === "question" ? "Side question sent to the orchestrator." :
      "Requirements sent to the orchestrator. Check the run state before resuming." };
  }
  if (action === "resume" && snapshot.resumeRequest)
    throw new Error("A resume with context is already pending in OpenCode. Complete that request in the owning session.");
  if (action === "cancel" && !snapshot.guardedStop && !["BLOCKED", "CANCELLED"].includes(current.phase)) {
    // Older controllers can atomically target a specific blocked episode. Fence
    // the run first so a delayed confirmation cannot cancel an approved run.
    const stopped = await operatorControl(recoveryAPI(api, snapshot.rootDirectory ?? snapshot.directory),
      snapshot, "interrupt", { expectedStopRevision: current.revision });
    if (!stopped.ledgerConfirmed || stopped.phase !== "BLOCKED")
      throw new Error("Stop not confirmed. Inspect the run before retrying cancellation.");
    return manageRun(api, stopped, { ...input, expected: controlState(stopped) });
  }
  const extra = action === "resume" ? (context?.trim() ? { clarification: context.trim() } : {}) :
    { expectedStopRevision: current.revision, ...(snapshot.guardedStop && { expectedPhase: current.phase }),
      ...(current.phase === "BLOCKED" && { expectedBlockID: current.block }) };
  const result = await operatorControl(recoveryAPI(api, snapshot.rootDirectory ?? snapshot.directory), snapshot, action, extra);
  if (!result.ledgerConfirmed)
    throw new Error(result.confirmationError || "Stop or resume is not confirmed. Inspect the run before retrying.");
  return { message: `${action === "resume" ? "Resumed" : action === "cancel" ? "Cancelled" : "Interrupted"} · ${result.phase}` };
}

export async function replyToRequest(api, directory, request, input, snapshot) {
  if (!request || request.kind !== input.action || request.session !== input.session)
    throw new Error("This request has changed or was already answered.");
  const session = `/api/session/${encodeURIComponent(request.session)}`;
  const id = encodeURIComponent(request.id);
  if (request.kind === "permission") {
    if (!["once", "always", "reject"].includes(input.decision)) throw new Error("Choose Allow once, Allow always, or Deny.");
    await api("post", `${session}/permission/${id}/reply`, { directory, data: { decision: input.decision } });
  } else if (request.kind === "form") {
    if (!input.answer || typeof input.answer !== "object" || Array.isArray(input.answer) ||
        Object.keys(input.answer).some(key => !request.fields.some(field => field.key === key)))
      throw new Error("The answer does not match the pending form.");
    await api("post", `${session}/form/${id}/reply`, { directory, data: { answer: input.answer } });
  } else if (request.kind === "plan") {
    if (!snapshot?.webPrompts || !request.planRequest)
      throw new Error("Complete this plan clarification in its owning OpenCode session.");
    if (request.planRequest !== input.planRequest || !Array.isArray(input.answers) ||
        input.answers.length !== request.questions.length ||
        input.answers.some(answer => typeof answer !== "string" || !answer.trim()))
      throw new Error("Answer each question for the current plan request.");
    const text = "Plan clarification:\n" + request.questions.map((q, i) => `${q}\n${input.answers[i].trim()}`).join("\n\n");
    const key = JSON.stringify([input.id, request.session, request.planRequest, request.questions]);
    const messageID = "msg_" + createHash("sha256").update(key).digest("hex").slice(0, 32);
    await api("post", "/api/rpc/swarm-operator/prompt", { directory, data: { input: {
      runID: snapshot.runID, root: snapshot.root, messageID, text, planRequest: request.planRequest,
      expectedPhase: "CLARIFYING", expectedBlockID: snapshot.blockID, expectedStopRevision: snapshot.stopRevision,
    } } });
  } else throw new Error("Unknown request type.");
  return { message: request.kind === "permission" ? "Permission decision sent." : "Answer sent." };
}
