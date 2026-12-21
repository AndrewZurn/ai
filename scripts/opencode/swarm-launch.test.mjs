import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { planCommand, readPlan } from "../../home/.config/opencode/plugins/swarm/lib/plan.js";
import { checkoutIdentity } from "../../home/.config/opencode/plugins/swarm/lib/file-stat.js";
import { monitorData, monitorServer } from "./swarm-web.mjs";

const filename = `plans/nested/Team's "next" plan.Markdown`;
const root = "ses_launch";

async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swarm-launch-")));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const directory = path.join(tmp, "repo");
  const file = path.join(directory, filename);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "# Private instructions");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Swarm test", "-c", "user.email=test@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd: directory, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "--no-gpg-sign", "-qm", "Baseline");
  const project = { id: "p1", canonical: directory, name: "Team", vcs: "git" };
  const state = { projects: [project], snapshot: null, permissions: [], calls: [], directory, file, tmp, git,
    owner: { directory, project: { directory, canonical: directory, id: project.id } }, sessionProject: project.id };
  const api = async (method, route, options = {}) => {
    const { data } = options;
    state.calls.push({ method, route, ...options });
    if (route === "/api/project") return state.projects;
    if (state.handle) {
      const result = await state.handle(method, route, options);
      if (result !== undefined) return result;
    }
    assert.equal(options.directory, directory);
    if (route.endsWith("/inspect")) return { output: state.snapshot };
    if (route === "/api/location") {
      assert.equal(method, "get");
      return state.owner;
    }
    if (route === "/api/session") {
      assert.deepEqual(data, { location: { directory }, agent: "orchestrator" });
      return { data: { id: root, projectID: state.sessionProject, location: { directory: state.location ?? directory } } };
    }
    if (route === `/api/session/${root}/permission`) return { data: state.permissions };
    if (route === `/api/session/${root}/permission/ask/reply`) {
      if (state.reply) await state.reply();
      state.permissions = [];
      return {};
    }
    if (route === `/api/session/${root}/command`) {
      assert.equal(data.name, "swarm");
      if (state.command) return state.command(data);
      state.snapshot = { root, directory, runID: "run_1", phase: "PLAN_REVIEW" };
    } else assert.fail(`Unexpected ${method} ${route}`);
  };
  state.data = monitorData(api, async () => true, { worktreeBase: path.join(tmp, "worktrees") });
  state.launch = async () => {
    const [project] = await state.data.projects();
    const row = await state.data.checkout(project.id);
    return { action: "launch", project: row.id, tree: row.tree, plan: row.plans[0].key,
      task: "Keep the API.\nAdd tests.", submission: crypto.randomUUID() };
  };
  return state;
}

test("the picker scans registered main checkouts without loading sessions, plugins or plan contents", async t => {
  const f = await fixture(t);
  const empty = path.join(f.tmp, "empty");
  await fs.mkdir(empty);
  await fs.writeFile(path.join(f.directory, "plans/root.md"), "# Root");
  await fs.writeFile(path.join(f.directory, "plans/ignored.txt"), "ignored");
  await fs.writeFile(path.join(f.directory, "other.md"), "ignored");
  await fs.symlink(f.directory, path.join(f.directory, "plans/outside"));
  await fs.symlink(f.file, path.join(f.directory, "plans/alias.md"));
  f.projects[0].sandboxes = [empty];
  f.projects.push({ id: "p2", canonical: empty }, { id: "p3", canonical: path.join(f.tmp, "missing") },
    { id: "old", time: { archived: 1 }, canonical: f.directory }, { id: "global", canonical: "/" });
  const rows = await f.data.projects();
  assert.deepEqual(rows.map(p => p.id), ["p1", "p2", "p3"]);
  assert.deepEqual(rows[0].plans.map(p => p.path), [filename, "plans/root.md"]);
  assert.deepEqual(rows[1].plans, []);
  assert.match(rows[2].issue, /unavailable/);
  assert.doesNotMatch(JSON.stringify(rows), /Private instructions|sandboxes/);
  assert.deepEqual(f.calls.map(c => c.route), ["/api/project"]);
  await fs.symlink(path.join(f.directory, "plans"), path.join(empty, "plans"));
  assert.deepEqual((await f.data.projects()).find(p => p.id === "p2").plans, []);
});

test("the picker groups duplicate registrations by checkout, preserving distinct same-name projects", async t => {
  const f = await fixture(t);
  const other = path.join(f.tmp, "other", "repo");
  await fs.mkdir(other, { recursive: true });
  f.projects.unshift({ id: "legacy", canonical: f.directory, name: "Team" });
  f.projects.push({ id: "other", canonical: other, name: "Team", vcs: "git" });
  const scanned = [];
  const data = monitorData(async (_, route) => {
    assert.equal(route, "/api/project");
    return f.projects;
  }, async directory => { scanned.push(directory); return true; });
  const rows = await data.projects();
  assert.deepEqual(rows.map(p => [p.name, p.directory, p.plans.length]),
    [["Team", f.directory, 1], ["Team", other, 0]]);
  assert.deepEqual(scanned.sort(), [f.directory, other].sort());
  f.projects.reverse();
  assert.deepEqual(await data.projects(), rows);
});

test("duplicate registrations resolve to the checkout's current OpenCode project before enrollment", async t => {
  const f = await fixture(t);
  f.projects.push({ id: "second", canonical: f.directory });
  const input = await f.launch();
  f.projects.reverse();
  // The valid owner can be either record, including the one without a VCS.
  f.owner.project.id = f.sessionProject = "second";
  const { launch } = await f.data.act(input);
  assert.deepEqual(await f.data.launchStatus(launch), { root, id: "run_1" });
  assert.deepEqual(f.calls.map(c => c.route).filter(route => route === "/api/location" || route.startsWith("/api/session")),
    ["/api/location", "/api/location", "/api/session", `/api/session/${root}/command`]);
});

test("changed registrations, archived owners and mismatched locations cannot create a session", async t => {
  const f = await fixture(t);
  f.projects.push({ id: "second", canonical: f.directory });
  const stale = await f.launch();
  f.projects[1].time = { archived: 1 };
  await assert.rejects(f.data.act(stale), /unavailable/);
  const original = f.owner;
  for (const owner of [
    { ...original, directory: f.tmp },
    { ...original, project: { ...original.project, canonical: f.tmp } },
    { ...original, project: { ...original.project, directory: f.tmp } },
    { ...original, project: { ...original.project, id: "second" } },
    { ...original, project: { ...original.project, id: "unregistered" } },
    null,
  ]) {
    f.owner = owner;
    await assert.rejects(f.data.act(await f.launch()), /confirm the project/);
  }
  assert(!f.calls.some(c => c.route === "/api/session"));
});

test("a session at the right path with the wrong or missing project ID never receives /swarm", async t => {
  const f = await fixture(t);
  f.projects.unshift({ id: "legacy", canonical: f.directory });
  for (const project of ["legacy", undefined]) {
    f.sessionProject = project;
    await assert.rejects(f.data.act(await f.launch()), /different project/);
    assert.equal((await f.data.projects())[0].launch, undefined);
  }
  assert(!f.calls.some(c => c.route.endsWith("/command")));
});

test("web enrollment uses a fresh project session and opens only its confirmed run", async t => {
  const f = await fixture(t);
  const server = monitorServer(f.data);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const [row] = await (await fetch(`${base}/projects`)).json();
  const project = await (await fetch(`${base}/checkout?project=${row.id}`)).json();
  const body = { action: "launch", project: project.id, tree: project.tree, plan: project.plans[0].key,
    submission: crypto.randomUUID(), task: "Make it work.\nTest it." };
  const post = origin => fetch(`${base}/action`, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: origin, "X-Swarm-Action": "confirm", "Content-Type": "application/json" } });
  assert.equal((await post("https://other.example")).status, 403);
  assert.equal((await fetch(`${base}/launch?submission=unknown`)).status, 404);
  assert.deepEqual(await (await post(base)).json(), { launch: body.submission });
  assert.deepEqual(await (await fetch(`${base}/launch?submission=${body.submission}`)).json(), { root, id: "run_1" });
  assert.equal((await post(base)).status, 200);
  const commands = f.calls.filter(c => c.route.endsWith("/command"));
  assert.equal(commands.length, 1);
  assert.equal(f.calls.filter(c => c.route === "/api/session").length, 1);
  const { plan, task, web } = planCommand(commands[0].data.text);
  assert.equal(plan, filename);
  assert.equal(task, body.task);
  assert.equal(web.checkout, await checkoutIdentity(f.directory));
  assert.equal((await readPlan(f.directory, plan, value => assert.equal(value, f.file), web.revision)).content, "# Private instructions");
});

test("launch rechecks project membership, plan identity, links and checkout identity before session creation", async t => {
  const f = await fixture(t);
  const input = await f.launch();
  const reject = overrides => assert.rejects(f.data.act({ ...input, submission: crypto.randomUUID(), ...overrides }),
    /unavailable|changed|not a git repository/i);
  await reject({ project: f.directory });
  await reject({ plan: "../other.md" });
  f.projects[0].time = { archived: 123 };
  await reject();
  delete f.projects[0].time;
  await fs.rename(f.file, path.join(f.tmp, "moved.md"));
  await fs.symlink(path.join(f.tmp, "moved.md"), f.file);
  await reject();
  await fs.unlink(f.file);
  await fs.writeFile(f.file, "Replacement");
  await reject();
  const selected = await f.launch();
  const old = path.join(f.tmp, "old");
  await fs.rename(f.directory, old);
  await fs.mkdir(f.directory);
  await fs.rename(path.join(old, "plans"), path.join(f.directory, "plans"));
  await reject({ plan: selected.plan });
  assert(f.calls.every(c => ["/api/project", "/api/location"].includes(c.route) || c.route.endsWith("/inspect")));
});

test("active runs and incomplete stops prevent session creation; wrong session locations never receive a command", async t => {
  const f = await fixture(t);
  for (const state of [{ phase: "BUILDING" }, { phase: "BLOCKED" }, { phase: "APPROVED", stopFailures: [{}] },
    { phase: "CANCELLED", operatorStop: {} }]) {
    f.snapshot = { directory: f.directory, ...state };
    await assert.rejects(f.data.act(await f.launch()), /unfinished|pending|Unsupported recovery protocol/);
  }
  assert(!f.calls.some(c => c.route === "/api/session"));
  f.snapshot = { directory: f.directory, phase: "CANCELLED" };
  f.location = "/wrong";
  await assert.rejects(f.data.act(await f.launch()), /root session/);
  assert(!f.calls.some(c => c.route.endsWith("/command")));
});

test("launch rechecks an idle cancelled tree without interruption, and refuses live or queued work", async t => {
  const f = await fixture(t);
  const previous = { directory: f.directory, root: "old", runID: "run_previous", phase: "CANCELLED",
    protocolVersion: 3, stopRevision: 1, stopFailures: [{ sessionID: "builder" }],
    sessions: [{ sessionID: "old" }, { sessionID: "builder" }] };
  f.snapshot = previous;
  let busy = true, queued = true, confirmations = 0;
  f.handle = async (method, route, { data }) => {
    if (route.startsWith("/api/session?")) return { data: route.includes("parentID=old") ?
      [{ id: "builder", parentID: "old" }] : [] };
    if (route.endsWith("/inbox")) return { data: queued ? [{ id: "keep" }] : [] };
    if (["/api/session/old", "/api/session/builder"].includes(route)) return { data: { time: { busy: Number(busy) } } };
    if (route.endsWith("/recheck")) {
      assert.deepEqual(data.input, { runID: previous.runID, expectedStopRevision: 1, inboxesChecked: true });
      confirmations++;
      return { output: { ...previous, stopRevision: 2, stopFailures: [] } };
    }
  };
  const row = await f.data.checkout("p1");
  assert.equal(row.recheck, true);
  assert.equal(row.blocked, undefined);
  await assert.rejects(f.data.act(await f.launch()), /busy/);
  busy = false;
  await assert.rejects(f.data.act(await f.launch()), /queued input/);
  assert.equal(confirmations, 0);
  assert(!f.calls.some(c => c.route === "/api/session"));
  queued = false;
  const { launch } = await f.data.act(await f.launch());
  assert.deepEqual(await f.data.launchStatus(launch), { root, id: "run_1" });
  assert.equal(confirmations, 1);
  assert(!f.calls.some(c => c.method === "delete" || c.route.includes("/interrupt")));
});

test("the selected branch must remain clean and on the displayed commit through launch", async t => {
  const f = await fixture(t);
  const input = await f.launch();
  const retry = () => f.data.act({ ...input, submission: crypto.randomUUID() });
  const other = path.join(f.directory, "other");
  await fs.writeFile(other, "new");
  assert.match((await f.data.checkout("p1")).blocked, /Uncommitted/);
  await assert.rejects(retry(), /Uncommitted/);
  f.git("add", "other");
  await assert.rejects(retry(), /Uncommitted/);
  f.git("commit", "--no-gpg-sign", "-qm", "Change HEAD");
  await assert.rejects(retry(), /changed/);
  const next = await f.launch();
  await fs.writeFile(other, "edited");
  await assert.rejects(f.data.act(next), /Uncommitted/);
  f.git("restore", "other");
  f.git("switch", "-qc", "new-branch");
  await assert.rejects(f.data.act({ ...next, submission: crypto.randomUUID() }), /changed/);
  assert(!f.calls.some(c => c.route === "/api/session"));
});

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test(`web launch refuses files hidden by ${flag} before creating a session`, async t => {
    const f = await fixture(t);
    const input = await f.launch();
    f.git("update-index", `--${flag}`, filename);
    assert.match((await f.data.checkout("p1")).blocked, /assume-unchanged or skip-worktree/);
    await assert.rejects(f.data.act(input), /assume-unchanged or skip-worktree/);
    await fs.writeFile(f.file, "Hidden edit");
    assert.equal(f.git("status", "--porcelain"), "");
    await assert.rejects(f.data.act(await f.launch()), /assume-unchanged or skip-worktree/);
    assert(!f.calls.some(c => c.route === "/api/session"));
  });
}

test("an explicit worktree uses committed plans and launches independently of an occupied main checkout", async t => {
  const f = await fixture(t);
  const input = await f.launch();
  f.snapshot = { directory: f.directory, phase: "BUILDING", runID: "run_main", root: "ses_main" };
  await assert.rejects(f.data.act(input), /unfinished/);
  await fs.writeFile(f.file, "Uncommitted changes");
  const main = await f.data.checkout("p1");
  assert.match(main.blocked, /BUILDING/);
  const request = { action: "createWorktree", project: main.id, tree: main.tree,
    source: main.source, branch: "feature/parallel" };
  for (const branch of ["--force", "bad name", "../escape", "main"])
    await assert.rejects(f.data.act({ ...request, branch }), /branch/);
  await assert.rejects(f.data.act({ ...request, source: "stale" }), /changed/);
  await assert.rejects(f.data.checkout("p1", f.tmp), /changed/);
  assert.equal((await f.data.checkout("p1")).trees.length, 1);
  const { tree } = await f.data.act(request);
  assert(!f.calls.some(c => c.route === "/api/session"));
  const directory = (await f.data.checkout("p1")).trees.find(t => t.key === tree).directory;
  const identity = await checkoutIdentity(directory);
  let linked = null, ready = false;
  f.handle = async (method, route, options) => {
    if (options.directory !== directory) return;
    if (route === "/api/plugin") {
      ready = true;
      return {};
    }
    if (route.endsWith("/inspect") && !ready)
      throw Object.assign(new Error("RPC is unavailable"), { type: "rpc.unavailable" });
    if (route.endsWith("/inspect")) return { output: linked };
    if (route === "/api/location") return { directory, project: { directory, id: "p1", canonical: f.directory } };
    if (route === "/api/session") {
      assert.equal(options.data.location.directory, directory);
      return { data: { id: root, projectID: "p1", location: { directory } } };
    }
    if (route.endsWith("/command")) {
      const command = planCommand(options.data.text);
      assert.equal(command.web.checkout, identity);
      linked = { root, directory, phase: "PLAN_REVIEW", runID: "run_linked" };
      return {};
    }
  };
  const row = await f.data.checkout("p1", tree);
  assert.deepEqual(f.calls.filter(c => c.directory === directory).map(c => c.route),
    ["/api/location", "/api/rpc/swarm-operator/inspect", "/api/plugin", "/api/rpc/swarm-operator/inspect"]);
  assert.equal(row.blocked, undefined);
  assert.equal(row.branch, request.branch);
  assert.equal(row.head, main.head);
  assert.equal(await fs.readFile(path.join(directory, filename), "utf8"), "# Private instructions");
  assert.equal(await fs.readFile(f.file, "utf8"), "Uncommitted changes");
  await assert.rejects(f.data.act({ ...input, tree, submission: crypto.randomUUID() }), /changed/);
  const { launch } = await f.data.act({ ...input, tree, plan: row.plans[0].key, submission: crypto.randomUUID() });
  assert.deepEqual(await f.data.launchStatus(launch), { root, id: "run_linked" });
  assert.match((await f.data.checkout("p1", tree)).blocked, /PLAN_REVIEW/);
  assert.equal(f.snapshot.phase, "BUILDING");
  assert.equal(f.git("branch", "--show-current"), "main");
});

test("pending enrollment exposes only its permission, survives reopening and refuses duplicate or stale actions", async t => {
  const f = await fixture(t);
  const command = Promise.withResolvers();
  f.command = () => command.promise;
  f.permissions = [{ sessionID: "other", id: "other", action: "read", resources: ["secret"] },
    { sessionID: root, id: "other", action: "shell", resources: ["unrelated"] },
    { sessionID: root, id: "ask", action: "read", resources: [f.file], metadata: { operation: "enrollment" } }];
  const input = await f.launch();
  const { launch } = await f.data.act(input);
  assert.equal((await f.data.projects())[0].launch, launch);
  assert.equal((await f.data.checkout("p1")).launchBranch, "main");
  assert.deepEqual(await f.data.act(input), { launch });
  await assert.rejects(f.data.act({ ...input, task: "Changed" }), /different selection/);
  await assert.rejects(f.data.act(await f.launch()), /already starting/);
  const pending = await f.data.launchStatus(launch);
  assert.deepEqual(pending.request.resources, [f.file]);
  assert.doesNotMatch(JSON.stringify(pending), /secret|unrelated/);
  const reply = { action: "permission", launch, root, session: root, request: "ask", decision: "once" };
  await assert.rejects(f.data.act({ ...reply, request: "other" }), /no longer pending/);
  await assert.rejects(f.data.act({ ...reply, session: "other" }), /changed/);
  await f.data.act(reply);
  assert.deepEqual(f.calls.at(-1).data, { decision: "once" });
  await assert.rejects(f.data.act(reply), /no longer pending/);
  f.snapshot = { directory: f.directory, root, runID: "run_new" };
  command.reject(new Error("Lost reply after commit"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await f.data.launchStatus(launch), { root, id: "run_new" });
  assert.equal(f.calls.filter(c => c.route.endsWith("/command")).length, 1);
});

test("only one pending launch decision can reach OpenCode across concurrent tabs", async t => {
  const f = await fixture(t);
  const command = Promise.withResolvers();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.command = () => command.promise;
  f.reply = () => { entered.resolve(); return release.promise; };
  f.permissions = [{ sessionID: root, id: "ask", action: "subagent", resources: ["builder"] }];
  const { launch } = await f.data.act(await f.launch());
  const reply = { action: "permission", launch, root, session: root, request: "ask", decision: "once" };
  const first = f.data.act(reply);
  await entered.promise;
  try {
    await assert.rejects(f.data.act({ ...reply, decision: "reject" }), /already in progress/);
    assert.equal(f.calls.filter(c => c.route.endsWith("/reply")).length, 1);
  } finally { release.resolve(); command.resolve(); }
  await first;
  await assert.rejects(f.data.act(reply), /no longer pending/);
});

test("denying an enrollment permission explains even an empty native command error", async t => {
  const f = await fixture(t);
  const command = Promise.withResolvers();
  f.command = () => command.promise;
  f.permissions = [{ sessionID: root, id: "ask", action: "subagent", resources: ["builder"] }];
  const { launch } = await f.data.act(await f.launch());
  await f.data.act({ action: "permission", launch, root, session: root, request: "ask", decision: "reject" });
  command.reject(new Error("CommandExecutionError: "));
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await f.data.launchStatus(launch)).error, /Permission denied/);
  assert.equal((await f.data.projects())[0].launch, undefined);
});

test("confirmed denial after a lost command response releases the checkout for an explicit retry", async t => {
  const f = await fixture(t);
  f.command = () => { throw Object.assign(new Error("timeout"), { uncertainNativeRequest: true }); };
  f.permissions = [{ sessionID: root, id: "ask", action: "read", resources: [f.file], metadata: { operation: "enrollment" } }];
  const { launch } = await f.data.act(await f.launch());
  assert.equal((await f.data.launchStatus(launch)).request.id, "ask");
  await f.data.act({ action: "permission", launch, root, session: root, request: "ask", decision: "reject" });
  assert.equal((await f.data.projects())[0].launch, undefined);
  assert.match((await f.data.launchStatus(launch)).error, /Permission denied/);
  f.command = null;
  const retry = await f.data.act(await f.launch());
  assert.deepEqual(await f.data.launchStatus(retry.launch), { root, id: "run_1" });
  assert.equal(f.calls.filter(c => c.route.endsWith("/command")).length, 2);
});

test("a rejected command cannot redirect to a previous run; uncertain starts reconcile without resending", async t => {
  const f = await fixture(t);
  f.snapshot = { directory: f.directory, root: "old", runID: "run_old", phase: "APPROVED" };
  f.command = () => { throw new Error("Permission denied"); };
  const first = await f.data.act(await f.launch());
  assert.match((await f.data.launchStatus(first.launch)).error, /Permission denied/);
  f.command = () => { throw Object.assign(new Error("timeout"), { uncertainNativeRequest: true }); };
  const second = await f.data.act(await f.launch());
  assert.match((await f.data.launchStatus(second.launch)).message, /not confirmed/);
  await assert.rejects(f.data.act(await f.launch()), /already starting/);
  f.permissions = [{ sessionID: root, id: "ask", action: "read", resources: [f.file], metadata: { operation: "enrollment" } }];
  assert.equal((await f.data.launchStatus(second.launch)).request.id, "ask");
  await f.data.act({ action: "permission", launch: second.launch, root, session: root, request: "ask", decision: "once" });
  assert.deepEqual(f.calls.at(-1).data, { decision: "once" });
  f.snapshot = { directory: f.directory, root, runID: "late" };
  assert.deepEqual(await f.data.launchStatus(second.launch), { root, id: "late" });
  await assert.rejects(f.data.act({ action: "permission", launch: second.launch, root, session: root, request: "ask",
    decision: "reject" }), /no longer pending/);
  assert.equal(f.calls.filter(c => c.route.endsWith("/command")).length, 2);
});
