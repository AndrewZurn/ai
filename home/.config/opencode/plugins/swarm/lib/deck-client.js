// All pages describe one committed ledger. Never combine revisions on a busy run.
export class GraphChanged extends Error {}

export async function readDeckPageSet(read, previous = null) {
  for (let attempt = 0; ; attempt++) {
    try { return await readPages(read, previous); }
    catch (error) { if (!(error instanceof GraphChanged) || attempt >= 2) throw error; }
  }
}

async function readPages(read, previous) {
  const cursor = previous?.signalDigest ? {
    signalCount: previous.signals.length, signalDigest: previous.signalDigest,
  } : {};
  const first = await read(0, undefined, cursor);
  if (!first) return null;
  const rows = new Map();
  const signals = new Map();
  let page = first;
  for (;;) {
    if (page?.id !== first.id || page.revision !== first.revision)
      throw new GraphChanged("Swarm changed during graph read.");
    for (const row of page.rows) {
      const previous = rows.get(row.role);
      if (previous) previous.waits.push(...row.waits);
      else rows.set(row.role, { ...row, waits: [...row.waits] });
    }
    for (const signal of page.signals ?? []) {
      const id = signal.id ?? `${signal.at}:${signal.sessionID}:${signal.label}`;
      signals.set(id, { ...signal, id });
    }
    if (page.next == null) {
      const suffix = [...signals.values()];
      const prefix = first.signalBase ? previous.signals : [];
      return { ...first, rows: [...rows.values()], signals: suffix.length ? prefix.concat(suffix) : prefix };
    }
    page = await read(page.next, first.revision);
  }
}

// Plan questions and form labels are user-visible. Match their text, not just
// their root session: side conversations may open a different form there.
export function isPlanForm(run, form) {
  if (!run?.planRequest || !run.planQuestions?.length || form.sessionID !== run.root) return false;
  const normalize = value => value?.trim().replace(/\s+/g, " ").toLowerCase();
  const labels = [form.title, ...(form.fields ?? []).flatMap(field => [field.title, field.description])].map(normalize);
  return run.planQuestions.every(question => labels.includes(normalize(question)));
}

export function pendingRequests(run, sessions, location, nativePlan) {
  const items = [];
  if (!run || run.report || run.phase === "CANCELLED") return items;
  for (const row of run.rows) {
    const session = row.sessionID;
    if (!session) continue;
    for (const p of sessions.permission.list(session) ?? [])
      items.push({ session, role: row.role, id: p.id, label: `Review permission: ${p.action}` });
    const forms = sessions.form.list(session, location);
    for (const q of forms ?? [])
      items.push({ session, role: row.role, id: q.id, label: `Answer question: ${q.title}` });
    if (row.role === "orchestrator" && run.questions && forms && !forms.some(form => isPlanForm(run, form)) &&
        sessions.status(session) === "idle" &&
        (!run.planRequest || nativePlan !== run.planRequest))
      items.push({ session, role: row.role, id: "plan", label: "Answer plan questions in chat" });
  }
  return items;
}

// Use the host's shared SSE transport; it replays server.connected on attachment
// and ends the iterator on transport failure. A new connection needs a baseline.
export function watchDeckStream(events, connected, disconnected, changed) {
  const controller = new AbortController();
  let retry;
  const listen = async () => {
    try {
      for await (const event of events.subscribe({ signal: controller.signal,
        types: ["rpc.swarm-deck.updated", "session.moved", "session.deleted", "session.archived"] })) {
        if (controller.signal.aborted) return;
        if (event.type === "server.connected") connected();
        else changed(event);
      }
    } catch { /* End of stream and transport failure both invalidate live data. */ }
    if (controller.signal.aborted) return;
    disconnected();
    retry = setTimeout(listen, 1000);
  };
  void listen();
  return () => { controller.abort(); clearTimeout(retry); };
}
