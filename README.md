# dsh-round-driver

Event-driven **round chaining** for DeepSeek Harness: when a session whose title
starts with a configured prefix finishes a turn, the plugin spawns a fresh
session, hands it the next round's prompt as its first message, and attaches it
to the configured workspace. Sessions that do not match the prefix — your
interactive chats, subagents, critics — are never managed and never block a
spawn.

This is the mechanical way to run an unattended hunt/agent loop without a
scheduler: no clock, no hourly delivery, no overlap gate. A round ends, the next
one starts, and the chain survives stops, crashes and overruns.

## How it works

- It listens to `session/event`; on `turn/end` of a **managed** session (title
  starts with `titlePrefix`) it waits `spawnDelaySeconds`, re-checks that fewer
  than `maxConcurrent` managed sessions are running, then:
  1. creates a new session (`session-<uuid>`) with `cwd` and `agentPreset`,
  2. names it `<titlePrefix> · <timestamp>`,
  3. attaches it to the `cwd` workspace when configured,
  4. injects the prompt from `promptFile` (or `prompt`) as its first message,
  5. records the spawn in a JSONL ledger.
- A round stopped by the user (`turn/end` with `reason.kind === "aborted"`) does
  **not** spawn a successor unless `spawnOnAbort` is on.
- `autoStart` spawns one round when the plugin activates and no managed session
  is live (Host restart, plugin install, config change).

## Install

The plugin ships as a DSH bundle. Install it into a profile with the DSH plugin
manager:

```text
plugin_manager(action="install_bundle", target="<path-or-package>")
```

or, on a machine where the bundle is already in a profile, add it to the
profile's `cordis.patch.yml` as the bundled `cordis.patch.yml` does. Then set
your configuration in Settings → Plugins (the schema is exposed in the GUI) and
enable it.

The bundled patch ships **disabled** (`enabled: false`) so installing it cannot
start spawning by surprise. Configure `promptFile`, `titlePrefix` and `cwd`
first, then enable it.

## Web UI

The Plugins page shows this plugin's configuration form (the
`plugins.row.config` slot): every field above can be edited there, and a
start/stop button pauses spawning without disabling the plugin row. The client
entry (`client.js`) is a hand-written module loaded at runtime — no build step.

## Configuration

| field | default | meaning |
|---|---|---|
| `enabled` | `true` (patch: `false`) | Spawn rounds at all. |
| `autoStart` | `true` | Spawn one round on activation when nothing is running. |
| `titlePrefix` | `round` | Only sessions whose title starts with this are managed; spawned sessions are named with it. |
| `prompt` | `Continue the work from the previous session. Read the handoff files first.` | First message when `promptFile` is empty. |
| `promptFile` | `` | File read at spawn time; its content is the first message. |
| `cwd` | `` | Working directory for spawned sessions (empty: Host default workspace). |
| `agentPreset` | `` | Agent preset for spawned sessions (empty: Host default). |
| `maxConcurrent` | `1` | Maximum managed sessions allowed to run at once. |
| `spawnDelaySeconds` | `60` | Delay before spawning a successor. |
| `spawnOnAbort` | `false` | Spawn even when the round was stopped by the user. |
| `ledgerPath` | `` | JSONL ledger (empty: `<cwd>/.round-driver.jsonl` or `~/.dsh/round-driver.jsonl`). |

### Example: an unattended hunt

```yaml
- id: round-driver
  name: dsh-round-driver
  config:
    enabled: true
    autoStart: true
    titlePrefix: "hunter round"
    promptFile: "/home/you/work/data/round_prompt.md"
    cwd: "/home/you/work"
    agentPreset: "standard"
    maxConcurrent: 1
    spawnDelaySeconds: 60
    spawnOnAbort: false
    ledgerPath: "/home/you/work/data/round_driver.jsonl"
```

The round's prompt should tell the round to do exactly one unit of work and
stop; the plugin owns the chain. Do not create goals in chained sessions — a
goal keeps the session running across rounds, which defeats the rotation.

## Safety

- The title-prefix scope is the safety boundary: an interactive session or a
  subagent cannot be mistaken for a round and cannot block the chain.
- `maxConcurrent` is re-checked at spawn time, not only at `turn/end`, so a
  second round cannot start while the first is still running.
- The ledger is append-only; it is the record of who spawned whom.
- `spawnOnAbort: false` means a user stop stops the chain — resume it by
  enabling/auto-starting or by re-running the plugin (the next `turn/end` of a
  managed session starts it again).

## Test

```bash
node --test
```

The test uses a mock Cordis context; it does not need a live Host.

## License

MIT.
