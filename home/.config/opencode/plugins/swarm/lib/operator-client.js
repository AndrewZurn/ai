// Shared by the terminal utility and the TUI. No local process or service discovery.
import { operatorProtocolVersion } from "./operator-protocol.js";
const resumedPhases = new Set([
  "PLAN_REVIEW", "CLARIFYING", "BUILDING", "HANDOFF", "SELECTING", "REVIEWING",
  "REVIEW_HANDOFF", "TRIAGING", "REPORTING", "APPROVED",
]);

async function parallel(items, action) {
  const result = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await action(items[index]);
    }
  }));
  return result;
}

export function recoveryAPI(api, directory) {
  return {
    control: input => rpc("control", input),
    finishStop: input => rpc("finishStop", input),
    confirm: input => rpc("confirm", input),
    beginStop: input => rpc("beginStop", input),
    listChildren: (parentID, cursor) => api("get", `/api/session?${new URLSearchParams({
      parentID, limit: "100", ...(cursor ? { cursor } : {}),
    })}`),
    getSession: async id => (await api("get", base(id))).data,
    listInbox: async id => (await api("get", `${base(id)}/inbox`)).data,
    cancelInbox: (id, item) => api("delete", `${base(id)}/inbox/${encodeURIComponent(item)}`),
    interruptSession: id => api("post", `${base(id)}/interrupt?resume=false`),
  };
  function base(id) { return `/api/session/${encodeURIComponent(id)}`; }
  async function rpc(method, input) {
    return (await api("post", `/api/rpc/swarm-operator/${method}`, {
      directory, data: { input },
    })).output;
  }
}

async function descendants(api, root) {
  const sessions = [root];
  const visited = new Set(sessions);
  for (let i = 0; i < sessions.length; i++) {
    let cursor;
    const cursors = new Set();
    do {
      const page = await api.listChildren(sessions[i], cursor);
      if (!Array.isArray(page.data)) throw new Error("Session discovery returned no session array.");
      for (const child of page.data) {
        if (child.parentID !== sessions[i])
          throw new Error("Session pagination returned an unrelated parent; refusing to stop any sessions.");
        if (!visited.has(child.id)) {
          visited.add(child.id);
          sessions.push(child.id);
        }
      }
      if (sessions.length > 1000) throw new Error("More than 1000 descendants; refusing an unbounded operation.");
      const next = page.cursor?.next;
      if (next && cursors.has(next)) throw new Error("Session pagination did not advance.");
      if (next) cursors.add(next);
      cursor = next;
    } while (cursor);
  }
  return sessions;
}

async function stopSessions(api, root, inspectInboxes, guardRoot) {
  const sessions = await descendants(api, root);
  const stopped = await parallel(sessions, async sessionID => {
    try { await api.getSession(sessionID); }
    catch (error) {
      // A discovery result is not proof that a missing/unreadable session was
      // stopped. In particular, never interpret a number in error prose as 404.
      return { sessionID, stopped: false, error: `Session lookup failed: ${error.message}` };
    }
    const errors = [];
    let cancelledInputs = 0;
    if (inspectInboxes) try {
      const inbox = await api.listInbox(sessionID);
      if (!Array.isArray(inbox)) throw new Error("Inbox inspection returned no inbox array.");
      for (const item of inbox) {
        await guardRoot();
        await api.cancelInbox(sessionID, item.id);
        cancelledInputs++;
      }
    } catch (error) { errors.push(`Inbox cancellation: ${error.message}`); }
    try { await guardRoot(); await api.interruptSession(sessionID); }
    catch (error) { errors.push(`Interruption: ${error.message}`); }
    return { sessionID, stopped: errors.length === 0, cancelledInputs,
      ...(errors.length ? { error: errors.join("; ") } : {}) };
  });
  // Parents could create descendants between discovery and interruption.
  // Do not certify inboxes for a tree that was never inspected. A retry will
  // discover and stop the new descendants under a fresh operation token.
  const after = await descendants(api, root);
  if (after.length !== sessions.length || after.some(session => !sessions.includes(session)))
    stopped.push({ sessionID: root, stopped: false, error: "Session tree changed while stopping; retry recovery." });
  // The barrier matters: a fast child's inbox can refill while a slower peer
  // is still being interrupted. Verify only after *all* stop requests settle.
  await parallel(stopped, async result => {
    try {
      await guardRoot();
      const session = await api.getSession(result.sessionID);
      const remaining = inspectInboxes ? await api.listInbox(result.sessionID) : null;
      if (inspectInboxes && !Array.isArray(remaining))
        throw new Error("Inbox verification returned no inbox array.");
      if (session.time.busy > (session.time.idle ?? 0) || remaining?.length)
        throw new Error("Execution or queued input is still present; retry interrupt.");
    } catch (error) {
      result.stopped = false;
      result.error = [result.error, `Stop verification: ${error.message}`].filter(Boolean).join("; ");
    }
  });
  return stopped;
}

export async function operatorControl(api, snapshot, action, extra = {}, continuation) {
  const expectedDirectory = snapshot.rootDirectory ?? snapshot.directory;
  if (snapshot.runID) {
    if (snapshot.protocolVersion !== operatorProtocolVersion)
      throw new Error("Unsupported recovery protocol; reload the swarm plugin and use the updated recovery client.");
    snapshot = await api.control({ runID: snapshot.runID, action, protocolVersion: operatorProtocolVersion, ...extra });
  }
  const pendingAtFence = snapshot.operatorStop?.inspectionReady === false ||
    snapshot.sessions?.some(session => session.pendingAdmissions?.length > 0);
  if (snapshot.runID && action !== "resume") snapshot = await api.beginStop({
    runID: snapshot.runID, operationID: snapshot.operatorStop.id,
  });
  const operationID = snapshot.operatorStop?.id;
  const pendingAdmissions = pendingAtFence || snapshot.operatorStop?.inspectionReady === false ||
    snapshot.sessions?.some(session => session.pendingAdmissions?.length > 0);
  let uncertainNativeRequest = false;
  const native = { ...api };
  for (const name of ["listChildren", "getSession", "listInbox", "cancelInbox", "interruptSession"]) {
    native[name] = async (...args) => {
      const mutation = ["cancelInbox", "interruptSession"].includes(name);
      try { return await api[name](...args); }
      catch (error) {
        if (mutation) uncertainNativeRequest = true;
        throw error;
      }
    };
  }
  const guardRoot = continuation ? async () => {
    const root = await api.getSession(snapshot.root);
    if (root.agent !== "orchestrator" || root.location?.directory !== expectedDirectory)
      throw new Error("The root is no longer this swarm's Orchestrator; no further native mutations are allowed.");
  } : async () => {};
  let stopped;
  try {
    stopped = action === "resume" ? []
      : await stopSessions(native, snapshot.root, !pendingAdmissions, guardRoot);
  }
  catch (error) {
    if (snapshot.runID && action !== "resume" && !uncertainNativeRequest)
      await api.finishStop({ runID: snapshot.runID, operationID, requestsSettled: true });
    throw error;
  }
  let confirmationError;
  let continuationAttempted = false;
  if (snapshot.runID && action !== "resume" && !uncertainNativeRequest) {
    try { snapshot = await api.finishStop({ runID: snapshot.runID, operationID, requestsSettled: true }); }
    catch (error) { confirmationError = error.message; }
  }
  if (snapshot.runID && action !== "resume" && !pendingAdmissions &&
    !uncertainNativeRequest && !confirmationError && !stopped.some(session => !session.stopped)) {
    try {
      continuationAttempted = Boolean(continuation);
      snapshot = await api.confirm({
        runID: snapshot.runID, operationID, rootInboxEmpty: true, participantInboxesEmpty: true,
        ...(continuation ? { continuation } : {}),
      });
    } catch (error) { confirmationError = error.message; }
  }
  const confirmed = ((action !== "resume" && !continuation) || resumedPhases.has(snapshot.phase)) &&
    Boolean(snapshot.runID) && !snapshot.operatorStop && !confirmationError &&
    !pendingAdmissions && !stopped.some(session => !session.stopped) && !(snapshot.stopFailures?.length);
  return {
    ...snapshot, stopped, ledgerConfirmed: confirmed,
    ...(continuation ? { continuationAttempted } : {}),
    ...(pendingAdmissions ? {
      confirmationError: "Admissions were pending at the operator fence; retry after they settle, before native inbox inspection.",
    } : {}),
    ...(uncertainNativeRequest ? {
      confirmationError: "A native request has uncertain completion; its stop attempt remains fenced until explicitly confirmed settled.",
    } : {}),
    ...(confirmationError ? { confirmationError } : {}),
  };
}
