import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.js";

function makeCtx() {
  const handlers = [];
  const created = [];
  const agents = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn) {
      handlers.push({ event, fn });
      return () => {};
    },
    effect(fn) {
      return fn();
    },
    get(service) {
      if (service === "agents") {
        return {
          get: (id) => agents.find((agent) => agent.id === id),
          list: () => agents,
        };
      }
      if (service === "sessionController") {
        return {
          create: async (opts) => {
            const agent = {
              id: opts.sessionId,
              session: { id: opts.sessionId, title: undefined },
              status: "idle",
              followup() {},
            };
            agents.push(agent);
            created.push(opts);
            return agent;
          },
          resolveAgent: async (id) => ({ agent: agents.find((agent) => agent.id === id) }),
        };
      }
      if (service === "sessionTitle") {
        return {
          get: (session) => session.title,
          rename: (session, title) => {
            session.title = title;
          },
        };
      }
      return undefined;
    },
    sessions: { flush: async () => {} },
  };
  return { ctx, handlers, created, agents };
}

const config = (overrides) => ({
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
  ledgerPath: join(mkdtempSync(join(tmpdir(), "rd-")), "ledger.jsonl"),
  ...overrides,
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function handler(handlers) {
  return handlers.find((entry) => entry.event === "session/event").fn;
}

test("spawns a successor after a managed round ends", async () => {
  const { ctx, handlers, created, agents } = makeCtx();
  const cfg = config();
  apply(ctx, cfg);
  handler(handlers)({ id: "session-a", title: "round · 1" }, {
    type: "turn/end",
    data: { reason: { kind: "completed" } },
  });
  await wait(50);
  assert.equal(created.length, 1);
  assert.ok(agents[0].session.title.startsWith("round"));
  assert.match(readFileSync(cfg.ledgerPath, "utf8"), /"parent":"session-a"/);
});

test("does not spawn after an aborted round", async () => {
  const { ctx, handlers, created } = makeCtx();
  apply(ctx, config());
  handler(handlers)({ id: "session-a", title: "round · 1" }, {
    type: "turn/end",
    data: { reason: { kind: "aborted" } },
  });
  await wait(50);
  assert.equal(created.length, 0);
});

test("ignores sessions outside the title prefix", async () => {
  const { ctx, handlers, created } = makeCtx();
  apply(ctx, config());
  handler(handlers)({ id: "session-chat", title: "a normal chat" }, {
    type: "turn/end",
    data: { reason: { kind: "completed" } },
  });
  await wait(50);
  assert.equal(created.length, 0);
});

test("respects maxConcurrent", async () => {
  const { ctx, handlers, created, agents } = makeCtx();
  agents.push({
    id: "session-running",
    session: { id: "session-running", title: "round · 0" },
    status: "running",
    followup() {},
  });
  apply(ctx, config());
  handler(handlers)({ id: "session-b", title: "round · 2" }, {
    type: "turn/end",
    data: { reason: { kind: "completed" } },
  });
  await wait(50);
  assert.equal(created.length, 0);
});
