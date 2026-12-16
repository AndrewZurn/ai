import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

if (process.env.SPIKE_DISPOSABLE_GUEST !== "1" || process.platform !== "linux") {
  throw new Error("Run only inside the disposable Linux guest");
}
const chrome = process.env.SPIKE_CHROMIUM;
assert.ok(chrome?.startsWith("/"), "Set SPIKE_CHROMIUM to the guest Chromium executable");
const evidence = resolve("browser-evidence");
const cli = resolve("node_modules/@playwright/mcp/cli.js");
await mkdir(evidence, { mode: 0o700 }); // Fail on stale evidence.
const server = spawn(process.execPath, [
  cli, "--headless", "--isolated",
  "--executable-path", chrome, "--output-dir", evidence,
], { cwd: evidence, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: server.stdout });
const replies = new Map();
let nextID = 0;
const fail = error => {
  for (const reject of replies.values()) reject({ error: error.message });
  replies.clear();
};
server.on("error", fail);
server.stdin.on("error", fail);
lines.on("close", () => fail(new Error("MCP stdout closed")));
lines.on("line", line => {
  let response;
  try { response = JSON.parse(line); } catch { fail(new Error("Invalid MCP JSON")); return; }
  replies.get(response.id)?.(response);
});
const send = message => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
function request(method, params) {
  return new Promise((resolveReply, reject) => {
    const id = ++nextID;
    const timer = setTimeout(() => finish({ error: `${method} timed out` }), 20_000);
    function finish(reply) {
      clearTimeout(timer);
      replies.delete(id);
      if (reply.error) reject(new Error(JSON.stringify(reply.error)));
      else resolveReply(reply.result);
    }
    replies.set(id, finish);
    send({ id, method, params });
  });
}
async function tool(name, args = {}) {
  const result = await request("tools/call", { name, arguments: args });
  const text = (result.content ?? []).map(item => item.text ?? "").join("\n");
  assert.ok(!result.isError, `${name}: ${text}`);
  return text;
}

try {
  const start = performance.now();
  const init = await request("initialize", {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "microvm-spike", version: "1" },
  });
  send({ method: "notifications/initialized" });
  await tool("browser_navigate", { url: "http://127.0.0.1:8765/" });
  const before = await tool("browser_snapshot");
  console.log(`MCP + Chromium first snapshot ms=${Math.round(performance.now() - start)}`, init.serverInfo);
  assert.match(before, /Waiting for check/);
  const ref = before.match(/button "Run check"[^\n]*\[ref=([a-z0-9]+)\]/)?.[1];
  assert.ok(ref, "Button has no MCP reference");
  await tool("browser_click", { element: "Run check", ref });
  assert.match(await tool("browser_snapshot"), /Guest click confirmed/);
  await tool("browser_take_screenshot", { filename: "confirmed.png", type: "png" });
  const png = await readFile(resolve(evidence, "confirmed.png"));
  assert.ok(png.length > 8 && png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
  console.log(`Guest click confirmed; screenshot bytes=${png.length}`);
  await tool("browser_close");
} finally {
  lines.close();
  server.stdin.end();
  server.kill();
}
