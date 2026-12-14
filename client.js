window.__ModuleLoader__.load({
  id: 'dsh-round-driver',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const FIELDS = [
      { path: 'enabled', label: 'Enabled (start / stop)', kind: 'boolean', help: 'Master switch. Off pauses the driver; no round is spawned until it is on again.' },
      { path: 'autoStart', label: 'Start a round on activation', kind: 'boolean', help: 'Spawn one round when the plugin activates and no managed round is live.' },
      { path: 'titlePrefix', label: 'Managed title prefix', kind: 'string', help: 'Only sessions whose title starts with this prefix are managed.' },
      { path: 'prompt', label: 'Inline prompt', kind: 'textarea', help: 'First message for a spawned round; used when the prompt file is empty.' },
      { path: 'promptFile', label: 'Prompt file', kind: 'string', help: 'Read at spawn time; its content becomes the first message.' },
      { path: 'cwd', label: 'Working directory', kind: 'string' },
      { path: 'agentPreset', label: 'Agent preset', kind: 'string' },
      { path: 'maxConcurrent', label: 'Max concurrent rounds', kind: 'number' },
      { path: 'spawnDelaySeconds', label: 'Spawn delay (seconds)', kind: 'number' },
      { path: 'spawnOnAbort', label: 'Spawn after a user abort', kind: 'boolean' },
      { path: 'ledgerPath', label: 'Ledger path', kind: 'string' },
    ];

    function RowConfig(props) {
      const form = props.form;
      const [draft, setDraft] = React.useState(null);
      const [saving, setSaving] = React.useState(false);
      const [error, setError] = React.useState(null);
      if (!form) return h('p', null, 'This plugin row has no configuration form.');
      const state = form.state;
      if (!state || state.status === 'loading') return h('p', null, 'Loading configuration…');
      if (state.status === 'unavailable') return h('p', null, 'Configuration is unavailable for this client.');
      const value = state.value;
      const current = draft ?? value;
      const disabled = saving || !state.writable;
      const set = (path, v) => setDraft({ ...current, [path]: v });
      const save = async () => {
        setError(null);
        const ops = [];
        for (const field of FIELDS) {
          const next = current[field.path];
          const prev = value[field.path];
          if (JSON.stringify(next) === JSON.stringify(prev)) continue;
          if (next === undefined || next === '') ops.push({ op: 'unset', path: [field.path] });
          else ops.push({ op: 'set', path: [field.path], value: next });
        }
        if (ops.length === 0) return;
        setSaving(true);
        try {
          const ok = await form.mutate(ops, state.revision);
          if (ok) setDraft(null);
        } catch (e) {
          setError(String(e));
        }
        setSaving(false);
      };
      const toggle = async () => {
        setError(null);
        setSaving(true);
        try {
          const ok = await form.mutate([{ op: 'set', path: ['enabled'], value: !current.enabled }], state.revision);
          if (ok) setDraft(null);
        } catch (e) {
          setError(String(e));
        }
        setSaving(false);
      };
      const rows = FIELDS.map((field) => {
        const v = current[field.path];
        let control;
        if (field.kind === 'boolean') {
          control = h('input', { type: 'checkbox', checked: !!v, disabled, onChange: (e) => set(field.path, e.target.checked) });
        } else if (field.kind === 'textarea') {
          control = h('textarea', { rows: 3, value: v ?? '', disabled, onChange: (e) => set(field.path, e.target.value), style: { width: '100%' } });
        } else if (field.kind === 'number') {
          control = h('input', { type: 'number', value: v ?? '', disabled, onChange: (e) => set(field.path, e.target.value === '' ? undefined : Number(e.target.value)) });
        } else {
          control = h('input', { type: 'text', value: v ?? '', disabled, onChange: (e) => set(field.path, e.target.value), style: { width: '100%' } });
        }
        return h('div', { key: field.path, style: { marginBottom: 8 } }, [
          h('label', { key: 'l', style: { display: 'block', fontSize: 12, opacity: 0.8 } }, field.label),
          control,
          field.help ? h('div', { key: 'h', style: { fontSize: 11, opacity: 0.6 } }, field.help) : null,
        ]);
      });
      return h('div', { style: { padding: '8px 0' } }, [
        h('div', { key: 'status', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 } }, [
          h('button', { key: 'toggle', type: 'button', disabled, onClick: toggle }, current.enabled ? 'Pause (stop spawning)' : 'Start (resume spawning)'),
          h('span', { key: 'state', style: { fontSize: 12, opacity: 0.7 } }, current.enabled ? 'Driver enabled' : 'Driver paused'),
        ]),
        ...rows,
        h('div', { key: 'actions', style: { display: 'flex', gap: 8, marginTop: 12 } }, [
          h('button', { key: 'save', type: 'button', disabled: saving, onClick: save }, 'Save changes'),
          error ? h('span', { key: 'err', style: { fontSize: 12, color: 'crimson' } }, error) : null,
        ]),
      ]);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-round-driver#include:round-driver',
          order: 10,
        }, RowConfig));
      },
    };
  },
});
