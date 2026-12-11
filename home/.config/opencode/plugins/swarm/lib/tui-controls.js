import { operatorControl } from "./operator-client.js";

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
    inspect: () => rpc.inspect({}, options()),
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
  const toast = (message, variant = "info") => ctx.ui.toast.show({ title: "Swarm", message, variant });
  const execute = action => async input => {
    if (running) return toast("A swarm recovery command is already in progress.", "warning");
    running = true;
    try {
      const route = ctx.ui.router.current();
      if (route.type !== "session") throw new Error("Open the swarm's root session first.");
      const session = await ctx.client.session.get({ sessionID: route.sessionID },
        { signal: AbortSignal.timeout(15_000) });
      const api = clientRecoveryAPI(ctx.client, definition, session.location);
      const run = await api.inspect();
      if (!run || run.root !== route.sessionID)
        throw new Error("This is not the current swarm's root session.");
      if (action === "continue" ? run.phase !== "BLOCKED" : ["APPROVED", "CANCELLED"].includes(run.phase))
        throw new Error(action === "continue" ? "Only a blocked run can continue." : "This run is already complete.");
      if (action === "continue" && session.agent !== "orchestrator")
        throw new Error("Switch the root session back to Orchestrator before continuing.");
      const clarification = input?.trim() ?? "";
      if (action === "interrupt" && clarification)
        throw new Error("Use /swarm-continue <clarification> to update requirements.");
      const confirmed = await ctx.ui.dialog.confirm({
        title: action === "continue" ? "Continue swarm?" : "Interrupt swarm?",
        message: "Stop the orchestrator and its descendants and cancel queued input (including undelivered user messages)." +
          " Wait for any existing manual prompt submission to finish before starting recovery." +
          " Cooperative recovery: do not submit input, cancel inbox items, switch agents, or start other work in these sessions until recovery finishes." +
          " The host cannot atomically fence external admissions or bind an in-flight interrupt to the selected agent; concurrent activity can invalidate these checks or stop newly selected work." +
          (action === "continue"
            ? ` Then continue the same run${run.round >= run.maxRounds ? " with one extra review round if another review round is needed" : ""}.` +
              (clarification ? ` Save this requirement clarification and return to plan review:\n\n${clarification}` : "")
            : " Code and history remain. The run stays paused."),
        label: { confirm: action === "continue" ? "Continue" : "Interrupt", cancel: "Cancel" },
      });
      if (!confirmed) return;
      const expectedBlockID = run.blockID;
      // Older plugins cannot provide a block-bound continuation. Fail closed.
      if (run.stopRevision === undefined || (run.phase === "BLOCKED" && expectedBlockID === undefined))
        throw new Error("Reload the updated swarm server plugin before continuing.");
      toast("Stopping swarm sessions and verifying queued input…");
      const stopped = await operatorControl(api, run, "interrupt",
        { ...(run.phase === "BLOCKED" ? { expectedBlockID } : {}),
          expectedStopRevision: run.stopRevision,
          ...(action === "continue" ? { continueAfterStop: true } : {}) },
        action === "continue" ? { ...(clarification ? { clarification } : {}) } : undefined);
      if (!stopped.ledgerConfirmed) {
        const failures = stopped.stopped.filter(session => !session.stopped).map(session => session.error);
        throw new Error(`Recovery is incomplete. ` +
          (stopped.continuationAttempted
            ? "Continuation was attempted; inspect /swarm-status before retrying. "
            : "The run remains blocked. No round or clarification was added. ") +
          `${stopped.confirmationError ?? failures.join("; ") ?? ""} Retry the command after resolving stop failures.`);
      }
      if (action === "interrupt") return toast("Swarm paused; all session stops are confirmed.", "success");
      toast(`Swarm continued: ${stopped.phase} (round ${stopped.round}/${stopped.maxRounds}).`, "success");
    } catch (error) {
      await ctx.ui.dialog.alert({
        title: "Swarm recovery", message: error.message +
          (action === "continue" && input?.trim() ? "\n\nKeep your clarification text for a retry; inspect /swarm-status before retrying." : ""),
      });
    } finally { running = false; }
  };
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "swarm.continue", title: "Continue blocked swarm", group: "Swarm", palette: true,
        slash: { name: "swarm-continue", arguments: true },
        enabled: () => ctx.ui.router.current().type === "session",
        run: execute("continue"),
      },
      {
        id: "swarm.interrupt", title: "Interrupt swarm safely", group: "Swarm", palette: true,
        slash: { name: "swarm-interrupt" },
        enabled: () => ctx.ui.router.current().type === "session",
        run: execute("interrupt"),
      },
    ],
  }));
}
