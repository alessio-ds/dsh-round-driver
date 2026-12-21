window.__ModuleLoader__.load({
  id: 'dsh-round-driver',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API_STATUS = '/round-driver/api/status';
    const API_CONFIG = '/round-driver/api/config';
    const PANEL_ID = 'round-driver';

    const T = {
      panel: 'Round driver',
      title: 'Round driver',
      status: 'Status',
      chains: 'Chains',
      config: 'Global settings',
      refresh: 'Refresh',
      save: 'Save',
      start: 'Start',
      pause: 'Pause',
      active: 'Active round',
      inactive: 'idle',
      next: 'Next round',
      rounds: 'Rounds spawned',
      tokens: 'Total tokens',
      tokps: 'Avg tok/s',
      last: 'Last spawn',
      avg: 'Avg round time',
      sessions: 'Recent rounds',
      enabled: 'Driver enabled',
      loading: 'Loading…',
      saved: 'Saved',
      failed: 'Save failed',
      note: 'Saved to the plugin config file; changes apply immediately.',
      minutes: 'min',
      outagePause: 'LLM outage pause',
      outagePaused: 'paused (LLM server unreachable)',
      outageResume: 'Resume rounds',
      outageDetail: 'Paused because a round failed with the LLM server unreachable (503 connect-refused). Tick "Keep spawning when the LLM server is down" below to resume.',
    };

    const CHAIN_FIELDS = [
      ['titlePrefix', 'Session title prefix', 'Sessions this chain creates are titled "<prefix> · <time>". Only sessions in this chain\'s ledger are managed, so an interactive chat, a subagent or a session in another workspace never blocks a spawn.'],
      ['cwd', 'Workspace directory', 'Working directory for spawned sessions; the new session joins the workspace registered at this path.'],
      ['promptFile', 'Prompt file', 'Read at spawn time; its content becomes the first message of the new session.'],
      ['prompt', 'Inline prompt', 'Used when no prompt file is set.'],
      ['agentPreset', 'Agent preset', 'Preset for spawned sessions (empty = Host default).'],
      ['maxConcurrent', 'Max concurrent rounds', 'How many rounds of this chain may run at once (1 = strictly sequential).'],
      ['spawnDelaySeconds', 'Spawn delay (seconds)', 'Wait after a round ends before starting the next one.'],
      ['spawnOnAbort', 'Spawn after a user abort', 'Also start the next round when the user stops a round.'],
      ['monitorCommand', 'Monitor command (optional)', 'Shell command run with bash -lc in the workspace directory on a timer. Any non-empty stdout/stderr output spawns a fresh session for this chain with the output appended after the prompt. When set, this chain no longer auto-starts or chains rounds on turn end — it only reacts to monitor output.'],
      ['monitorIntervalSeconds', 'Monitor interval (seconds)', 'How often to run the monitor command (1–86400).'],
      ['ledgerPath', 'Ledger path', 'Where this chain\'s spawn history is stored (empty = ~/.local/state/dsh-round-driver/<chain>/ledger.jsonl).'],
    ];

    const GLOBAL_FIELDS = [
      ['autoStart', 'Auto start', 'On activation, start one round for every chain that is idle.'],
      ['keepSpawningOnOutage', 'Keep spawning when the LLM server is down', 'When a round fails because the LLM server is unreachable (503 connect-refused / acp-proxy failure), the driver pauses new rounds by default. Tick this box to resume and keep spawning through outages; untick to pause on the next outage.'],
      ['stateDir', 'State directory', 'Where ledgers live; empty = ~/.local/state/dsh-round-driver.'],
      ['configFile', 'Config file', 'Where overrides are saved; empty = ~/.config/dsh-round-driver/config.json.'],
    ];

    const S = {
      page: { padding: '16px 20px', height: '100%', overflow: 'auto', boxSizing: 'border-box' },
      card: { border: '1px solid var(--dsh-border, #d8dce3)', borderRadius: 10, padding: '14px 16px', marginBottom: 14 },
      chainCard: { border: '1px solid var(--dsh-border, #d8dce3)', borderRadius: 10, padding: '14px 16px', marginBottom: 14, minWidth: 340, flex: '1 1 340px' },
      grid: { display: 'flex', flexWrap: 'wrap', gap: 14 },
      h: { margin: '0 0 10px', fontSize: 15, fontWeight: 600 },
      row: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '4px 0', fontSize: 13 },
      muted: { opacity: 0.7 },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', font: 'inherit' },
      label: { display: 'block', fontSize: 12, opacity: 0.85, marginBottom: 4 },
      info: { cursor: 'help', opacity: 0.5, marginLeft: 5, fontSize: 11 },
      field: { marginBottom: 10 },
      btn: { padding: '6px 14px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', marginRight: 8 },
      badge: (on) => ({ padding: '1px 8px', borderRadius: 10, fontSize: 12, background: on ? '#1a7f37' : 'var(--dsh-border, #c9ced6)', color: on ? '#fff' : 'inherit' }),
    };

    function Info({ text }) {
      return h('span', { title: text, style: S.info }, 'ⓘ');
    }

    function Field({ name, label, hint, kind, value, onChange, disabled }) {
      return h('div', { style: S.field },
        h('label', { style: S.label }, label, h(Info, { text: hint })),
        kind === 'boolean'
          ? h('input', { type: 'checkbox', checked: Boolean(value), disabled, onChange: (e) => onChange(name, e.target.checked) })
          : kind === 'number'
            ? h('input', { type: 'number', value: value ?? '', disabled, style: S.input, onChange: (e) => onChange(name, e.target.value === '' ? '' : Number(e.target.value)) })
            : kind === 'text'
              ? h('textarea', { value: value ?? '', disabled, rows: 3, style: S.input, onChange: (e) => onChange(name, e.target.value) })
              : h('input', { type: 'text', value: value ?? '', disabled, style: S.input, onChange: (e) => onChange(name, e.target.value) }),
      );
    }

    function fmtTime(ms) {
      return ms ? new Date(ms).toLocaleString() : '—';
    }

    function fmtDuration(ms) {
      if (!ms) return '—';
      const s = Math.round(ms / 1000);
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      return `${m}${T.minutes} ${s % 60}s`;
    }

    function fmtTokens(value) {
      const n = Number(value ?? 0);
      if (!Number.isFinite(n) || n <= 0) return '0';
      if (n < 1000) return String(Math.round(n));
      if (n < 1e6) return `${(n / 1e3).toFixed(2)} K`;
      if (n < 1e9) return `${(n / 1e6).toFixed(2)} M`;
      return `${(n / 1e9).toFixed(2)} B`;
    }

    function fmtTokps(value) {
      const n = Number(value ?? 0);
      if (!Number.isFinite(n) || n <= 0) return '0';
      return n.toFixed(2);
    }

    function Page() {
      const [status, setStatus] = React.useState(null);
      const [error, setError] = React.useState('');
      const [draft, setDraft] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);

      const load = React.useCallback(async () => {
        try {
          const res = await fetch(API_STATUS, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          setStatus(data);
          setDraft((prev) => prev ?? { enabled: data.enabled, autoStart: data.autoStart, keepSpawningOnOutage: Boolean(data.keepSpawningOnOutage), stateDir: data.stateDir, configFile: data.configFile, chains: data.chains.map((chain) => ({ ...chain })) });
          setError('');
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }, []);

      React.useEffect(() => {
        load();
        const id = setInterval(load, 15000);
        return () => clearInterval(id);
      }, [load]);

      const post = async (body) => {
        const res = await fetch(API_CONFIG, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
      };

      const saveAll = async () => {
        if (!draft) return;
        setBusy(true);
        try {
          await post({ enabled: draft.enabled, autoStart: draft.autoStart, keepSpawningOnOutage: Boolean(draft.keepSpawningOnOutage), stateDir: draft.stateDir, configFile: draft.configFile, chains: draft.chains });
          setNote(T.saved);
          setDraft(null);
          await load();
        } catch (e) {
          setNote(`${T.failed}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          setBusy(false);
        }
      };

      const toggle = async () => {
        if (!draft) return;
        setBusy(true);
        try {
          await post({ enabled: !draft.enabled });
          setNote(T.saved);
          setDraft(null);
          await load();
        } catch (e) {
          setNote(`${T.failed}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          setBusy(false);
        }
      };

      const setChainField = (index, name, value) => {
        setDraft((prev) => {
          const chains = prev.chains.map((chain, i) => (i === index ? { ...chain, [name]: value } : chain));
          return { ...prev, chains };
        });
      };

      const setGlobalField = (name, value) => setDraft((prev) => ({ ...prev, [name]: value }));

      const addChain = () => setDraft((prev) => ({ ...prev, chains: [...prev.chains, { id: `chain${prev.chains.length + 1}`, enabled: true, titlePrefix: 'round', cwd: '', promptFile: '', prompt: '', agentPreset: '', maxConcurrent: 1, spawnDelaySeconds: 60, spawnOnAbort: false, monitorCommand: '', monitorIntervalSeconds: 60, ledgerPath: '' }] }));

      const disabled = !draft || busy;
      const enabled = draft?.enabled ?? status?.enabled ?? false;

      return h('div', { style: S.page },
        h('h2', { style: { margin: '0 0 12px', fontSize: 18 } }, T.title),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.status),
          error ? h('div', { style: { color: '#cf222e' } }, `Status unavailable: ${error}`) : null,
          !status ? h('div', { style: S.muted }, T.loading) : h('div', null,
            h('div', { style: S.row }, h('span', null, T.enabled), h('span', { style: S.badge(enabled) }, enabled ? 'on' : 'off')),
            h('div', { style: S.row }, h('span', null, T.active), h('span', null, status.active ? `yes (${(status.chains.find((c) => c.active)?.activeSessions ?? []).join(', ')})` : T.inactive)),
            h('div', { style: S.row }, h('span', null, T.outagePause), h('span', null, status.outagePaused ? T.outagePaused : 'no')),
            h('div', { style: S.row }, h('span', null, T.next), h('span', null, status.outagePaused ? 'paused — tick the box below to resume' : enabled ? 'when a managed round ends' : 'disabled')),
            status.outagePaused ? h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 2 } }, T.outageDetail, status.outage?.at ? ` (since ${fmtTime(status.outage.at)})` : '') : null,
            h('div', { style: S.row }, h('span', null, T.rounds), h('span', null, String(status.rounds ?? 0))),
            h('div', { style: S.row }, h('span', null, T.tokens), h('span', null, fmtTokens(status.tokens))),
            h('div', { style: S.row }, h('span', null, T.tokps), h('span', null, fmtTokps(status.tokPerSec))),
          ),
          h('div', { style: { marginTop: 10 } },
            h('button', { style: S.btn, disabled, onClick: toggle }, enabled ? T.pause : T.start),
            h('button', { style: S.btn, disabled, onClick: load }, T.refresh),
            note ? h('span', { style: { fontSize: 12, opacity: 0.8 } }, note) : null,
          ),
        ),

        h('div', { style: S.h }, T.chains),
        h('div', { style: S.grid }, (draft?.chains ?? []).map((chain, index) => h('div', { key: chain.id || index, style: S.chainCard },
          h('div', { style: S.h }, `Chain ${chain.id}`),
          h('div', { style: S.row }, h('span', null, 'Enabled'), h('span', { style: S.badge(chain.enabled) }, chain.enabled ? 'on' : 'off')),
          h('div', { style: S.row }, h('span', null, T.active), h('span', null, (status?.chains?.[index]?.active) ? 'yes' : T.inactive)),
          h('div', { style: S.row }, h('span', null, T.rounds), h('span', null, String(status?.chains?.[index]?.rounds ?? 0))),
          h('div', { style: S.row }, h('span', null, T.tokens), h('span', null, fmtTokens(status?.chains?.[index]?.tokens))),
          h('div', { style: S.row }, h('span', null, T.tokps), h('span', null, fmtTokps(status?.chains?.[index]?.tokPerSec))),
          h('div', { style: S.row }, h('span', null, T.avg), h('span', null, fmtDuration(status?.chains?.[index]?.avgRoundMs))),
          h('div', { style: S.row }, h('span', null, T.last), h('span', null, fmtTime(status?.chains?.[index]?.lastSpawnAt))),
          status?.chains?.[index]?.monitorCommand ? h('div', { style: S.row }, h('span', null, 'Monitor'), h('span', { title: status.chains[index].monitor?.output || '' }, status.chains[index].monitor ? `${fmtTime(status.chains[index].monitor.at)} (exit ${status.chains[index].monitor.code})` : 'waiting')) : null,
          h('div', { style: { marginTop: 8 } },
            h(Field, { name: 'id', label: 'Chain id', hint: 'Unique name for this chain; it is also the ledger folder name.', kind: 'string', value: chain.id, onChange: (n, v) => setChainField(index, n, v), disabled }),
            h(Field, { name: 'enabled', label: 'Chain enabled', hint: 'Off stops this chain only.', kind: 'boolean', value: chain.enabled, onChange: (n, v) => setChainField(index, n, v), disabled }),
            CHAIN_FIELDS.map(([name, label, hint]) => h(Field, { key: name, name, label, hint, kind: name === 'spawnOnAbort' ? 'boolean' : (name === 'maxConcurrent' || name === 'spawnDelaySeconds' || name === 'monitorIntervalSeconds') ? 'number' : (name === 'prompt' ? 'text' : 'string'), value: chain[name], onChange: (n, v) => setChainField(index, n, v), disabled })),
          ),
        ))),
        h('div', { style: { marginTop: 8 } }, h('button', { style: S.btn, disabled, onClick: addChain }, '+ Add chain')),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.config),
          h('div', { style: { ...S.muted, marginBottom: 8, fontSize: 12 } }, T.note),
          draft ? h('div', null,
            GLOBAL_FIELDS.map(([name, label, hint]) => h(Field, { key: name, name, label, hint, kind: (name === 'autoStart' || name === 'keepSpawningOnOutage') ? 'boolean' : 'string', value: draft[name], onChange: (n, v) => setGlobalField(n, v), disabled })),
            h('div', { style: { marginTop: 10 } }, h('button', { style: S.btn, disabled, onClick: saveAll }, T.save)),
          ) : h('div', { style: S.muted }, T.loading),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const icon = () => h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, fontSize: 14 } }, '⟳');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => T.panel }, icon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Page));
      },
    };
  },
});
