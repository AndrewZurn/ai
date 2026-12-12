import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Opt-in. Uses only an installed binary, Python's standard-library PTY, an
// isolated HOME/database, and a loopback server. A synthetic context hook keeps
// the root busy without ever calling a model or starting a shell process.
// No providers, package installs, real credentials, or shared-service requests.
test("the real TUI renders swarm bar colors and handles recovery commands while the root is busy", {
  skip: process.env.SWARM_TUI_INTEGRATION !== "1", timeout: 90_000,
}, async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-tui-live-")));
  const home = path.join(directory, "home");
  const project = path.join(directory, "project");
  const plugin = path.join(project, "swarm");
  const monitor = path.join(project, "monitor");
  const config = path.join(home, ".config/opencode");
  await fs.mkdir(config, { recursive: true });
  await fs.mkdir(monitor, { recursive: true });
  await fs.cp(fileURLToPath(new URL("../", import.meta.url)), plugin, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  // Keep the production package export and TUI entrypoint byte-for-byte.
  // Replace only server behavior: declining a dialog must never call control.
  await fs.writeFile(path.join(plugin, "index.ts"), `
import { Model, Plugin, Provider } from "@opencode/plugin";
import { Rpc } from "@opencode/plugin/rpc";
import fs from "node:fs/promises";
import { operatorDefinition } from "./lib/operator-protocol.js";
import { registerOperator } from "./lib/operator.js";
import { registerDeck } from "./lib/deck.js";
import { deckDefinition } from "./lib/deck-rpc.js";
import { SwarmController } from "./lib/controller.js";
export default Plugin.define({
  id: "swarm-smoke",
  async setup(ctx) {
    const providerID = Provider.ID.make("swarm-smoke");
    const modelID = Model.ID.make("synthetic");
    await ctx.provider.transform(editor => {
      for (const entry of editor.list()) editor.remove(entry.provider.id);
      const model = Model.Info.default(providerID, modelID);
      model.limit.context = 128000;
      model.limit.output = 4096;
      editor.add({
        info: { ...Provider.Info.empty(providerID), activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:1/v1" } },
        models: [model],
      });
    });
    await ctx.model.transform(editor => editor.default.set(providerID, modelID));
    const gate = new SwarmController(ctx, ctx.location.directory);
    await ctx.command.transform(editor => editor.add({
      name: "smoke-approve", description: "Show the approved smoke candidate",
      execute: async ({ sessionID }) => {
        const run = await ctx.storage.get(gate.key);
        await ctx.storage.set(gate.key, { ...run, phase: "APPROVED", candidate: { id: "c1" },
          htmlReport: { candidate: "c1", path: "smoke.html" } });
        gate.notifyDeck(sessionID);
      },
    }));
    await ctx.session.hook("context", async ({ sessionID }) => {
      await ctx.storage.set(gate.key, { id: "working", root: sessionID, phase: "BUILDING", jobs: [], startedAt: 1,
        plan: { path: ${JSON.stringify(path.join(project, "plan.md"))}, content: "# Enrolled plan" },
        location: ctx.location.directory, directory: ctx.location.directory, round: 1, maxRounds: 5 });
      await fs.writeFile(${JSON.stringify(path.join(project, "context-entered"))}, "busy");
      await new Promise(() => {});
    });
    await ctx.session.hook("title", event => { event.result = { title: "Swarm smoke" }; });
    await registerDeck(ctx, gate, Rpc.define(deckDefinition));
    const resume = await registerOperator({ session: ctx.session, rpc: { register: (definition, methods) =>
      ctx.rpc.register(definition, Object.fromEntries(Object.entries(methods).map(([name, handle]) =>
        [name, async (...args) => {
          await fs.appendFile(${JSON.stringify(path.join(project, "calls.jsonl"))}, JSON.stringify({name}) + "\\n");
           if (!["inspect", "releaseResume", "prompt"].includes(name)) throw new Error("Declined recovery must never mutate the run");
          return handle(...args);
        }]))),
    } }, gate, Rpc.define(operatorDefinition));
    await ctx.command.transform(editor => editor.add({
      name: "swarm-resume", description: "Resume the smoke run",
      execute: async ({sessionID, prompt}) => {
        await fs.writeFile(${JSON.stringify(path.join(project, "clarification.txt"))}, prompt.text);
        await ctx.storage.set(gate.key, {id: "run_smoke", root: sessionID, phase: "BLOCKED",
          location: ctx.location.directory, directory: ctx.location.directory, round: 5, maxRounds: 5,
          plan: { content: "Smoke plan", sha256: "smoke" }, jobs: [], blockCause: { id: "block_smoke" },
          startedAt: 100, history: [...Array(9).fill("TRIAGED"), "PLAN_REVIEWED", "HANDOFF", "REVIEWERS_SELECTED", "BLOCKED"].map(
            (phase, i) => ({ at: 200 + i, phase })) });
        gate.notifyDeck(sessionID);
        await resume(sessionID, prompt);
      },
    }));
  }
});
`);
  await fs.writeFile(path.join(monitor, "package.json"), JSON.stringify({
    name: "swarm-tui-smoke-monitor", type: "module", exports: { "./tui": "./tui.ts" },
  }));
  await fs.writeFile(path.join(monitor, "tui.ts"), `
import { Plugin } from "@opencode/plugin/tui";
import { Rpc } from "@opencode/plugin/rpc";
import fs from "node:fs/promises";
import { operatorDefinition } from "../swarm/lib/operator-protocol.js";
import { clientRecoveryAPI } from "../swarm/lib/tui-controls.js";
export default Plugin.define({ id: "swarm-smoke.monitor", setup(ctx) {
  const timer = setInterval(async () => {
    const commands = ctx.keymap.commands().map(command => command.id);
    if (!commands.includes("swarm.deck") || !commands.includes("swarm.continue") || !commands.includes("swarm.interrupt") ||
        ctx.ui.router.current().type !== "session") return;
    clearInterval(timer);
    const sessionID = ctx.ui.router.current().sessionID;
    const shapes = {
      session: await ctx.client.session.get({ sessionID }),
      children: await ctx.client.session.list({ parentID: sessionID, limit: 100 }),
      inbox: await ctx.client.session.inbox.list({ sessionID }),
    };
    // Exercise native mutation argument encoding only on a separate idle test
    // session. The busy root and both declined command paths remain untouched.
    const probe = await ctx.client.session.create({ agent: "orchestrator" });
    await ctx.client.session.prompt({ sessionID: probe.id, text: "Queued adapter probe", resume: false });
    const adapter = clientRecoveryAPI(ctx.client, Rpc.define(operatorDefinition), shapes.session.location);
    const queued = await adapter.listInbox(probe.id);
    for (const item of queued) await adapter.cancelInbox(probe.id, item.id);
    await adapter.interruptSession(probe.id);
    shapes.adapter = { before: queued.length, after: await adapter.listInbox(probe.id),
      session: await adapter.getSession(probe.id), children: await adapter.listChildren(sessionID) };
    await fs.writeFile(${JSON.stringify(path.join(project, "native-shapes.json"))}, JSON.stringify(shapes));
    await fs.writeFile(${JSON.stringify(path.join(project, "ready.json"))}, JSON.stringify(commands));
  }, 50);
  return () => clearInterval(timer);
} });
`);
  await fs.writeFile(path.join(config, "opencode.json"), JSON.stringify({ update: "disable" }));
  await fs.writeFile(path.join(config, "cli.json"), JSON.stringify({ plugins: [monitor] }));
  await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({
    plugins: ["./swarm"], snapshots: false,
    agents: { orchestrator: { mode: "primary" } },
  }));
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: directory, TERM: "xterm-256color", COLORTERM: "truecolor",
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_CACHE_HOME: path.join(home, ".cache"), XDG_STATE_HOME: path.join(home, ".local/state"),
    OPENCODE_DB: path.join(directory, "opencode.db"),
  };
  const binary = process.env.SWARM_OPENCODE_BIN ?? "opencode2";
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let password;
  let root;
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => {
    output = (output + chunk).slice(-8000);
    password = output.match(/server password (\S+)/)?.[1] ?? password;
  });
  async function api(method, endpoint, data, timeout = 5000) {
    const args = ["api", method, endpoint, "--server", url];
    if (data !== undefined) args.push("--data", JSON.stringify(data));
    const { stdout } = await exec(binary, args, {
      cwd: project, env: { ...env, OPENCODE_PASSWORD: password }, timeout,
    });
    return stdout.trim() ? JSON.parse(stdout) : null;
  }
  t.after(async () => {
    if (root) await api("post", `/api/session/${root.id}/interrupt?resume=false`).catch(() => {});
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      const kill = setTimeout(() => server.kill("SIGKILL"), 5000);
      try { await exited; } finally { clearTimeout(kill); }
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (password) try { await api("get", "/api/info"); break; } catch {}
    assert.equal(server.exitCode, null, output.replace(/server password \S+/g, "server password [redacted]"));
    await delay(100);
  }
  assert(password, "isolated service must become ready");
  root = (await api("post", "/api/session", { agent: "orchestrator" })).data;
  // Seed a known public assistant message without invoking a model.
  root = (await api("post", "/api/experimental/session/import", { info: { ...root, id: "ses_importedSmoke",
    permissions: [{ action: "web-smoke", resource: "*", effect: "ask" }] }, location: root.location,
    messages: [{ id: "msg_smoke", type: "assistant", agent: "orchestrator",
      time: { created: 20, completed: 25 }, model: { providerID: "swarm-smoke", id: "synthetic" },
      content: [{ type: "text", text: "Prepared the web monitor fixture." }] }] })).data;
  await api("post", `/api/session/${root.id}/prompt`, { text: "Synthetic busy root: do not call a model." });
  let busy;
  for (let attempt = 0; attempt < 40; attempt++) {
    busy = (await api("get", `/api/session/${root.id}`)).data;
    const inContext = await fs.stat(path.join(project, "context-entered")).then(() => true, () => false);
    if (inContext && busy.time.busy > (busy.time.idle ?? 0)) break;
    await delay(50);
  }
  assert(busy.time.busy > (busy.time.idle ?? 0), "synthetic root must be busy before submitting slash commands");
  await fs.stat(path.join(project, "context-entered"));
  await t.test("web monitor streams native request creation and settlement from the isolated service", async () => {
    // Pin the production CLI transport to the private fixture rather than the user's daemon.
    const wrapper = path.join(directory, "isolated-opencode");
    await fs.writeFile(wrapper, `#!/bin/sh
if [ "$1" = service ] && [ "$2" = status ]; then
  printf '%s\\n' "$SWARM_TEST_ENDPOINT"
  exit 0
fi
exec "$SWARM_TEST_BINARY" "$@" --server "$SWARM_TEST_ENDPOINT"
`, { mode: 0o700 });
    const probe = fileURLToPath(new URL("../../../../../../scripts/opencode/test-support/live-monitor.mjs", import.meta.url));
    await exec(process.execPath, [probe, root.id, project], { cwd: project, timeout: 25000,
      env: { ...env, OPENCODE_SWARMS_BIN: wrapper, OPENCODE_PASSWORD: password,
        SWARM_TEST_BINARY: binary, SWARM_TEST_ENDPOINT: url } });
  });
  const driver = `
import errno, fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 140, 0, 0))
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
output = b""
stage = -2
sent = 0
deadline = time.monotonic() + 45
# Match a foreground escape followed by a bar glyph, not a similarly colored label.
def bar_ink(rgb, glyph):
  return re.search(rb"\\x1b\\[38;2;" + rgb + rb"m(?:\\x1b\\[48;[0-9;]+m)? *" + glyph.encode(), output)
def api(method, path, *args):
  return subprocess.check_output([sys.argv[1], "api", method, path, "--server", sys.argv[3], *args], timeout=5)
form_path = "/api/session/" + sys.argv[5] + "/form"
try:
  while time.monotonic() < deadline:
    readable, _, _ = select.select([master], [], [], 0.05)
    if readable:
      try:
        data = os.read(master, 65536)
        if not data: break
        output += data
      except OSError as error:
        if error.errno == errno.EIO: break
        raise
    text = re.sub(rb"\\x1b\\[[0-?]*[ -/]*[@-~]", b"", output)
    words = text.replace(b" ", b"")
    if stage == -2 and os.path.exists("ready.json") and all(bar_ink(rgb, "─") for rgb in
        (b"66;213;223", b"190;152;255", b"100;169;255")):
      form = json.loads(api("post", form_path, "--data", json.dumps({
        "title": "Color check", "fields": [{"type": "boolean", "key": "ok"}]})))["data"]["id"]
      stage = -1
    elif stage == -1 and bar_ink(b"172;137;47", "─"):
      api("delete", form_path + "/" + form)
      sent = time.monotonic()
      stage = 0
    elif stage == 0 and time.monotonic() - sent > 0.5:
      os.write(master, b"\\x15/swarm-resume preserve-smoke-contract.")
      sent = time.monotonic()
      stage = 0.5
    elif stage == 0.5 and time.monotonic() - sent > 0.3:
      os.write(master, b"\\r")
      stage = 1
    elif stage == 1 and b"Stop sessions and resume?" in text:
      os.write(master, b"\\x1b")
      sent = time.monotonic()
      stage = 2
    elif stage == 2 and time.monotonic() - sent > 0.5 and bar_ink(b"173;70;70", "─"):
      os.write(master, b"\\x15/swarm-interrupt")
      sent = time.monotonic()
      stage = 2.5
    elif stage == 2.5 and time.monotonic() - sent > 0.3:
      os.write(master, b"\\r")
      stage = 3
    elif stage == 3 and b"Interrupt swarm?" in text:
      os.write(master, b"\\x1b")
      sent = time.monotonic()
      stage = 4
    elif stage == 4 and time.monotonic() - sent > 0.5:
      os.write(master, b"\\x15/swarm-panel")
      sent = time.monotonic()
      stage = 4.5
    elif stage == 4.5 and time.monotonic() - sent > 0.3:
      output = b""
      os.write(master, b"\\r")
      stage = 5
    elif stage == 5 and b"SWARMGRAPH" in words and bar_ink(b"173;70;70", "─"):
      os.write(master, b"\\x1b[F")
      sent = time.monotonic()
      stage = 6
    elif stage == 6 and b"SIGNALLOG" in words and b"Runblocked" in words and time.monotonic() - sent > 0.2:
      output = b""
      os.write(master, b"\\x1b[H")
      stage = 7
    elif stage == 7 and b"Plan enrolled" in text:
      output = b""
      os.write(master, b"\\x1b[F")
      stage = 8
    # The renderer patches just the changed digits of "1–12" -> "3–14"
    # and can skip matching letters in the last row ("Run blocked").
    elif stage == 8 and re.search(rb"3(?:.{0,5})4", text) and b"Run b" in text:
      output = b""
      api("post", "/api/session/" + sys.argv[5] + "/command", "--data", '{"name":"smoke-approve","text":""}')
      stage = 9
    elif stage == 9 and bar_ink(b"172;242;200", "━") and bar_ink(b"172;242;200", "┃"):
      output = b""
      os.write(master, b"\\x1b")
      stage = 10
    elif stage == 10 and b"APPROVED" in text and bar_ink(b"172;242;200", "━"):
      stage = 11
      print(json.dumps({"stage": stage}))
      break
    if child.poll() is not None: break
  else: pass
  if stage != 11:
    print(json.dumps({"stage": stage, "deck": [s.decode() for s in re.findall(rb"[A-Za-z0-9][A-Za-z 0-9/]{1,}", text)[:150]],
      "calls": open("calls.jsonl").read() if os.path.exists("calls.jsonl") else "none"}))
    sys.exit(1)
finally:
  child.terminate()
  try: child.wait(timeout=5)
  except subprocess.TimeoutExpired:
    child.kill()
    child.wait()
  os.close(master)
`;
  const result = await exec("python3", ["-c", driver, binary, "--server", url, "--session", root.id, project], {
    cwd: project, env: { ...env, OPENCODE_PASSWORD: password }, timeout: 55_000, maxBuffer: 1024 * 1024,
  }).catch(error => assert.fail((error.stderr ?? "") + (error.stdout || error.message)));
  assert.equal(JSON.parse(result.stdout).stage, 11);
  assert.equal(await fs.readFile(path.join(project, "clarification.txt"), "utf8"), "preserve-smoke-contract.");
  const shapes = JSON.parse(await fs.readFile(path.join(project, "native-shapes.json"), "utf8"));
  assert.equal(shapes.session.agent, "orchestrator");
  assert(Array.isArray(shapes.children.data), "native session.list must return a page");
  assert(Array.isArray(shapes.inbox), "native inbox.list must return an array");
  assert.equal(shapes.adapter.before, 1);
  assert.deepEqual(shapes.adapter.after, []);
  assert.equal(shapes.adapter.session.agent, "orchestrator");
  assert(Array.isArray(shapes.adapter.children.data));
  const methods = (await fs.readFile(path.join(project, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert(methods.length >= 2);
  assert(methods.every(call => ["inspect", "releaseResume", "prompt"].includes(call.name)),
    "declining a dialog may release its request but must not mutate the run");
  const after = (await api("get", `/api/session/${root.id}`)).data;
  assert(after.time.busy > (after.time.idle ?? 0), "declined commands must not interrupt the busy root");
  assert.equal(after.time.busy, busy.time.busy);
  assert.deepEqual(after.time.idle, busy.time.idle);
});
