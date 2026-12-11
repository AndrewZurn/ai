import { usePlugin } from "@opencode/plugin/tui"
import { Rpc } from "@opencode/plugin/rpc"
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { deckDefinition } from "./lib/deck-rpc.js"
import { GraphChanged, isPlanForm, pendingRequests, readDeckPageSet, watchDeckStream } from "./lib/deck-client.js"
import { duration, progressBar, scanPosition, signalWindow, signature, stateLabel } from "./lib/deck-display.js"
import type { deckSnapshot } from "./lib/deck.js"

type Run = NonNullable<ReturnType<typeof deckSnapshot>>
const rpc = Rpc.define(deckDefinition)
const panelName = "swarm.command"
const pretty = (s: string) => s.replaceAll("-", " ").replace(/^./, c => c.toUpperCase())
const shortTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false })
const dateTime = (ms: number) => new Date(ms).toLocaleString([], {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  second: "2-digit", timeZoneName: "short",
})

function animations(options) {
  if (options.animations === false || process.env.TERM === "dumb") return false
  // The public TUI context does not expose the merged CLI preferences.
  const parse = text => (globalThis.Bun?.JSONC ?? JSON).parse(text)
  const dir = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config")
  let enabled = true
  try { enabled = parse(readFileSync(path.join(dir, "opencode", "cli.json"), "utf8")).animations !== false } catch {}
  try { enabled = parse(process.env.OPENCODE_CLI_CONFIG_CONTENT).animations ?? enabled } catch {}
  return enabled
}

function Deck(props: { sessionID: string; width: number; compact?: boolean; motion: boolean }) {
  const ctx = usePlugin()
  const [run, setRun] = createSignal<Run | null>()
  const [offline, setOffline] = createSignal(false)
  const [clock, setClock] = createSignal(Date.now())
  const [reportAt, setReportAt] = createSignal(0)
  const [logAnchor, anchorLog] = createSignal<string | null>(null)
  const [logSlot, setLogSlot] = createSignal(0)
  const [selection, select] = createSignal("")
  const [expanded, expand] = createSignal(false)
  const [connection, resetConnection] = createSignal(0)
  const [attention, updateAttention] = ctx.storage.memory("deck-attention", {
    initial: { nativePlans: [] as string[], events: [] as { id: string; runID: string; at: number; role: string; sessionID: string; label: string }[] },
  })
  const location = createMemo(() => ctx.data.session.get(props.sessionID)?.location ?? ctx.location ?? ctx.data.location.default(),
    undefined, { equals: (a, b) => a?.directory === b.directory && a?.workspaceID === b.workspaceID })
  const icon = role => signature(role, ctx.options.plainGlyphs === true || process.env.TERM === "dumb")
  const client = () => ctx.client.rpc(rpc)
  const panel = () => ctx.ui.panel.open(panelName)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())

  createEffect(() => {
    const sessionID = props.sessionID
    const loc = location()
    const controller = new AbortController()
    let busy = false, dirty = false
    let epoch = 0, live = false
    let previous: Run | null = null
    setRun(undefined)
    setReportAt(0)
    select("")
    expand(false)
    anchorLog(null)
    async function refresh() {
      dirty = true
      if (busy) return
      busy = true
      try {
        while (dirty && !controller.signal.aborted) {
          dirty = false
          const generation = epoch
          let next: Run | null
          try {
            next = await readDeckPageSet((offset, revision, cursor) => client().snapshot({
              sessionID, offset, compact: Boolean(props.compact), ...cursor, ...(revision ? { revision } : {}),
            }, { location: loc, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) }), previous) as Run | null
          } catch (error) {
            if (controller.signal.aborted) return
            if (generation === epoch && !(error instanceof GraphChanged)) {
              previous = null; setOffline(true)
            }
            continue
          }
          if (controller.signal.aborted) return
          if (epoch !== generation || !live) continue
          if (next?.id !== run()?.id) { select(""); expand(false); anchorLog(null) }
          if (props.motion && previous && next?.id === previous.id && next.candidate === previous.candidate &&
              next.submitted > previous.submitted) {
            const now = Date.now()
            setClock(now); setReportAt(now)
          } else if (!previous || previous.candidate !== next?.candidate) setReportAt(0)
          if (next?.report && !previous?.report && !logAnchor()) select(":report")
          previous = next
          setRun(next)
          setOffline(false)
        }
      } finally { busy = false }
    }
    const stopStream = watchDeckStream(ctx.client.event, () => {
      epoch++; live = true; previous = null
      resetConnection(n => n + 1); void refresh()
    }, () => {
      epoch++; live = false; previous = null; setOffline(true)
    }, event => {
      if (event.type === "rpc.swarm-deck.updated") {
        if (event.location?.directory === loc.directory) void refresh()
        return
      }
      const id = event.data.sessionID
      const affected = id === sessionID || id === previous?.root ||
        previous?.rows.some(row => row.sessionID === id) || previous?.signals.some(signal => signal.sessionID === id)
      const revalidateTargets = () => { epoch++; previous = null; void refresh() }
      if (affected) { revalidateTargets(); return }
      if (event.type !== "session.moved" || event.data.location.directory !== loc.directory || !previous) return
      // Hidden targets have null session IDs. Probe the returning session's
      // membership before invalidating an otherwise valid history cursor.
      const runID = previous.id
      void client().snapshot({ sessionID: id, compact: true }, {
        location: loc, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
      }).then(view => {
        if (!controller.signal.aborted && live && previous?.id === runID && view?.id === runID) revalidateTargets()
      }).catch(() => {})
    })
    const retry = setInterval(() => { if (live) void refresh() }, 15000)
    onCleanup(() => { stopStream(); clearInterval(retry); controller.abort() })
  })

  const sessionKeys = createMemo(() => (run()?.rows ?? []).map(row => row.sessionID).filter(Boolean).join("|"))
  createEffect(() => {
    connection()
    const ids = sessionKeys().split("|").filter(Boolean)
    const loc = location()
    const sync = () => {
      for (const id of ids) {
        void ctx.data.session.permission.sync(id).catch(() => {})
        void ctx.data.session.form.sync(id, loc).catch(() => {})
      }
    }
    sync()
    if (!ids.length) return
    const timer = setInterval(sync, 30000)
    onCleanup(() => clearInterval(timer))
  })
  createEffect(() => {
    const current = run()
    if (current?.planRequest && ctx.data.session.form.list(current.root, location())?.some(form => isPlanForm(current, form)) &&
        !attention.nativePlans?.includes(current.planRequest)) {
      updateAttention(draft => { draft.nativePlans = [...(draft.nativePlans ?? []).slice(-31), current.planRequest!] })
    }
  })
  const requests = createMemo(() => pendingRequests(run(), ctx.data.session, location(),
    attention.nativePlans?.find(id => id === run()?.planRequest)))
  const state = () => run() ? stateLabel(run(), requests()) : ""
  const isReview = () => ["REVIEWING", "REVIEW_HANDOFF"].includes(run()?.phase) ||
    (state() === "BLOCKED" && !!run()?.candidate)
  const hasAlert = () => ["BLOCKED", "INPUT NEEDED"].includes(state())
  const color = () => state() === "BLOCKED" ? "#ef5757" : state() === "INPUT NEEDED" ? "#e8b640" :
    state() === "APPROVED" ? "#49bd87" : ctx.theme.text.base
  const waveColor = () => (ctx.themeMode === "light" ? ["#087c89", "#7a46ae", "#265fbe"] :
    ["#42d5df", "#be98ff", "#64a9ff"])[Math.max(0, (run()?.submitted ?? 0) - 1) % 3]
  const moving = createMemo(() => !!run() && props.motion && !offline() &&
    state() !== "CANCELLED" && (hasAlert() || !isReview() || reportAt() > 0))
  createEffect(() => {
    const ticking = !props.compact && run()?.rows.some(row => row.active && row.startedAt && !row.endedAt)
    if (offline() || (!moving() && !ticking)) return
    const timer = setInterval(() => {
      const now = Date.now()
      setClock(now)
      if (reportAt() && now - reportAt() >= 900) setReportAt(0)
    }, moving() ? 80 : 1000)
    onCleanup(() => clearInterval(timer))
  })
  const meter = createMemo(() => {
    const current = run()
    return current && progressBar(current, state(), props.compact ? 10 : Math.max(4, Math.min(64, props.width - 6)),
      clock(), moving(), ctx.themeMode === "light", reportAt() ? (clock() - reportAt()) / 900 : null)
  })
  const bar = () => <text><Index each={meter()?.cells}>{cell =>
    <span style={{ fg: cell() === "fill" ? meter()!.accent : meter()![cell()] }}>
      {state() === "APPROVED" ? "━" : cell() === "track" ? "─" : cell() === "peak" ? "█" : cell() === "tail" ? "▓" : "━"}
    </span>
  }</Index></text>
  async function openSession(id?: string | null) {
    const current = run()
    if (!id || !current || offline()) return
    const owner = props.sessionID
    try {
      const target = await ctx.client.session.get({ sessionID: id }, { signal: lifetime.signal })
      const route = ctx.ui.router.current()
      if (lifetime.signal.aborted || route.type !== "session" || route.sessionID !== owner) return
      if (props.sessionID !== owner || current.id !== run()?.id || offline() ||
          target.location.directory !== location().directory || target.time.archived ||
          (id !== current.root && target.parentID !== current.root)) throw new Error()
    } catch {
      if (!lifetime.signal.aborted) ctx.ui.toast.show({ variant: "warning", message: "This session is no longer available in this swarm." })
      return
    }
    ctx.ui.panel.close()
    if (ctx.ui.tabs.enabled()) ctx.ui.tabs.focus(id)
    ctx.ui.router.navigate({ type: "session", sessionID: id })
  }
  async function showRequests() {
    let item = requests()[0]
    if (requests().length > 1) {
      const id = await ctx.ui.dialog.select({ title: "Input needed", options: requests().map(r => ({
        title: `${pretty(r.role)} · ${r.label}`, value: r.id,
      })) })
      item = requests().find(r => r.id === id)
    }
    if (item) await openSession(item.session)
  }
  async function report() {
    const current = run()
    if (!current?.report || offline()) return
    try {
      await client().openReport({ sessionID: props.sessionID, runID: current.id, candidate: current.candidate },
        { location: location() })
    } catch { ctx.ui.toast.show({ variant: "error", message: `Could not open report on server: ${current.report}` }) }
  }
  const foldable = createMemo(() => new Set(run()?.rows.filter(r => r.verdict && r.endedAt && !r.active &&
    r.role !== selection() && !requests().some(request => request.role === r.role)).map(row => row.role)))
  const folded = () => !expanded() && foldable().size > 5
  const rows = () => run()?.rows.filter(row => !folded() || !foldable().has(row.role)) ?? []
  const signals = createMemo(() => {
    // Keep any attention signals observed by the old TUI before a hot reload.
    const events = new Map((attention.events ?? []).filter(e => e.runID === run()?.id).map(e => [e.id, e]))
    if (!events.size) return run()?.signals ?? []
    for (const signal of run()?.signals ?? []) events.set(signal.id, signal)
    return [...events.values()].sort((a, b) => a.at - b.at)
  })
  const log = createMemo(() => signalWindow(signals(), logAnchor(), logSlot()))
  const selectSignal = (index, slot) => {
    select(":log")
    setLogSlot(slot)
    const last = signals().length - 1
    anchorLog(index >= last || last < 0 ? null : signals()[index].id)
  }
  const moveLog = (delta, wheel = false) => {
    const last = signals().length - 1
    const index = Math.max(0, Math.min(last, log().cursor + delta))
    const slot = wheel ? log().cursor - log().start : index - log().start
    selectSignal(index, Math.max(0, Math.min(log().visible.length - 1, slot)))
  }
  const actions = createMemo(() => [
    ...(requests().length ? [":requests"] : []), ...(run()?.report ? [":report"] : []),
    ...rows().map(row => row.role), ...(folded() || expanded() ? [":fold"] : []),
    ...(signals().length ? [":log"] : []),
  ])
  const active = () => actions().includes(selection()) ? selection() : actions()[0]
  const focusedSignal = () => active() === ":log" ? signals()[log().cursor] : null
  const waiting = () => rows().find(r => r.role === active())?.waits ?? []
  const activate = async (key = active()) => {
    select(key)
    if (offline()) return
    if (key === ":requests") return showRequests()
    if (key === ":report") return report()
    if (key === ":fold") { expand(!expanded()); return }
    const row = rows().find(r => r.role === key)
    await openSession(row?.sessionID ?? focusedSignal()?.sessionID)
  }
  if (!props.compact) {
    const step = delta => {
      if (active() === ":log" && (delta > 0 || log().cursor > 0)) { moveLog(delta); return }
      const ids = actions()
      select(ids[Math.max(0, Math.min(ids.length - 1, ids.indexOf(active()) + delta))])
    }
    ctx.keymap.layer(() => ({ commands: [
      { bind: "up", run: () => step(-1) }, { bind: "down", run: () => step(1) },
      { bind: "end", enabled: () => signals().length > 0, run: () => { select(":log"); anchorLog(null) } },
      { bind: "home", enabled: () => active() === ":log", run: () => moveLog(-signals().length) },
      { bind: "tab", enabled: () => signals().length > 0,
        run: () => select(active() === ":log" ? "orchestrator" : ":log") },
      { bind: "return", run: () => activate() }, { bind: "escape", run: () => ctx.ui.panel.close() },
    ] }))
  }
  const coloredRails = () => hasAlert() || state() === "APPROVED"
  const scanning = () => coloredRails() && moving()
  const railBorder = () => coloredRails() && !scanning() ? meter()!.accent : ctx.theme.text.weak
  const rail = () => <box width={1} flexShrink={0} flexDirection="column">
    <box flexGrow={scanning() ? scanPosition(clock()) : 1} border={["left"]} borderColor={railBorder()} />
    <Show when={scanning()}><text fg={state() === "APPROVED" ? meter()!.peak : meter()!.accent}>
      <span style={{ fg: meter()!.track }}>{"│\n"}</span>
      {"┃\n┃\n"}<span style={{ fg: meter()!.track }}>│</span>
    </text></Show>
    <box flexGrow={scanning() ? 1 - scanPosition(clock()) : 1} border={["left"]} borderColor={railBorder()} />
  </box>
  const timeFor = row => duration(row.startedAt, row.endedAt ?? (row.active && !offline() ? clock() : null))
  const pad = n => String(n).padStart(2, "0")
  const mark = key => active() === key ? "› " : "  "
  const frame = (left: string, right: string) =>
    `${left}${"─".repeat(Math.max(1, props.width - [...left, ...right].length))}${right}`
  const compactDetail = () => {
    if (offline()) return "Deck offline"
    if (state() === "BLOCKED") return run()?.reason
    if (requests().length) return `${requests().length} pending · ${pretty(requests()[0].role)}`
    if (run()?.report) return `${duration(run()?.startedAt, run()?.endedAt)} · Open report ↗`
    return ""
  }
  return <Show when={run()} fallback={props.compact ? null : <text>{offline() ? "Deck unavailable" :
    run() === undefined ? "Loading swarm…" : "No swarm in this session"}</text>}>
    {props.compact ? <box flexDirection="row" gap={1} onMouseDown={() => panel()}>
      <text fg={color()}>{`◈ SWARM  R${pad(run()!.round)}  ${state()}`}</text>
      {bar()}
      <Show when={isReview()}><text>{`${run()!.submitted}/${run()!.total}`}</text></Show>
      <text onMouseDown={event => {
        if (run()?.report) { event.stopPropagation(); void report() }
        else if (requests().length && state() !== "BLOCKED") { event.stopPropagation(); void showRequests() }
      }}>{compactDetail()}</text>
    </box> : <box flexDirection="column" flexGrow={1}>
      <text fg={color()}>{frame("╭─ ◈ SWARM COMMAND ", ` ${offline() ? "OFFLINE" : run()!.report ? "⟦ ✓ APPROVED ⟧" : hasAlert() ? state() : "LIVE"} ─╮`)}</text>
      <box flexDirection="row" flexGrow={1} minHeight={0}>
        {rail()}
        <scrollbox flexGrow={1} paddingX={1} ref={box => {
          // Keep keyboard-selected rows visible in a large graph.
          createEffect(() => {
            const target = box.getChildren().find(child => child.id === `deck-${active()}`)
            if (target) box.scrollChildIntoView(target.id)
          })
        }}>
          <text>{`${run()!.title}   ·   ROUND ${pad(run()!.round)}/${pad(run()!.maxRounds)}`}</text>
          <text>{`STARTED  ${run()!.startedAt ? dateTime(run()!.startedAt) : "—"}`}</text>
          <text>{`PLAN     ${run()!.plan ?? "—"}`}</text>
          <text marginTop={1}>{run()!.report ? `RUN DEBRIEF   ${duration(run()!.startedAt, run()!.endedAt)} elapsed` :
            isReview() ? `${state() === "BLOCKED" ? "LAST REVIEW" : "REVIEWING"} CANDIDATE ${pad(run()!.round)}   ${run()!.submitted}/${run()!.total} reports in` : run()!.phase.replaceAll("_", " ")}</text>
          {bar()}
          <Show when={run()!.report}><box>
            <text>{`Candidate ${run()!.round} · ${run()!.submitted}/${run()!.total} reports · ${run()!.resolved} findings resolved`}</text>
            <text id="deck-:report" fg={color()} onMouseDown={() => activate(":report")}>{`${mark(":report")}Open report ↗`}</text>
            <text>{run()!.report}</text>
          </box></Show>
          <Show when={run()!.phase === "BLOCKED"}><text fg={color()}>{`! BLOCKED   ${run()!.reason}\n${run()!.recovery}`}</text></Show>
          <Show when={requests().length}><text id="deck-:requests" fg="#daa520" onMouseDown={() => activate(":requests")}>
            {`${mark(":requests")}⚠ INPUT NEEDED · ${requests().length} pending\n${pretty(requests()[0].role)} · ${requests()[0].label} ↗`}</text></Show>
          <text marginTop={1}>{props.width < 68 ? "SWARM GRAPH · STATUS · RUNTIME" : "SWARM GRAPH                    STATUS                  RUNTIME"}</text>
          <For each={rows()}>{(row, index) => {
            const branch = () => index() === 0 ? "" : (index() === rows().length - 1 ? "└" : "├") + (row.sessionID ? "── " : "┄┄ ")
            const label = () => `${mark(row.role)}${branch()}${active() === row.role ? `[${icon(row.role)}]` : icon(row.role)} ${pretty(row.role)}`
            const status = () => requests().find(r => r.role === row.role)?.label ??
              (row.waits.length ? `Waiting on ${row.waits.map(pretty).join(", ")}` : row.status)
            const ink = () => {
              if (waiting().includes(row.role) || focusedSignal()?.role === row.role || row.role === active()) return waveColor()
              if (row.verdict === "approve") return ctx.themeMode === "light" ? "#28774d" : "#68c696"
              if (row.verdict === "changes_requested" || row.verdict === "blocked") return color()
              return row.active ? waveColor() : ctx.theme.text.base
            }
            return <text id={`deck-${row.role}`} fg={waiting().includes(row.role) || focusedSignal()?.role === row.role || row.role === active() ? waveColor() : ctx.theme.text.base}
              onMouseDown={() => activate(row.role)}>{props.width < 68 ? `${label()}\n    ` : label().padEnd(31)}
              <span style={{ fg: ink() }}>{props.width < 68 ? `${status()} · ` : status().padEnd(23)}</span>
              {props.width < 68 ? timeFor(row) : timeFor(row).padStart(7)}</text>
          }}</For>
          <Show when={waiting().length}><text fg={waveColor()}>{`WAITING ON  ${waiting().map(pretty).join(", ")}`}</text></Show>
          <Show when={folded() || expanded()}><text id="deck-:fold" onMouseDown={() => activate(":fold")}>
            {`${mark(":fold")}${expanded() ? "▾ Collapse" : "▸ Show"} ${foldable().size} finished · ${run()!.rows.filter(r => foldable().has(r.role) && r.verdict === "approve").length} approved`}</text></Show>
          <box id="deck-:log" marginTop={1} onMouseScroll={event => {
            if (event.scroll?.direction !== "up" && event.scroll?.direction !== "down") return
            event.stopPropagation()
            moveLog(event.scroll.direction === "up" ? -1 : 1, true)
          }}>
            <box flexDirection="row" gap={1}>
              <text>{`SIGNAL LOG   ${signals().length ? `${log().start + 1}–${log().start + log().visible.length} of ` : ""}${signals().length}`}</text>
              <text onMouseDown={() => { select(":log"); anchorLog(null) }}>Latest ↓</text>
            </box>
            <For each={log().visible}>{(signal, slot) =>
              <text onMouseDown={() => selectSignal(log().start + slot(), slot())}>
                {`${focusedSignal()?.id === signal.id ? "› " : "  "}${shortTime(signal.at)}  ${icon(signal.role)} ${pretty(signal.role)} · ${signal.label}`}
              </text>
            }</For>
          </box>
        </scrollbox>
        {rail()}
      </box>
      <text>{frame(`╰─ ${run()!.open} open findings `, ` ${run()!.retries}/${run()!.maxRetries} retries ─╯`)}</text>
      <text>{`↑↓ Select   Tab Graph/log   Enter ${active() === ":report" ? "Open report" : active() === ":requests" ? "Review request" : "Inspect"}   Esc Close`}</text>
    </box>}
  </Show>
}

export function setupDeck(ctx) {
  const motion = animations(ctx.options)
  ctx.keymap.layer(() => ({ mode: "global", commands: [{
    id: "swarm.deck", group: "Swarm", title: "Open Swarm Command", slash: { name: "swarm-panel" },
    palette: true, run: () => { ctx.ui.panel.open(panelName) },
  }] }))
  ctx.ui.slot({ append: "session.composer.top", render: slot =>
    <Show when={ctx.ui.panel.current()?.name !== panelName}>
      <Deck compact motion={motion} sessionID={slot.sessionID} width={32} />
    </Show> })
  ctx.ui.slot({ append: "session.panel", render: slot => <Show when={slot.name === panelName}>
    <Deck sessionID={slot.sessionID} width={slot.width} motion={motion} />
  </Show> })
}
