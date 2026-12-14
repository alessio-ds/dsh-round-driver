# Round driver

Chains sessions: after a managed round ends, a fresh session starts the next
round with your prompt.

## What it does

- Watches `session/event` for `turn/end` of sessions whose title starts with
  `titlePrefix`.
- Spawns a fresh session (`session-<uuid>`), names it `<titlePrefix> · <time>`,
  attaches it to the configured workspace, and injects the first message from
  `promptFile` (or `prompt`).
- Re-checks `maxConcurrent` at spawn time, so a second round never starts while
  the first is still running.
- A round stopped by the user (`turn/end` reason `aborted`) does not spawn a
  successor unless `spawnOnAbort` is on.
- `autoStart` starts one round when the plugin activates and the chain is idle
  (Host restart, install, config change).

## Scope and safety

Only title-prefix sessions are managed. An interactive chat or a subagent has a
different title, so it can never be mistaken for a round and never blocks the
chain. The plugin ships disabled (`enabled: false`) so installing it does not
start spawning; configure `promptFile`, `titlePrefix` and `cwd` first.

## Configuration

`enabled`, `autoStart`, `titlePrefix`, `prompt`, `promptFile`, `cwd`,
`agentPreset`, `maxConcurrent`, `spawnDelaySeconds`, `spawnOnAbort`,
`ledgerPath`. The spawn ledger is an append-only JSONL file; it is the record of
who spawned whom.

## When to use it

When you want an unattended loop (a hunt, a review pass, a long-running build
audit) where each session does one unit of work and stops, and the next session
starts automatically — without a scheduler, without a clock, and without two
rounds overlapping.
