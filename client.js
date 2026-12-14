window.__ModuleLoader__.load({
  id: 'dsh-round-driver',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ROW_ID = 'include:round-driver';
    const API = '/round-driver/api/status';
    const PANEL_ID = 'round-driver';
    const LOCALE = {
      zh: { panel: '轮次驱动', title: '轮次驱动', status: '状态', stats: '统计', config: '配置', refresh: '刷新', save: '保存', start: '启动', pause: '暂停', active: '当前轮次', inactive: '空闲', next: '下一轮', rounds: '已生成轮次', tokens: '累计 token', tokps: '平均 tok/s', last: '上次生成', enabled: '驱动已启用', disabled: '驱动已暂停', loading: '加载中…', unavailable: '配置不可用（请在 Plugins 页编辑）', saved: '已保存', failed: '保存失败', note: '编辑后点保存；启动/暂停立即生效。' },
      en: { panel: 'Round driver', title: 'Round driver', status: 'Status', stats: 'Stats', config: 'Configuration', refresh: 'Refresh', save: 'Save', start: 'Start', pause: 'Pause', active: 'Active round', inactive: 'Idle', next: 'Next round', rounds: 'Rounds spawned', tokens: 'Total tokens', tokps: 'Avg tok/s', last: 'Last spawn', enabled: 'Driver enabled', disabled: 'Driver paused', loading: 'Loading…', unavailable: 'Configuration unavailable (edit on the Plugins page)', saved: 'Saved', failed: 'Save failed', note: 'Edit and press Save; Start/Pause applies immediately.' },
    };
    const t = (key) => (LOCALE.en[key] ?? key);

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
      card: { border: '1px solid var(--dsh-border, #d8dce3)', borderRadius: 10, padding: '14px 16px', marginBottom: 14, background: 'var(--dsh-surface, transparent)' },
      h: { margin: '0 0 10px', fontSize: 15, fontWeight: 600 },
      row: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '4px 0', fontSize: 13 },
      muted: { opacity: 0.7 },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', font: 'inherit' },
      label: { display: 'block', fontSize: 12, opacity: 0.8, marginBottom: 4 },
      field: { marginBottom: 10 },
      btn: { padding: '6px 14px', border: '1px solid var(--dsh-border, #c9ced6)', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', marginRight: 8 },
      ok: { color: '#1a7f37' },
      err: { color: '#cf222e' },
      grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 },
    };

    function Field({ field, value, onChange, disabled }) {
      const [name, kind] = field;
      const common = { style: S.input, disabled, value: value ?? '', onChange: (e) => onChange(name, e.target.value) };
      return h('div', { style: S.field },
        h('label', { style: S.label }, name),
        kind === 'boolean'
          ? h('input', { type: 'checkbox', checked: Boolean(value), disabled, onChange: (e) => onChange(name, e.target.checked) })
          : kind === 'number'
            ? h('input', { ...common, type: 'number', onChange: (e) => onChange(name, e.target.value === '' ? '' : Number(e.target.value)) })
            : kind === 'text'
              ? h('textarea', { ...common, rows: 4 })
              : h('input', { ...common, type: 'text' }),
      );
    }

    function Fields({ values, onChange, disabled }) {
      return h('div', null, FIELDS.map((field) => h(Field, { key: field[0], field, value: values?.[field[0]], onChange, disabled })));
    }

    function useConfigForm() {
      const [snapshot, setSnapshot] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [revision, setRevision] = React.useState(undefined);
      const controllerRef = React.useRef(null);
      const load = React.useCallback(() => {
        try {
          const forms = configFormsRef;
          const controller = forms?.get ? forms.get(ROW_ID) : undefined;
          controllerRef.current = controller;
          const next = controller?.getSnapshot?.();
          setSnapshot(next ?? null);
          setDraft(next?.value ? { ...next.value } : null);
          setRevision(next?.revision);
        } catch {
          setSnapshot(null);
          setDraft(null);
        }
      }, []);
      React.useEffect(() => { load(); }, [load]);
      const mutate = React.useCallback(async (ops) => {
        const controller = controllerRef.current;
        if (!controller?.mutate) return false;
        const ok = await controller.mutate(ops, revision);
        load();
        return ok;
      }, [revision, load]);
      return { snapshot, draft, setDraft, mutate, reload: load };
    }

    function StatusCard() {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState('');
      const load = React.useCallback(async () => {
        try {
          const res = await fetch(API, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          setData(await res.json());
          setError('');
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }, []);
      React.useEffect(() => { load(); const id = setInterval(load, 15000); return () => clearInterval(id); }, [load]);
      const fmt = (ms) => (ms ? new Date(ms).toLocaleString() : '—');
      return h('div', { style: S.card },
        h('div', { style: S.h }, t('status')),
        error ? h('div', { style: S.err }, `Status unavailable: ${error}`) : null,
        !data ? h('div', { style: S.muted }, t('loading')) : h('div', null,
          h('div', { style: S.row }, h('span', null, data.enabled ? t('enabled') : t('disabled')), h('span', { style: data.enabled ? S.ok : S.muted }, data.enabled ? 'on' : 'off')),
          h('div', { style: S.row }, h('span', null, t('active')), h('span', null, data.active ? `yes (${data.activeSession ?? ''})` : t('inactive'))),
          h('div', { style: S.row }, h('span', null, t('next')), h('span', null, data.nextRound ?? '—')),
          h('div', { style: S.row }, h('span', null, t('rounds')), h('span', null, String(data.rounds ?? 0))),
          h('div', { style: S.row }, h('span', null, t('last')), h('span', null, fmt(data.lastSpawnAt))),
        ),
      );
    }

    function StatsCard({ status }) {
      return h('div', { style: S.card },
        h('div', { style: S.h }, t('stats')),
        h('div', { style: S.row }, h('span', null, t('tokens')), h('span', null, String(status?.tokens ?? 0))),
        h('div', { style: S.row }, h('span', null, t('tokps')), h('span', null, String(status?.tokPerSec ?? 0))),
      );
    }

    function ConfigCard({ form }) {
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const disabled = !form.draft || busy || form.snapshot?.status !== 'ready';
      const setField = (name, value) => form.setDraft((prev) => ({ ...(prev ?? {}), [name]: value }));
      const save = async () => {
        if (!form.draft) return;
        setBusy(true);
        try {
          const ops = Object.keys(form.draft).filter((k) => JSON.stringify(form.draft[k]) !== JSON.stringify(form.snapshot?.value?.[k])).map((k) => ({ op: 'set', path: [k], value: form.draft[k] }));
          const ok = ops.length === 0 ? true : await form.mutate(ops);
          setNote(ok ? t('saved') : t('failed'));
        } finally { setBusy(false); }
      };
      const toggle = async () => {
        if (!form.draft) return;
        setBusy(true);
        try {
          const ok = await form.mutate([{ op: 'set', path: ['enabled'], value: !form.draft.enabled }]);
          setNote(ok ? t('saved') : t('failed'));
        } finally { setBusy(false); }
      };
      return h('div', { style: S.card },
        h('div', { style: S.h }, t('config')),
        h('div', { style: { ...S.muted, marginBottom: 8, fontSize: 12 } }, t('note')),
        form.snapshot?.status === 'unavailable'
          ? h('div', { style: S.muted }, t('unavailable'))
          : form.draft
            ? h(Fields, { values: form.draft, onChange: setField, disabled })
            : h('div', { style: S.muted }, t('loading')),
        h('div', { style: { marginTop: 10 } },
          h('button', { style: S.btn, disabled, onClick: save }, t('save')),
          h('button', { style: S.btn, disabled, onClick: toggle }, form.draft?.enabled ? t('pause') : t('start')),
          note ? h('span', { style: { fontSize: 12, opacity: 0.8 } }, note) : null,
        ),
      );
    }

    function Page() {
      const form = useConfigForm();
      const [status, setStatus] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const res = await fetch(API, { cache: 'no-store' });
            if (res.ok && alive) setStatus(await res.json());
          } catch { /* ignore */ }
        };
        load();
        const id = setInterval(load, 15000);
        return () => { alive = false; clearInterval(id); };
      }, []);
      return h('div', { style: { padding: '16px 20px', maxWidth: 760 } },
        h('h2', { style: { margin: '0 0 12px', fontSize: 18 } }, t('title')),
        h(StatusCard),
        h(StatsCard, { status }),
        h(ConfigCard, { form }),
      );
    }

    function RowConfig(props) {
      const { form } = props;
      const [draft, setDraft] = React.useState(form?.state?.value ? { ...form.state.value } : null);
      const [note, setNote] = React.useState('');
      React.useEffect(() => { setDraft(form?.state?.value ? { ...form.state.value } : null); }, [form]);
      if (!form) return h('div', { style: S.muted }, t('loading'));
      const disabled = !draft || form.state?.status !== 'ready';
      const setField = (name, value) => setDraft((prev) => ({ ...(prev ?? {}), [name]: value }));
      const save = async () => {
        const ops = Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(form.state?.value?.[k])).map((k) => ({ op: 'set', path: [k], value: draft[k] }));
        const ok = ops.length === 0 ? true : await form.mutate(ops);
        setNote(ok ? t('saved') : t('failed'));
      };
      return h('div', { style: { padding: '10px 0' } },
        h(Fields, { values: draft, onChange: setField, disabled }),
        h('button', { style: S.btn, disabled, onClick: save }, t('save')),
        note ? h('span', { style: { fontSize: 12, opacity: 0.8 } }, note) : null,
      );
    }

    let configFormsRef = null;

    return {
      inject: ['slots'],
      apply(ctx) {
        try { configFormsRef = ctx.get('configForms') ?? ctx.configForms ?? null; } catch { configFormsRef = null; }
        const icon = () => h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, fontSize: 14 } }, '⟳');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          locale: 'round-driver',
          label: () => t('panel'),
        }, icon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Page));
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-round-driver#include:round-driver',
          order: 10,
        }, RowConfig));
      },
    };
  },
});
