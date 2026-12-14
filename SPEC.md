# dsh-round-driver — specification

A DSH Host plugin that chains sessions: after a managed session's turn ends, it
spawns the next round in a fresh session with a prompt from a file. Generic by
design — nothing in the code or config is specific to any one project.

## Goal

Replace scheduler-based round rotation (hourly task + overlap script) with an
event-driven chain:

- a round that ends → the next round starts (after a short delay),
- a round that is stopped by the user → no successor (unless configured),
- a round that overruns → `maxConcurrent` prevents a second round,
- an interactive chat or a subagent never blocks a spawn (title-prefix scope),
- Host restart / plugin install → `autoStart` spawns one round if the chain is
  idle.

## Verified DSH API (0.2.2-rc.5, from installed source)

- `ctx.on("session/event", (session, event))` — event types include `turn/start`,
  `turn/end` with `event.data.reason.kind` (`"completed"`, `"max-tokens"`,
  `"aborted"`, `"blocked"`, …).
- `ctx.get("agents")` — `.get(id)`, `.list()` (live agents; `agent.status` is
  `"idle"`/`"running"`, `agent.session` is the session, `agent.followup(message)`).
- `ctx.get("sessionController")` — `.create({ sessionId, cwd, agentPreset })`,
  `.resolveAgent(sessionId)` → `{ agent }` or `{ error }`.
- `ctx.get("sessionTitle")` — `.get(session)` / `.rename(session, title)`.
- `ctx.get("workspaceRegistry")` — `.resolveByPath(cwd)` → workspace with
  `.attachSession(sessionId)`.
- `ctx.sessions.flush(session)` — persist a session.
- `createUserMessage({ content, source })` from `@deepseek-ai/dsh-llm`.
- `export const Config = z.object(...)` with `import z from
  "@deepseek-ai/schemastery"` — the GUI renders it; `export const inject = [...]`
  names required services.
- Bundle manifest: `package.json` `dsh.bundle.patch` → `cordis.patch.yml`
  (`- insert: [{ id, name, config }]`).

Reference implementations: `dsh-schedule/lib/index.js` (deliver/resolve/create/
send), `dsh-goal-round-driver/lib/index.js` (turn/end-driven, same-session).

## Behaviour

On `turn/end` of a managed session:

1. If `reason.kind === "aborted"` and `spawnOnAbort` is false → no spawn.
2. If `busyCount(exclude ended session) >= maxConcurrent` → no spawn.
3. Otherwise schedule a spawn after `spawnDelaySeconds`; at fire time re-check
   the gate, and only the newest ledger session may spawn (prevents duplicate
   chains).
4. Spawn: create session with `cwd`/`agentPreset`; rename to
   `<titlePrefix> · <timestamp>`; attach workspace; `followup` the prompt from
   `promptFile`/`prompt`; flush; append `{sessionId, parent, at}` to the ledger.

`autoStart`: on activation, if no managed session is live and the ledger is not
younger than 60 s, schedule a spawn.

## Invariants

- Only title-prefix sessions are managed.
- At most `maxConcurrent` managed sessions run.
- A user abort stops the chain by default.
- The ledger is append-only and never rewritten.

## Acceptance criteria

- Unit test (mock ctx): managed `turn/end` spawns exactly one successor, names
  it with the prefix, injects the prompt, writes the ledger.
- Unit test: `aborted` turn/end → no spawn; unmanaged session → no spawn;
  `maxConcurrent` gate → no spawn.
- Install into a profile without breaking other plugins; the row appears in
  Plugins with title/description/detail.
- Live: a managed round's `turn/end` spawns a successor within
  `spawnDelaySeconds`; the successor starts its round; no duplicate chains.

## Build / test / install

```bash
node --test          # mock-context tests
plugin_manager(action="install_bundle", target="<path-or-package>")
```

Then configure in Settings → Plugins (or the profile's `cordis.patch.yml`) and
enable. The bundled patch ships `enabled: false`.

## Risks / open questions

- `sessionController.create` + `resolveAgent` availability across DSH versions —
  pin to the documented `web` profile API.
- `agent.status` timing at `turn/end` — the gate excludes the ended session and
  re-checks after the delay.
- A round killed before `turn/end` (Host stop) leaves no successor — that is
  intended (`spawnOnAbort` covers it).
- Duplicate chains if two sessions share a title prefix; the ledger "newest
  session" rule mitigates this.
- The plugin's injected message has `source: { kind: "user" }`; a DSH version
  may prefer a dedicated source kind.
