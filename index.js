import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";

const name = "round-driver";
const inject = ["agents", "sessions", "sessionController", "sessionTitle"];

const Chain = z.object({
  id: z.string().default("default"),
  enabled: z.boolean().default(true),
  titlePrefix: z.string().default("round"),
  promptFile: z.string().default(""),
  prompt: z.string().default(""),
  cwd: z.string().default(""),
  agentPreset: z.string().default(""),
  maxConcurrent: z.number().step(1).min(1).max(10).default(1),
  spawnDelaySeconds: z.number().step(1).min(0).max(600).default(60),
  spawnOnAbort: z.boolean().default(false),
  monitorCommand: z.string().default("").description("Shell command (bash -lc in cwd) run periodically; non-empty output spawns a fresh session with the output appended to the prompt. When set, this chain only spawns on monitor output (no autoStart, no spawn after turn end)."),
  monitorIntervalSeconds: z.number().step(1).min(1).max(86400).default(60).description("Seconds between monitor command runs."),
  ledgerPath: z.string().default(""),
});

const Config = z.object({
  enabled: z.boolean().default(true).description("Global switch; off stops every chain."),
  autoStart: z.boolean().default(true).description("On activation, start one round per idle chain."),
  stateDir: z.string().default("").description("Directory for ledgers; empty = ~/.local/state/dsh-round-driver."),
  configFile: z.string().default("").description("Where overrides are saved; empty = ~/.config/dsh-round-driver/config.json."),
  keepSpawningOnOutage: z.boolean().default(false).description("Keep spawning rounds when a round fails because the LLM server is unreachable (503 connect-refused / acp-proxy failure). Default false pauses spawning; tick to resume and keep spawning through outages."),
  outageRetrySeconds: z.number().step(1).min(1).max(86400).default(300).description("While paused on an LLM outage, probe the model again after this many seconds (one spawn attempt) instead of waiting for a manual tick. A successful turn also clears the pause."),
  chains: z.array(Chain).default([]).description("Independent round chains, one per workspace/prompt."),
});

const SESSION_DIR = join(homedir(), ".dsh", "sessions");
const CHAIN_FIELDS = ["id", "enabled", "titlePrefix", "promptFile", "prompt", "cwd", "agentPreset", "maxConcurrent", "spawnDelaySeconds", "spawnOnAbort", "monitorCommand", "monitorIntervalSeconds", "ledgerPath"];
const ledgerCache = new Map();
const LOG_INDEX_TTL_MS = 15000;
let logIndex = { at: 0, map: new Map() };

function pad(n) {
  return String(n).padStart(2, "0");
}

function formatLocal(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultStateDir() {
  return join(homedir(), ".local", "state", "dsh-round-driver");
}

function defaultConfigFile() {
  return join(homedir(), ".config", "dsh-round-driver", "config.json");
}

function normalizeConfig(raw) {
  const config = { ...raw };
  config.stateDir = config.stateDir || defaultStateDir();
  config.configFile = config.configFile || defaultConfigFile();
  if (!Array.isArray(config.chains) || config.chains.length === 0) {
    if (raw.titlePrefix || raw.promptFile || raw.ledgerPath) {
      config.chains = [{
        id: "default",
        enabled: raw.enabled ?? true,
        titlePrefix: raw.titlePrefix ?? "round",
        promptFile: raw.promptFile ?? "",
        prompt: raw.prompt ?? "",
        cwd: raw.cwd ?? "",
        agentPreset: raw.agentPreset ?? "",
        maxConcurrent: raw.maxConcurrent ?? 1,
        spawnDelaySeconds: raw.spawnDelaySeconds ?? 60,
        spawnOnAbort: raw.spawnOnAbort ?? false,
        monitorCommand: raw.monitorCommand ?? "",
        monitorIntervalSeconds: raw.monitorIntervalSeconds ?? 60,
        ledgerPath: raw.ledgerPath ?? "",
      }];
    } else {
      config.chains = [];
    }
  }
  return config;
}

function loadConfig(loaderConfig) {
  const base = normalizeConfig(loaderConfig);
  if (!existsSync(base.configFile)) return base;
  try {
    return normalizeConfig({ ...base, ...JSON.parse(readFileSync(base.configFile, "utf8")) });
  } catch {
    return base;
  }
}

function saveConfig(config) {
  mkdirSync(dirname(config.configFile), { recursive: true });
  writeFileSync(config.configFile, JSON.stringify(config, null, 2));
  return config;
}

function ledgerFor(chain, config) {
  if (chain.ledgerPath) return resolve(chain.ledgerPath);
  return join(config.stateDir, chain.id || "default", "ledger.jsonl");
}

function readLedger(path) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  const hit = ledgerCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;
  const entries = readFileSync(path, "utf8")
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
  ledgerCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

// One cheap directory scan yields every session's log path; lookups are then
// O(1) instead of a full ~1,300-dir walk per ledger entry (the status endpoint
// walks the whole ledger several times per request).
function buildLogIndex() {
  const map = new Map();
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
      const log = join(full, "session.v4.jsonl.zstd");
      if (existsSync(log)) map.set(entry, log);
      if (depth < 1) walk(full, depth + 1);
    }
  };
  walk(SESSION_DIR, 0);
  return map;
}

function refreshLogIndex() {
  logIndex = { at: Date.now(), map: buildLogIndex() };
}

function findLogPath(sessionId) {
  const exact = logIndex.map.get(sessionId);
  if (exact) return exact;
  for (const [name, path] of logIndex.map) {
    if (name.endsWith(sessionId)) return path;
  }
  return null;
}

function sessionLogPath(sessionId) {
  if (Date.now() - logIndex.at > LOG_INDEX_TTL_MS) refreshLogIndex();
  let found = findLogPath(sessionId);
  if (found) return found;
  // A brand-new session just appeared: refresh at most once every 2 s.
  if (Date.now() - logIndex.at > 2000) {
    refreshLogIndex();
    found = findLogPath(sessionId);
  }
  return found;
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
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (!line.includes('"turn/start"') && !line.includes('"turn/end"') && !line.includes('"assistant/message"')) continue;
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
      if (turnStart && event.time > turnStart) activeMs += event.time - turnStart;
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
  return { tokens, outputTokens, activeMs, lastTurnEndAt, active: turnStart > 0 };
}

function apply(ctx, loaderConfig) {
  const logger = ctx.logger;
  let config = loadConfig(loaderConfig);
  const turnState = new Map();
  const usage = new Map();
  const chainBySession = new Map();
  const timers = new Map();
  const pending = new Set();
  const monitorTimers = new Map();
  const monitorState = new Map();
  let disposed = false;
  let usageSaveTimer = null;
  let topUpTimer = null;

  // Persistent per-session summary cache: on a plugin reload, unchanged logs
  // are not decompressed + re-parsed again (the old in-memory cache died with
  // the plugin and made the first status request re-read every session log).
  const summaryCacheFile = () => join(config.stateDir, "summary_cache.json");
  function loadSummaryCache() {
    try {
      const raw = JSON.parse(readFileSync(summaryCacheFile(), "utf8"));
      if (!raw || typeof raw !== "object" || !raw.sessions) return;
      for (const [sessionId, entry] of Object.entries(raw.sessions)) {
        if (entry && typeof entry === "object" && entry.summary) usage.set(sessionId, entry);
      }
    } catch {}
  }
  function saveSummaryCache() {
    try {
      mkdirSync(config.stateDir, { recursive: true });
      const sessions = {};
      for (const [sessionId, entry] of usage) sessions[sessionId] = entry;
      writeFileSync(summaryCacheFile(), JSON.stringify({ generatedAt: Date.now(), sessions }));
    } catch (error) {
      logger.warn(`round-driver: summary cache write failed: ${String(error)}`);
    }
  }
  function scheduleUsageSave() {
    if (usageSaveTimer) return;
    usageSaveTimer = setTimeout(() => {
      usageSaveTimer = null;
      saveSummaryCache();
    }, 2000);
    if (typeof usageSaveTimer.unref === "function") usageSaveTimer.unref();
  }
  loadSummaryCache();

  const titleService = () => ctx.get("sessionTitle");
  const agentsService = () => ctx.get("agents");

  // LLM server outage circuit breaker. When a managed round ends with an
  // acp-proxy connect-refused / circuit-open error the driver pauses spawning
  // and remembers the pause in <stateDir>/outage.json, so a reload or autoStart
  // does not spawn another empty session. Ticking keepSpawningOnOutage in the
  // page clears the pause and resumes (and keeps spawning through outages).
  const outageFile = () => join(config.stateDir, "outage.json");
  function readOutage() {
    try {
      return JSON.parse(readFileSync(outageFile(), "utf8"));
    } catch {
      return null;
    }
  }
  function writeOutage(info) {
    try {
      mkdirSync(dirname(outageFile()), { recursive: true });
      writeFileSync(outageFile(), JSON.stringify(info, null, 2));
    } catch (error) {
      logger.warn(`round-driver: outage state write failed: ${String(error)}`);
    }
  }
  function clearOutage() {
    try {
      unlinkSync(outageFile());
    } catch {}
  }
  function outagePaused() {
    return !config.keepSpawningOnOutage && Boolean(readOutage());
  }
  function isLlmOutage(reason) {
    if (!reason || reason.kind !== "error") return false;
    const message = String(reason.error?.message ?? reason.message ?? "");
    return /connect-refused|acp-proxy failure|circuit open|ECONNREFUSED/i.test(message);
  }

  function refreshIndex() {
    chainBySession.clear();
    for (const chain of config.chains) {
      for (const entry of readLedger(ledgerFor(chain, config))) chainBySession.set(entry.sessionId, chain.id);
    }
  }

  function logFor(sessionId) {
    const cached = usage.get(sessionId);
    const path = sessionLogPath(sessionId);
    if (!path) return cached?.summary ?? null;
    let st;
    try {
      st = statSync(path);
    } catch {
      return cached?.summary ?? null;
    }
    if (cached && cached.path === path && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.summary;
    const summary = summarizeLog(path);
    usage.set(sessionId, { path, mtimeMs: st.mtimeMs, size: st.size, summary });
    scheduleUsageSave();
    return summary;
  }

  function chainFor(sessionId) {
    const id = chainBySession.get(sessionId);
    return config.chains.find((chain) => chain.id === id) ?? null;
  }

  function managedActive(chain) {
    const agents = agentsService();
    const now = Date.now();
    const active = [];
    // Hoist the O(agents) + O(jobs) lookups out of the per-ledger-entry loop.
    const subParents = runningSubagentParents();
    let jobList = null;
    const jobs = jobsService();
    if (jobs && typeof jobs.list === "function") {
      try {
        jobList = jobs.list() ?? [];
      } catch {
        jobList = [];
      }
    }
    for (const entry of readLedger(ledgerFor(chain, config))) {
      const sessionId = entry.sessionId;
      if (turnState.has(sessionId)) {
        active.push(sessionId);
        continue;
      }
      const agent = agents?.get(sessionId);
      if (agent?.status === "running") {
        active.push(sessionId);
        continue;
      }
      const summary = logFor(sessionId);
      if (summary?.active && now - summary.lastTurnEndAt < 12 * 60 * 60 * 1000) {
        active.push(sessionId);
        continue;
      }
      // A round is not done while it still has harness-owned work that will
      // wake it with an inbox message: an unsettled background job or a
      // running subagent descendant (e.g. the round-end critic spawned with
      // the async `subagent` tool). Spawning a successor now would overlap
      // two hunter rounds; hold until that work settles and its follow-up
      // turn has ended.
      if ((jobList && jobList.some((job) => job && job.owner === sessionId && (job.status === "running" || job.status === "stopping"))) || (agent && hasPendingInbox(agent))) {
        active.push(sessionId);
        continue;
      }
      if (subParents.has(sessionId)) active.push(sessionId);
    }
    return active;
  }

  // Session ids that have at least one running subagent descendant (computed
  // once per managedActive call instead of once per ledger entry).
  function runningSubagentParents() {
    const agents = agentsService();
    if (!agents || typeof agents.list !== "function") return new Set();
    let list;
    try {
      list = agents.list();
    } catch {
      return new Set();
    }
    if (!Array.isArray(list)) return new Set();
    const byId = new Map(list.map((agent) => [agent?.id, agent]));
    const parents = new Set();
    for (const agent of list) {
      if (!agent || agent.status !== "running") continue;
      const visited = new Set([agent.id]);
      let header = agent.session?.header;
      while (header && header.origin === "subagent" && header.parentSession && !visited.has(header.parentSession)) {
        parents.add(header.parentSession);
        visited.add(header.parentSession);
        header = byId.get(header.parentSession)?.session?.header;
      }
    }
    return parents;
  }

  function jobsService() {
    try {
      return (typeof ctx.get === "function" ? ctx.get("jobs") : undefined) ?? ctx.jobs ?? null;
    } catch {
      return null;
    }
  }

  // A session that still owns a running/stopping background job will be woken
  // by its completion notice when the job settles; a successor spawned before
  // that would overlap two rounds. The jobs registry is authoritative (an
  // interrupted job is settled on teardown), unlike raw session-log events.
  function hasActiveJobs(sessionId) {
    const jobs = jobsService();
    if (!jobs || typeof jobs.list !== "function") return false;
    try {
      const list = jobs.list() ?? [];
      return list.some((job) => job && job.owner === sessionId && (job.status === "running" || job.status === "stopping"));
    } catch {
      return false;
    }
  }

  // An unconsumed next-turn inbox splice (e.g. a subagent's completion notice
  // that has arrived but whose turn has not started yet) also means the
  // session is about to wake.
  function hasPendingInbox(agent) {
    const session = agent?.session;
    if (!session || typeof session.snapshotEvents !== "function") return false;
    try {
      const events = session.snapshotEvents() ?? [];
      let inboxPending = false;
      for (const event of events) {
        if (!event || event.type !== "agent/inbox/spliced" || event.data?.target !== "next-turn") continue;
        if (Array.isArray(event.data?.inserted) && event.data.inserted.length > 0) inboxPending = true;
        else if ((event.data?.removedCount ?? 0) > 0 || Array.isArray(event.data?.inserted)) inboxPending = false;
      }
      return inboxPending;
    } catch {
      return false;
    }
  }

  function hasRunningSubagentDescendant(sessionId) {
    const agents = agentsService();
    if (!agents || typeof agents.list !== "function") return false;
    let list;
    try {
      list = agents.list();
    } catch {
      return false;
    }
    if (!Array.isArray(list)) return false;
    const byId = new Map(list.map((agent) => [agent?.id, agent]));
    for (const agent of list) {
      if (!agent || agent.status !== "running") continue;
      const visited = new Set([agent.id]);
      let header = agent.session?.header;
      while (header && header.origin === "subagent" && header.parentSession && !visited.has(header.parentSession)) {
        if (header.parentSession === sessionId) return true;
        visited.add(header.parentSession);
        header = byId.get(header.parentSession)?.session?.header;
      }
    }
    return false;
  }

  function chainTotals(chain) {
    let tokens = 0;
    let outputTokens = 0;
    let activeMs = 0;
    let lastTurnEndAt = 0;
    let durations = 0;
    let durationSum = 0;
    const entries = readLedger(ledgerFor(chain, config));
    for (const entry of entries) {
      const summary = logFor(entry.sessionId);
      if (!summary) continue;
      tokens += summary.tokens;
      outputTokens += summary.outputTokens;
      activeMs += summary.activeMs;
      lastTurnEndAt = Math.max(lastTurnEndAt, summary.lastTurnEndAt);
      if (summary.activeMs > 0) {
        durations += 1;
        durationSum += summary.activeMs;
      }
    }
    return {
      tokens,
      outputTokens,
      activeMs,
      lastTurnEndAt,
      avgRoundMs: durations ? Math.round(durationSum / durations) : 0,
      rounds: entries.length,
    };
  }

  function readPrompt(chain) {
    if (chain.promptFile) return readFileSync(chain.promptFile, "utf8");
    return chain.prompt;
  }

  function appendLedger(chain, entry) {
    try {
      const path = ledgerFor(chain, config);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify(entry) + "\n");
    } catch (error) {
      logger.warn(`round-driver: ledger write failed: ${String(error)}`);
    }
  }

  async function spawn(chain, parent, extraText = "") {
    if (disposed || pending.has(chain.id)) return;
    pending.add(chain.id);
    try {
      const sessionId = `session-${randomUUID()}`;
      const controller = ctx.get("sessionController");
      await controller.create({
        sessionId,
        ...(chain.cwd ? { cwd: chain.cwd } : {}),
        ...(chain.agentPreset ? { agentPreset: chain.agentPreset } : {}),
      });
      const resolved = await controller.resolveAgent(sessionId);
      if (resolved && "error" in resolved) throw resolved.error;
      const agent = resolved?.agent ?? agentsService()?.get(sessionId);
      if (!agent) throw new Error(`agent ${sessionId} not resolvable`);
      try {
        titleService()?.rename(agent.session, `${chain.titlePrefix} · ${formatLocal(new Date())}`);
      } catch (error) {
        logger.warn(`round-driver: title rename failed: ${String(error)}`);
      }
      if (chain.cwd) {
        try {
          const registry = ctx.get("workspaceRegistry");
          const workspace = await registry?.resolveByPath(chain.cwd);
          await workspace?.attachSession(sessionId);
        } catch (error) {
          logger.warn(`round-driver: workspace attach failed: ${String(error)}`);
        }
      }
      const parts = [String(readPrompt(chain) ?? "").trim(), String(extraText ?? "").trim()].filter(Boolean);
      const text = parts.join("\n\n");
      if (!text.trim()) throw new Error("empty prompt");
      const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
      agent.followup(message);
      await ctx.sessions.flush(agent.session);
      const triggeredByMonitor = Boolean(String(extraText ?? "").trim());
      appendLedger(chain, { sessionId, parent: parent ?? null, at: Date.now(), ...(triggeredByMonitor ? { trigger: "monitor" } : {}) });
      chainBySession.set(sessionId, chain.id);
      logger.info(`round-driver: spawned ${sessionId} for chain ${chain.id} (parent ${parent ?? "none"}${triggeredByMonitor ? ", monitor" : ""})`);
    } catch (error) {
      logger.warn(`round-driver: spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      pending.delete(chain.id);
    }
  }

  function scheduleSpawn(chain, parent) {
    if (chain.monitorCommand) return;
    if (!config.enabled || !chain.enabled || disposed || timers.has(chain.id) || pending.has(chain.id) || outagePaused()) return;
    timers.set(chain.id, setTimeout(async () => {
      timers.delete(chain.id);
      if (disposed || !config.enabled || !chain.enabled || outagePaused()) return;
      if (managedActive(chain).length >= chain.maxConcurrent) return;
      await spawn(chain, parent);
    }, Math.max(0, chain.spawnDelaySeconds) * 1000));
  }

  function monitorIntervalOf(chain) {
    const value = Number(chain.monitorIntervalSeconds ?? 60);
    return Number.isFinite(value) ? Math.min(86400, Math.max(1, Math.floor(value))) : 60;
  }

  function runMonitorCommand(chain) {
    return new Promise((resolvePromise) => {
      try {
        execFile("bash", ["-lc", chain.monitorCommand], {
          cwd: chain.cwd || undefined,
          timeout: Math.min(300000, Math.max(2000, monitorIntervalOf(chain) * 1000)),
          maxBuffer: 1024 * 1024,
        }, (error, stdout, stderr) => {
          resolvePromise({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        });
      } catch (error) {
        resolvePromise({ error, stdout: "", stderr: "" });
      }
    });
  }

  function scheduleMonitor(chain) {
    if (disposed || !config.enabled || !chain.enabled || !chain.monitorCommand) return;
    if (monitorTimers.has(chain.id)) return;
    const timer = setTimeout(() => {
      monitorTimers.delete(chain.id);
      void monitorCycle(chain);
    }, monitorIntervalOf(chain) * 1000);
    monitorTimers.set(chain.id, timer);
    timer.unref?.();
  }

  function scheduleMonitors() {
    for (const chain of config.chains) {
      if (chain.monitorCommand) scheduleMonitor(chain);
    }
  }

  function clearMonitorTimers() {
    for (const timer of monitorTimers.values()) clearTimeout(timer);
    monitorTimers.clear();
  }

  async function monitorCycle(chain) {
    try {
      if (disposed || !config.enabled || !chain.enabled || !chain.monitorCommand || outagePaused()) return;
      if (pending.has(chain.id) || timers.has(chain.id)) return;
      const startedAt = Date.now();
      const result = await runMonitorCommand(chain);
      let output = [String(result.stdout ?? "").trim(), String(result.stderr ?? "").trim()].filter(Boolean).join("\n");
      // A monitor that is quiet until its timeout is normal (lead_monitor.py
      // checks and sleeps); only a real failure should wake a session.
      if (!output && result.error && !result.error.killed) output = `monitor command failed: ${result.error.message || String(result.error)}`;
      if (output.length > 4000) output = `${output.slice(0, 4000)}\n…`;
      const code = result.error ? (typeof result.error.code === "number" ? result.error.code : -1) : 0;
      monitorState.set(chain.id, { at: startedAt, doneAt: Date.now(), code, output });
      if (disposed || !output) return;
      if (managedActive(chain).length >= chain.maxConcurrent) return;
      const last = readLedger(ledgerFor(chain, config)).at(-1);
      await spawn(chain, last?.sessionId ?? null, `--- monitor alert (${formatLocal(new Date())}) ---\n${output}\n--- end monitor alert ---`);
    } catch (error) {
      logger.warn(`round-driver: monitor failed for chain ${chain.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      scheduleMonitor(chain);
    }
  }

  ctx.effect(() => {
    ctx.on("session/event", (session, event) => {
      const chain = chainFor(session.id);
      if (!chain || disposed) return;
      if (event.type === "turn/start") {
        turnState.set(session.id, true);
        return;
      }
      if (event.type === "turn/end") {
        turnState.delete(session.id);
        usage.delete(session.id);
        const reason = event.data?.reason ?? {};
        // A non-outage turn/end proves the model is reachable again (for
        // example the auto-continue plugin's in-session retry succeeded while
        // this chain was paused): clear the circuit breaker so the chain can
        // resume without a manual tick.
        if (!isLlmOutage(reason) && readOutage()) clearOutage();
        if (reason.kind === "aborted" && !chain.spawnOnAbort) return;
        if (isLlmOutage(reason) && !config.keepSpawningOnOutage) {
          writeOutage({
            at: Date.now(),
            chainId: chain.id,
            sessionId: session.id,
            message: String(reason.error?.message ?? reason.message ?? ""),
          });
          const timer = timers.get(chain.id);
          if (timer) {
            clearTimeout(timer);
            timers.delete(chain.id);
          }
          logger.warn(`round-driver: LLM server unreachable; paused spawning for chain ${chain.id}`);
          return;
        }
        if (managedActive(chain).filter((id) => id !== session.id).length >= chain.maxConcurrent) return;
        scheduleSpawn(chain, session.id);
        return;
      }
      if (event.type === "assistant/message") usage.delete(session.id);
    });
    ctx.on("agent/status", ({ agent, status }) => {
      if (!agent || disposed || status !== "idle") return;
      const chain = chainFor(agent.id);
      if (!chain || turnState.has(agent.id)) return;
      if (managedActive(chain).length >= chain.maxConcurrent) return;
      scheduleSpawn(chain, agent.id);
    });
    return () => {
      disposed = true;
      if (topUpTimer) { clearInterval(topUpTimer); topUpTimer = null; }
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      clearMonitorTimers();
    };
  }, "round-driver lifecycle");

  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: "exact",
      path: "/round-driver/api/status",
      handler: (req, res) => {
        const chains = config.chains.map((chain) => {
          const totals = chainTotals(chain);
          const entries = readLedger(ledgerFor(chain, config));
          const activeSessions = managedActive(chain);
          return {
            id: chain.id,
            enabled: chain.enabled,
            titlePrefix: chain.titlePrefix,
            promptFile: chain.promptFile,
            prompt: chain.prompt,
            cwd: chain.cwd,
            agentPreset: chain.agentPreset,
            maxConcurrent: chain.maxConcurrent,
            spawnDelaySeconds: chain.spawnDelaySeconds,
            spawnOnAbort: chain.spawnOnAbort,
            monitorCommand: String(chain.monitorCommand ?? ""),
            monitorIntervalSeconds: monitorIntervalOf(chain),
            monitor: monitorState.get(chain.id) ?? null,
            ledgerPath: ledgerFor(chain, config),
            active: activeSessions.length > 0,
            activeSessions,
            rounds: entries.length,
            lastSpawnAt: entries.at(-1)?.at ?? null,
            lastSpawnSession: entries.at(-1)?.sessionId ?? null,
            tokens: totals.tokens,
            tokPerSec: totals.activeMs ? Math.round((totals.tokens / (totals.activeMs / 1000)) * 100) / 100 : 0,
            avgRoundMs: totals.avgRoundMs,
            lastTurnEndAt: totals.lastTurnEndAt,
            sessions: entries.map((entry) => {
              const summary = logFor(entry.sessionId);
              return { id: entry.sessionId, at: entry.at, active: activeSessions.includes(entry.sessionId), tokens: summary?.tokens ?? 0 };
            }),
          };
        });
        const aggregate = {
          enabled: config.enabled,
          autoStart: config.autoStart,
          stateDir: config.stateDir,
          configFile: config.configFile,
          keepSpawningOnOutage: Boolean(config.keepSpawningOnOutage),
          outageRetrySeconds: Number(config.outageRetrySeconds ?? 300),
          outagePaused: outagePaused(),
          outage: readOutage(),
          chains,
          rounds: chains.reduce((sum, chain) => sum + chain.rounds, 0),
          tokens: chains.reduce((sum, chain) => sum + chain.tokens, 0),
          tokPerSec: chains.reduce((sum, chain) => sum + chain.tokens, 0) / Math.max(1, chains.reduce((sum, chain) => sum + chain.avgRoundMs * chain.rounds, 0) / 1000),
          active: chains.some((chain) => chain.active),
        };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(aggregate));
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
        try {
          const input = JSON.parse(await readBody(req) || "{}");
          const wasEnabled = config.enabled;
          const hadOutage = Boolean(readOutage());
          const next = { ...config };
          if (typeof input.enabled === "boolean") next.enabled = input.enabled;
          if (typeof input.autoStart === "boolean") next.autoStart = input.autoStart;
          if (typeof input.stateDir === "string") next.stateDir = input.stateDir || defaultStateDir();
          if (typeof input.configFile === "string") next.configFile = input.configFile || defaultConfigFile();
          if (typeof input.keepSpawningOnOutage === "boolean") next.keepSpawningOnOutage = input.keepSpawningOnOutage;
          if (typeof input.outageRetrySeconds === "number" && Number.isFinite(input.outageRetrySeconds)) next.outageRetrySeconds = Math.min(86400, Math.max(1, Math.floor(input.outageRetrySeconds)));
          if (Array.isArray(input.chains)) {
            next.chains = input.chains.map((raw) => {
              const chain = { id: String(raw.id ?? "default"), enabled: Boolean(raw.enabled), titlePrefix: String(raw.titlePrefix ?? "round"), promptFile: String(raw.promptFile ?? ""), prompt: String(raw.prompt ?? ""), cwd: String(raw.cwd ?? ""), agentPreset: String(raw.agentPreset ?? ""), maxConcurrent: Math.max(1, Math.floor(Number(raw.maxConcurrent) || 1)), spawnDelaySeconds: Math.max(0, Math.floor(Number(raw.spawnDelaySeconds) || 0)), spawnOnAbort: Boolean(raw.spawnOnAbort), monitorCommand: String(raw.monitorCommand ?? ""), monitorIntervalSeconds: Math.min(86400, Math.max(1, Math.floor(Number(raw.monitorIntervalSeconds) || 60))), ledgerPath: String(raw.ledgerPath ?? "") };
              return chain;
            });
          }
          config = normalizeConfig(next);
          saveConfig(config);
          refreshIndex();
          clearMonitorTimers();
          scheduleMonitors();
          // Resume: ticking keepSpawningOnOutage clears an outage pause, and
          // pressing Start (enabled false -> true) clears it too. Then start
          // idle chains right away instead of waiting for the next round end.
          let resumed = false;
          if (input.keepSpawningOnOutage === true && hadOutage) {
            clearOutage();
            resumed = true;
          }
          if (input.enabled === true && !wasEnabled) {
            clearOutage();
            resumed = true;
          }
          if (resumed && config.enabled) {
            for (const chain of config.chains) {
              if (!chain.enabled || managedActive(chain).length >= chain.maxConcurrent) continue;
              scheduleSpawn(chain, readLedger(ledgerFor(chain, config)).at(-1)?.sessionId ?? null);
            }
          }
          reply(200, { ok: true, config });
        } catch (error) {
          reply(400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }));
  });

  refreshIndex();
  scheduleMonitors();

  if (config.enabled && config.autoStart && !outagePaused()) {
    for (const chain of config.chains) {
      if (!chain.enabled) continue;
      if (managedActive(chain).length >= chain.maxConcurrent) continue;
      scheduleSpawn(chain, readLedger(ledgerFor(chain, config)).at(-1)?.sessionId ?? null);
    }
  }

  // Top-up: autoStart starts one round per chain and turn/end schedules a
  // single successor, so a chain below maxConcurrent never fills its spare
  // slot on its own (seen 2026-12-30: cap 2 but only 1 hunter active). Tick
  // every 20 s and schedule a spawn for any enabled chain with a free slot;
  // spawnDelaySeconds still spaces the spawns.
  if (config.enabled) {
    topUpTimer = setInterval(() => {
      if (disposed || !config.enabled) return;
      if (outagePaused()) {
        // Paused on an LLM outage: auto-continue retries the same session with
        // backoff, so do not spawn fresh sessions every minute. Probe with one
        // spawn attempt only after outageRetrySeconds have passed.
        const info = readOutage();
        const retryMs = Math.max(1, Number(config.outageRetrySeconds) || 300) * 1000;
        if (Date.now() - Number(info?.at ?? 0) < retryMs) return;
        clearOutage();
      }
      for (const chain of config.chains) {
        if (!chain.enabled || chain.monitorCommand) continue;
        if (timers.has(chain.id) || pending.has(chain.id)) continue;
        if (managedActive(chain).length >= chain.maxConcurrent) continue;
        scheduleSpawn(chain, readLedger(ledgerFor(chain, config)).at(-1)?.sessionId ?? null);
      }
    }, 20000);
    topUpTimer.unref?.();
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
