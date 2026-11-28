// The doctor checks with their fixes, and a banner on every view while one fails. Only admins get the checks, so others see only that something is wrong.
{
  type Check = { ok: boolean; what: string; fix?: string; warn?: boolean };
  type Health = { ok: boolean; at: number; checks: Check[] };

  // The banner goes above every view. Admins get a link to this page, and everyone else learns only that an admin can fix it.
  const banner = (ok: boolean | null) => {
    document.getElementById('health-banner')?.remove();
    if (ok !== false) return;
    document.querySelector('main')?.prepend(el('p', { id: 'health-banner', class: 'notice', role: 'alert' }, admin
      ? ['A setup check failed. ', el('a', { href: '#setup/health' }, 'See health')]
      : 'The server has a setup problem. An admin can fix it.'));
  };
  const poll = async () => {
    if (!token) return banner(null);
    const r = await api('/v1/health').catch(() => null);
    banner(r?.ok ? !!(await r.json()).ok : null);
  };
  setInterval(() => void poll(), 15_000);
  window.addEventListener('hashchange', () => void poll());

  const show = (box: HTMLElement, h: Health) => {
    box.querySelector('table')?.remove();
    box.querySelector(':scope > .hint')?.remove();
    banner(h.ok);
    box.append(el('p', { class: 'hint' }, `Checked ${new Date(h.at).toLocaleString()}`), el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Status'), el('th', {}, 'Check'), el('th', {}, 'Fix'))),
      el('tbody', {}, h.checks.map((c) => el('tr', {},
        el('td', { class: c.ok ? 'status-ok' : c.warn ? 'status-running' : 'status-failed' }, c.ok ? 'OK' : c.warn ? 'Warning' : 'Failed'),
        el('td', {}, c.what),
        el('td', {}, c.ok ? '' : c.fix ?? ''))))));
  };

  setupPage({
    id: 'health', title: 'Health',
    async render(box) {
      const again = el('button', { type: 'button', class: 'secondary' }, 'Check again') as HTMLButtonElement;
      again.addEventListener('click', async () => {
        again.disabled = true;
        const r = await adminCall('/v1/admin/health', 'POST').finally(() => { again.disabled = false; });
        if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
        show(box, r.body);
      });
      box.append(again);
      const r = await adminCall('/v1/admin/health');
      if (!r.ok) return notify(box, r.body.error || `The server replied ${r.status}.`, true);
      show(box, r.body);
    },
  });
}
