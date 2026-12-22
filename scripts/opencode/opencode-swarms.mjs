import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { isIPv4 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { operatorControl, recheckFinished, recoveryAPI } from "../../home/.config/opencode/plugins/swarm/lib/operator-client.js";

const execute = promisify(execFile);
const terminal = new Set(["APPROVED", "CANCELLED"]);
const clean = value => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const missing = error => error.status === 404 || /SessionNotFoundError|\b404\b/.test(error.message);
class InvalidTarget extends Error {}

const commands = {
  web: {
    usage: "web [--lan [--lan-ip <IPv4>] [--username <name>]]",
    description: "Open the swarm fleet monitor and operator controls in a browser.",
    details: "Serves http://127.0.0.1:43117 by default while this command runs. Press Ctrl+C to stop.\n" +
      "Choose New swarm to launch a Markdown plan from a project's main checkout under plans/.\n" +
      "The launch command has a separate ten-minute timeout for permission requests.\n" +
      "Use --lan to bind to one local private IPv4 address instead of loopback.\n" +
      "LAN mode always requires username/password sign-in through an in-app popup.\n" +
      "Supply credentials with --username (or OPENCODE_SWARMS_WEB_USER) and an interactive\n" +
      "hidden password prompt (or OPENCODE_SWARMS_WEB_PASSWORD).",
    examples: [
      "oc2-swarms web",
      "oc2-swarms web --lan",
      "oc2-swarms web --lan --lan-ip 192.168.1.25 --username admin",
    ],
  },
  list: {
    usage: "list [--all] [--json]",
    description: "List active and blocked swarms with participant models in this service's loaded checkouts.",
    details: "--all includes current and archived approved/cancelled runs. Unavailable checkouts produce exit code 2.\n" +
      "Unloaded history and other independently running services are not searched.",
    examples: ["oc2-swarms list", "oc2-swarms list --all --json"],
  },
  inspect: {
    usage: "inspect <run-or-session-id> [--directory <checkout>]",
    description: "Read a swarm's saved recovery state without starting an agent turn.",
    details: "Shows phase, participants and their models, pending admissions, operator fences and stop errors.\n" +
      "Models use the session selection, or the latest assistant message when unset.\n" +
      "Output is JSON; task prompts and source contents are not included.",
    examples: ["oc2-swarms inspect run_...", "oc2-swarms inspect ses_... --directory /path/to/repo"],
  },
  verify: {
    usage: "verify <run-or-session-id> [--directory <checkout>] [--json]",
    description: "Compare the current checkout with an approved candidate without changing the run.",
    details: "Exit codes: 0 matches, 1 changed or invalid request, 2 could not verify.",
    examples: ["oc2-swarms verify run_...", "oc2-swarms verify ses_... --json"],
  },
  recheck: {
    usage: "recheck <run-or-session-id> [--directory <checkout>] [--json]",
    description: "Confirm idle sessions and empty inboxes after an approved or cancelled run blocks enrollment.",
    details: "Keeps the outcome and report. Never interrupts a session or discards queued input.\n" +
      "Leave the session tree idle until the check completes. Then retry /swarm --plan <path>.",
    examples: ["oc2-swarms recheck run_...", "oc2-swarms recheck run_... --directory /path/to/repo"],
  },
  resume: {
    usage: "resume <run-or-session-id> [--request <request-id>] [options]",
    description: "Resume an existing blocked swarm. Alias: start.",
    details: "Checks that the session tree is idle with empty inboxes. If not, use interrupt first.\n" +
      "Use the exact --request ID from /swarm-resume to apply its pending clarification and attachments.\n" +
      "It cannot start a new task; enroll new work with /swarm --plan <path> in OpenCode.",
    examples: ["oc2-swarms resume run_...", "oc2-swarms start ses_... --json"],
  },
  interrupt: {
    usage: "interrupt <run-or-session-id> [options]",
    description: "Pause a swarm and stop its root session and descendants.",
    details: "Cancels queued input, including undelivered user input. History and code remain.\n" +
      "Retry interrupt after partial failure to confirm the stop before resume.\n" +
      "If the plugin is unavailable, an exact ses_... target permits a native-only\n" +
      "emergency stop. Exit code 2 means the workflow ledger remains unconfirmed.",
    examples: ["oc2-swarms interrupt run_...", "oc2-swarms interrupt ses_... --json"],
  },
  cancel: {
    usage: "cancel <run-or-session-id> [options]",
    description: "End a swarm and stop its root session and descendants. Alias: kill.",
    details: "Cancels queued input, including undelivered user input. History and code remain.\n" +
      "Does not delete sessions, kill the shared server, or silently use native-only fallback.\n" +
      "A cancelled swarm cannot resume; start a new /swarm --plan run explicitly.",
    examples: ["oc2-swarms cancel run_...", "oc2-swarms kill ses_... --json"],
  },
};
const aliases = { start: "resume", kill: "cancel" };
const flags = `Options:
  --json                    Machine-readable output
  --directory <checkout>    Target a known checkout without discovery (not list)
  --timeout-seconds <n>     Per-API timeout: >0 to 600 seconds (default: 15)
  --help, -h               Show help without contacting the service`;
const exitCodes = "Exit codes: 0 confirmed/readable, 1 failed or invalid, 2 incomplete/unavailable.";
const usage = `Usage: oc2-swarms [command] [target] [options]

Commands:
  web                        Open the live fleet and orbital agent map in a browser
  list                       List active/blocked runs (default); --all includes completed
  inspect <id>               Read recovery state without starting an agent
  verify <id>                 Check the current checkout against an approved candidate
  recheck <id>                Confirm idle sessions and empty inboxes on a finished run
  resume <id>                 Continue a blocked run (alias: start)
  interrupt <id>              Pause, cancel queued input, and stop the selected session tree
  cancel <id>                 End a run without deleting history/code (alias: kill)
  help [command]             Show general or command-specific help

Use exact run_... or ses_... IDs from list. There are no bulk mutation commands.
Use "oc2-swarms <command> --help" for examples and safety details.

${flags}

${exitCodes}`;

export function helpFor(action) {
  const command = commands[action];
  const options = action === "web" ? "Options:\n" +
    "  --lan                     Bind to one local private IPv4 address with login required\n" +
    "  --lan-ip <IPv4>           Select a specific local private IPv4 address (requires --lan)\n" +
    "  --username <name>         Set the LAN login username (requires --lan)\n" +
    "  --timeout-seconds <n>     Per-API timeout (default: 15)\n" +
    "  --help, -h               Show help without contacting the service" : flags;
  const footer = action === "verify" ? options : `${options}\n\n${exitCodes}`;
  return command ? `Usage: oc2-swarms ${command.usage}\n\n${command.description}\n\n` +
    `${command.details}\n\nExamples:\n${command.examples.map(example => `  ${example}`).join("\n")}\n\n${footer}`
    : usage;
}

export function argumentsFor(argv) {
  const options = { action: "list", timeout: 15_000, json: false, all: false, lan: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--all") options.all = true;
    else if (arg === "--lan") options.lan = true;
    else if (["--help", "-h"].includes(arg)) options.help = true;
    else if (["--directory", "--timeout-seconds", "--request", "--lan-ip", "--username"].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      if (arg === "--request") options.request = value;
      else if (arg === "--directory") options.directory = path.resolve(value);
      else if (arg === "--lan-ip") {
        if (!isIPv4(value)) throw new Error("--lan-ip requires a valid IPv4 address.");
        options.lanIP = value;
      } else if (arg === "--username") {
        const name = value.trim();
        if (!name || name.length > 128 || /[\x00-\x1f\x7f]/.test(name))
          throw new Error("--username must be 1 to 128 characters without control characters.");
        options.username = name;
      } else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600)
          throw new Error("Timeout must be greater than zero and at most 600 seconds.");
        options.timeout = seconds * 1000;
      }
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (positional[0] === "help") {
    options.help = true;
    options.helpAction = aliases[positional[1]] ?? positional[1];
    if (positional.length > 2 || (options.helpAction && !commands[options.helpAction]))
      throw new Error("Unknown help topic. Use oc2-swarms help.");
    return options;
  }
  options.action = aliases[positional[0]] ?? positional[0] ?? "list";
  if (options.help) {
    if (!commands[options.action]) throw new Error("Unknown help topic. Use oc2-swarms help.");
    options.helpAction = positional[0] ? options.action : undefined;
    return options;
  }
  options.target = positional[1];
  const untargeted = ["list", "web"].includes(options.action);
  if (!Object.hasOwn(commands, options.action) ||
    positional.length > 2 || (untargeted ? options.target : !options.target))
    throw new Error(usage);
  if (options.all && options.action !== "list") throw new Error("--all is read-only; select one run.");
  if (options.request && options.action !== "resume") throw new Error("--request is only valid for resume.");
  if (options.directory && untargeted) throw new Error("--directory requires a target action.");
  if (options.json && options.action === "web") throw new Error("--json is not available for web.");
  if (options.lan && options.action !== "web") throw new Error("--lan is only valid for web.");
  if (options.lanIP && !options.lan) throw new Error("--lan-ip requires --lan.");
  if (options.username !== undefined && !options.lan) throw new Error("--username requires --lan.");
  return options;
}

export function transport(timeout) {
  const binary = process.env.OPENCODE_SWARMS_BIN || "opencode2";
  let service;
  return async (method, endpoint, { data, directory, signal, timeout: requestTimeout = timeout } = {}) => {
    service ??= execute(binary, ["service", "status"], { timeout, maxBuffer: 1024 * 1024 })
      .then(({ stdout }) => {
        if (!/^https?:\/\//.test(stdout.trim()))
          throw new Error("No running OpenCode service. Start OpenCode, then retry.");
      }).catch(error => { service = undefined; throw error; });
    await service;
    const args = ["api", method, endpoint, "--print-logs"];
    if (directory) args.push("--header", `x-opencode-directory:${directory}`);
    if (data !== undefined) args.push("--data", JSON.stringify(data));
    try {
      const { stdout } = await execute(binary, args, { timeout: requestTimeout, signal, maxBuffer: 8 * 1024 * 1024 });
      return stdout.trim() ? JSON.parse(stdout) : undefined;
    } catch (error) {
      let detail, type;
      try {
        const body = JSON.parse(error.stdout);
        type = body.type;
        detail = `${body.type ?? body._tag ?? "API error"}: ${body.message ?? "Request failed"}`;
      } catch {}
      throw Object.assign(new Error(clean(detail || error.stderr?.trim() || error.message).slice(0, 2000)), {
        type,
        // Without a server response, a terminated/failed client cannot certify
        // that the native request has stopped producing effects.
        uncertainNativeRequest: !detail && error.code !== "ENOENT",
      });
    }
  };
}

export async function parallel(items, action) {
  const result = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await action(items[index]);
    }
  }));
  return result;
}

const rpc = (api, directory, method, input = {}) =>
  api("post", `/api/rpc/swarm-operator/${method}`, { directory, data: { input } })
    .then(result => result.output);

async function withModels(api, snapshots) {
  const rows = snapshots.map(snapshot => ({
    ...snapshot, sessions: snapshot.sessions?.map(session => ({ ...session })),
  }));
  await parallel(rows.flatMap(row => (row.sessions ?? []).map(session => ({
    session, directory: row.rootDirectory ?? row.directory, root: row.root, archived: Boolean(row.archived),
  }))), async ({ session, directory, root, archived }) => {
    try {
      const { data } = await api("get", `/api/session/${encodeURIComponent(session.sessionID)}`, { directory });
      if (archived && (data.time?.archived || data.location?.directory !== directory ||
          (session.sessionID !== root && data.parentID !== root))) {
        session.agent = null;
        session.model = null;
        session.modelSource = null;
        return;
      }
      session.agent = data.agent ?? null;
      session.model = data.model ?? null;
      session.modelSource = session.model ? "session" : null;
      if (!session.model) {
        const messages = await api("get",
          `/api/session/${encodeURIComponent(session.sessionID)}/message?type=assistant&order=desc&limit=1`,
          { directory });
        session.model = messages.data[0]?.model ?? null;
        session.modelSource = session.model ? "latest-assistant" : null;
      }
    } catch (error) {
      session.model = null;
      session.modelSource = null;
      if (!archived || !missing(error)) session.modelError = error.message;
    }
  });
  return rows;
}

const modelSummary = session => {
  const model = session.model;
  const selected = model
    ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
    : session.modelError ? "unavailable" : "unknown";
  return `${session.agent ?? session.role ?? session.sessionID}: ${selected}`;
};
const modelUnavailable = snapshot => snapshot.sessions?.some(session => session.modelError);

export async function discover(api, isRepository, { includeArchived = false } = {}) {
  const [locations, active] = await Promise.all([
    api("get", "/api/debug/location"),
    api("get", "/api/session/active"),
  ]);
  const live = await parallel(Object.keys(active.data), async sessionID => {
    try { return (await api("get", `/api/session/${encodeURIComponent(sessionID)}`)).data; }
    catch { return null; }
  });
  const roots = new Map();
  for (let session of live.filter(session => session &&
    (session.agent === "orchestrator" || session.metadata?.reviewGate))) {
    const visited = new Set();
    while (session.parentID && !visited.has(session.id)) {
      visited.add(session.id);
      session = (await api("get", `/api/session/${encodeURIComponent(session.parentID)}`)).data;
    }
    roots.set(session.location.directory, session);
  }
  const directories = [...new Set([
    ...locations.map(location => location.directory), ...roots.keys(),
  ])];
  const rows = await parallel(directories, async directory => {
    if (!roots.has(directory) && !await isRepository(directory)) return [];
    try {
      const snapshot = await rpc(api, directory, "inspect");
      if (!snapshot) return [];
      const current = { ...snapshot, active: snapshot.sessions.filter(s => active.data[s.sessionID]).length };
      if (!includeArchived || !snapshot.supportsHistory) return [current];
      let archived = [];
      try {
        const items = await rpc(api, directory, "history");
        archived = (Array.isArray(items) ? items : [])
          .filter(item => item?.runID && item.runID !== snapshot.runID && terminal.has(item.phase))
          .map(item => ({ ...item, archived: true, active: 0 }));
      } catch (error) {
        current.historyError = error.message;
      }
      return [current, ...archived];
    } catch (error) {
      return [{
        runID: null, root: roots.get(directory)?.id ?? null,
        directory, phase: "UNAVAILABLE", error: error.message,
      }];
    }
  });
  return rows.flat();
}

async function targetRun(options, api, isRepository) {
  const sessionTarget = options.target.startsWith("ses_");
  let directory = options.directory;
  if (!directory && sessionTarget) {
    try {
      directory = (await api("get", `/api/session/${encodeURIComponent(options.target)}`)).data.location.directory;
    } catch (error) {
      if (missing(error)) throw new InvalidTarget(error.message);
      throw error;
    }
  }
  if (directory) {
    let snapshot;
    try { snapshot = await rpc(api, directory, "inspect"); }
    catch (error) {
      if (sessionTarget && options.action === "interrupt")
        return { root: options.target, directory, phase: "UNAVAILABLE", error: error.message };
      if (["verify", "recheck"].includes(options.action)) throw error;
      throw new Error(`Cannot inspect swarm: ${error.message}. Emergency stop: oc2-swarms interrupt <root-session-id>`);
    }
    if (snapshot && (snapshot.runID === options.target ||
      snapshot.sessions.some(session => session.sessionID === options.target))) return snapshot;
    if (options.action === "inspect" && snapshot?.supportsHistory) {
      let items;
      try { items = await rpc(api, directory, "history", sessionTarget ? {} : { runID: options.target }); }
      catch (error) { throw new Error(`Cannot inspect archived swarms: ${error.message}`); }
      const list = Array.isArray(items) ? items : [];
      const byID = list.filter(item => item.runID === options.target);
      if (byID.length === 1) return { ...byID[0], archived: true };
      if (sessionTarget) {
        const bySession = list.filter(item => item.sessions?.some(session => session.sessionID === options.target));
        if (bySession.length === 1) return { ...bySession[0], archived: true };
      }
    }
    throw new InvalidTarget("Target is not the current swarm in that checkout. Run oc2-swarms list --all.");
  }
  const rows = await discover(api, isRepository, { includeArchived: options.action === "inspect" });
  const matches = rows.filter(row => row.runID === options.target);
  if (["verify", "recheck", "inspect"].includes(options.action) && matches.length === 0 &&
      rows.some(row => row.phase === "UNAVAILABLE" || row.historyError))
    throw new Error("Some checkouts or archived runs could not be inspected. Use --directory <checkout> to target the run directly.");
  if (matches.length !== 1)
    throw new InvalidTarget("Run not found or ambiguous. Use list --all or --directory <checkout>.");
  return matches[0];
}

export async function run(argv, {
  api,
  output = console.log,
  isRepository = async directory => {
    try { await fs.stat(path.join(directory, ".git")); return true; }
    catch { return false; }
  },
} = {}) {
  const options = argumentsFor(argv);
  if (options.help) { output(helpFor(options.helpAction)); return 0; }
  api ??= transport(options.timeout);
  if (options.action === "web") {
    const { launchMonitor } = await import("./swarm-web.mjs");
    await launchMonitor(api, isRepository, output, {
      lan: options.lan,
      lanIP: options.lanIP,
      username: options.username,
    });
    return 0;
  }
  if (options.action === "list") {
    const rows = await withModels(api,
      (await discover(api, isRepository, { includeArchived: options.all }))
        .filter(row => options.all || !terminal.has(row.phase)));
    if (options.json) output(JSON.stringify(rows, null, 2));
    else {
      output("RUN\tROOT SESSION\tSTATE\tACTIVE\tDIRECTORY\tMODELS");
      for (const row of rows)
        output([row.runID ?? "unavailable", row.root ?? "unknown", row.phase, row.active ?? "?", row.directory,
          row.sessions?.map(modelSummary).join("; ") || "unavailable"]
          .map(clean).join("\t"));
      for (const row of rows.filter(row => row.error))
        output(`Cannot inspect ${clean(row.directory)}: ${clean(row.error)}`);
      for (const row of rows.filter(row => row.historyError))
        output(`Cannot inspect archived runs in ${clean(row.directory)}: ${clean(row.historyError)}`);
      for (const row of rows.filter(row => terminal.has(row.phase) && row.stopFailures?.length))
        output(`Unconfirmed session stops: run oc2-swarms recheck ${clean(row.runID)} when idle.`);
      if (!rows.length) output("No active or blocked swarms in the running service's loaded checkouts.");
    }
    return rows.some(row => row.phase === "UNAVAILABLE" || row.historyError || modelUnavailable(row)) ? 2 : 0;
  }
  if (options.action === "verify") {
    let snapshot;
    let result;
    try {
      snapshot = await targetRun(options, api, isRepository);
      if (snapshot.phase !== "APPROVED") throw new InvalidTarget("Only an approved run can be verified.");
      result = await rpc(api, snapshot.directory, "verify", { runID: snapshot.runID });
    } catch (error) {
      if (error instanceof InvalidTarget) throw error;
      result = { runID: snapshot?.runID ?? null, status: "unverified", changes: [], reason: error.message };
    }
    const messages = {
      matches: "Checkout matches the approved candidate.",
      changed: "Checkout changed since approval.",
      unverified: "Could not verify the checkout.",
    };
    if (options.json) output(JSON.stringify(result, null, 2));
    else {
      output(messages[result.status]);
      if (result.reason) output(clean(result.reason));
    }
    return result.status === "matches" ? 0 : result.status === "changed" ? 1 : 2;
  }
  if (options.action === "recheck") {
    let snapshot;
    try {
      snapshot = await targetRun(options, api, isRepository);
      if (!terminal.has(snapshot.phase)) throw new InvalidTarget("Only an approved run or cancelled run can be rechecked.");
      const result = await recheckFinished(recoveryAPI(api, snapshot.directory), snapshot);
      output(options.json ? JSON.stringify(result, null, 2)
        : `Confirmed idle sessions and empty inboxes for ${clean(result.runID)}. ${result.phase} preserved.`);
      return 0;
    } catch (error) {
      if (error instanceof InvalidTarget) throw error;
      output(options.json ? JSON.stringify({ runID: snapshot?.runID ?? null, error: error.message }) : clean(error.message));
      return 2;
    }
  }
  let snapshot = await targetRun(options, api, isRepository);
  if (options.action === "inspect") {
    [snapshot] = await withModels(api, [snapshot]);
    output(JSON.stringify(snapshot, null, 2));
    return modelUnavailable(snapshot) ? 2 : 0;
  }
  const result = await operatorControl(recoveryAPI(api, snapshot.directory), snapshot, options.action,
    options.request ? { request: options.request } : {});
  const { stopped, ledgerConfirmed: confirmed } = result;
  snapshot = result;
  const failures = stopped.filter(session => !session.stopped);
  if (options.json) output(JSON.stringify(result, null, 2));
  else {
    output(`${options.action}: ${clean(snapshot.runID ?? snapshot.root)} — ${clean(snapshot.phase)}`);
    if (stopped.length) output(`Stopped ${stopped.length - failures.length}/${stopped.length} sessions; ` +
      `cancelled ${stopped.reduce((sum, session) => sum + (session.cancelledInputs ?? 0), 0)} queued inputs.`);
    if (!confirmed) output("Recovery is incomplete. Inspect --json for errors and retry when the service responds.");
  }
  return confirmed ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(clean(error.message));
    process.exitCode = 1;
  });
}
