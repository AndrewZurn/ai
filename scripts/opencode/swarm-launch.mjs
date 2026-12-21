import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { planRevision } from "../../home/.config/opencode/plugins/swarm/lib/plan.js";
import { checkoutIdentity } from "../../home/.config/opencode/plugins/swarm/lib/file-stat.js";
import { sha256 } from "../../home/.config/opencode/plugins/swarm/lib/protocol.js";
import { recheckFinished, recoveryAPI } from "../../home/.config/opencode/plugins/swarm/lib/operator-client.js";
import { branchState, requireCleanBranch } from "../../home/.config/opencode/plugins/swarm/lib/web-checkout.js";
import { parallel } from "./opencode-swarms.mjs";
import { replyToRequest, requestDetails } from "./swarm-web-actions.mjs";
import { createTree, resolveTree } from "./swarm-worktrees.mjs";

async function scan(project, isRepository) {
  const { id, canonical: directory } = project;
  const root = path.join(directory, "plans");
  const plans = [];
  const identity = await checkoutIdentity(directory);
  if (!identity || !await isRepository(directory)) return { plans, issue: "Git checkout unavailable." };
  const folders = [root];
  let issue;
  while (folders.length) {
    const folder = folders.pop();
    try {
      if (await realpath(folder) !== folder) {
        issue = "Skipped a linked plans directory.";
        continue;
      }
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory() && entry.name !== ".git") folders.push(file);
        if (!entry.isFile() || !/\.(md|markdown)$/i.test(entry.name)) continue;
        const stat = await lstat(file);
        if (!stat.isFile() || await realpath(file) !== file) continue;
        const revision = planRevision(file, stat);
        plans.push({ path: path.relative(directory, file), checkout: identity, revision,
          key: sha256(JSON.stringify([id, identity, revision])) });
      }
    } catch (error) {
      if (folder !== root || error.code !== "ENOENT") issue = "Some plan files could not be listed.";
    }
  }
  plans.sort((a, b) => a.path.localeCompare(b.path));
  return { plans, issue };
}

// The CLI command waits for permission before a run exists. Keep the new
// session separate from fleet targets until the operator confirms its run ID.
export function swarmLauncher(api, isRepository, worktreeBase) {
  const launches = new Map();
  const pending = new Map();
  const denied = "Permission denied. The swarm did not start.";
  async function inspect(directory) {
    const read = async () => (await api("post", "/api/rpc/swarm-operator/inspect",
      { directory, data: { input: {} } })).output;
    try { return await read(); }
    catch (error) {
      // A new location can become available before its plugin RPCs register.
      // Load its plugin list and retry only the read, once.
      if (error.type !== "rpc.unavailable") throw error;
      await api("get", "/api/plugin", { directory });
      return read();
    }
  }

  async function projects() {
    const records = await api("get", "/api/project");
    const eligible = records.filter(p => p.time?.archived == null && (!p.vcs || p.vcs === "git") &&
      typeof p.id === "string" && p.id && typeof p.canonical === "string" && path.isAbsolute(p.canonical) &&
      p.canonical !== "/" && !/[\x00-\x1f\x7f]/.test(p.canonical));
    // A checkout can retain several project records. Listing it must not
    // load the location or guess which ID OpenCode will use for a session.
    return Array.from(Map.groupBy(eligible, p => p.canonical), ([canonical, group]) => {
      const ids = [...new Set(group.map(p => p.id))].sort();
      const names = new Set(group.map(p => p.name).filter(Boolean));
      // Bind the picker and its plan keys to the registered set, independent
      // of API order. Membership changes invalidate an old selection.
      const id = ids.length === 1 ? ids[0] : `checkout:${sha256(JSON.stringify([canonical, ids]))}`;
      return { id, canonical, ids, name: names.size === 1 ? [...names][0] : path.basename(canonical) };
    });
  }

  async function list() {
    const rows = await parallel(await projects(), async project => {
      const { id, name, canonical: directory } = project;
      const { plans, issue } = await scan(project, isRepository);
      return { id, name, directory, issue,
        launch: pending.get(directory), plans: plans.map(({ path }) => ({ path })) };
    });
    return rows.sort((a, b) => Number(!a.plans.length) - Number(!b.plans.length) || a.name.localeCompare(b.name));
  }

  async function projectRecord(id) {
    const record = (await projects()).find(p => p.id === id);
    if (!record) throw new Error("Project unavailable. Refresh the project list.");
    return record;
  }

  async function ownerFor(record, directory) {
    // Resolve the location before the first operator RPC. A newly linked
    // checkout may not have loaded its plugins yet.
    const location = await api("get", "/api/location", { directory });
    const owner = location?.project;
    if (location?.directory !== directory || owner?.canonical !== record.canonical ||
        owner.directory !== directory || !record.ids.includes(owner.id))
      throw new Error("OpenCode could not confirm the project for this checkout. Refresh the project list.");
    return owner;
  }

  function blocker(selected, current) {
    if (current !== null) {
      if (current?.directory !== selected.directory || (current.rootDirectory ?? current.directory) !== selected.directory)
        return "Cannot confirm the swarm for this checkout. Refresh the project list.";
      if (!["CANCELLED", "APPROVED"].includes(current.phase))
        return `This checkout has an unfinished swarm (${current.phase}). Choose New worktree to run another.`;
      if (current.operatorStop || current.stopsPending || current.sessions?.some(s => s.pendingAdmissions?.length))
        return "A stop or dispatch is still pending. Check the existing run or choose New worktree.";
    }
    if (selected.state.branch === "(detached)") return "Detached HEAD. Choose New worktree to start on a local branch.";
    if (selected.state.head === "(initial)") return "Commit the initial files before starting a swarm.";
    try { requireCleanBranch(selected.state, selected.state.revision); }
    catch (error) { return error.message; }
  }

  // Listing projects must not load every location's plugins. Inspect only the
  // selected checkout, and defer any durable stop confirmation to Start.
  async function checkout(project, tree) {
    const record = await projectRecord(project);
    const selected = await resolveTree(record, tree);
    const { directory, state, source, trees } = selected;
    const { plans, issue } = await scan({ id: source, canonical: directory }, isRepository);
    let blocked, recheck;
    try {
      await ownerFor(record, directory);
      const current = await inspect(directory);
      blocked = blocker(selected, current);
      recheck = Boolean(current?.stopFailures?.length);
    } catch {
      blocked = "Cannot inspect this checkout. Check that the swarm plugin is available.";
    }
    return { id: record.id, name: record.name, directory, branch: state.branch, head: state.head,
      tree: selected.tree, trees, source, blocked, recheck, issue, launch: pending.get(directory),
      launchBranch: launches.get(pending.get(directory))?.branchName,
      plans: plans.map(({ path, key }) => ({ path, key })) };
  }

  async function create({ project, tree, source, branch }) {
    const record = await projectRecord(project);
    const selected = await resolveTree(record, tree);
    if (selected.source !== source) throw new Error("The source branch changed. Refresh before creating a worktree.");
    await ownerFor(record, selected.directory);
    const current = await resolveTree(record, tree);
    if (current.source !== source) throw new Error("The source branch changed. Refresh before creating a worktree.");
    return createTree(record, current, branch, worktreeBase);
  }

  function finish(item, result) {
    item.result = result;
    if (pending.get(item.directory) === item.launch) pending.delete(item.directory);
    return result;
  }

  async function confirm(item) {
    const current = await inspect(item.directory);
    if (item.result) return item.result;
    if (current?.root === item.root && current.directory === item.directory &&
        (current.rootDirectory ?? current.directory) === item.directory && current.runID)
      return finish(item, { root: item.root, id: current.runID });
    if (item.denied) return finish(item, { error: denied, root: item.root });
    if (item.uncertain) return { message: "Start not confirmed. Check the OpenCode session before retrying.", root: item.root };
    return finish(item, { error: item.failure ?? "OpenCode did not confirm a new swarm. Check the session.", root: item.root });
  }

  async function enroll(item, plan, task) {
    const { root, directory } = item;
    try {
      await api("post", `/api/session/${encodeURIComponent(root)}/command`, {
        directory, timeout: 600_000,
        data: { name: "swarm",
          text: `--web ${plan.checkout}:${plan.revision}:${item.branch} --plan ${JSON.stringify(plan.path)}${task ? ` ${task}` : ""}` },
      });
    } catch (error) {
      item.uncertain = error.uncertainNativeRequest;
      const message = error.message.replace(/^CommandExecutionError:\s*/, "").trim();
      item.failure = /Usage: \/swarm|CommandNotFound/.test(message)
        ? "Update or reload the swarm plugin in this project and try again."
        : message ? `Enrollment failed: ${message.slice(0, 400)}` :
          `Enrollment failed. Check plan permissions and /swarm-plan-diagnostic in session ${root}.`;
    }
    // An error after the ledger was saved can still mean a successful start.
    item.settled = !item.uncertain;
    await confirm(item).catch(() => {}); // A later status request retries inspection only.
  }

  async function start({ project, tree, plan, task = "", submission }) {
    if (typeof project !== "string" || typeof plan !== "string" ||
        typeof submission !== "string" || !/^[0-9a-f-]{36}$/i.test(submission) ||
        typeof task !== "string" || task.length > 8192 || task.includes("\0"))
      throw new Error("Invalid launch request or instructions longer than 8,192 characters.");
    const record = await projectRecord(project);
    const target = await resolveTree(record, tree);
    const { directory } = target;
    const previous = launches.get(submission);
    if (previous) {
      if (previous.plan !== plan || previous.directory !== directory || previous.taskHash !== sha256(task))
        throw new Error("This launch was already submitted with a different selection.");
      return { launch: submission };
    }
    if (pending.has(directory)) throw new Error("A swarm is already starting in this checkout. Refresh to check it.");
    const item = { launch: submission, directory, plan, branch: target.state.revision,
      branchName: target.state.branch, taskHash: sha256(task) };
    pending.set(directory, submission);
    launches.set(submission, item);
    try {
      // Resolve an opaque selection against the current registry and filesystem.
      // Browser input is never interpreted as a directory, filename or command.
      const selected = (await scan({ id: target.source, canonical: directory }, isRepository)).plans.find(p => p.key === plan);
      if (!selected) throw new Error("Project or plan changed. Refresh the list and select a plan again.");
      item.path = selected.path;
      const owner = await ownerFor(record, directory);
      const current = await inspect(directory).catch(() => {
        throw new Error("Cannot inspect this checkout. Check that the swarm plugin is available.");
      });
      const blocked = blocker(target, current);
      if (blocked) throw new Error(blocked);
      if (current?.stopFailures?.length)
        await recheckFinished(recoveryAPI(api, directory), current);
      if (await checkoutIdentity(directory) !== selected.checkout)
        throw new Error("The checkout changed. Refresh the project list.");
      requireCleanBranch(await branchState(directory), item.branch);
      // A newly created session can have no selected agent. Give /swarm an
      // explicit agent so a permission denial never tries to restore undefined.
      const { data: session } = await api("post", "/api/session", {
        directory, data: { location: { directory }, agent: "orchestrator" },
      });
      if (!session?.id || session.parentID || session.location?.directory !== directory)
        throw new Error("OpenCode did not create a root session in this checkout.");
      if (session.projectID !== owner.id)
        throw new Error("OpenCode assigned the session to a different project. No swarm was started. Refresh the project list.");
      item.root = session.id;
      void enroll(item, selected, task.trim());
    } catch (error) {
      finish(item, { error: error.message });
      throw error;
    } finally {
      // Keep receipts across disconnects and duplicate POSTs, without retaining sessions indefinitely.
      setTimeout(() => {
        if (pending.get(directory) === submission) pending.delete(directory);
        launches.delete(submission);
      }, 15 * 60_000).unref();
    }
    return { launch: submission };
  }

  async function status(launch) {
    const item = launches.get(launch);
    if (!item) return null;
    if (item.result?.error && item.denied) return { error: denied, root: item.root };
    if (item.result) return item.result;
    // Losing the CLI connection does not end a server-side permission wait.
    // Reconcile the ledger first, then keep serving requests for this root.
    const confirmation = item.settled || item.uncertain ? await confirm(item) : null;
    if (item.result) return item.result;
    if (!item.root) return {};
    const { root, directory } = item;
    const { data } = await api("get", `/api/session/${encodeURIComponent(root)}/permission`, { directory });
    if (item.result) return item.result;
    const permission = data.find(p => p.sessionID === root &&
      (p.action === "subagent" || (p.action === "read" && p.metadata?.operation === "enrollment")));
    if (item.settled) return confirm(item);
    if (!permission) return confirmation ?? { root, path: item.path };
    const request = requestDetails({ session: root, role: "orchestrator", id: permission.id,
      label: `Review permission: ${permission.action}` }, [], [permission]);
    return { root, path: item.path, request };
  }

  async function reply(input) {
    const item = launches.get(input.launch);
    if (!item) throw new Error("This launch is no longer available.");
    if (item.replying) throw new Error("A permission decision is already in progress.");
    item.replying = true;
    try {
      const current = await status(input.launch);
      if (!current?.request || current.request.id !== input.request || input.root !== item.root ||
          input.action !== "permission" || item.settled || item.result)
        throw new Error("This launch permission is no longer pending.");
      const receipt = await replyToRequest(api, item.directory, current.request, input);
      if (input.decision === "reject") {
        item.denied = true;
        // A confirmed denial ends the permission wait even if the command
        // connection was lost. Give an existing enrollment priority.
        if (item.uncertain) await confirm(item).catch(() => {}); // Status can retry inspection.
      }
      return receipt;
    } finally { item.replying = false; }
  }

  return { list, checkout, create, start, status, reply };
}
