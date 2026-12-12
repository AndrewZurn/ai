// Run only from the isolated TUI integration fixture (temporary HOME, service and session).
import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { transport } from "../opencode-swarms.mjs";
import { monitorData, monitorServer } from "../swarm-web.mjs";

const [root, project] = process.argv.slice(2);
assert(root && project && process.env.OPENCODE_SWARMS_BIN && process.env.SWARM_TEST_ENDPOINT);
const api = transport(5000);
const server = monitorServer(monitorData(api, async dir => dir === project));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const controller = new AbortController();
try {
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
  const stream = await fetch(`${base}/events`, { signal });
  const lines = createInterface({ input: Readable.fromWeb(stream.body) })[Symbol.asyncIterator]();
  async function waitFor(type) {
    for (;;) {
      const { value, done } = await lines.next();
      assert(!done, `stream ended before ${type}`);
      if (!value.startsWith("data:")) continue;
      const event = JSON.parse(value.slice(5));
      if (event.type === type && (!event.directory || event.directory === project)) return;
    }
  }
  await waitFor("connected");
  const fleet = await (await fetch(`${base}/fleet`, { signal })).json();
  assert.equal(fleet.find(r => r.root === root)?.state, "BUILDING");
  const plan = await fetch(`${base}/plan?${new URLSearchParams({ root, id: "working" })}`, { signal });
  assert.equal(plan.status, 200);
  assert.deepEqual(await plan.json(), { content: "# Enrolled plan", source: "enrollment" });
  const activity = await fetch(`${base}/activity?${new URLSearchParams({
    root, id: "working", role: "orchestrator", session: root,
  })}`, { signal });
  assert.equal(activity.status, 200);
  assert((await activity.json()).entries.some(e => e.label === "Agent message" && e.text === "Prepared the web monitor fixture."));
  const detail = async () => (await fetch(`${base}/run?${new URLSearchParams({ root, id: "working" })}`, { signal })).json();
  const forms = `/api/session/${root}/form`;
  const { data: form } = await api("post", forms, { directory: project,
    data: { title: "Web monitor probe", fields: [{ type: "boolean", key: "ready" }] } });
  await waitFor("refresh");
  const pending = await detail();
  assert.equal(pending.state, "INPUT NEEDED");
  assert(pending.requests.some(r => r.id === form.id && r.session === root));
  const reply = await fetch(`${base}/action`, { method: "POST", signal,
    headers: { Origin: base, "X-Swarm-Action": "confirm", "Content-Type": "application/json" },
    body: JSON.stringify({ root, id: "working", session: root, action: "form", request: form.id, answer: { ready: true } }) });
  assert.equal(reply.status, 200, await reply.text());
  await waitFor("refresh");
  const cleared = await detail();
  assert.equal(cleared.state, "BUILDING");
  assert.deepEqual(cleared.requests, []);
  const permission = await api("post", `/api/session/${root}/permission`, { directory: project,
    data: { action: "web-smoke", resources: ["fixture"], save: ["fixture*"] } });
  assert.equal(permission.data.effect, "ask");
  await waitFor("refresh");
  const ask = (await detail()).requests.find(r => r.kind === "permission");
  assert(ask);
  assert.deepEqual(ask.save, ["fixture*"]);
  const allow = await fetch(`${base}/action`, { method: "POST", signal,
    headers: { Origin: base, "X-Swarm-Action": "confirm", "Content-Type": "application/json" },
    body: JSON.stringify({ root, id: "working", session: root, action: "permission", request: ask.id, decision: "always" }) });
  assert.equal(allow.status, 200, await allow.text());
  await waitFor("refresh");
  assert(!(await detail()).requests.some(r => r.id === ask.id));
  const nextPermission = await api("post", `/api/session/${root}/permission`, { directory: project,
    data: { action: "web-smoke", resources: ["fixture-again"] } });
  assert.equal(nextPermission.data.effect, "allow");
  const expected = (await detail()).controls;
  const send = submission => fetch(`${base}/action`, { method: "POST", signal,
    headers: { Origin: base, "X-Swarm-Action": "confirm", "Content-Type": "application/json" },
    body: JSON.stringify({ root, id: "working", action: "prompt", mode: "question", submission,
      expected, text: "How is the fixture progressing?" }) });
  const submission = crypto.randomUUID();
  for (const [token, count] of [[submission, 1], [submission, 1], [crypto.randomUUID(), 2]]) {
    const response = await send(token);
    assert.equal(response.status, 200, await response.text());
    const { data: inbox } = await api("get", `/api/session/${root}/inbox`, { directory: project });
    const queued = inbox.filter(item => item.delivery === "steer" && item.payload.text === "question: How is the fixture progressing?");
    assert.equal(queued.length, count);
    if (count === 2) for (const item of queued) await api("delete", `/api/session/${root}/inbox/${item.id}`, { directory: project });
  }
} finally {
  controller.abort();
  server.closeAllConnections();
  server.close();
}
