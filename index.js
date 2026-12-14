/**
 * dsh-round-driver — event-driven session round chaining for DeepSeek Harness.
 *
 * When a session whose title starts with `titlePrefix` finishes a turn
 * (`turn/end`), the driver spawns a fresh session with the same title prefix,
 * hands it `prompt`/`promptFile` as its first message, and optionally attaches
 * it to `cwd`'s workspace. Sessions that do not match the prefix (interactive
 * chats, subagents) are never managed and never block a spawn.
 *
 * @module dsh-round-driver
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

export const name = "round-driver";
export const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

export const Config = z.object({
  enabled: z.boolean().default(true)
    .description("Whether the driver spawns rounds. Disable to stop all spawning."),
  autoStart: z.boolean().default(true)
    .description("On activation, spawn one round if no managed session is running."),
  titlePrefix: z.string().default("round")
    .description("Sessions whose title starts with this prefix are managed; the driver names every session it creates with it."),
  prompt: z.string().default("Continue the work from the previous session. Read the handoff files first.")
    .description("Inline first message for a spawned session, used when promptFile is empty."),
  promptFile: z.string().default("")
    .description("Path read at spawn time; its content becomes the first message."),
  cwd: z.string().default("")
    .description("Working directory for spawned sessions (empty: the Host default workspace)."),
  agentPreset: z.string().default("")
    .description("Agent preset for spawned sessions (empty: the Host default preset)."),
  maxConcurrent: z.number().step(1).min(1).max(8).default(1)
    .description("Maximum managed sessions allowed to run at once."),
  spawnDelaySeconds: z.number().step(1).min(0).max(600).default(60)
    .description("Delay before spawning a successor after a round ends."),
  spawnOnAbort: z.boolean().default(false)
    .description("Spawn a successor even when a round was stopped by the user."),
  ledgerPath: z.string().default("")
    .description("JSONL spawn ledger (empty: <cwd>/.round-driver.jsonl, else ~/.dsh/round-driver.jsonl)."),
});

function resolveLedgerPath(config) {
  if (config.ledgerPath) return resolve(config.ledgerPath);
  if (config.cwd) return resolve(config.cwd, ".round-driver.jsonl");
  return resolve(homedir(), ".dsh", "round-driver.jsonl");
}

function readLedger(path) {
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim());
    return lines.length ? JSON.parse(lines[lines.length - 1]) : undefined;
  } catch {
    return undefined;
  }
}

function writeLedger(path, entry) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + "\n");
}

function stamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function apply(ctx, config) {
  const logger = ctx.logger;
  const ledgerPath = resolveLedgerPath(config);
  let timer = null;
  let pending = false;
  let disposed = false;

  const titleOf = (session) => {
    try {
      return ctx.get("sessionTitle")?.get(session);
    } catch {
      return undefined;
    }
  };
  const isManaged = (session) => {
    const title = titleOf(session);
    return typeof title === "string" && title.startsWith(config.titlePrefix);
  };
  const managedAgents = () => {
    const agents = ctx.get("agents");
    return agents ? agents.list().filter((agent) => isManaged(agent.session)) : [];
  };
  const busyCount = (excludeId) =>
    managedAgents().filter((agent) => agent.status === "running" && agent.id !== excludeId).length;

  async function spawn(parent) {
    if (disposed || pending) return;
    pending = true;
    try {
      const text = config.promptFile ? readFileSync(config.promptFile, "utf8") : config.prompt;
      if (!text.trim()) throw new Error("empty first message");
      const sessionId = `session-${randomUUID()}`;
      const controller = ctx.get("sessionController");
      await controller.create({
        sessionId,
        ...(config.cwd ? { cwd: config.cwd } : {}),
        ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}),
      });
      const resolved = await controller.resolveAgent(sessionId);
      if (!resolved || "error" in resolved) throw resolved?.error ?? new Error("agent not resolvable");
      const agent = resolved.agent ?? ctx.get("agents")?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} is not resolvable`);
      try {
        ctx.get("sessionTitle")?.rename(agent.session, `${config.titlePrefix} · ${stamp(new Date())}`);
      } catch (error) {
        logger.warn(`round-driver: title failed: ${error}`);
      }
      if (config.cwd) {
        try {
          const workspace = await ctx.get("workspaceRegistry")?.resolveByPath(config.cwd);
          await workspace?.attachSession(sessionId);
        } catch (error) {
          logger.warn(`round-driver: workspace attach failed: ${error}`);
        }
      }
      agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
      await ctx.sessions.flush(agent.session);
      writeLedger(ledgerPath, { sessionId, parent: parent ?? null, at: Date.now() });
      logger.info(`round-driver: spawned ${sessionId} after ${parent ?? "none"}`);
    } catch (error) {
      logger.warn(`round-driver: spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      pending = false;
    }
  }

  function scheduleSpawn(parent) {
    if (disposed || !config.enabled || timer !== null || pending) return;
    timer = setTimeout(async () => {
      timer = null;
      if (disposed || !config.enabled) return;
      if (busyCount(parent) >= config.maxConcurrent) {
        logger.info("round-driver: gate busy, no spawn");
        return;
      }
      const ledger = readLedger(ledgerPath);
      if (ledger && ledger.sessionId !== parent) return;
      await spawn(parent);
    }, config.spawnDelaySeconds * 1000);
  }

  ctx.effect(() => {
    const off = ctx.on("session/event", (session, event) => {
      if (disposed || !isManaged(session)) return;
      if (event.type !== "turn/end") return;
      const reason = event.data?.reason ?? {};
      if (reason.kind === "aborted" && !config.spawnOnAbort) {
        logger.info(`round-driver: ${session.id} stopped by user, no successor`);
        return;
      }
      if (busyCount(session.id) >= config.maxConcurrent) return;
      scheduleSpawn(session.id);
    });
    return () => {
      disposed = true;
      off();
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  }, "round-driver lifecycle");

  if (config.enabled && config.autoStart) {
    const ledger = readLedger(ledgerPath);
    const fresh = !ledger || Date.now() - ledger.at > 60_000;
    if (managedAgents().length === 0 && fresh) scheduleSpawn(ledger?.sessionId ?? null);
  }
}
