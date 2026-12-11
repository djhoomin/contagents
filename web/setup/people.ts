// People and agents: who can call the server, with what roles, and who owns each agent. Tokens are made on the server and shown once.
{
  type Principal = { roles: string[]; owner?: string; admin?: boolean; hasToken?: boolean };
  const PROVIDER_USER = /^[^:]+:.+$/;

  // The same rule loadConfig applies, so the form can say what is wrong before the server refuses it.
  function ownerProblem(config: any, name: string, roles: string[], owner: string): string | null {
    if (!owner) return 'An agent needs an owner.';
    if (PROVIDER_USER.test(owner)) return Object.hasOwn(config.oidc ?? {}, owner.split(':')[0]) ? null : `There is no provider ${owner.split(':')[0]}.`;
    const o: Principal | undefined = Object.hasOwn(config.principals ?? {}, owner) ? config.principals[owner] : undefined;
    if (!o || o.owner !== undefined || owner === name) return `${owner} is not a person.`;
    const missing = roles.filter((r) => !o.roles.includes(r));
    return missing.length ? `${owner} lacks ${missing.join(', ')}.` : null;
  }

  async function copy(box: HTMLElement, text: string): Promise<void> {
    try { await navigator.clipboard.writeText(text); notify(box, 'Copied.'); } catch { notify(box, 'The browser did not allow copying, so select the text and copy it.', true); }
  }

  setupPage({
    id: 'people', title: 'People and agents',
    async render(box) {
      const shown = el('div'), list = el('div'), form = el('div');
      box.append(shown, list, form);
      let config: any = {}, version = '';

      const showToken = (r: { name: string; token: string; mcp?: string }) => shown.replaceChildren(el('div', { class: 'token-once' },
        el('h3', {}, `${r.mcp ? 'Agent' : 'Person'} token for ${r.name}`),
        el('p', { class: 'hint' }, 'This token will not be shown again.'),
        el('pre', { class: 'mono' }, r.token),
        el('button', { type: 'button', onclick: () => copy(box, r.token) }, 'Copy token'),
        r.mcp ? [el('h3', {}, 'Claude Code'), el('pre', { class: 'mono' }, r.mcp), el('button', { type: 'button', onclick: () => copy(box, r.mcp!) }, 'Copy command')] : null));

      async function act(path: string, method: string, body?: unknown): Promise<void> {
        const r = await adminCall(path, method, body);
        if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
        if (r.body.token) showToken(r.body); else shown.replaceChildren();
        notify(box, method === 'DELETE' ? 'Revoked.' : 'Saved.');
        await load();
      }

      function table(): HTMLElement {
        const ps = Object.entries<Principal>(config.principals ?? {});
        if (!ps.length) return el('p', { class: 'hint' }, 'No principals.');
        return el('table', { class: 'people' },
          el('thead', {}, el('tr', {}, ['Name', 'Kind', 'Roles', 'Owner', 'Admin', ''].map((h) => el('th', {}, h)))),
          el('tbody', {}, ps.map(([n, p]) => el('tr', {},
            el('td', {}, n),
            el('td', {}, p.owner !== undefined ? 'Agent' : 'Person'),
            el('td', {}, p.roles.join(', ')),
            el('td', {}, p.owner ?? ''),
            el('td', {}, p.admin ? 'Yes (config file)' : ''),
            el('td', { class: 'actions' },
              el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); form.replaceChildren(editor(n)); } }, 'Edit'),
              el('button', { type: 'button', class: 'secondary', ...(p.admin && { disabled: '', title: 'Admin tokens are changed in the config file.' }), onclick: () => {
                if (confirm(`Replace the token of ${n}? The old one stops working now.`)) void act(`/v1/admin/principals/${encodeURIComponent(n)}/token`, 'POST');
              } }, 'New token'),
              el('button', { type: 'button', class: 'secondary', ...(p.admin && { disabled: '', title: 'Admins are removed in the config file.' }), onclick: () => {
                if (confirm(`Revoke ${n}? Its token stops working on its next request and its schedules stop.`)) void act(`/v1/admin/principals/${encodeURIComponent(n)}`, 'DELETE');
              } }, 'Revoke'))))));
      }

      // Adds a principal when name is undefined, or edits the roles and owner of the named one.
      function editor(name?: string): HTMLElement {
        const p: Principal | undefined = name === undefined ? undefined : config.principals[name];
        const nameInput = el('input', { id: 'people-name', required: '', maxlength: '64', pattern: '[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}', autocomplete: 'off' }) as HTMLInputElement;
        const kind = el('select', { id: 'people-kind', required: '' },
          name === undefined ? el('option', { value: '', disabled: '', selected: '' }, 'Choose person or agent') : null,
          el('option', { value: 'person' }, 'Person'),
          el('option', { value: 'agent' }, 'Agent')) as HTMLSelectElement;
        kind.value = p ? (p.owner !== undefined ? 'agent' : 'person') : '';
        if (p?.admin) kind.disabled = true;
        const boxes = Object.keys(config.roles ?? {}).map((r) => {
          const c = el('input', { type: 'checkbox', value: r }) as HTMLInputElement;
          c.checked = !!p?.roles.includes(r);
          return c;
        });
        const people = Object.entries<Principal>(config.principals ?? {}).filter(([n, q]) => q.owner === undefined && n !== name).map(([n]) => n);
        const owner = el('input', { id: 'people-owner', list: 'people-owners', autocomplete: 'off', placeholder: 'person or provider:sub' }) as HTMLInputElement;
        owner.value = p?.owner ?? '';
        const ownerRow = el('div', {}, el('label', { for: 'people-owner' }, 'Owner'), owner,
          el('datalist', { id: 'people-owners' }, people.map((n) => el('option', { value: n }))));
        const problem = el('p', { class: 'error', role: 'alert' });
        const submit = el('button', { type: 'submit' }, name === undefined ? 'Add' : 'Save') as HTMLButtonElement;
        const roles = () => boxes.filter((b) => b.checked).map((b) => b.value);
        const check = () => {
          const agent = kind.value === 'agent';
          ownerRow.hidden = !agent;
          const why = agent ? ownerProblem(config, name ?? nameInput.value, roles(), owner.value.trim()) : null;
          problem.textContent = why ?? '';
          submit.disabled = !kind.value || !!why;
        };
        for (const i of [kind, owner, ...boxes]) i.addEventListener(i === owner ? 'input' : 'change', check);
        nameInput.addEventListener('input', check);
        check();

        const f = el('form', { class: 'setup-form' },
          el('h3', {}, name === undefined ? 'Add' : `Edit ${name}`),
          name === undefined ? el('div', {}, el('label', { for: 'people-name' }, 'Name'), nameInput) : null,
          el('div', {}, el('label', { for: 'people-kind' }, 'Kind'), kind,
            el('p', { class: 'hint' }, "A person approves their own extra access, while an agent's owner approves it. Choose Agent for a token meant for Claude, Codex or another client.")),
          el('fieldset', {}, el('legend', {}, 'Roles'), boxes.length ? boxes.map((b) => el('label', { class: 'check' }, b, b.value)) : el('p', { class: 'hint' }, 'No roles.')),
          ownerRow, problem,
          el('div', {}, submit, name === undefined ? null : el('button', { type: 'button', class: 'secondary', onclick: () => { clearNotice(box); form.replaceChildren(editor()); } }, 'Cancel')));
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!kind.value) return;
          const o = kind.value === 'agent' ? owner.value.trim() : undefined;
          if (name === undefined) return act('/v1/admin/principals', 'POST', { name: nameInput.value, roles: roles(), ...(o !== undefined && { owner: o }) });
          const next = structuredClone(config);
          next.principals[name].roles = roles();
          if (o === undefined) delete next.principals[name].owner; else next.principals[name].owner = o;
          const r = await saveConfig(next, version);
          if (!r.ok) return notify(box, r.error!, true);
          shown.replaceChildren();
          notify(box, 'Saved.');
          await load();
        });
        return f;
      }

      async function load(): Promise<void> {
        ({ config, version } = await getConfig());
        list.replaceChildren(table());
        form.replaceChildren(editor());
      }
      await load();
    },
  });
}
