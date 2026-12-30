import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, Config } from "../index.js";

function makeHarness() {
  const handlers = new Map();
  const spawns = [];
  const agents = [];
  const titles = new Map();
  const routes = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    effect(callback) {
      return callback() ?? (() => {});
    },
    inject(names, callback) {
      return callback(this);
    },
    webServer: { register: (route) => { routes.push(route); return () => {}; } },
    get(name) {
      if (name === "agents") {
        return { get: (id) => agents.find((agent) => agent.id === id), list: () => agents };
      }
      if (name === "sessionController") {
        return {
          create: async (options) => {
            spawns.push(options);
            const session = { id: options.sessionId, snapshotEvents: () => [] };
            const agent = { id: options.sessionId, session, status: "idle", followups: [], followup(message) { this.followups.push(message); } };
            agents.push(agent);
            return {};
          },
          resolveAgent: async (id) => ({ agent: agents.find((agent) => agent.id === id) }),
        };
      }
      if (name === "sessionTitle") {
        return { get: (session) => titles.get(session.id), rename: (session, title) => titles.set(session.id, title) };
      }
      return undefined;
    },
    sessions: { flush: async () => {} },
  };
  return { ctx, handlers, spawns, agents, titles, routes };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "round-driver-"));
}

function config(dir, overrides = {}) {
  return {
    enabled: true,
    autoStart: false,
    titlePrefix: "round",
    prompt: "go",
    promptFile: "",
    cwd: "",
    agentPreset: "",
    maxConcurrent: 1,
    spawnDelaySeconds: 0,
    spawnOnAbort: false,
    ledgerPath: join(dir, "ledger.jsonl"),
    configFile: join(dir, "config.json"),
    ...overrides,
  };
}

function seedLedger(dir, ids) {
  writeFileSync(join(dir, "ledger.jsonl"), ids.map((sessionId) => JSON.stringify({ sessionId, parent: null, at: 1 })).join("\n") + "\n");
}

function session(id) {
  return { id, snapshotEvents: () => [] };
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function handler(harness, event) {
  return harness.handlers.get(event);
}

test("spawns a successor after a ledger-managed round ends", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
  assert.match(harness.titles.get(harness.spawns[0].sessionId), /^round · /);
  assert.match(readFileSync(join(dir, "ledger.jsonl"), "utf8"), /"parent":"s1"/);
});

test("ignores sessions that are not in the ledger", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("chat"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("does not spawn after a user abort by default", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "aborted" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("respects maxConcurrent while another managed round is running", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1", "s2"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s2"), { type: "turn/start", data: { turn: 1 } });
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("runs another round when maxConcurrent is 2 and one round ends", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1", "s2"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { maxConcurrent: 2 }));
  handler(harness, "session/event")(session("s2"), { type: "turn/start", data: { turn: 1 } });
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
  assert.match(readFileSync(join(dir, "ledger.jsonl"), "utf8"), /"parent":"s1"/);
});

test("autoStart tops up to maxConcurrent when one round is still running", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  const live = fakeAgent(harness, "s1", { status: "running" });
  assert.ok(live);
  apply(harness.ctx, config(dir, { autoStart: true, maxConcurrent: 2 }));
  handler(harness, "session/event")(session("s1"), { type: "turn/start", data: { turn: 1 } });
  await tick();
  assert.equal(harness.spawns.length, 1);
});

test("config schema allows up to 10 concurrent rounds", () => {
  const cfg = Config({ enabled: true, chains: [{ id: "x", maxConcurrent: 10 }] });
  assert.equal(cfg.chains[0].maxConcurrent, 10);
});

test("autoStart spawns one round when nothing is running", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { autoStart: true }));
  await tick();
  assert.equal(harness.spawns.length, 1);
});

test("serves status with config, rounds and sessions", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  const route = harness.routes.find((entry) => entry.path === "/round-driver/api/status");
  assert.ok(route);
  let body = "";
  route.handler({ method: "GET" }, { writeHead() {}, end(chunk) { body = chunk; } });
  const json = JSON.parse(body);
  assert.equal(json.enabled, true);
  assert.equal(json.rounds, 1);
  assert.equal(json.chains[0].titlePrefix, "round");
  assert.deepEqual(json.chains[0].sessions.map((entry) => entry.id), ["s1"]);
});

test("saves config overrides to the plugin config file", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  const route = harness.routes.find((entry) => entry.path === "/round-driver/api/config");
  assert.ok(route);
  const listeners = {};
  const req = {
    method: "POST",
    on(event, fn) { listeners[event] = fn; },
    destroy() {},
  };
  let body = "";
  const res = { writeHead() {}, end(chunk) { body = chunk; } };
  const done = route.handler(req, res);
  listeners.data(Buffer.from(JSON.stringify({ enabled: false, chains: [{ id: "x", titlePrefix: "x", maxConcurrent: 2 }] })));
  listeners.end();
  await done;
  const json = JSON.parse(body);
  assert.equal(json.ok, true);
  assert.equal(json.config.enabled, false);
  assert.equal(json.config.chains[0].titlePrefix, "x");
  assert.equal(json.config.chains[0].maxConcurrent, 2);
  const stored = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.equal(stored.enabled, false);
  assert.equal(stored.chains[0].titlePrefix, "x");
  assert.ok(existsSync(join(dir, "config.json")));
});

async function postConfig(harness, body) {
  const route = harness.routes.find((entry) => entry.path === "/round-driver/api/config");
  assert.ok(route);
  const listeners = {};
  const req = { method: "POST", on(event, fn) { listeners[event] = fn; }, destroy() {} };
  let out = "";
  const res = { writeHead() {}, end(chunk) { out = chunk; } };
  const done = route.handler(req, res);
  listeners.data(Buffer.from(JSON.stringify(body)));
  listeners.end();
  await done;
  return JSON.parse(out);
}

function statusOf(harness) {
  const route = harness.routes.find((entry) => entry.path === "/round-driver/api/status");
  assert.ok(route);
  let out = "";
  route.handler({ method: "GET" }, { writeHead() {}, end(chunk) { out = chunk; } });
  return JSON.parse(out);
}

function llmOutage(message = '503 "acp-proxy failure: connect-refused <private-host>:8888 (circuit open, next probe +45s)"') {
  return { type: "turn/end", data: { reason: { kind: "error", error: { message, code: "SERVER" } } } };
}

test("pauses spawning when a round fails because the LLM server is unreachable, and resumes when ticked", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), llmOutage());
  await tick();
  assert.equal(harness.spawns.length, 0);
  let status = statusOf(harness);
  assert.equal(status.outagePaused, true);
  assert.equal(status.keepSpawningOnOutage, false);
  assert.match(status.outage.message, /connect-refused/);
  const result = await postConfig(harness, { keepSpawningOnOutage: true });
  assert.equal(result.ok, true);
  await tick();
  assert.equal(harness.spawns.length, 1);
  status = statusOf(harness);
  assert.equal(status.outagePaused, false);
  assert.equal(status.keepSpawningOnOutage, true);
  const stored = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.equal(stored.keepSpawningOnOutage, true);
});

test("still spawns after an ordinary error", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "error", error: { message: "boom", code: "SERVER" } } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
  assert.equal(statusOf(harness).outagePaused, false);
});

test("keeps spawning through an outage when the box is already ticked", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { keepSpawningOnOutage: true }));
  handler(harness, "session/event")(session("s1"), llmOutage());
  await tick();
  assert.equal(harness.spawns.length, 1);
  assert.equal(statusOf(harness).outagePaused, false);
});

test("a successful turn clears an outage pause so auto-continue recovery resumes the chain", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), llmOutage());
  await tick();
  assert.equal(harness.spawns.length, 0);
  assert.equal(statusOf(harness).outagePaused, true);
  // auto-continue retried the same session and it completed once the proxy was back
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(statusOf(harness).outagePaused, false);
  assert.equal(harness.spawns.length, 1);
});

test("outage retry delay is configurable and persisted", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  const result = await postConfig(harness, { outageRetrySeconds: 120 });
  assert.equal(result.ok, true);
  assert.equal(result.config.outageRetrySeconds, 120);
  assert.equal(statusOf(harness).outageRetrySeconds, 120);
  const stored = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.equal(stored.outageRetrySeconds, 120);
});

test("a persisted outage pause survives reload and blocks autoStart until ticked", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const first = makeHarness();
  apply(first.ctx, config(dir));
  handler(first, "session/event")(session("s1"), llmOutage());
  await tick();
  assert.equal(first.spawns.length, 0);
  const second = makeHarness();
  apply(second.ctx, config(dir, { autoStart: true }));
  await tick();
  assert.equal(second.spawns.length, 0);
  assert.equal(statusOf(second).outagePaused, true);
  await postConfig(second, { keepSpawningOnOutage: true });
  await tick();
  assert.equal(second.spawns.length, 1);
  assert.equal(statusOf(second).outagePaused, false);
});

test("client registers the sidebar page and the row config", async () => {
  const registered = [];
  globalThis.window = { __ModuleLoader__: { load: (spec) => { globalThis.__spec = spec; } } };
  await import("../client.js");
  const exports = globalThis.__spec.factory(() => ({}));
  assert.deepEqual(Object.keys(exports), ["inject", "apply"]);
  exports.apply({
    slots: {
      inject: (name, callback) => callback(),
      register: (options) => { registered.push(options); return () => {}; },
    },
  });
  const names = registered.map((entry) => entry.name);
  assert.ok(names.includes("sidebar.panellist"));
  assert.ok(names.includes("main"));
});

test("monitor command output spawns a session with the alert appended, and no auto-chain follows", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { autoStart: true, monitorCommand: "echo ALERT_FROM_MONITOR", monitorIntervalSeconds: 1 }));
  assert.equal(await waitFor(() => harness.spawns.length === 1), true);
  const agent = harness.agents.find((entry) => entry.id === harness.spawns[0].sessionId);
  const text = agent.followups.map((message) => JSON.stringify(message)).join("\n");
  assert.match(text, /go/);
  assert.match(text, /ALERT_FROM_MONITOR/);
  const chain = statusOf(harness).chains[0];
  assert.equal(chain.monitor.code, 0);
  assert.match(chain.monitor.output, /ALERT_FROM_MONITOR/);
  handler(harness, "session/event")(session(harness.spawns[0].sessionId), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
});

test("monitor command with no output does not spawn and is exposed in status", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { autoStart: true, monitorCommand: "true", monitorIntervalSeconds: 1 }));
  assert.equal(await waitFor(() => statusOf(harness).chains[0].monitor !== null), true);
  await tick();
  assert.equal(harness.spawns.length, 0);
  const chain = statusOf(harness).chains[0];
  assert.equal(chain.monitor.code, 0);
  assert.equal(chain.monitor.output, "");
  assert.equal(chain.monitorCommand, "true");
  assert.equal(chain.monitorIntervalSeconds, 1);
});

test("a monitor command killed at its timeout with no output stays quiet", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir, { autoStart: true, monitorCommand: "sleep 30", monitorIntervalSeconds: 1 }));
  assert.equal(await waitFor(() => statusOf(harness).chains[0].monitor !== null, 6000), true);
  await tick();
  assert.equal(harness.spawns.length, 0);
  const chain = statusOf(harness).chains[0];
  assert.equal(chain.monitor.code, -1);
  assert.equal(chain.monitor.output, "");
});

test("config POST saves monitor fields and status exposes them", async () => {
  const dir = tempDir();
  const harness = makeHarness();
  apply(harness.ctx, config(dir));
  const result = await postConfig(harness, { chains: [{ id: "m", enabled: true, prompt: "go", cwd: dir, monitorCommand: "echo hi", monitorIntervalSeconds: 5, ledgerPath: join(dir, "ledger.jsonl") }] });
  assert.equal(result.ok, true);
  assert.equal(result.config.chains[0].monitorCommand, "echo hi");
  assert.equal(result.config.chains[0].monitorIntervalSeconds, 5);
  const chain = statusOf(harness).chains[0];
  assert.equal(chain.monitorCommand, "echo hi");
  assert.equal(chain.monitorIntervalSeconds, 5);
  assert.equal(chain.monitor, null);
});

function fakeAgent(harness, id, { status = "idle", events = [], header = undefined } = {}) {
  const agent = {
    id,
    status,
    session: { id, header, snapshotEvents: () => events },
    followups: [],
    followup(message) { this.followups.push(message); },
  };
  harness.agents.push(agent);
  return agent;
}

test("holds the successor while the round still has a running background job", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  fakeAgent(harness, "s1", { status: "idle" });
  const liveJobs = [{ id: "j1", owner: "s1", status: "running" }];
  const baseGet = harness.ctx.get.bind(harness.ctx);
  harness.ctx.get = (name) => (name === "jobs" ? { list: () => liveJobs } : baseGet(name));
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
  liveJobs[0].status = "completed";
  handler(harness, "agent/status")({ agent: harness.agents[0], status: "idle" });
  await tick();
  assert.equal(harness.spawns.length, 1);
});

test("holds the successor while a previous round has a running subagent descendant", async () => {
  const dir = tempDir();
  seedLedger(dir, ["s1"]);
  const harness = makeHarness();
  fakeAgent(harness, "s1", { status: "idle" });
  const child = fakeAgent(harness, "critic-1", { status: "running", header: { origin: "subagent", parentSession: "s1" } });
  apply(harness.ctx, config(dir));
  handler(harness, "session/event")(session("s1"), { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
  child.status = "idle";
  handler(harness, "agent/status")({ agent: harness.agents[0], status: "idle" });
  await tick();
  assert.equal(harness.spawns.length, 1);
});
