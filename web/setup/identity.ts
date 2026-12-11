// The identity page lists the OIDC providers and adds, edits or removes one. The server checks a new issuer before it saves anything.
{
  type Provider = { issuer: string; clientId: string; roles: Record<string, string[]>; admin?: string };
  type Check = { ok: boolean; keys?: number; device?: boolean; error?: string };
  const checked = (c: Check) => (c.ok
    ? `Discovery and ${c.keys} signing ${c.keys === 1 ? 'key' : 'keys'} found. ${c.device ? 'The CLI can sign in with the device flow.' : 'The provider has no device flow, so the CLI cannot sign in with it.'}`
    : `Check failed because ${c.error}.`);

  async function render(box: HTMLElement, message?: [string, boolean]): Promise<void> {
    const { config, version } = await getConfig();
    const providers: Record<string, Provider> = config.oidc ?? {};
    const roleNames = Object.keys(config.roles ?? {});
    const view = el('div');
    box.replaceChildren(box.firstElementChild ?? '', view);
    if (message) notify(box, ...message);
    const reply = async (r: { ok: boolean; status: number; body: any }, done: string) => {
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      await render(box, [r.body.check ? `${done} ${checked(r.body.check)}` : done, false]);
    };

    function form(name: string | null): void {
      const p: Provider = name ? providers[name] : { issuer: '', clientId: '', roles: {} };
      const nameIn = el('input', { id: 'idp-name', required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}', ...(name && { value: name, disabled: '' }) }) as HTMLInputElement;
      const issuerIn = el('input', { id: 'idp-issuer', type: 'url', required: '', value: p.issuer, ...(p.admin && { disabled: '', title: 'An admin provider is changed in the config file.' }) }) as HTMLInputElement;
      const clientIn = el('input', { id: 'idp-client', required: '', value: p.clientId, ...(p.admin && { disabled: '', title: 'An admin provider is changed in the config file.' }) }) as HTMLInputElement;
      const groups = el('div');
      const addGroup = (group = '', roles: string[] = []) => {
        const row = el('div', { class: 'idp-group' },
          el('input', { 'aria-label': 'Group', value: group }),
          roleNames.map((r) => el('label', { class: 'check' }, el('input', { type: 'checkbox', value: r, ...(roles.includes(r) && { checked: '' }) }), r)),
          el('button', { type: 'button', class: 'secondary', onclick: () => row.remove() }, 'Remove'));
        groups.append(row);
      };
      for (const [g, r] of Object.entries(p.roles ?? {})) addGroup(g, r);
      const save = async (e: Event) => {
        e.preventDefault();
        const roles: Record<string, string[]> = {};
        for (const row of groups.children) {
          const g = row.querySelector('input')!.value.trim();
          if (g) roles[g] = [...row.querySelectorAll<HTMLInputElement>('input[type=checkbox]:checked')].map((c) => c.value);
        }
        const n = name ?? nameIn.value.trim();
        notify(box, 'Checking the provider.');
        await reply(await adminCall(`/v1/admin/identity/${encodeURIComponent(n)}`, 'PUT', { version, issuer: issuerIn.value.trim(), clientId: clientIn.value.trim(), roles }), `Saved ${n}.`);
      };
      view.replaceChildren(el('form', { class: 'setup-form', onsubmit: save },
        el('div', {}, el('label', { for: 'idp-name' }, 'Name'), nameIn),
        el('div', {}, el('label', { for: 'idp-issuer' }, 'Issuer URL'), issuerIn),
        el('div', {}, el('label', { for: 'idp-client' }, 'Client ID'), clientIn),
        el('fieldset', {}, el('legend', {}, 'Groups'), groups, el('button', { type: 'button', class: 'secondary', onclick: () => addGroup() }, 'Add group')),
        name ? el('p', { class: 'hint' }, `Admin group: ${p.admin ?? 'none'}. Set in the config file on the server.`) : null,
        el('div', {}, el('button', { type: 'submit' }, 'Check and save'), ' ', el('button', { type: 'button', class: 'secondary', onclick: () => render(box) }, 'Cancel'))));
    }

    const names = Object.keys(providers);
    view.append(names.length
      ? el('table', { class: 'idp-table' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Name'), el('th', {}, 'Issuer'), el('th', {}, 'Client ID'), el('th', {}, 'Groups'), el('th', {}, 'Admin group'), el('th', {}, ''))),
        el('tbody', {}, names.map((n) => {
          const p = providers[n];
          return el('tr', {},
            el('td', {}, n),
            el('td', { class: 'mono' }, p.issuer),
            el('td', { class: 'mono' }, p.clientId),
            el('td', {}, Object.entries(p.roles ?? {}).map(([g, r]) => el('div', {}, `${g} → ${r.join(', ') || 'no roles'}`))),
            el('td', {}, p.admin ? el('span', { title: 'Set in the config file on the server' }, p.admin) : el('span', { class: 'hint' }, 'None')),
            el('td', { class: 'idp-actions' },
              el('button', { type: 'button', class: 'secondary', onclick: () => form(n) }, 'Edit'),
              el('button', { type: 'button', class: 'secondary', onclick: async () => {
                notify(box, `Checking ${n}.`);
                const r = await adminCall('/v1/admin/identity/check', 'POST', { issuer: p.issuer });
                r.ok ? notify(box, `${n}: ${checked(r.body)}`, !r.body.ok) : notify(box, r.body.error || `The server replied ${r.status}.`, true);
              } }, 'Check'),
              el('button', { type: 'button', class: 'secondary', onclick: async () => {
                if (confirm(`Remove ${n}? Its users can no longer sign in.`)) await reply(await adminCall(`/v1/admin/identity/${encodeURIComponent(n)}`, 'DELETE', { version }), `Removed ${n}.`);
              } }, 'Remove')));
        })))
      : el('p', { class: 'hint' }, 'No identity providers.'));
    view.append(el('button', { type: 'button', onclick: () => form(null) }, 'Add provider'));
  }

  setupPage({ id: 'identity', title: 'Identity', render: (box) => render(box) });
}
