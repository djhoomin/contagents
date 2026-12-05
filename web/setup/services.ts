// The services agents may call through the broker, their secrets, and which methods and paths each role may use on them.
// The server never sends a secret back, so the page shows only whether one is set.
{
  type Rule = { methods: string[]; pathPrefix: string };
  // One rule per line, such as "GET POST /repos/". The last word is the path prefix.
  const ruleText = (rules: Rule[] = []) => rules.map((r) => `${r.methods.join(' ')} ${r.pathPrefix}`).join('\n');
  const parseRules = (text: string): Rule[] => text.split('\n').map((l) => l.trim().split(/\s+/)).filter((w) => w[0])
    .map((w) => ({ methods: w.slice(0, -1).map((m) => m.toUpperCase()), pathPrefix: w[w.length - 1] }));
  const field = (label: string, input: HTMLElement) => el('label', {}, label, input);
  const path = (name: string, part = '') => `/v1/admin/services/${encodeURIComponent(name)}${part}`;

  const show = async (box: HTMLElement, message?: string, error = false, open?: string): Promise<void> => {
    box.replaceChildren(el('h2', {}, 'Services'));
    const [{ config, version }, st] = await Promise.all([getConfig(), adminCall('/v1/admin/services')]);
    if (!st.ok) return notify(box, st.body.error || `The server replied ${st.status}.`, true);
    const services: Record<string, any> = config.services ?? {}, roles: Record<string, any> = config.roles ?? {};
    const secrets: Record<string, boolean> = st.body.secrets;
    const detail = el('div', {});
    // A reply that changed something reloads the page, so the next change sends the new version.
    const after = async (r: { ok: boolean; status: number; body: any }, done: string) => {
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      await show(box, [done, r.body.broker].filter(Boolean).join(' '), false, open);
    };

    const edit = (name: string | null): void => {
      open = name ?? undefined;
      clearNotice(box);
      const s = name ? services[name] : {};
      const input = (value = '', extra: Record<string, string> = {}) => { const i = el('input', { type: 'text', ...extra }) as HTMLInputElement; i.value = value; return i; };
      const nameIn = input(name ?? '', { required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}', ...(name && { readonly: '' }) });
      const desc = input(s.description, { required: '' }), base = input(s.baseUrl, { required: '', placeholder: 'https://api.example.com' });
      const header = input(s.auth?.header, { placeholder: 'Authorization' }), prefix = input(s.auth?.prefix, { placeholder: 'Bearer ' });
      const env = input(s.auth?.secretEnv, { placeholder: 'EXAMPLE_TOKEN' }), app = s.auth?.githubApp;
      const form = el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
        e.preventDefault();
        const service: any = { description: desc.value, baseUrl: base.value.trim() };
        if (app) service.auth = s.auth;
        else if (header.value.trim() || env.value.trim()) service.auth = { header: header.value.trim(), secretEnv: env.value.trim(), ...(prefix.value && { prefix: prefix.value }) };
        open = nameIn.value;
        await after(await adminCall(path(nameIn.value), 'PUT', { service, version }), 'Saved.');
      } },
      field('Name', nameIn), field('Description', desc), field('Base URL', base),
      el('fieldset', {}, el('legend', {}, 'Auth'), ...(app ? [el('p', { class: 'hint' }, `Signs in as GitHub App ${app.appId}, installation ${app.installationId}, with a new token for each run. Change it in the config file.`)]
        : [field('Header', header), field('Prefix', prefix), field('Secret name', env)])),
      el('div', {}, el('button', { type: 'submit' }, 'Save'), ' ',
        name ? el('button', { type: 'button', class: 'secondary', onclick: async () => {
          if (!confirm(`Remove ${name}?`)) return;
          open = undefined;
          await after(await adminCall(path(name), 'DELETE', { version }), 'Removed.');
        } }, 'Remove') : null, ' ',
        el('button', { type: 'button', class: 'secondary', onclick: () => { open = undefined; clearNotice(box); detail.replaceChildren(); } }, 'Cancel')));
      detail.replaceChildren(el('h3', {}, name ?? 'New service'), form);
      if (!name) return;

      const keyName = s.auth?.secretEnv ?? app?.keyEnv;
      if (keyName) {
        const secret = el('input', { type: 'password', autocomplete: 'off', required: '' }) as HTMLInputElement;
        detail.append(el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
          e.preventDefault();
          const r = await adminCall(path(name, '/secret'), 'PUT', { secret: secret.value });
          secret.value = '';
          await after(r, 'Secret saved.');
        } }, el('h3', {}, 'Secret'),
        el('p', { class: 'hint' }, `${keyName}: ${secrets[name] ? 'set' : 'not set'}${app ? '. Paste the App\'s private key.' : ''}`),
        field(secrets[name] ? 'Replace secret' : 'Secret', secret), el('div', {}, el('button', { type: 'submit' }, 'Save secret'))));
      }

      const boxes = Object.keys(roles).map((role) => {
        const t = el('textarea', { rows: '2', placeholder: 'GET /v1/' }) as HTMLTextAreaElement;
        t.value = ruleText(roles[role]?.services?.[name]);
        return [role, t] as const;
      });
      detail.append(el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
        e.preventDefault();
        const rules = Object.fromEntries(boxes.map(([role, t]) => [role, parseRules(t.value)]));
        await after(await adminCall(path(name, '/rules'), 'PUT', { rules, version }), 'Rules saved.');
      } }, el('h3', {}, 'Role access'), el('p', { class: 'hint' }, 'One rule per line: methods, then a path prefix.'),
      boxes.map(([role, t]) => field(role, t)), el('div', {}, el('button', { type: 'submit' }, 'Save rules'))));
    };

    const names = Object.keys(services).sort();
    box.append(
      names.length ? el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'Name'), el('th', {}, 'Base URL'), el('th', {}, 'Secret'), el('th', {}, 'Roles'))),
        el('tbody', {}, names.map((n) => el('tr', { tabindex: '0', onclick: () => edit(n), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') edit(n); } },
          el('td', {}, n, el('div', { class: 'hint' }, services[n].description)),
          el('td', { class: 'mono' }, services[n].baseUrl),
          el('td', {}, services[n].auth ? (secrets[n] ? 'Set' : el('span', { class: 'error' }, 'Missing')) : 'None'),
          el('td', {}, Object.keys(roles).filter((r) => roles[r]?.services?.[n]).join(', ') || 'None'))))) : el('p', { class: 'hint' }, 'No services.'),
      el('p', { class: 'hint' }, st.body.store === 'keychain' ? 'Secrets are saved in the Keychain.' : st.body.store === 'systemd' ? 'Secrets are saved as encrypted systemd credentials.' : st.body.secretsChanged ? `Secrets changed ${new Date(st.body.secretsChanged).toLocaleString()}` : 'No secrets file.'),
      el('button', { type: 'button', onclick: () => edit(null) }, 'Add service'),
      detail);
    if (open && services[open]) edit(open);
    if (message) notify(box, message, error);
  };

  setupPage({ id: 'services', title: 'Services', render: (box) => show(box) });
}
