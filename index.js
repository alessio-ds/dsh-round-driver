import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

/** Stable Cordis plugin name. */
export const name = "round-driver";

/** Services required before the plugin can drive rounds. */
export const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

/**
 * Plugin configuration. Generic: nothing here knows what the rounds are for.
 * `promptFile`/`prompt` supplies the first message of a spawned session.
 */
export const Config = z.object({
  enabled: z.boolean().default(true).description("Drive rounds; false pauses spawning."),
  autoStart: z.boolean().default(true).description("Start one round when the plugin loads and no managed round is running."),
  titlePrefix: z.string().default("round").description("Title given to spawned sessions; also used by the page to label them."),
  prompt: z.string().default("").description("Inline first message for a spawned session (used when promptFile is empty)."),
  promptFile: z.string().default("").description("File read at spawn time; its content becomes the first message."),
  cwd: z.string().default("").description("Working directory for spawned sessions (empty = Host default workspace)."),
  agentPreset: z.string().default("").description("Agent preset for spawned sessions (empty = Host default)."),
  maxConcurrent: z.number().step(1).min(1).max(8).default(1).description("Maximum managed sessions allowed to run at once."),
  spawnDelaySeconds: z.number().step(1).min(0).max(600).default(60).description("Delay before spawning a successor after a round ends."),
  spawnOnAbort: z.boolean().default(false).description("Spawn a successor even when the user stopped the round."),
  ledgerPath: z.string().default("").description("JSONL spawn ledger; empty = <cwd>/.round-driver.jsonl or ~/.dsh/round-driver.jsonl."),
});

const FIELD_NAMES = [
  "enabled", "autoStart", "titlePrefix", "prompt", "promptFile", "cwd", "agentPreset",
  "maxConcurrent", "spawnDelaySeconds", "spawnOnAbort", "ledgerPath",
];
const BOOL_FIELDS = new Set(["enabled", "autoStart", "spawnOnAbort"]);
const NUM_FIELDS = new Set(["maxConcurrent", "spawnDelaySeconds"]);

function coerce(field, value) {
  if (BOOL_FIELDS.has(field)) return Boolean(value);
  if (NUM_FIELDS.has(field)) {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`${field} must be a number`);
    if (field === "maxConcurrent" && (number < 1 || number > 8)) throw new Error("maxConcurrent must be 1-8");
    if (field === "spawnDelaySeconds" && (number < 0 || number > 600)) throw new Error("spawnDelaySeconds must be 0-600");
    return number;
  }
  return String(value ?? "");
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function resolveLedgerPath(config) {
  if (config.ledgerPath) return resolve(config.ledgerPath);
  if (config.cwd) return resolve(config.cwd, ".round-driver.jsonl");
  return resolve(homedir(), ".dsh", "round-driver.jsonl");
}

function configFileFor(ledgerPath) {
  return resolve(dirname(ledgerPath), "round-driver.config.json");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readLedger(path) {
  const entries = [];
  try {
    if (!existsSync(path)) return entries;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
  } catch {
    return entries;
  }
  return entries;
}

function sessionsRoot() {
  const home = process.env.DSH_HOME ?? resolve(homedir(), ".dsh");
  return resolve(home, "sessions");
}

function sessionLogPath(sessionId) {
  const root = sessionsRoot();
  try {
    for (const workspace of readdirSync(root)) {
      const candidate = join(root, workspace, sessionId, "session.v4.jsonl.zstd");
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function apply(ctx, config) {
  const logger = ctx.logger;
  const ledgerPath = resolveLedgerPath(config);
  const configPath = configFileFor(ledgerPath);
  const overrides = readJson(configPath) ?? {};
  const current = { ...config, ...overrides };
  const stats = {
    tokens: 0,
    outputTokens: 0,
    activeMs: 0,
    turns: new Map(),
    lastTurnEndAt: null,
  };
  const managed = new Set(readLedger(ledgerPath).map((entry) => entry.sessionId).filter(Boolean));
  const logCache = new Map();
  let timer = null;
  let pending = false;
  let disposed = false;

  function persistConfig() {
    try {
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, `${JSON.stringify(current, null, 2)}\n`);
      return true;
    } catch (error) {
      logger.warn(`round-driver: config write failed: ${String(error)}`);
      return false;
    }
  }

  function appendLedger(entry) {
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      logger.warn(`round-driver: ledger write failed: ${String(error)}`);
    }
  }

  function lastRoundTurn(sessionId) {
    const path = sessionLogPath(sessionId);
    if (!path) return { active: false, lastType: null };
    let mtime = 0;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      return { active: false, lastType: null };
    }
    const cached = logCache.get(sessionId);
    if (cached && cached.mtime === mtime) return cached;
    let lastType = null;
    let lastStart = -1;
    let lastEnd = -1;
    try {
      const raw = execFileSync("zstd", ["-dc", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      let index = 0;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        lastType = event.type ?? lastType;
        if (event.type === "turn/start") lastStart = index;
        if (event.type === "turn/end") lastEnd = index;
        index += 1;
      }
    } catch {
      return { active: false, lastType: null };
    }
    const result = { mtime, active: lastStart > lastEnd, lastType };
    logCache.set(sessionId, result);
    return result;
  }

  function managedActive() {
    const active = [];
    for (const sessionId of managed) {
      if (stats.turns.has(sessionId)) {
        active.push(sessionId);
        continue;
      }
      if (lastRoundTurn(sessionId).active) active.push(sessionId);
    }
    return active;
  }

  function readPrompt() {
    if (current.promptFile) return readFileSync(current.promptFile, "utf8");
    return current.prompt;
  }

  async function spawn(parent) {
    if (disposed || pending || !current.enabled) return;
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
      const agent = resolved?.agent ?? ctx.get("agents")?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} is not resolvable`);
      const title = `${current.titlePrefix} · ${formatLocal(new Date())}`;
      try {
        ctx.get("sessionTitle")?.rename(agent.session, title);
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
      if (!text || !text.trim()) throw new Error("empty prompt (set prompt or promptFile)");
      agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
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
      if (managedActive().length >= current.maxConcurrent) return;
      const last = readLedger(ledgerPath).at(-1);
      if (last && last.sessionId !== parent) return;
      await spawn(parent);
    }, Math.max(0, current.spawnDelaySeconds) * 1000);
  }

  ctx.on("session/event", (session, event) => {
    if (disposed || !managed.has(session.id)) return;
    if (event.type === "assistant/message") {
      const usage = event.data?.usage;
      if (usage) {
        stats.tokens += usage.totalTokens ?? 0;
        stats.outputTokens += usage.outputTokens ?? 0;
      }
      return;
    }
    if (event.type === "turn/start") {
      stats.turns.set(session.id, Date.now());
      return;
    }
    if (event.type !== "turn/end") return;
    const started = stats.turns.get(session.id);
    if (started !== undefined) {
      stats.activeMs += Date.now() - started;
      stats.turns.delete(session.id);
    }
    stats.lastTurnEndAt = Date.now();
    const reason = event.data?.reason ?? {};
    if (reason.kind === "aborted" && !current.spawnOnAbort) return;
    if (managedActive().length >= current.maxConcurrent) return;
    scheduleSpawn(session.id);
  });

  ctx.effect(() => () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }, "round-driver lifecycle");

  if (typeof ctx.inject === "function") ctx.inject(["webServer"], (webCtx) => {
    const send = (res, status, payload) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(payload));
    };

    const status = (res) => {
      const active = managedActive();
      const tokPerSec = stats.activeMs > 0 ? Math.round((stats.outputTokens / stats.activeMs) * 1000 * 10) / 10 : 0;
      const ledger = readLedger(ledgerPath);
      const rounds = ledger.length;
      const last = ledger.at(-1);
      send(res, 200, {
        enabled: current.enabled,
        autoStart: current.autoStart,
        active: active.length > 0,
        activeSession: active[0] ?? null,
        activeSessions: active,
        rounds,
        lastSpawnAt: last?.at ?? null,
        lastSpawnSession: last?.sessionId ?? null,
        tokens: stats.tokens,
        outputTokens: stats.outputTokens,
        tokPerSec,
        activeMs: stats.activeMs,
        avgRoundMs: rounds > 0 ? Math.round(stats.activeMs / rounds) : 0,
        lastTurnEndAt: stats.lastTurnEndAt,
        nextRound: active.length > 0 ? `about ${current.spawnDelaySeconds} s after the active round ends` : "when a managed round ends",
        config: current,
        sessions: [...managed].slice(-10).map((sessionId) => ({
          id: sessionId,
          active: active.includes(sessionId),
          lastEvent: lastRoundTurn(sessionId).lastType,
        })),
      });
    };

    const readBody = (req) => new Promise((resolveBody) => {
      let size = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 65536) {
          req.destroy();
          resolveBody(undefined);
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch {
          resolveBody(undefined);
        }
      });
      req.on("error", () => resolveBody(undefined));
    });

    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: "/round-driver/api/status",
      handler: (req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return;
        }
        status(res);
      },
    }), "round-driver: status route");

    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: "/round-driver/api/config",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const body = await readBody(req);
        if (!body || typeof body !== "object") return send(res, 400, { error: "invalid JSON body" });
        const patch = {};
        try {
          for (const field of FIELD_NAMES) {
            if (body[field] === undefined) continue;
            patch[field] = coerce(field, body[field]);
          }
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        for (const field of FIELD_NAMES) if (patch[field] !== undefined) current[field] = patch[field];
        persistConfig();
        if (!current.enabled && timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        return send(res, 200, { ok: true, config: current });
      },
    }), "round-driver: config route");
  });

  if (current.enabled && current.autoStart) {
    const active = managedActive();
    if (active.length === 0) {
      const last = readLedger(ledgerPath).at(-1);
      scheduleSpawn(last?.sessionId ?? null);
    }
  }
}

export { apply };
