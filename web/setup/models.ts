// The model providers the broker may call, their keys, and which model the planner and the agent use.
// The server never sends a key back, so the page shows only whether one is set.
{
  const field = (label: string, input: HTMLElement) => el('label', {}, label, input);
  const path = (name: string, part = '') => `/v1/admin/models/providers/${encodeURIComponent(name)}${part}`;
  const APIS = ['anthropic-messages', 'openai-completions', 'openai-responses', 'mistral-conversations'];

  const show = async (box: HTMLElement, message?: string, error = false, open?: string): Promise<void> => {
    box.replaceChildren(el('h2', {}, 'Models'));
    const [{ config, version }, st] = await Promise.all([getConfig(), adminCall('/v1/admin/models')]);
    if (!st.ok) return notify(box, st.body.error || `The server replied ${st.status}.`, true);
    const providers: Record<string, any> = config.providers ?? {}, keys: Record<string, boolean> = st.body.keys;
    const names = Object.keys(providers).sort();
    const detail = el('div', {});
    const after = async (r: { ok: boolean; status: number; body: any }, done: string) => {
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      await show(box, [done, r.body.broker].filter(Boolean).join(' '), false, open);
    };
    const input = (value = '', extra: Record<string, string> = {}) => { const i = el('input', { type: 'text', ...extra }) as HTMLInputElement; i.value = value; return i; };
    const select = (options: string[], value: string) => {
      const s = el('select', {}, options.map((o) => el('option', { value: o }, o))) as HTMLSelectElement;
      s.value = value;
      return s;
    };

    const chosen = (['planner', 'agent'] as const).map((which) => {
      const m = config.models?.[which] ?? {};
      return [which, select(names, m.provider), input(m.model, { required: '' })] as const;
    });
    const models = el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
      e.preventDefault();
      const body = Object.fromEntries(chosen.map(([which, p, m]) => [which, { provider: p.value, model: m.value.trim() }]));
      await after(await adminCall('/v1/admin/models', 'PUT', { models: body, version }), 'Models saved. The next run uses them.');
    } }, chosen.map(([which, p, m]) => el('fieldset', {}, el('legend', {}, which === 'planner' ? 'Planner' : 'Agent'), field('Provider', p), field('Model', m))),
    el('p', { class: 'hint' }, 'The planner only picks access, so a smaller, faster model is enough. Run "contagents doctor" to check that the provider has a model.'),
    el('div', {}, el('button', { type: 'submit' }, 'Save models')));

    const edit = (name: string | null): void => {
      open = name ?? undefined;
      clearNotice(box);
      const p = name ? providers[name] : { api: 'openai-completions' };
      const nameIn = input(name ?? '', { required: '', pattern: '[a-z0-9][a-z0-9_\\-]{0,40}', ...(name && { readonly: '' }) });
      const api = select(APIS, p.api), base = input(p.upstream, { required: '', placeholder: 'https://api.example.com/v1' }), env = input(p.keyEnv, { placeholder: 'EXAMPLE_API_KEY' });
      const form = el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
        e.preventDefault();
        open = nameIn.value;
        const provider = { api: api.value, upstream: base.value.trim(), ...(env.value.trim() && { keyEnv: env.value.trim() }) };
        await after(await adminCall(path(nameIn.value), 'PUT', { provider, version }), 'Saved.');
      } },
      field('Name', nameIn), field('API', api), field('Base URL', base), field('Key name', env),
      el('p', { class: 'hint' }, 'OpenAI-compatible base URLs end in /v1, as does OpenAI\'s own for openai-responses. Anthropic\'s is https://api.anthropic.com and Mistral\'s is https://api.mistral.ai. A server on this machine needs no key.'),
      el('div', {}, el('button', { type: 'submit' }, 'Save'), ' ',
        name ? el('button', { type: 'button', class: 'secondary', onclick: async () => {
          if (!confirm(`Remove ${name}?`)) return;
          open = undefined;
          await after(await adminCall(path(name), 'DELETE', { version }), 'Removed.');
        } }, 'Remove') : null, ' ',
        el('button', { type: 'button', class: 'secondary', onclick: () => { open = undefined; clearNotice(box); detail.replaceChildren(); } }, 'Cancel')));
      detail.replaceChildren(el('h3', {}, name ?? 'New provider'), form);
      if (!name || !p.keyEnv) return;
      const key = el('input', { type: 'password', autocomplete: 'off', required: '' }) as HTMLInputElement;
      detail.append(el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
        e.preventDefault();
        const r = await adminCall(path(name, '/key'), 'PUT', { key: key.value });
        key.value = '';
        await after(r, 'Key saved.');
      } }, el('h3', {}, 'Key'), el('p', { class: 'hint' }, `${p.keyEnv}: ${keys[name] ? 'set' : 'not set'}`),
      field(keys[name] ? 'Replace key' : 'Key', key), el('div', {}, el('button', { type: 'submit' }, 'Save key'))));
    };

    const uses = (n: string) => (['planner', 'agent'] as const).filter((w) => config.models?.[w]?.provider === n).join(', ');
    box.append(models, el('h3', {}, 'Providers'),
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'Name'), el('th', {}, 'Base URL'), el('th', {}, 'Key'), el('th', {}, 'Used by'))),
        el('tbody', {}, names.map((n) => el('tr', { tabindex: '0', onclick: () => edit(n), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') edit(n); } },
          el('td', {}, n, el('div', { class: 'hint' }, providers[n].api)),
          el('td', { class: 'mono' }, providers[n].upstream),
          el('td', {}, providers[n].keyEnv ? (keys[n] ? 'Set' : el('span', { class: 'error' }, 'Missing')) : 'None'),
          el('td', {}, uses(n) || 'None'))))),
      el('p', { class: 'hint' }, st.body.store === 'keychain' ? 'Keys are saved in the Keychain.' : st.body.store === 'systemd' ? 'Keys are saved as encrypted systemd credentials.' : 'Keys are saved in secrets.env.'),
      el('button', { type: 'button', onclick: () => edit(null) }, 'Add provider'),
      detail);
    if (open && providers[open]) edit(open);
    if (message) notify(box, message, error);
  };

  setupPage({ id: 'models', title: 'Models', render: (box) => show(box) });
}
