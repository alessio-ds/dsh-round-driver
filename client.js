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
      stats: 'Stats',
      config: 'Configuration',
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
      note: 'Edits are stored in the plugin config file and applied immediately.',
      minutes: 'min',
    };

    const FIELDS = [
      ['enabled', 'boolean', 'enabled'],
      ['autoStart', 'boolean', 'autoStart'],
      ['titlePrefix', 'string', 'titlePrefix'],
      ['promptFile', 'string', 'promptFile'],
      ['prompt', 'text', 'prompt'],
      ['cwd', 'string', 'cwd'],
      ['agentPreset', 'string', 'agentPreset'],
      ['maxConcurrent', 'number', 'maxConcurrent'],
      ['spawnDelaySeconds', 'number', 'spawnDelaySeconds'],
      ['spawnOnAbort', 'boolean', 'spawnOnAbort'],
      ['ledgerPath', 'string', 'ledgerPath'],
    ];

    const S = {
      card: { border: '1px solid var(--dsh-border, #d8dce3)', borderRadius: 10, padding: '14px 16px', marginBottom: 14 },
      h: { margin: '0 0 10px', fontSize: 15, fontWeight: 600 },
      row: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '4px 0', fontSize: 13 },
      muted: { opacity: 0.7 },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', font: 'inherit' },
      label: { display: 'block', fontSize: 12, opacity: 0.8, marginBottom: 4 },
      field: { marginBottom: 10 },
      btn: { padding: '6px 14px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', marginRight: 8 },
      ok: { color: '#1a7f37' },
      err: { color: '#cf222e' },
      badge: (on) => ({ padding: '1px 8px', borderRadius: 10, fontSize: 12, background: on ? '#1a7f37' : 'var(--dsh-border, #c9ced6)', color: on ? '#fff' : 'inherit' }),
    };

    function Field({ field, value, onChange, disabled }) {
      const [name, kind] = field;
      return h('div', { style: S.field },
        h('label', { style: S.label }, name),
        kind === 'boolean'
          ? h('input', { type: 'checkbox', checked: Boolean(value), disabled, onChange: (e) => onChange(name, e.target.checked) })
          : kind === 'number'
            ? h('input', { type: 'number', value: value ?? '', disabled, style: S.input, onChange: (e) => onChange(name, e.target.value === '' ? '' : Number(e.target.value)) })
            : kind === 'text'
              ? h('textarea', { value: value ?? '', disabled, rows: 4, style: S.input, onChange: (e) => onChange(name, e.target.value) })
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
          setDraft((prev) => prev ?? { ...data.config });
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
        const res = await fetch(API_CONFIG, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
      };

      const save = async () => {
        if (!draft) return;
        setBusy(true);
        try {
          const changed = {};
          for (const [name] of FIELDS) {
            if (JSON.stringify(draft[name]) !== JSON.stringify(status?.config?.[name])) changed[name] = draft[name];
          }
          if (Object.keys(changed).length > 0) await post(changed);
          setNote(T.saved);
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
          await load();
        } catch (e) {
          setNote(`${T.failed}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          setBusy(false);
        }
      };

      const disabled = !draft || busy;
      const enabled = draft?.enabled ?? status?.enabled ?? false;

      return h('div', { style: { padding: '16px 20px', maxWidth: 780 } },
        h('h2', { style: { margin: '0 0 12px', fontSize: 18 } }, T.title),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.status),
          error ? h('div', { style: S.err }, `Status unavailable: ${error}`) : null,
          !status ? h('div', { style: S.muted }, T.loading) : h('div', null,
            h('div', { style: S.row }, h('span', null, T.enabled), h('span', { style: S.badge(enabled) }, enabled ? 'on' : 'off')),
            h('div', { style: S.row }, h('span', null, T.active), h('span', null, status.active ? `yes (${status.activeSession ?? ''})` : T.inactive)),
            h('div', { style: S.row }, h('span', null, T.next), h('span', null, status.nextRound ?? '—')),
            h('div', { style: S.row }, h('span', null, T.rounds), h('span', null, String(status.rounds ?? 0))),
            h('div', { style: S.row }, h('span', null, T.last), h('span', null, fmtTime(status.lastSpawnAt))),
          ),
        ),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.stats),
          h('div', { style: S.row }, h('span', null, T.tokens), h('span', null, String(status?.tokens ?? 0))),
          h('div', { style: S.row }, h('span', null, T.tokps), h('span', null, String(status?.tokPerSec ?? 0))),
          h('div', { style: S.row }, h('span', null, T.avg), h('span', null, fmtDuration(status?.avgRoundMs))),
          h('div', { style: S.row }, h('span', null, 'Last round ended'), h('span', null, fmtTime(status?.lastTurnEndAt))),
        ),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.sessions),
          (status?.sessions ?? []).length === 0
            ? h('div', { style: S.muted }, '—')
            : h('div', null, (status.sessions).map((s) => h('div', { key: s.id, style: S.row },
              h('span', { style: { fontFamily: 'monospace', fontSize: 12 } }, s.id),
              h('span', null, s.active ? 'running' : (s.lastEvent ?? '—')),
            ))),
        ),

        h('div', { style: S.card },
          h('div', { style: S.h }, T.config),
          h('div', { style: { ...S.muted, marginBottom: 8, fontSize: 12 } }, T.note),
          draft ? h('div', null, FIELDS.map((field) => h(Field, { key: field[0], field, value: draft[field[0]], onChange: (name, value) => setDraft((prev) => ({ ...(prev ?? {}), [name]: value })), disabled }))) : h('div', { style: S.muted }, T.loading),
          h('div', { style: { marginTop: 10 } },
            h('button', { style: S.btn, disabled, onClick: save }, T.save),
            h('button', { style: S.btn, disabled, onClick: toggle }, enabled ? T.pause : T.start),
            h('button', { style: S.btn, disabled, onClick: load }, T.refresh),
            note ? h('span', { style: { fontSize: 12, opacity: 0.8 } }, note) : null,
          ),
        ),
      );
    }

    function RowConfig(props) {
      const { form } = props;
      if (!form) return h('div', { style: S.muted }, T.loading);
      const [draft, setDraft] = React.useState(form.state?.value ? { ...form.state.value } : null);
      React.useEffect(() => { setDraft(form.state?.value ? { ...form.state.value } : null); }, [form]);
      const disabled = !draft || form.state?.status !== 'ready';
      const save = async () => {
        const ops = Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(form.state?.value?.[k])).map((k) => ({ op: 'set', path: [k], value: draft[k] }));
        if (ops.length === 0) return;
        await form.mutate(ops);
      };
      return h('div', { style: { padding: '10px 0' } },
        h('div', null, FIELDS.map((field) => h(Field, { key: field[0], field, value: draft?.[field[0]], onChange: (name, value) => setDraft((prev) => ({ ...(prev ?? {}), [name]: value })), disabled }))),
        h('button', { style: S.btn, disabled, onClick: save }, T.save),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const icon = () => h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, fontSize: 14 } }, '⟳');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => T.panel,
        }, icon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Page));
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-round-driver#include:round-driver',
          order: 10,
        }, RowConfig));
      },
    };
  },
});
