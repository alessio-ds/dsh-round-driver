/**
 * dsh-round-driver — event-driven round chaining for DeepSeek Harness.
 *
 * Watches the Host's session events. When a managed round (a session whose
 * title starts with `titlePrefix`) finishes a turn with no background jobs
 * still pending, it spawns a fresh session with the configured prompt and
 * closes the old one. A round keeps running across several turns while its
 * background jobs are alive; the driver only chains at the real end.
 *
 * Configuration lives in the profile patch (`cordis.patch.yml`), or in the
 * Plugins page of the Web UI, which renders this plugin's `Config` schema.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

const name = "round-driver";
const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .description("Master switch. Off pauses the driver; no round is spawned until it is on again."),
  autoStart: z
    .boolean()
    .default(true)
    .description("Spawn one round when the plugin activates and no managed round is live."),
  titlePrefix: z
    .string()
    .default("round")
    .description("Only sessions whose title starts with this prefix are managed; every spawned session is named with it."),
  prompt: z
    .string()
    .default("")
    .description("Inline first message for a spawned session (used when promptFile is empty)."),
  promptFile: z
    .string()
    .default("")
    .description("File read at spawn time; its content becomes the first message. Empty means use prompt."),
  cwd: z
    .string()
    .default("")
    .description("Working directory for spawned sessions; empty uses the Host default workspace."),
  agentPreset: z
    .string()
    .default("")
    .description("Agent preset for spawned sessions; empty uses the Host default."),
  maxConcurrent: z
    .number()
    .step(1)
    .min(1)
    .max(8)
    .default(1)
    .description("Maximum managed rounds allowed to run at once."),
  spawnDelaySeconds: z
    .number()
    .step(1)
    .min(0)
    .max(600)
    .default(60)
    .description("Seconds to wait after a round ends before spawning its successor."),
  spawnOnAbort: z
    .boolean()
    .default(false)
    .description("Spawn a successor even when the round was stopped by the user."),
  ledgerPath: z
    .string()
    .default("")
    .description("JSONL spawn ledger; empty means <cwd>/.round-driver.jsonl, else ~/.dsh/round-driver.jsonl."),
});

function ledgerPath(config) {
  if (config.ledgerPath) return config.ledgerPath;
  if (config.cwd) return join(config.cwd, ".round-driver.jsonl");
  return join(homedir(), ".dsh", "round-driver.jsonl");
}

function titleOf(session, titleService) {
  try {
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
    let title;
    for (const event of events) {
      if (event && event.type === "session/title" && event.data && typeof event.data.title === "string") {
        title = event.data.title;
      }
    }
    if (typeof title === "string") return title;
  } catch {
    /* fall through to the title service */
  }
  try {
    return titleService()?.get(session);
  } catch {
    return undefined;
  }
}

function apply(ctx, config) {
  const logger = ctx.logger;
  const titleService = () => ctx.sessionTitle ?? ctx.get("sessionTitle");
  const agentsService = () => ctx.agents ?? ctx.get("agents");
  const jobsBySession = new Map();
  let timer = null;
  let pending = false;
  let disposed = false;

  function jobsOf(sessionId) {
    let jobs = jobsBySession.get(sessionId);
    if (!jobs) {
      jobs = new Set();
      jobsBySession.set(sessionId, jobs);
    }
    return jobs;
  }

  function isManaged(session) {
    const title = titleOf(session, titleService);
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

  function lastLedgerEntry() {
    try {
      const lines = readFileSync(ledgerPath(config), "utf8").trim().split("\n");
      const last = lines[lines.length - 1];
      return last ? JSON.parse(last) : undefined;
    } catch {
      return undefined;
    }
  }

  function appendLedger(entry) {
    try {
      const path = ledgerPath(config);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify(entry) + "\n");
    } catch (error) {
      logger.warn(`round-driver: ledger write failed: ${String(error)}`);
    }
  }

  function stamp() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }

  async function spawn(parent) {
    if (disposed || pending) return;
    pending = true;
    try {
      const sessionId = `session-${randomUUID()}`;
      const controller = ctx.sessionController ?? ctx.get("sessionController");
      if (!controller) throw new Error("sessionController is unavailable");
      await controller.create({
        sessionId,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}),
      });
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved && resolved.error) throw resolved.error;
      const agent = resolved?.agent ?? agentsService()?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} is not resolvable`);
      const title = `${config.titlePrefix} · ${stamp()}`;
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
      const text = config.promptFile ? readFileSync(config.promptFile, "utf8") : config.prompt;
      if (!text.trim()) throw new Error("empty prompt: set prompt or promptFile");
      agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
      await ctx.sessions.flush(agent.session);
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
    timer = setTimeout(() => {
      timer = null;
      if (disposed || !config.enabled) return;
      if (managedBusy().length >= config.maxConcurrent) {
        logger.info("round-driver: a managed round is still busy; no spawn");
        return;
      }
      const last = lastLedgerEntry();
      if (last && last.sessionId !== parent) return;
      void spawn(parent);
    }, Math.max(0, config.spawnDelaySeconds) * 1000);
  }

  ctx.effect(() => {
    const onEvent = (session, event) => {
      if (disposed || !isManaged(session)) return;
      const type = event && event.type;
      const data = event && event.data;
      if (type === "job/registered" && data && data.jobId) {
        jobsOf(session.id).add(data.jobId);
        return;
      }
      if (type === "job/settled" && data && data.jobId) {
        jobsOf(session.id).delete(data.jobId);
        return;
      }
      if (type !== "turn/end") return;
      const reason = (data && data.reason) || {};
      if (reason.kind === "aborted" && !config.spawnOnAbort) {
        logger.info(`round-driver: ${session.id} aborted; no successor`);
        return;
      }
      const jobs = jobsOf(session.id);
      if (jobs.size > 0) {
        logger.info(`round-driver: ${session.id} still has ${jobs.size} pending job(s); no spawn yet`);
        return;
      }
      scheduleSpawn(session.id);
    };
    ctx.on("session/event", onEvent);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  }, "round-driver lifecycle");

  if (config.enabled && config.autoStart) {
    const last = lastLedgerEntry();
    const fresh = !last || Date.now() - last.at > 60_000;
    if (managedBusy().length === 0 && fresh) scheduleSpawn(last?.sessionId ?? null);
  }
}

export { Config, apply, inject, name };
