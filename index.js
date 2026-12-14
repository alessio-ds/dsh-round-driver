import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

/** Stable Cordis plugin name. */
export const name = "round-driver";

/** Services required before the plugin can drive rounds. */
export const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

/**
 * Plugin configuration. Every field is generic: nothing in this plugin knows
 * what the rounds are for. `promptFile`/`prompt` supplies the first message of
 * a spawned session, and `titlePrefix` decides which sessions are managed.
 */
export const Config = z.object({
  enabled: z.boolean().default(true).description("Drive rounds; false pauses spawning."),
  autoStart: z.boolean().default(true).description("Start one round when the plugin loads and no managed round is running."),
  titlePrefix: z.string().default("round").description("Only sessions whose title starts with this prefix are managed; the driver titles every session it creates with it."),
  prompt: z.string().default("").description("Inline first message for a spawned session (used when promptFile is empty)."),
  promptFile: z.string().default("").description("File read at spawn time; its content becomes the first message."),
  cwd: z.string().default("").description("Working directory for spawned sessions (empty = Host default workspace)."),
  agentPreset: z.string().default("").description("Agent preset for spawned sessions (empty = Host default)."),
  maxConcurrent: z.number().step(1).min(1).max(8).default(1).description("Maximum managed sessions allowed to run at once."),
  spawnDelaySeconds: z.number().step(1).min(0).max(600).default(60).description("Delay before spawning a successor after a round ends."),
  spawnOnAbort: z.boolean().default(false).description("Spawn a successor even when the user stopped the round."),
  ledgerPath: z.string().default("").description("JSONL spawn ledger; empty = <cwd>/.round-driver.jsonl or ~/.dsh/round-driver.jsonl."),
});

function pad(value) {
  return String(value).padStart(2, "0");
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function resolveLedgerPath(config) {
  if (config.ledgerPath) return resolve(config.ledgerPath);
  if (config.cwd) return resolve(config.cwd, ".round-driver.jsonl");
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  return resolve(home, ".dsh", "round-driver.jsonl");
}

function foldTitle(events) {
  let title;
  for (const event of events) {
    if (event?.type === "session/title" && typeof event.data?.title === "string") title = event.data.title;
  }
  return title;
}

function apply(ctx, config) {
  const logger = ctx.logger;
  const ledger = resolveLedgerPath(config);
  const stats = {
    rounds: 0,
    lastSpawnAt: null,
    lastSpawnSession: null,
    tokens: 0,
    outputTokens: 0,
    activeMs: 0,
    turns: new Map(),
  };
  const pendingJobs = new Map();
  let timer = null;
  let pending = false;
  let disposed = false;

  function readLedger() {
    const entries = [];
    try {
      if (!existsSync(ledger)) return entries;
      for (const line of readFileSync(ledger, "utf8").splitlines()) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          continue;
        }
      }
    } catch (error) {
      logger.warn(`round-driver: ledger read failed: ${String(error)}`);
    }
    return entries;
  }

  const initial = readLedger();
  stats.rounds = initial.length;
  if (initial.length > 0) {
    const last = initial[initial.length - 1];
    stats.lastSpawnAt = last.at ?? null;
    stats.lastSpawnSession = last.sessionId ?? null;
  }

  function appendLedger(entry) {
    try {
      mkdirSync(dirname(ledger), { recursive: true });
      appendFileSync(ledger, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      logger.warn(`round-driver: ledger write failed: ${String(error)}`);
    }
  }

  const titleService = () => ctx.get("sessionTitle");
  const agentsService = () => ctx.get("agents");

  function titleOf(session) {
    try {
      return titleService()?.get(session) ?? foldTitle(session.snapshotEvents());
    } catch {
      return undefined;
    }
  }

  function isManaged(session) {
    const title = titleOf(session);
    return typeof title === "string" && title.startsWith(config.titlePrefix);
  }

  function managedLive() {
    const agents = agentsService();
    if (!agents) return [];
    return agents.list().filter((agent) => isManaged(agent.session));
  }

  function managedBusy() {
    return managedLive().filter((agent) => agent.status === "running");
  }

  function hasPendingJobs(session) {
    if ((pendingJobs.get(session.id)?.size ?? 0) > 0) return true;
    try {
      const jobs = ctx.sessions?.jobs?.(session) ?? [];
      return jobs.some((job) => job.status === "running" || job.status === "pending");
    } catch {
      return false;
    }
  }

  function readPrompt() {
    if (config.promptFile) return readFileSync(config.promptFile, "utf8");
    return config.prompt;
  }

  async function spawn(parent) {
    if (disposed || pending) return;
    pending = true;
    try {
      const sessionId = `session-${randomUUID()}`;
      const controller = ctx.get("sessionController");
      await controller.create({
        sessionId,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}),
      });
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved && "error" in resolved) throw resolved.error;
      const agent = resolved?.agent ?? agentsService()?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} is not resolvable`);
      const title = `${config.titlePrefix} · ${formatLocal(new Date())}`;
      try {
        titleService()?.rename(agent.session, title);
      } catch (error) {
        logger.warn(`round-driver: title rename failed: ${String(error)}`);
      }
      if (config.cwd) {
        try {
          const registry = ctx.get("workspaceRegistry");
          const workspace = await registry?.resolveByPath(config.cwd);
          await workspace?.attachSession(sessionId);
        } catch (error) {
          logger.warn(`round-driver: workspace attach failed: ${String(error)}`);
        }
      }
      const text = readPrompt();
      if (!text || !text.trim()) throw new Error("empty prompt (set prompt or promptFile)");
      const message = createUserMessage({
        content: [{ type: "text", text }],
        source: { kind: "user" },
      });
      agent.followup(message);
      await ctx.sessions.flush(agent.session);
      stats.rounds += 1;
      stats.lastSpawnAt = Date.now();
      stats.lastSpawnSession = sessionId;
      appendLedger({ sessionId, parent: parent ?? null, at: Date.now() });
      logger.info(`round-driver: spawned ${sessionId} (parent ${parent ?? "none"})`);
    } catch (error) {
      logger.warn(`round-driver: spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      pending = false;
    }
  }

  function scheduleSpawn(parent) {
    if (!config.enabled || disposed || timer !== null || pending) return;
    const delay = Math.max(0, config.spawnDelaySeconds) * 1000;
    timer = setTimeout(async () => {
      timer = null;
      if (disposed || !config.enabled) return;
      if (managedBusy().length >= config.maxConcurrent) return;
      if (parent && hasPendingJobs({ id: parent })) {
        logger.info(`round-driver: ${parent} still has running jobs, not spawning`);
        return;
      }
      const last = readLedger().at(-1);
      if (last && last.sessionId !== parent) return;
      await spawn(parent);
    }, delay);
  }

  ctx.on("session/event", (session, event) => {
    if (disposed || !isManaged(session)) return;
    if (event.type === "job/registered") {
      const jobs = pendingJobs.get(session.id) ?? new Set();
      jobs.add(event.data?.jobId ?? "unknown");
      pendingJobs.set(session.id, jobs);
      return;
    }
    if (event.type === "job/settled") {
      const jobs = pendingJobs.get(session.id);
      jobs?.delete(event.data?.jobId ?? "unknown");
      return;
    }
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
    const reason = event.data?.reason ?? {};
    if (reason.kind === "aborted" && !config.spawnOnAbort) {
      logger.info(`round-driver: ${session.id} aborted, not spawning`);
      return;
    }
    if (managedBusy().length >= config.maxConcurrent) return;
    scheduleSpawn(session.id);
  });

  ctx.effect(() => () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }, "round-driver lifecycle");

  // Status route for the client page: same-origin, no CORS, no dashboard.
  if (typeof ctx.inject === "function") ctx.inject(["webServer"], (webCtx) => {
    const handler = (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD" });
        res.end();
        return;
      }
      const busy = managedBusy();
      const tokPerSec =
        stats.activeMs > 0 ? Math.round((stats.outputTokens / stats.activeMs) * 1000 * 10) / 10 : 0;
      const payload = {
        enabled: config.enabled,
        active: busy.length > 0,
        activeSession: busy[0]?.session.id ?? null,
        rounds: stats.rounds,
        lastSpawnAt: stats.lastSpawnAt,
        lastSpawnSession: stats.lastSpawnSession,
        tokens: stats.tokens,
        outputTokens: stats.outputTokens,
        tokPerSec,
        nextRound: busy.length > 0 ? "about 60 s after the active round ends" : "when a managed round ends",
      };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(payload));
    };
    webCtx.effect(
      () => webCtx.webServer.register({ kind: "exact", path: "/round-driver/api/status", handler }),
      "round-driver: status route",
    );
  });

  if (config.enabled && config.autoStart) {
    if (managedLive().length === 0) scheduleSpawn(stats.lastSpawnSession ?? null);
  }
}

export { apply };
