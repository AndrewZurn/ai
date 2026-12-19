import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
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

// Opt-in: this starts only test-owned servers, never the managed/shared service.
// The executable must already be installed. No providers or packages are used.
test("a real host pins the plan across restart and resume while enforcing initial read permissions", {
  skip: process.env.SWARM_PERMISSION_INTEGRATION !== "1", timeout: 90_000,
}, async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-permission-live-")));
  const home = path.join(directory, "home");
  const project = path.join(directory, "project");
  const plugin = path.join(project, "probe");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(plugin, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  await fs.cp(fileURLToPath(new URL("../lib/", import.meta.url)), path.join(plugin, "lib"), { recursive: true });
  await fs.copyFile(new URL("../workflow.json", import.meta.url), path.join(plugin, "workflow.json"));
  await fs.writeFile(path.join(project, "PLAN.md"), "# Synthetic plan\nRead only; never dispatch a provider.\n");
  await fs.writeFile(path.join(plugin, "package.json"), JSON.stringify({
    name: "swarm-permission-probe", type: "module", exports: { ".": "./index.ts" },
  }));
  await fs.writeFile(path.join(plugin, "index.ts"), `
import { Plugin } from "@opencode/plugin";
import fs from "node:fs/promises";
import path from "node:path";
import { SwarmController } from "./lib/controller.js";
export default Plugin.define({
  id: "swarm-permission-probe",
  async setup(ctx) {
    // Simulate prompt delivery without invoking a model. Sessions, storage,
    // authorization and the enrollment/recovery/resume paths remain real.
    const deliveries = [];
    const gate = new SwarmController({
      ...ctx, session: { ...ctx.session, prompt: async input => {
        deliveries.push({ sessionID: input.sessionID, inboxID: input.id });
        return input;
      } },
    }, ctx.location.directory, {
      operationTimeout: 3000,
      workflow: { version: 1, reviewers: { reviewer: { required: true, description: "Synthetic reviewer." } } },
    });
    let reads = 0;
    const readPlan = gate.readPlan;
    gate.readPlan = (...args) => { reads++; return readPlan(...args); };
    await ctx.permission.hook("evaluate", event => {
      gate.observePlanPermission(event);
      if (event.action === "read" && mode === "hook") {
        event.effect = "deny";
        event.message = "Synthetic hook denial";
      }
    });
    let mode = "allow";
    await ctx.command.transform(editor => editor.add({
      name: "swarm-permission-probe",
      async execute({ sessionID, prompt }) {
        mode = prompt.text;
        let result;
        try {
          let run;
          if (mode === "recover") {
            await gate.reconcile();
            run = await gate.tool("status", {}, sessionID);
          } else if (mode === "resume") {
            await gate.control(sessionID, "interrupt");
            run = await gate.control(sessionID, "resume");
          } else if (mode === "cancel") {
            run = await gate.control(sessionID, "cancel");
          } else {
            run = await gate.start(sessionID, "Synthetic pinned-plan test", {}, "PLAN.md");
          }
          // Delivery is observed after prompt admission releases the workflow lock.
          for (const delivery of deliveries.splice(0)) await gate.observeDelivery(delivery);
          result = { allowed: true, plan: run.plan, phase: run.phase, reads };
        } catch (error) {
          result = { allowed: false, diagnostic: gate.lastPlanFailure, reads, error: error.message };
        }
        await fs.writeFile(path.join(ctx.location.directory, "result.json"), JSON.stringify(result));
      },
    }));
    return () => gate.close();
  },
});
`);
  const config = path.join(home, ".config", "opencode");
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(path.join(config, "opencode.json"), JSON.stringify({ update: "disable" }));
  await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({
    plugins: ["./probe"], snapshots: false,
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
    agents: {
      orchestrator: { mode: "primary", permissions: [{ action: "read", resource: "*", effect: "allow" }] },
      builder: { mode: "subagent" }, reviewer: { mode: "subagent" },
    },
  }));
  // Do not inherit API keys, auth state, service registration, or user config.
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: directory,
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"), XDG_STATE_HOME: path.join(home, ".local", "state"),
    OPENCODE_DB: path.join(directory, "opencode.db"),
  };
  let child;
  let url;
  let output = "";
  let password;
  const logs = () => output.replace(/server password \S+/g, "server password [redacted]");
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await stopped; } finally { clearTimeout(timer); }
  };
  t.after(async () => {
    await stop();
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function start() {
    output = "";
    password = undefined;
    const reservation = net.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    url = `http://127.0.0.1:${port}`;
    child = spawn(process.env.SWARM_OPENCODE_BIN ?? "opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: project, env, stdio: ["ignore", "pipe", "pipe"],
    });
    child.on("error", error => { output += error.message; });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
      output = (output + chunk).slice(-8000);
      password = output.match(/server password (\S+)/)?.[1] ?? password;
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        if (password) {
          await exec(process.env.SWARM_OPENCODE_BIN ?? "opencode", ["api", "get", "/api/info", "--server", url], {
            env: { ...env, OPENCODE_PASSWORD: password }, cwd: project, timeout: 2000,
          });
          return;
        }
      } catch { /* Wait for this test-owned service to bind. */ }
      assert.equal(child.exitCode, null, logs());
      await delay(100);
    }
    assert.fail(`Isolated service did not become ready: ${logs()}`);
  }
  async function api(method, resource, body) {
    const args = ["api", method.toLowerCase(), resource, "--server", url];
    if (body !== undefined) args.push("--data", JSON.stringify(body));
    const { stdout } = await exec(process.env.SWARM_OPENCODE_BIN ?? "opencode", args, {
      env: { ...env, OPENCODE_PASSWORD: password }, cwd: project, timeout: 15_000,
    });
    const text = stdout.trim();
    return text ? JSON.parse(text) : null;
  }
  async function probe(sessionID, mode) {
    await api("POST", `/api/session/${sessionID}/command`, { name: "swarm-permission-probe", text: mode });
    return JSON.parse(await fs.readFile(path.join(project, "result.json"), "utf8"));
  }
  await start();
  const session = (await api("POST", "/api/session", { agent: "orchestrator" })).data;
  const initial = await probe(session.id, "allow");
  assert.equal(initial.allowed, true);
  assert.equal(initial.reads, 1);
  assert.equal(initial.phase, "PLAN_REVIEW");
  await api("PATCH", `/api/session/${session.id}`, {
    permissions: [{ action: "read", resource: "*", effect: "deny" }],
  });
  await fs.unlink(path.join(project, "PLAN.md"));
  await stop();
  await start();
  const recovered = await probe(session.id, "recover");
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.reads, 0);
  assert.deepEqual(recovered.plan, initial.plan);
  const resumed = await probe(session.id, "resume");
  assert.equal(resumed.allowed, true, resumed.error);
  assert.equal(resumed.reads, 0);
  assert.deepEqual(resumed.plan, initial.plan);
  assert.equal((await probe(session.id, "cancel")).phase, "CANCELLED");
  await fs.writeFile(path.join(project, "PLAN.md"), "# New plan requires fresh authorization");
  await api("PATCH", `/api/session/${session.id}`, { permissions: [] });
  const hooked = await probe(session.id, "hook");
  assert.equal(hooked.allowed, false);
  assert.equal(hooked.diagnostic.kind, "authorization");
  assert.equal(hooked.diagnostic.hook.observed, true);
  assert.equal(hooked.diagnostic.attribution, "unknown");
  await api("PATCH", `/api/session/${session.id}`, {
    permissions: [{ action: "read", resource: "*", effect: "ask" }],
  });
  const rejecting = probe(session.id, "ask");
  // Attach a handler immediately so a setup failure cannot create an unhandled
  // rejection while waiting for the host's permission request.
  rejecting.catch(() => {});
  let request;
  for (let attempt = 0; attempt < 30 && !request; attempt++) {
    request = (await api("GET", `/api/session/${session.id}/permission`)).data[0];
    if (!request) await delay(100);
  }
  assert(request, "the real evaluator must publish an ask request");
  assert.equal(request.metadata.operation, "enrollment");
  await api("POST", `/api/session/${session.id}/permission/${request.id}/reply`, {
    decision: "reject", message: "Synthetic user rejection",
  });
  const rejected = await rejecting;
  assert.equal(rejected.allowed, false);
  assert.equal(rejected.diagnostic.kind, "authorization");
  assert.equal(rejected.diagnostic.hook.effect, "ask");
  await api("PATCH", `/api/session/${session.id}`, {
    permissions: [{ action: "read", resource: "*", effect: "deny" }],
  });
  await stop();
  await start();
  const denied = await probe(session.id, "deny");
  assert.equal(denied.allowed, false);
  assert.equal(denied.reads, 1, "new enrollment still attempts its one initial read");
  assert.equal(denied.diagnostic.hook.observed, false, "configured deny skips hooks");
  assert.equal(denied.diagnostic.kind, "authorization");
  assert.equal(denied.diagnostic.policy.session.rules.at(-1).effect, "deny");
  t.diagnostic(`Installed host denial type: ${denied.diagnostic.error?._tag ?? denied.diagnostic.error?.name}`);
});
