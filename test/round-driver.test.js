import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";

function makeHarness() {
  const handlers = new Map();
  const spawns = [];
  const agents = [];
  const titles = new Map();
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
    webServer: { register: () => () => {} },
    get(name) {
      if (name === "agents") {
        return { get: (id) => agents.find((agent) => agent.id === id), list: () => agents };
      }
      if (name === "sessionController") {
        return {
          create: async (options) => {
            spawns.push(options);
            const session = { id: options.sessionId, snapshotEvents: () => [] };
            agents.push({ id: options.sessionId, session, status: "idle", followup() {} });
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
  return { ctx, handlers, spawns, agents, titles };
}

function managedSession(id, title) {
  return { id, snapshotEvents: () => [{ type: "session/title", data: { title } }] };
}

function config(ledgerPath, overrides = {}) {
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
    ledgerPath,
    ...overrides,
  };
}

function ledgerPath() {
  return join(mkdtempSync(join(tmpdir(), "round-driver-")), "ledger.jsonl");
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

test("spawns a successor when a managed round ends a turn", async () => {
  const harness = makeHarness();
  const path = ledgerPath();
  apply(harness.ctx, config(path));
  const session = managedSession("s1", "round · 2026-01-01 00:00");
  harness.handlers.get("session/event")(session, { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
  assert.match(harness.titles.get(harness.spawns[0].sessionId), /^round · /);
});

test("ignores unmanaged sessions", async () => {
  const harness = makeHarness();
  apply(harness.ctx, config(ledgerPath()));
  const session = managedSession("s1", "a chat about code");
  harness.handlers.get("session/event")(session, { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("waits for pending jobs before spawning", async () => {
  const harness = makeHarness();
  const path = ledgerPath();
  apply(harness.ctx, config(path));
  const session = managedSession("s1", "round · 2026-01-01 00:00");
  const emit = harness.handlers.get("session/event");
  emit(session, { type: "job/registered", data: { jobId: "job-1" } });
  emit(session, { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
  emit(session, { type: "job/settled", data: { jobId: "job-1" } });
  emit(session, { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 1);
});

test("does not spawn after a user abort by default", async () => {
  const harness = makeHarness();
  apply(harness.ctx, config(ledgerPath()));
  const session = managedSession("s1", "round · 2026-01-01 00:00");
  harness.handlers.get("session/event")(session, { type: "turn/end", data: { reason: { kind: "aborted" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("respects maxConcurrent", async () => {
  const harness = makeHarness();
  apply(harness.ctx, config(ledgerPath()));
  harness.agents.push({ id: "busy", session: managedSession("busy", "round · busy"), status: "running" });
  const session = managedSession("s1", "round · 2026-01-01 00:00");
  harness.handlers.get("session/event")(session, { type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();
  assert.equal(harness.spawns.length, 0);
});

test("serves a status route for the client page", async () => {
  const harness = makeHarness();
  const routes = [];
  harness.ctx.webServer = { register: (route) => { routes.push(route); return () => {}; } };
  apply(harness.ctx, config(ledgerPath()));
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, "/round-driver/api/status");
  let body = "";
  const res = {
    writeHead() {},
    end(chunk) { body = chunk; },
  };
  routes[0].handler({ method: "GET" }, res);
  const json = JSON.parse(body);
  assert.equal(json.enabled, true);
  assert.equal(json.active, false);
  assert.equal(json.rounds, 0);
  assert.equal(typeof json.tokens, "number");
  assert.equal(typeof json.tokPerSec, "number");
});

test("client registers a config form and a sidebar page", async () => {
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
  assert.ok(names.includes("plugins.row.config"));
  assert.ok(names.includes("sidebar.panellist"));
  assert.ok(names.includes("main"));
  assert.equal(registered.find((entry) => entry.name === "plugins.row.config").key, "dsh-round-driver#include:round-driver");
});
