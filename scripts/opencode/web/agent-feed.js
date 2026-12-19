import { authFetch } from "/auth.js";
import { duration } from "/deck-display.js";

// Keep the selected session's feed independent of fleet refreshes and log navigation.
const panel = document.createElement("section");
panel.className = "agent-feed";
panel.innerHTML = `<div class="kicker">Runtime info</div><dl></dl><div class="kicker">Agent activity</div><p class="micro" role="status"></p><ol></ol>`;
const status = panel.querySelector('[role="status"]');
const metrics = panel.querySelector("dl");
const list = panel.querySelector("ol");
let current = null;

function showStats(feed) {
  const stats = feed.stats ?? {};
  const cells = Object.entries({
    "Session ID": feed.session,
    ...(feed.round && { "Review round": feed.round }),
    Elapsed: duration(stats.start, stats.end ?? (stats.ticking ? Date.now() : null)),
    Model: stats.model ?? "—",
    "Input / output tokens": [stats.input, stats.output].map(value => value?.toLocaleString() ?? "—").join(" / "),
    "Tool calls": stats.tools ?? "—",
  });
  metrics.replaceChildren(...cells.map(([name, value]) => {
    const group = document.createElement("div"), term = document.createElement("dt"), data = document.createElement("dd");
    term.textContent = name;
    data.textContent = value;
    group.append(term, data);
    return group;
  }));
}

function show(entries) {
  const nodes = entries.map(entry => {
    const item = document.createElement("li");
    item.className = entry.kind;
    const header = document.createElement("small");
    const time = new Date(entry.at).toLocaleTimeString([], { hour12: false });
    header.textContent = `${time} · ${entry.label}`;
    const body = document.createElement("p");
    body.textContent = entry.text;
    item.append(header, body);
    return item;
  });
  list.replaceChildren(...nodes);
}

async function refresh(feed) {
  try {
    const response = await authFetch(`/activity?${feed.key}`, { signal: feed.controller.signal });
    if (feed !== current) return;
    if (response.status === 404) {
      list.replaceChildren();
      feed.stats = null;
      showStats(feed);
      feed.content = null;
      status.textContent = "This session is no longer available for this agent.";
    } else {
      if (!response.ok) throw new Error("Activity unavailable");
      const { entries, stats, unknownWindow } = await response.json();
      if (feed !== current) return;
      const content = JSON.stringify(entries);
      if (content !== feed.content) show(entries);
      feed.content = content;
      feed.stats = stats;
      showStats(feed);
      status.textContent = unknownWindow ? "Run timestamps unavailable for this session." :
        `Recent ${stats.steps} assistant steps · newest first · updates every 3 seconds`;
      if (!entries.length && !unknownWindow) status.textContent += " · No public work yet";
    }
  } catch {
    if (feed === current) status.textContent = "Activity unavailable · retrying";
  } finally {
    if (feed === current) feed.timer = setTimeout(() => refresh(feed), 3000);
  }
}

export function mountAgentFeed(container, run, row) {
  const key = container && row?.sessionID ?
    new URLSearchParams({ root: run.root, id: run.id, role: row.role, session: row.sessionID }).toString() : null;
  if (current?.key !== key && current) {
    current.controller.abort();
    clearTimeout(current.timer);
    current = null;
    list.replaceChildren();
    metrics.replaceChildren();
    status.textContent = "";
  }
  if (!key) {
    list.replaceChildren();
    metrics.replaceChildren();
    status.textContent = "";
    panel.remove();
    return;
  }
  if (panel.parentNode !== container) container.append(panel);
  if (current) {
    if (current.round !== container.dataset.round) {
      current.round = container.dataset.round;
      showStats(current);
    }
    return;
  }
  status.textContent = "Loading recent work…";
  current = { key, session: row.sessionID, round: container.dataset.round, controller: new AbortController() };
  showStats(current);
  void refresh(current);
}
