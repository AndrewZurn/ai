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
    recheck: input => rpc("recheck", input),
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

// Read native state before a direct resume. Manual queued messages need not
// have a corresponding controller job, even when the entire tree is idle.
export async function needsStop(api, snapshot) {
  if (snapshot.operatorStop || snapshot.rootStopRequired || snapshot.stopsPending ||
      snapshot.stopFailures?.length || snapshot.sessions?.some(s => s.pendingAdmissions?.length)) return true;
  return treeNeedsStop(api, snapshot.root);
}

async function treeNeedsStop(api, root, required = []) {
  const tree = await descendants(api, root);
  if (required.some(({ sessionID }) => !tree.includes(sessionID)))
    throw new Error("A saved participant is missing from the session tree. Inspect the run before retrying.");
  const busy = await parallel(tree, async sessionID => {
    const [session, inbox] = await Promise.all([api.getSession(sessionID), api.listInbox(sessionID)]);
    if (!Array.isArray(inbox)) throw new Error("Inbox inspection returned no inbox array.");
    return session.time.busy > (session.time.idle ?? 0) || inbox.length > 0;
  });
  if (busy.some(Boolean)) return true;
  const after = await descendants(api, root);
  return after.length !== tree.length || after.some(id => !tree.includes(id));
}

export async function recheckFinished(api, snapshot) {
  if (snapshot.protocolVersion !== operatorProtocolVersion || !Number.isSafeInteger(snapshot.stopRevision))
    throw new Error("Unsupported recovery protocol; reload the swarm plugin and use the updated recovery client.");
  if (!["APPROVED", "CANCELLED"].includes(snapshot.phase) || !snapshot.stopFailures?.length)
    throw new Error("Only an approved run or cancelled run with unconfirmed stops can be rechecked.");
  if (snapshot.operatorStop || snapshot.stopsPending || snapshot.sessions.some(s => s.pendingAdmissions?.length))
    throw new Error("A stop or admission is pending. Inspect the run before retrying.");
  if (await treeNeedsStop(api, snapshot.root, snapshot.sessions))
    throw new Error("The session tree changed, is busy or has queued input. Wait until it is idle and retry.");
  const receipt = await api.recheck({
    runID: snapshot.runID, expectedStopRevision: snapshot.stopRevision, inboxesChecked: true,
  });
  if (receipt?.runID !== snapshot.runID || receipt.root !== snapshot.root || receipt.phase !== snapshot.phase ||
      receipt.stopRevision !== snapshot.stopRevision + 1 || receipt.rootStopRequired ||
      receipt.operatorStop || receipt.stopsPending || receipt.stopFailures?.length !== 0)
    throw new Error("The run's inboxes could not be confirmed. Inspect the run before retrying.");
  return receipt;
}

export async function directResume(api, snapshot, extra = {}) {
  if (snapshot.protocolVersion !== operatorProtocolVersion)
    throw new Error("Unsupported recovery protocol; reload the swarm plugin and use the updated recovery client.");
  if (snapshot.phase !== "BLOCKED") throw new Error("Only a blocked run can resume.");
  if (snapshot.blockID === undefined || !Number.isSafeInteger(snapshot.stopRevision))
    throw new Error("Missing blocked episode or stop revision; inspect and retry.");
  return api.control({ runID: snapshot.runID, action: "resume", protocolVersion: operatorProtocolVersion,
    expectedBlockID: snapshot.blockID, expectedStopRevision: snapshot.stopRevision, inboxesChecked: true, ...extra });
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
    if (action === "resume") {
      if (snapshot.phase !== "BLOCKED") throw new Error("Only a blocked run can resume.");
      if (snapshot.operatorStop) throw new Error("Operator stop awaits confirmation. Run interrupt before resume.");
      if (await needsStop(api, snapshot)) throw new Error("Sessions or inboxes need a stop. Run interrupt before resume.");
      if (extra.request !== (snapshot.resumeRequest ?? undefined))
        throw new Error("Resume request changed or missing. Repeat the original /swarm-resume with its clarification and attachments.");
      snapshot = await directResume(api, snapshot, extra);
      if (snapshot.needsStop) throw new Error("Participant stops need confirmation. Run interrupt before resume.");
    } else snapshot = await api.control({ runID: snapshot.runID, action, protocolVersion: operatorProtocolVersion, ...extra });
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
