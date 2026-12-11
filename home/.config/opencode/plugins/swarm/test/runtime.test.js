import assert from "node:assert/strict";
import test from "node:test";
import { ControllerRuntime } from "../lib/runtime.js";

test("bounded calls pass cancellation to the SDK and release the queue on timeout", async () => {
  const runtime = new ControllerRuntime("runtime-timeout", 10);
  let signal;
  const ctx = runtime.context({ session: {
    get: async (_, options) => {
      signal = options.signal;
      return new Promise(() => {});
    },
  } });
  await assert.rejects(runtime.locked(() => ctx.session.get({ sessionID: "ses_root" })),
    /session.get timed out/);
  assert.equal(signal.aborted, true);
  assert.equal(await runtime.locked(async () => "queue released"), "queue released");
});

test("SDK entry guards run inside the deferred callback and are not forwarded to the SDK", async () => {
  const runtime = new ControllerRuntime("runtime-entry-guard");
  let clock = 99;
  let calls = 0;
  const ctx = runtime.context({ session: { prompt: async (_, options) => {
    calls++;
    assert.equal(options.before, undefined);
    assert(clock < 100);
  } } });
  const before = () => assert(clock < 100, "deadline reached before host entry");
  const queued = ctx.session.prompt({ sessionID: "ses_child" }, { before });
  clock = 100;
  await assert.rejects(queued, /deadline reached before host entry/);
  assert.equal(calls, 0);
  assert.deepEqual(runtime.pending("ses_child"), []);
  clock = 99;
  await ctx.session.prompt({ sessionID: "ses_child" }, { before });
  assert.equal(calls, 1);
});

test("per-request signals bound a title update even if the SDK ignores cancellation", async () => {
  const runtime = new ControllerRuntime("runtime-title-update", 1000);
  const entered = Promise.withResolvers();
  let sdkSignal;
  const ctx = runtime.context({ session: {
    update: async (_, { signal }) => {
      sdkSignal = signal;
      entered.resolve();
      return new Promise(() => {});
    },
  } });
  const abort = new AbortController();
  const updating = runtime.locked(() => ctx.session.update({ sessionID: "ses_root", title: "Swarm: Task" },
    { signal: abort.signal }));
  const rejected = assert.rejects(updating, /title deadline/);
  await entered.promise;
  abort.abort(new Error("title deadline"));
  await rejected;
  assert.equal(sdkSignal.aborted, true);
  assert.equal(await runtime.locked(async () => "released"), "released");
});

test("reload shares the queue, preempts old work and prevents late controller writes", async () => {
  const old = new ControllerRuntime("runtime-reload", 1000);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  const ctx = old.context({
    session: { get: async () => { entered.resolve(); return release.promise; } },
    storage: { set: async () => { writes++; } },
  });
  const running = old.locked(async () => {
    old.bind("run_original");
    try { await ctx.session.get({ sessionID: "ses_root" }); }
    catch { await ctx.storage.set("stale", true); }
  });
  const rejected = assert.rejects(running, /cancelled by the user/);
  await entered.promise;
  const reloaded = await import(`../lib/runtime.js?reload=${Date.now()}`);
  const next = new reloaded.ControllerRuntime("runtime-reload", 1000);
  next.interrupt("run_original");
  assert.equal(await next.locked(async () => "new controller"), "new controller");
  await rejected;
  release.resolve({});
  assert.equal(writes, 0);
});

test("unresolved admissions survive reload but clear only when the SDK call settles", async () => {
  const runtime = new ControllerRuntime("runtime-admission", 10);
  const release = Promise.withResolvers();
  const ctx = runtime.context({ session: { prompt: () => release.promise } });
  await assert.rejects(runtime.locked(() => ctx.session.prompt({ sessionID: "ses_child" })),
    /session.prompt timed out/);
  const next = new ControllerRuntime("runtime-admission");
  assert.deepEqual(next.pending("ses_child"), ["session.prompt"]);
  release.resolve({});
  await release.promise;
  await Promise.resolve();
  assert.deepEqual(next.pending("ses_child"), []);
});

test("a timed-out server interrupt stays fenced across reload until its underlying promise settles", async () => {
  const runtime = new ControllerRuntime("runtime-interrupt", 10);
  const release = Promise.withResolvers();
  const ctx = runtime.context({ session: { interrupt: () => release.promise } });
  await assert.rejects(runtime.locked(() => ctx.session.interrupt({ sessionID: "ses_child", resume: false })),
    /session.interrupt timed out/);
  const next = new ControllerRuntime("runtime-interrupt");
  assert.deepEqual(next.pending("ses_child"), ["session.interrupt"]);
  release.resolve();
  await release.promise;
  await Promise.resolve();
  assert.deepEqual(next.pending("ses_child"), []);
});

test("aborted queued work cannot run after the previous transaction completes", async () => {
  const runtime = new ControllerRuntime("runtime-queued");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = runtime.locked(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const abort = new AbortController();
  let ran = false;
  const second = runtime.locked(async () => { ran = true; }, abort.signal);
  const rejected = assert.rejects(second, /tool stopped/);
  abort.abort(new Error("tool stopped"));
  release.resolve();
  await first;
  await rejected;
  assert.equal(ran, false);
});

test("preemption binds to both the active run and its stop revision", async () => {
  const runtime = new ControllerRuntime("runtime-revision", 1000);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ctx = runtime.context({ session: { get: async () => { entered.resolve(); return release.promise; } } });
  const waiting = runtime.locked(async () => {
    runtime.bind("run_current", 4, "block_current");
    await ctx.session.get({ sessionID: "ses_root" });
  });
  const rejected = assert.rejects(waiting, /cancelled by the user/);
  await entered.promise;
  assert.equal(runtime.interrupt("run_current", 3), false);
  assert.equal(runtime.interrupt("run_other", 4), false);
  assert.equal(runtime.interrupt("run_current", 4, "block_old"), false);
  assert.equal(runtime.interrupt("run_current", 4, "block_current"), true);
  await rejected;
  release.resolve();
});

test("refreshing metadata cannot bind enrollment to a previous run", async () => {
  const runtime = new ControllerRuntime("runtime-enrollment-bind");
  await runtime.locked(async () => {
    runtime.bind(null);
    runtime.refreshBound("run_previous", 3, "old_block");
    assert.equal(runtime.interrupt("run_previous", 3), false);
    runtime.bind("run_new");
    runtime.refreshBound("run_new", 2, "new_block");
    assert.equal(runtime.interrupt("run_previous", 3), false);
  });
});
