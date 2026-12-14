import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

const name = "round-driver";
const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

const Config = z.object({
  enabled: z.boolean().default(true).description("Drive rounds; disable to stop all spawning."),
  autoStart: z.boolean().default(true).description("On activation, start one round if nothing is running."),
  titlePrefix: z.string().default("round").description("Display title prefix for sessions this driver creates."),
  prompt: z.string().default("").description("Inline first message for a spawned session (used when promptFile is empty)."),
  promptFile: z.string().default("").description("Path read at spawn time; its content becomes the first message."),
  cwd: z.string().default("").description("Working directory for spawned sessions (empty = Host default workspace)."),
  agentPreset: z.string().default("").description("Agent preset for spawned sessions (empty = Host default)."),
  maxConcurrent: z.number().step(1).min(1).max(8).default(1).description("Maximum managed sessions allowed to run at once."),
  spawnDelaySeconds: z.number().step(1).min(0).max(600).default(60).description("Delay before spawning after a round ends."),
  spawnOnAbort: z.boolean().default(false).description("Spawn a successor even when the round was stopped by the user."),
  ledgerPath: z.string().default("").description("JSONL spawn ledger; empty = <cwd>/.round-driver.jsonl or ~/.dsh/round-driver.jsonl."),
});

const SESSION_DIR = join(homedir(), ".dsh", "sessions");
const TURN = "turn/end";
const FIELDS = ["enabled", "autoStart", "titlePrefix", "prompt", "promptFile", "cwd", "agentPreset", "maxConcurrent", "spawnDelaySeconds", "spawnOnAbort", "ledgerPath"];

function pad(n) {
  return String(n).padStart(2, "0");
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function configPathFor(ledgerPath) {
  return resolve(dirname(ledgerPath), "round-driver.config.json");
}

function ledgerPathFor(config) {
  if (config.ledgerPath) return resolve(config.ledgerPath);
  if (config.cwd) return resolve(config.cwd, ".round-driver.jsonl");
  return join(homedir(), ".dsh", "round-driver.jsonl");
}

function loadConfig(config) {
  const path = configPathFor(ledgerPathFor(config));
  if (!existsSync(path)) return { ...config };
  try {
    return { ...config, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { ...config };
  }
}

function saveConfig(config, patch) {
  const merged = { ...config, ...patch };
  const path = configPathFor(ledgerPathFor(config));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(merged, null, 2));
  return merged;
}

function readLedger(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function sessionLogPath(sessionId) {
  const matches = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      if (entry === sessionId || entry.endsWith(sessionId)) {
        matches.push(full);
        continue;
      }
      if (depth < 1) walk(full, depth + 1);
    }
  };
  walk(SESSION_DIR, 0);
  const log = matches.map((directory) => join(directory, "session.v4.jsonl.zstd")).find((path) => existsSync(path));
  return log ?? null;
}

function readLog(logPath) {
  try {
    return execFileSync("zstd", ["-dc", logPath], { maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
  } catch {
    return "";
  }
}

function summarizeLog(logPath) {
  const text = readLog(logPath);
  let tokens = 0;
  let outputTokens = 0;
  let activeMs = 0;
  let turnStart = 0;
  let lastTurnEndAt = 0;
  const turns = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "turn/start") {
      turnStart = event.time;
      continue;
    }
    if (event.type === "turn/end") {
      lastTurnEndAt = event.time;
      if (turnStart && event.time > turnStart) {
        activeMs += event.time - turnStart;
        turns.push({ start: turnStart, end: event.time });
      }
      turnStart = 0;
      continue;
    }
    if (event.type === "assistant/message") {
      const usage = event.data?.usage;
      if (usage) {
        tokens += usage.inputTokens ?? 0;
        outputTokens += usage.outputTokens ?? 0;
      }
    }
  }
  return { tokens, outputTokens, activeMs, turns, lastTurnEndAt, active: turnStart > 0 };
}

function lastRoundTurn(logPath) {
  const summary = summarizeLog(logPath);
  return { active: summary.active, lastTurnEndAt: summary.lastTurnEndAt };
}

function apply(ctx, config) {
  const logger = ctx.logger;
  let current = loadConfig(config);
  const ledgerPath = ledgerPathFor(current);
  const managed = new Set(readLedger(ledgerPath).map((entry) => entry.sessionId));
  const turns = new Map();
  const usage = new Map();
  const turnStartAt = new Map();
  let timer = null;
  let pending = false;
  let disposed = false;

  const titleService = () => ctx.get("sessionTitle");
  const agentsService = () => ctx.get("agents");

  function logFor(sessionId) {
    const cached = usage.get(sessionId);
    const path = sessionLogPath(sessionId);
    if (!path) return cached?.summary ?? null;
    const mtime = statSync(path).mtimeMs;
    if (cached && cached.mtime === mtime) return cached.summary;
    const summary = summarizeLog(path);
    usage.set(sessionId, { mtime, summary });
    return summary;
  }

  function ledgerEntries() {
    return readLedger(ledgerPath);
  }

  function managedActive() {
    const agents = agentsService();
    const now = Date.now();
    const active = [];
    for (const sessionId of managed) {
      if (turns.has(sessionId)) {
        active.push(sessionId);
        continue;
      }
      const agent = agents?.get(sessionId);
      if (agent?.status === "running") {
        active.push(sessionId);
        continue;
      }
      const path = sessionLogPath(sessionId);
      if (!path) continue;
      const info = lastRoundTurn(path);
      if (info.active && now - info.lastTurnEndAt < 12 * 60 * 60 * 1000) active.push(sessionId);
    }
    return active;
  }

  function totals() {
    let tokens = 0;
    let outputTokens = 0;
    let activeMs = 0;
    let lastTurnEndAt = 0;
    for (const sessionId of managed) {
      const summary = logFor(sessionId);
      if (!summary) continue;
      tokens += summary.tokens;
      outputTokens += summary.outputTokens;
      activeMs += summary.activeMs;
      lastTurnEndAt = Math.max(lastTurnEndAt, summary.lastTurnEndAt);
    }
    const entries = ledgerEntries();
    const rounds = entries.length;
    const durations = entries
      .map((entry) => {
        const summary = logFor(entry.sessionId);
        return summary ? summary.activeMs : 0;
      })
      .filter((value) => value > 0);
    const avgRoundMs = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0;
    return { tokens, outputTokens, activeMs, lastTurnEndAt, rounds, avgRoundMs };
  }

  function readPrompt() {
    if (current.promptFile) return readFileSync(current.promptFile, "utf8");
    return current.prompt;
  }

  function appendLedger(entry) {
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");
    } catch (error) {
      logger.warn(`round-driver: ledger write failed: ${String(error)}`);
    }
  }

  async function spawn(parent) {
    if (disposed || pending) return;
    pending = true;
    try {
      const sessionId = `session-${randomUUID()}`;
      const controller = ctx.get("sessionController");
      await controller.create({
        sessionId,
        ...(current.cwd ? { cwd: current.cwd } : {}),
        ...(current.agentPreset ? { agentPreset: current.agentPreset } : {}),
      });
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved && "error" in resolved) throw resolved.error;
      const agent = resolved?.agent ?? agentsService()?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} not resolvable`);
      const title = `${current.titlePrefix} · ${formatLocal(new Date())}`;
      try {
        titleService()?.rename(agent.session, title);
      } catch (error) {
        logger.warn(`round-driver: title rename failed: ${String(error)}`);
      }
      if (current.cwd) {
        try {
          const registry = ctx.get("workspaceRegistry");
          const workspace = await registry?.resolveByPath(current.cwd);
          await workspace?.attachSession(sessionId);
        } catch (error) {
          logger.warn(`round-driver: workspace attach failed: ${String(error)}`);
        }
      }
      const text = readPrompt();
      if (!text.trim()) throw new Error("empty prompt");
      const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
      agent.followup(message);
      await ctx.sessions.flush(agent.session);
      managed.add(sessionId);
      appendLedger({ sessionId, parent: parent ?? null, at: Date.now() });
      logger.info(`round-driver: spawned ${sessionId} (parent ${parent ?? "none"})`);
    } catch (error) {
      logger.warn(`round-driver: spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      pending = false;
    }
  }

  function scheduleSpawn(parent) {
    if (!current.enabled || disposed || timer !== null || pending) return;
    timer = setTimeout(async () => {
      timer = null;
      if (disposed || !current.enabled) return;
      if (managedActive().length >= current.maxConcurrent) {
        logger.info("round-driver: gate busy, no spawn");
        return;
      }
      const last = ledgerEntries().at(-1);
      if (last && last.sessionId !== parent) return;
      await spawn(parent);
    }, Math.max(0, current.spawnDelaySeconds) * 1000);
  }

  ctx.effect(() => {
    ctx.on("session/event", (session, event) => {
      if (disposed || !managed.has(session.id)) return;
      if (event.type === "turn/start") {
        turns.set(session.id, true);
        turnStartAt.set(session.id, event.time ?? Date.now());
        return;
      }
      if (event.type === TURN) {
        turns.delete(session.id);
        turnStartAt.delete(session.id);
        usage.delete(session.id);
        const reason = event.data?.reason ?? {};
        if (reason.kind === "aborted" && !current.spawnOnAbort) return;
        if (managedActive().length >= current.maxConcurrent) return;
        scheduleSpawn(session.id);
        return;
      }
      if (event.type === "assistant/message") usage.delete(session.id);
    });
    ctx.on("agent/status", (agent, status) => {
      if (!agent || !managed.has(agent.id)) return;
      if (status === "idle" && !turns.has(agent.id)) {
        if (managedActive().length >= current.maxConcurrent) return;
        scheduleSpawn(agent.id);
      }
    });
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  }, "round-driver lifecycle");

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: "/round-driver/api/status",
      handler: (req, res) => {
        const entries = ledgerEntries();
        const status = {
          enabled: current.enabled,
          autoStart: current.autoStart,
          active: managedActive().length > 0,
          activeSession: managedActive()[0] ?? null,
          activeSessions: managedActive(),
          rounds: entries.length,
          lastSpawnAt: entries.at(-1)?.at ?? null,
          lastSpawnSession: entries.at(-1)?.sessionId ?? null,
          tokens: totals().tokens,
          outputTokens: totals().outputTokens,
          tokPerSec: totals().activeMs ? Math.round((totals().tokens / (totals().activeMs / 1000)) * 100) / 100 : 0,
          activeMs: totals().activeMs,
          avgRoundMs: totals().avgRoundMs,
          lastTurnEndAt: totals().lastTurnEndAt,
          nextRound: current.enabled ? "when a managed round ends" : "disabled",
          config: current,
          sessions: entries.map((entry) => {
            const summary = logFor(entry.sessionId);
            return {
              id: entry.sessionId,
              at: entry.at,
              active: managedActive().includes(entry.sessionId),
              lastEvent: summary ? (summary.active ? "turn/start" : "turn/end") : null,
              tokens: summary?.tokens ?? 0,
            };
          }),
        };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(status));
      },
    }));
  });

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: "/round-driver/api/config",
      handler: async (req, res) => {
        const reply = (status, body) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(body));
        };
        if (req.method !== "POST") {
          reply(405, { error: "method not allowed" });
          return;
        }
        const patch = {};
        try {
          const body = await readBody(req);
          const input = JSON.parse(body || "{}");
          for (const field of FIELDS) {
            if (!(field in input)) continue;
            if (field === "maxConcurrent" || field === "spawnDelaySeconds") patch[field] = Math.max(field === "maxConcurrent" ? 1 : 0, Math.floor(Number(input[field]) || 0));
            else if (field === "enabled" || field === "autoStart" || field === "spawnOnAbort") patch[field] = Boolean(input[field]);
            else if (typeof input[field] === "string") patch[field] = input[field];
          }
          current = saveConfig(current, patch);
          reply(200, { ok: true, config: current });
        } catch (error) {
          reply(400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }));
  });

  if (current.enabled && current.autoStart) {
    if (managedActive().length === 0) scheduleSpawn(ledgerEntries().at(-1)?.sessionId ?? null);
  }
}

function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectPromise);
  });
}

export { apply, inject, name, Config };
