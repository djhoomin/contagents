// The history of config changes, newest first. Each setup page is one file wrapped in a block, so its names stay its own.
{
  const value = (v: unknown) => (v === undefined ? 'nothing' : JSON.stringify(v));
  setupPage({
    id: 'changes', title: 'Changes',
    async render(box) {
      const r = await adminCall('/v1/admin/changes');
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      const rows: { at: number; principal: string; note: string | null; changes: { path: string; before?: unknown; after?: unknown }[] }[] = r.body.changes;
      if (!rows.length) { box.append(el('p', { class: 'hint' }, 'Nobody has changed the config from the dashboard yet.')); return; }
      box.append(el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Who'), el('th', {}, 'What changed'))),
        el('tbody', {}, rows.map((c) => el('tr', {},
          el('td', {}, new Date(c.at).toLocaleString()),
          el('td', {}, c.principal),
          el('td', { class: 'mono' }, c.note ? el('div', {}, c.note) : null,
            c.changes.map((d) => el('div', {}, `${d.path}: ${value(d.before)} → ${value(d.after)}`))))))));
    },
  });
}
