window.__ModuleLoader__.load({
  id: 'dsh-round-driver',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PAGE_ID = 'round-driver';
    // The page runs in the browser, so 127.0.0.1 is the browser's own machine.
    // Use the hostname the GUI was opened with (e.g. a tailscale name) instead.
    const DASHBOARD_HOST =
      (typeof window !== 'undefined' && window.location && window.location.hostname) || '127.0.0.1';
    const DASHBOARD_URL = `http://${DASHBOARD_HOST}:8090/api/round-driver`;

    const ROW_KEY = 'dsh-round-driver#include:round-driver';

    const FIELDS = [
      { path: 'enabled', label: 'enabled (drive rounds)', type: 'boolean' },
      { path: 'autoStart', label: 'autoStart (start a round on load)', type: 'boolean' },
      { path: 'titlePrefix', label: 'titlePrefix (managed sessions)', type: 'text' },
      { path: 'promptFile', label: 'promptFile (round prompt)', type: 'text' },
      { path: 'prompt', label: 'prompt (fallback when promptFile is empty)', type: 'text' },
      { path: 'cwd', label: 'cwd (working directory)', type: 'text' },
      { path: 'agentPreset', label: 'agentPreset', type: 'text' },
      { path: 'maxConcurrent', label: 'maxConcurrent', type: 'number' },
      { path: 'spawnDelaySeconds', label: 'spawnDelaySeconds', type: 'number' },
      { path: 'spawnOnAbort', label: 'spawnOnAbort', type: 'boolean' },
      { path: 'ledgerPath', label: 'ledgerPath', type: 'text' },
    ];

    function readValue(value, path) {
      let cursor = value;
      for (const part of path.split('.')) {
        if (cursor === null || typeof cursor !== 'object') return undefined;
        cursor = cursor[part];
      }
      return cursor;
    }

    function RowConfig(props) {
      const form = props.form;
      const [draft, setDraft] = React.useState({});
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState('');

      React.useEffect(() => {
        const value = form && form.state && form.state.value;
        if (!value) return;
        const next = {};
        for (const field of FIELDS) next[field.path] = readValue(value, field.path);
        setDraft(next);
      }, [form]);

      if (!form) return h('div', { style: { opacity: 0.7, fontSize: 13 } }, 'No config form available.');
      const state = form.state || {};
      if (state.status === 'unavailable') return h('div', { style: { opacity: 0.7, fontSize: 13 } }, 'Config is not writable from this profile.');
      if (!state.value) return h('div', { style: { opacity: 0.7, fontSize: 13 } }, 'Loading…');

      const set = (path, value) => setDraft((old) => ({ ...old, [path]: value }));

      const save = async () => {
        setBusy(true);
        setNote('');
        const ops = FIELDS.map((field) => ({ op: 'set', path: field.path.split('.'), value: draft[field.path] }));
        const ok = await form.mutate(ops, state.revision);
        setBusy(false);
        setNote(ok ? 'Saved.' : 'Save failed — reload and retry.');
      };

      return h('div', { style: { marginTop: 12 } }, [
        h('div', { key: 'h', style: { fontWeight: 600, marginBottom: 8 } }, 'Round driver'),
        h('div', { key: 'b', style: { display: 'flex', gap: 8, marginBottom: 12 } }, [
          h('button', {
            key: 'toggle',
            disabled: busy,
            onClick: () => { const next = !draft.enabled; set('enabled', next); form.mutate([{ op: 'set', path: ['enabled'], value: next }], state.revision).then((ok) => setNote(ok ? (next ? 'Driver running.' : 'Driver paused.') : 'Toggle failed.')); },
            style: { padding: '6px 12px', borderRadius: 6, cursor: 'pointer' },
          }, draft.enabled ? 'Pause driver' : 'Start driver'),
          h('button', { key: 'save', disabled: busy, onClick: save, style: { padding: '6px 12px', borderRadius: 6, cursor: 'pointer' } }, 'Save changes'),
          h('span', { key: 'note', style: { opacity: 0.7, fontSize: 12 } }, note),
        ]),
        ...FIELDS.map((field) => h('div', { key: field.path, style: { marginBottom: 8 } }, [
          h('label', { key: 'l', style: { display: 'block', fontSize: 12, opacity: 0.8 } }, field.label),
          field.type === 'boolean'
            ? h('input', { key: 'i', type: 'checkbox', checked: Boolean(draft[field.path]), disabled: busy, onChange: (e) => set(field.path, e.target.checked) })
            : h('input', {
                key: 'i',
                type: field.type === 'number' ? 'number' : 'text',
                value: draft[field.path] === undefined || draft[field.path] === null ? '' : String(draft[field.path]),
                disabled: busy,
                onChange: (e) => set(field.path, field.type === 'number' ? Number(e.target.value) : e.target.value),
                style: { width: '100%', boxSizing: 'border-box', padding: '4px 6px', borderRadius: 4 },
              }),
        ])),
      ]);
    }

    function DriverPage() {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState('');
      const load = React.useCallback(() => {
        fetch(DASHBOARD_URL)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((payload) => { setData(payload); setError(''); })
          .catch((failure) => setError(String(failure)));
      }, []);
      React.useEffect(() => {
        load();
        const timer = setInterval(load, 15000);
        return () => clearInterval(timer);
      }, [load]);

      const row = (label, value) => h('div', { key: label, style: { display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid rgba(127,127,127,0.2)' } }, [
        h('span', { key: 'l', style: { opacity: 0.8 } }, label),
        h('span', { key: 'v', style: { fontFamily: 'monospace' } }, String(value)),
      ]);

      return h('div', { style: { padding: 16, maxWidth: 720 } }, [
        h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 } }, [
          h('h2', { key: 't', style: { margin: 0 } }, 'Round driver'),
          h('button', { key: 'r', onClick: load, style: { padding: '4px 10px', borderRadius: 6, cursor: 'pointer' } }, 'Refresh'),
        ]),
        error ? h('div', { key: 'e', style: { color: '#c33', marginBottom: 8 } }, `Dashboard unreachable: ${error}`) : null,
        data
          ? h('div', { key: 'd' }, [
              row('rounds spawned', data.count ?? 0),
              row('last spawn', data.last ? `${data.last.sessionId} at ${new Date(data.last.at).toLocaleString()}` : 'none'),
              row('active round', data.active ? `yes (${data.active_session})` : 'no'),
              row('next round', data.active ? 'about 60 s after the active round ends' : 'when a managed round ends'),
              row('miners running', data.miners ?? 0),
              row('access rows', data.access ?? 0),
              h('div', { key: 'n', style: { marginTop: 12, fontSize: 12, opacity: 0.7 } }, 'Config: Plugins page → round-driver row.'),
            ])
          : h('div', { key: 'l', style: { opacity: 0.7 } }, 'Loading…'),
      ]);
    }

    function Icon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor' },
        h('path', { d: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 2a5 5 0 1 1 0 10A5 5 0 0 1 8 3zm0 2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z' }));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          order: 10,
        }, RowConfig));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PAGE_ID,
          order: 30,
          label: () => 'Round driver',
        }, Icon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PAGE_ID,
          order: 30,
        }, DriverPage));
      },
    };
  },
});
