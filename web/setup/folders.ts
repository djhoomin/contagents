// The folders and roles pages. Every change goes to /v1/admin/folders or /v1/admin/roles with the version the page read.
{
  type Loaded = { config: any; version: string };
  const MODES: [string, string][] = [['none', 'No access'], ['ro', 'Read'], ['rw', 'Read and write']];
  const list = (v: unknown): string[] => (Array.isArray(v) ? v : []);
  const keys = (v: unknown): string[] => Object.keys(v && typeof v === 'object' ? v : {});
  // The same checks the server makes before it removes something, so the page can show who a change affects.
  const rolesUsingFolder = (c: any, f: string) => Object.entries<any>(c.roles ?? {}).filter(([, r]) => keys(r?.folders).some((k) => k.split('/')[0] === f)).map(([n]) => n);
  const usersOfRole = (c: any, role: string) => [
    ...Object.entries<any>(c.principals ?? {}).filter(([, p]) => list(p.roles).includes(role)).map(([n]) => n),
    ...Object.entries<any>(c.oidc ?? {}).flatMap(([o, p]) => Object.entries<any>(p.roles ?? {}).filter(([, rs]) => list(rs).includes(role)).map(([g]) => `${o}:${g}`)),
  ];
  const usedBy = (names: string[]) => (names.length ? names.join(', ') : 'Not used');

  // Sends one change and redraws on success. A 409 means the file changed since the page read it, so Reload redraws the whole page
  // from the file and drops what was typed, which would otherwise overwrite the newer change.
  async function send(box: HTMLElement, path: string, method: string, body: object, draw: () => Promise<void>, done: string): Promise<void> {
    const r = await adminCall(path, method, body);
    if (r.ok) { await draw(); notify(box, done); return; }
    if (r.status !== 409) { notify(box, r.body.error || `The server replied ${r.status}.`, true); return; }
    notify(box, 'The config changed elsewhere.', true);
    box.querySelector(':scope > .form-status')!.append(' ', el('button', { type: 'button', class: 'secondary', onclick: () => route() }, 'Reload'));
  }
  const input = (props: Record<string, string> = {}) => el('input', props) as HTMLInputElement;
  function pick(value: string, label: string): HTMLSelectElement {
    const s = el('select', { 'aria-label': label }, MODES.map(([v, t]) => el('option', { value: v }, t))) as HTMLSelectElement;
    s.value = value;
    return s;
  }
  function check(label: string, on: boolean): [HTMLInputElement, HTMLElement] {
    const i = input({ type: 'checkbox' });
    i.checked = on;
    return [i, el('label', { class: 'check' }, i, label)];
  }

  setupPage({
    id: 'folders', title: 'Folders',
    async render(box) {
      let cur: Loaded = await getConfig();
      const table = el('div');
      const name = input({ required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}' }), path = input({ required: '', placeholder: '/srv/data/reports' }), desc = input();
      const cancel = el('button', { type: 'button', class: 'secondary', hidden: '', onclick: () => { clearNotice(box); name.value = path.value = desc.value = ''; cancel.hidden = true; } }, 'Cancel');
      const draw = async () => {
        cur = await getConfig();
        const folders = Object.entries<any>(cur.config.folders ?? {});
        table.replaceChildren(folders.length ? el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, 'Folder'), el('th', {}, 'Path'), el('th', {}, 'Description'), el('th', {}, 'Roles'), el('th', {}))),
          el('tbody', {}, folders.map(([n, f]) => el('tr', {},
            el('td', {}, n), el('td', { class: 'mono' }, String(f.path ?? '')), el('td', {}, String(f.description ?? '')), el('td', {}, usedBy(rolesUsingFolder(cur.config, n))),
            el('td', { class: 'actions' },
              el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); name.value = n; path.value = String(f.path ?? ''); desc.value = String(f.description ?? ''); cancel.hidden = false; desc.focus(); } }, 'Edit'),
              el('button', { type: 'button', class: 'secondary', onclick: () => {
                if (confirm(`Remove folder ${n}?`)) void send(box, `/v1/admin/folders/${encodeURIComponent(n)}`, 'DELETE', { version: cur.version }, draw, `Removed ${n}.`);
              } }, 'Remove'))))))
          : el('p', { class: 'hint' }, 'No folders.'));
      };
      const form = el('form', { class: 'setup-form', onsubmit: (e: Event) => {
        e.preventDefault();
        void send(box, `/v1/admin/folders/${encodeURIComponent(name.value)}`, 'PUT', { version: cur.version, path: path.value, description: desc.value }, draw, `Saved ${name.value}.`);
      } }, el('label', {}, 'Name', name), el('label', {}, 'Path on the server', path), el('label', {}, 'Description', desc), el('div', {}, el('button', { type: 'submit' }, 'Save folder'), ' ', cancel));
      box.append(table, el('h2', {}, 'Add or edit a folder'), form);
      await draw();
    },
  });

  setupPage({
    id: 'roles', title: 'Roles',
    async render(box) {
      const builtin = await adminCall('/v1/admin/builtin-tools');
      if (!builtin.ok) return notify(box, builtin.body.error || `The server replied ${builtin.status}.`, true);
      let cur: Loaded = await getConfig();
      const table = el('div'), editor = el('div');

      // The form for one role. An empty name starts a new role.
      const edit = (roleName: string) => {
        const role = roleName ? cur.config.roles?.[roleName] ?? {} : {}, grants: Record<string, string> = role.folders ?? {};
        const name = input({ required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}', value: roleName });
        if (roleName) name.readOnly = true;
        const tools = [...list(builtin.body.tools), ...keys(cur.config.tools)].map((t) => [t, ...check(t, list(role.tools).includes(t))] as const);
        const packages = keys(cur.config.packages).map((p) => [p, ...check(p, list(role.packages).includes(p))] as const);
        const folders = keys(cur.config.folders).map((f) => [f, pick(grants[f] ?? 'none', f)] as const);
        const subs = el('div');
        const addSub = (key = '', mode = 'ro') => {
          const row = el('div', { class: 'sub-row' }, input({ value: key, placeholder: 'folder/subfolder', 'aria-label': 'Subfolder' }), pick(mode, 'Access'));
          row.append(el('button', { type: 'button', class: 'secondary', onclick: () => row.remove() }, 'Remove'));
          subs.append(row);
        };
        for (const [k, m] of Object.entries(grants)) if (k.includes('/')) addSub(k, m);
        const form = el('form', { class: 'setup-form', onsubmit: (e: Event) => {
          e.preventDefault();
          const chosen: Record<string, string> = {};
          for (const [f, s] of folders) if (s.value !== 'none') chosen[f] = s.value;
          for (const row of subs.children) {
            const key = row.querySelector('input')!.value.trim(), mode = row.querySelector('select')!.value;
            if (key && mode !== 'none') chosen[key] = mode;
          }
          void send(box, `/v1/admin/roles/${encodeURIComponent(name.value)}`, 'PUT', {
            version: cur.version, folders: chosen,
            tools: tools.filter(([, i]) => i.checked).map(([t]) => t), packages: packages.filter(([, i]) => i.checked).map(([p]) => p),
          }, async () => { await draw(); edit(name.value); }, `Saved ${name.value}.`);
        } },
        el('label', {}, 'Name', name),
        roleName ? el('p', { class: 'hint' }, `Used by ${usedBy(usersOfRole(cur.config, roleName))}`) : null,
        el('fieldset', {}, el('legend', {}, 'Tools'), tools.map(([, , l]) => l)),
        el('fieldset', {}, el('legend', {}, 'Packages'), packages.length ? packages.map(([, , l]) => l) : el('p', { class: 'hint' }, 'No packages.')),
        el('fieldset', {}, el('legend', {}, 'Folders'),
          folders.length ? folders.map(([f, s]) => el('div', { class: 'sub-row' }, el('span', { class: 'mono' }, f), s)) : el('p', { class: 'hint' }, 'No folders.'),
          subs, el('button', { type: 'button', class: 'secondary', onclick: () => addSub() }, 'Add subfolder')),
        el('div', {}, el('button', { type: 'submit' }, 'Save role'), ' ',
          roleName ? el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); edit(''); } }, 'Cancel') : null));
        editor.replaceChildren(el('h2', {}, roleName ? `Edit ${roleName}` : 'New role'), form);
      };

      const draw = async () => {
        cur = await getConfig();
        const roles = Object.entries<any>(cur.config.roles ?? {});
        table.replaceChildren(el('table', {},
          el('thead', {}, el('tr', {}, el('th', {}, 'Role'), el('th', {}, 'Tools'), el('th', {}, 'Folders'), el('th', {}, 'Used by'), el('th', {}))),
          el('tbody', {}, roles.map(([n, r]) => el('tr', {},
            el('td', {}, n), el('td', {}, list(r?.tools).join(', ')),
            el('td', {}, Object.entries<any>(r?.folders ?? {}).map(([f, m]) => `${f} (${m})`).join(', ')),
            el('td', {}, usedBy(usersOfRole(cur.config, n))),
            el('td', { class: 'actions' },
              el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); edit(n); } }, 'Edit'),
              el('button', { type: 'button', class: 'secondary', onclick: () => {
                if (confirm(`Remove role ${n}?`)) void send(box, `/v1/admin/roles/${encodeURIComponent(n)}`, 'DELETE', { version: cur.version }, async () => { await draw(); edit(''); }, `Removed ${n}.`);
              } }, 'Remove'))))),
          ), el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); edit(''); } }, 'New role'));
      };
      box.append(table, editor);
      await draw();
      edit('');
    },
  });
}
