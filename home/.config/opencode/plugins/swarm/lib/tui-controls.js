import { directResume, needsStop, operatorControl } from "./operator-client.js";

// Use the connected client's service/auth context, including remote services.
export function clientRecoveryAPI(client, definition, location, timeout = 15_000) {
  const rpc = client.rpc(definition);
  const options = () => ({ location, signal: AbortSignal.timeout(timeout) });
  const native = async (call, mutation = false) => {
    try { return await call(options()); }
    catch (error) {
      // A disconnected client cannot certify that an issued mutation finished.
      // Keep its durable native-stop lease; never acknowledge it as settled.
      // A status code can come from a gateway while the upstream mutation is
      // still running. Conservatively fence every failed native mutation.
      if (mutation)
        throw Object.assign(new Error(error.message), { uncertainNativeRequest: true });
      throw error;
    }
  };
  return {
    inspect: request => rpc.inspect(request ? { request } : {}, options()),
    releaseResume: input => rpc.releaseResume(input, options()),
    control: input => rpc.control(input, options()),
    finishStop: input => rpc.finishStop(input, options()),
    confirm: input => rpc.confirm(input, options()),
    beginStop: input => rpc.beginStop(input, options()),
    listChildren: (parentID, cursor) =>
      native(opts => client.session.list({ parentID, limit: 100, ...(cursor ? { cursor } : {}) }, opts)),
    getSession: sessionID => native(opts => client.session.get({ sessionID }, opts)),
    listInbox: sessionID => native(opts => client.session.inbox.list({ sessionID }, opts)),
    cancelInbox: (sessionID, inboxID) =>
      native(opts => client.session.inbox.cancel({ sessionID, inboxID }, opts), true),
    interruptSession: sessionID =>
      native(opts => client.session.interrupt({ sessionID, resume: false }, opts), true),
  };
}

export function setupControls(ctx, definition) {
  let running = false;
  const client = crypto.randomUUID();
  const toast = (message, variant = "info") => ctx.ui.toast.show({ title: "Swarm", message, variant });
  const execute = action => async request => {
    if (running) return toast("A swarm recovery command is already in progress.", "warning");
    running = true;
    let api;
    const resuming = action === "resume";
    let release = false;
    try {
      const route = ctx.ui.router.current();
      if (route.type !== "session") throw new Error("Open the swarm's root session first.");
      const session = await ctx.client.session.get({ sessionID: route.sessionID },
        { signal: AbortSignal.timeout(15_000) });
      api = clientRecoveryAPI(ctx.client, definition, session.location);
      const run = await api.inspect(resuming ? request.request : undefined);
      if (!run || run.root !== route.sessionID)
        throw new Error("This is not the current swarm's root session.");
      const stillHere = () => {
        const current = ctx.ui.router.current();
        return current.type === "session" && current.sessionID === run.root;
      };
      if (resuming ? run.phase !== "BLOCKED" : ["APPROVED", "CANCELLED"].includes(run.phase))
        throw new Error(resuming ? "Only a blocked run can resume." : "This run is already complete.");
      if (resuming && (request.runID !== run.runID || request.blockID !== run.blockID ||
          request.stopRevision !== run.stopRevision)) throw new Error("Resume request changed; retry /swarm-resume.");
      if (resuming && session.agent !== "orchestrator")
        throw new Error("Switch the root session back to Orchestrator before continuing.");
      if (!resuming && request?.trim()) throw new Error("Use /swarm-resume <clarification> to update requirements.");
      const resumedToast = result => {
        const added = result.maxRounds - run.maxRounds;
        const allowance = added > 0 ? ` Review rounds added: ${added}.` : "";
        const blocked = result.phase === "BLOCKED" || result.phase === "CANCELLED";
        return toast(`Swarm ${blocked ? "did not resume" : "resumed"}: ${result.phase}.${allowance}`,
          blocked ? "warning" : "success");
      };
      if (resuming && !(session.time.busy > (session.time.idle ?? 0)) && !(await needsStop(api, run))) {
        if (!stillHere()) return;
        const result = await directResume(api, run, { request: request.request, client });
        if (!result.needsStop) return resumedToast(result);
      }
      if (!stillHere()) return;
      const confirmed = await ctx.ui.dialog.confirm({
        title: resuming ? "Stop sessions and resume?" : "Interrupt swarm?",
        message: "This stops the orchestrator and its workers and discards undelivered messages. " +
          "Wait for pending sends to finish, then leave these sessions idle until recovery completes.",
        label: { confirm: resuming ? "Stop and resume" : "Interrupt", cancel: "Cancel" },
      });
      if (!stillHere()) return;
      release = resuming;
      if (!confirmed) return;
      const expectedBlockID = run.blockID;
      // Older plugins cannot provide a block-bound continuation. Fail closed.
      if (run.stopRevision === undefined || (run.phase === "BLOCKED" && expectedBlockID === undefined))
        throw new Error("Reload the updated swarm server plugin before continuing.");
      toast("Stopping swarm sessions and verifying queued input…");
      const stopped = await operatorControl(api, run, "interrupt",
        { ...(run.phase === "BLOCKED" ? { expectedBlockID } : {}),
          expectedStopRevision: run.stopRevision,
          ...(resuming ? { continueAfterStop: true, request: request.request, client } : {}) },
        resuming ? { request: request.request } : undefined);
      if (!stopped.ledgerConfirmed) {
        const failures = stopped.stopped.filter(session => !session.stopped).map(session => session.error);
        throw new Error(`Recovery is incomplete. ` +
          (stopped.continuationAttempted
            ? "Continuation was attempted; inspect /swarm-status before retrying. "
            : "The run remains blocked. No round or clarification was added. ") +
          `${stopped.confirmationError ?? failures.join("; ") ?? ""} Retry the command after resolving stop failures.`);
      }
      if (action === "interrupt") return toast("Swarm paused; all session stops are confirmed.", "success");
      resumedToast(stopped);
    } catch (error) {
      await ctx.ui.dialog.alert({
        title: "Swarm recovery", message: error.message,
      });
    } finally {
      try {
        if (release) await api.releaseResume({ request: request.request, client });
      } catch (error) {
        toast(`Could not close the resume request: ${error.message}. Check /swarm-status.`, "warning");
      } finally { running = false; }
    }
  };
  const unsubscribe = ctx.client.rpc(definition).events.on("resumeRequested", ({ data }) => {
    const route = ctx.ui.router.current();
    if (route.type === "session" && route.sessionID === data.root) return execute("resume")(data);
  });
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "swarm.continue", title: "Swarm continue (renamed)", group: "Swarm",
        slash: { name: "swarm-continue", arguments: true },
        enabled: () => ctx.ui.router.current().type === "session",
        run: () => toast("Use /swarm-resume [clarification] to resume this run."),
      },
      {
        id: "swarm.interrupt", title: "Interrupt swarm safely", group: "Swarm", palette: true,
        slash: { name: "swarm-interrupt" },
        enabled: () => ctx.ui.router.current().type === "session",
        run: execute("interrupt"),
      },
    ],
  }));
  return unsubscribe;
}
