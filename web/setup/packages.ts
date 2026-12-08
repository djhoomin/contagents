// The package catalogue that roles grant from, and the pinned tools the planner is offered. Pinning a tool stays in the
// command line, because someone has to read its code first.
{
  const field = (label: string, input: HTMLElement) => el('label', {}, label, input);
  const MANAGERS = ['apt', 'pip', 'npm'];

  const show = async (box: HTMLElement, message?: string, error = false): Promise<void> => {
    box.replaceChildren(el('h2', {}, 'Packages'));
    const { config, version } = await getConfig();
    const packages: Record<string, any> = config.packages ?? {}, tools: Record<string, any> = config.tools ?? {};
    const detail = el('div', {});
    const after = async (r: { ok: boolean; status: number; body: any }, done: string) => {
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      await show(box, done);
    };
    const input = (value = '', extra: Record<string, string> = {}) => { const i = el('input', { type: 'text', ...extra }) as HTMLInputElement; i.value = value; return i; };
    const path = (name: string) => `/v1/admin/packages/${encodeURIComponent(name)}`;
    const users = (n: string) => Object.entries<any>(config.roles ?? {}).filter(([, g]) => g.packages?.includes(n)).map(([r]) => r)
      .concat(Object.entries<any>(tools).filter(([, t]) => t.packages?.includes(n)).map(([t]) => `tool ${t}`)).join(', ');

    const edit = (name: string | null): void => {
      clearNotice(box);
      const p = name ? packages[name] : { manager: 'apt' };
      const nameIn = input(name ?? '', { required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}', ...(name && { readonly: '' }) });
      const manager = el('select', {}, MANAGERS.map((m) => el('option', { value: m }, m))) as HTMLSelectElement;
      manager.value = p.manager;
      const spec = input(p.spec, { required: '', placeholder: 'sqlite3, or pandas==2.3.3' });
      const description = input(p.description, { required: '', maxlength: '300', placeholder: 'What it does, for the planner' });
      const reads = input((p.reads ?? []).join(', '), { placeholder: 'pdf, xlsx' });
      const form = el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
        e.preventDefault();
        const list = reads.value.split(',').map((s) => s.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
        const body = { manager: manager.value, spec: spec.value.trim(), description: description.value, ...(list.length && { reads: list }) };
        await after(await adminCall(path(nameIn.value), 'PUT', { package: body, version }), `Saved ${nameIn.value}. Its image is built on the first run that needs it.`);
      } },
      field('Name', nameIn), field('Manager', manager), field('Package', spec), field('Description', description), field('Reads file types', reads),
      el('p', { class: 'hint' }, 'Pin pip and npm versions, such as pandas==2.3.3, so every image gets the same code. The planner sees the description and offers the package for the file types it reads.'),
      el('div', {}, el('button', { type: 'submit' }, 'Save'), ' ',
        name ? el('button', { type: 'button', class: 'secondary', onclick: async () => {
          if (!confirm(`Remove ${name}?`)) return;
          await after(await adminCall(path(name), 'DELETE', { version }), `Removed ${name}.`);
        } }, 'Remove') : null, ' ',
        el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); detail.replaceChildren(); } }, 'Cancel')));
      detail.replaceChildren(el('h3', {}, name ?? 'New package'), form);
    };

    const names = Object.keys(packages).sort();
    box.append(
      el('table', {},
        el('thead', {}, el('tr', {}, ['Name', 'Package', 'Reads', 'Granted to'].map((h) => el('th', {}, h)))),
        el('tbody', {}, names.map((n) => el('tr', { tabindex: '0', onclick: () => edit(n), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') edit(n); } },
          el('td', {}, n, el('div', { class: 'hint' }, packages[n].description)),
          el('td', { class: 'mono' }, `${packages[n].manager} ${packages[n].spec}`),
          el('td', {}, (packages[n].reads ?? []).join(', ')),
          el('td', {}, users(n) || 'None'))))),
      el('p', { class: 'hint' }, 'Grant a package to a role on the Roles page.'),
      el('button', { type: 'button', onclick: () => edit(null) }, 'Add package'),
      detail,
      el('h3', {}, 'Pinned tools'),
      Object.keys(tools).length
        ? el('table', {},
          el('thead', {}, el('tr', {}, ['Name', 'Description', 'Packages'].map((h) => el('th', {}, h)))),
          el('tbody', {}, Object.keys(tools).sort().map((t) => el('tr', {},
            el('td', { class: 'mono' }, t), el('td', {}, tools[t].description), el('td', {}, (tools[t].packages ?? []).join(', ') || 'None')))))
        : el('p', {}, 'No pinned tools.'),
      el('p', { class: 'hint' }, 'Read a tool\'s code, then run "contagents tools add <file>" and paste the entry it prints into config.json.'));
    if (message) notify(box, message, error);
  };

  setupPage({ id: 'packages', title: 'Packages', render: (box) => show(box) });
}
