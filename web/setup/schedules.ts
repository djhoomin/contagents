// Schedules from the config, with when each runs next and a link to the run it last started. Every value is shown as text.
{
  type Schedule = { name: string; principal: string; query: string; cron: string; paused: boolean; next: number | null; last: { run_id: string; at: number; status: string } | null };
  type List = { schedules: Schedule[]; principals: string[]; version: string };
  const when = (t: number) => new Date(t).toLocaleString();
  const error = (r: { status: number; body: any }) => r.body.error || `The server replied ${r.status}.`;

  setupPage({
    id: 'schedules', title: 'Schedules',
    async render(box) {
      const list = el('div'), form = el('div');
      box.append(list, form);
      let data: List;

      async function load(message?: Node): Promise<void> {
        const r = await adminCall('/v1/admin/schedules');
        if (!r.ok) return notify(box, error(r), true);
        data = r.body;
        list.replaceChildren(
          message ?? '',
          data.schedules.length ? el('table', { class: 'schedules' },
            el('thead', {}, el('tr', {}, ['Name', 'Principal', 'Query', 'Cron', 'Next run', 'Last run', ''].map((h) => el('th', {}, h)))),
            el('tbody', {}, data.schedules.map((s) => el('tr', {},
              el('td', {}, s.name),
              el('td', {}, s.principal),
              el('td', { class: 'query', title: s.query }, s.query),
              el('td', { class: 'mono' }, s.cron),
              el('td', {}, s.paused ? 'Paused' : s.next ? when(s.next) : 'Never'),
              el('td', {}, s.last ? el('a', { href: `#run=${s.last.run_id}`, class: `status-${s.last.status}` }, when(s.last.at)) : 'Never'),
              el('td', { class: 'actions' },
                el('button', { type: 'button', class: 'secondary', onclick: () => edit(s) }, 'Edit'),
                el('button', { type: 'button', class: 'secondary', onclick: () => save('PUT', s.name, { ...s, paused: !s.paused }) }, s.paused ? 'Resume' : 'Pause'),
                el('button', { type: 'button', class: 'secondary', onclick: () => runNow(s.name) }, 'Run now'),
                el('button', { type: 'button', class: 'secondary', onclick: () => remove(s.name) }, 'Remove')))))) : el('p', { class: 'hint' }, 'No schedules.'),
          el('button', { type: 'button', onclick: () => edit(null) }, 'Add schedule'));
      }

      async function save(method: string, name: string, s: { principal: string; query: string; cron: string; paused: boolean }): Promise<boolean> {
        const path = method === 'POST' ? '/v1/admin/schedules' : `/v1/admin/schedules/${encodeURIComponent(name)}`;
        const r = await adminCall(path, method, { name, principal: s.principal, query: s.query, cron: s.cron, ...(s.paused && { paused: true }), version: data.version });
        if (!r.ok) { notify(box, error(r), true); return false; }
        notify(box, method === 'POST' ? `Added ${name}.` : `Saved ${name}.`);
        await load();
        return true;
      }

      async function remove(name: string): Promise<void> {
        if (!confirm(`Remove schedule ${name}?`)) return;
        const r = await adminCall(`/v1/admin/schedules/${encodeURIComponent(name)}`, 'DELETE', { version: data.version });
        if (!r.ok) return notify(box, error(r), true);
        notify(box, `Removed ${name}.`);
        await load();
      }

      async function runNow(name: string): Promise<void> {
        const r = await adminCall(`/v1/admin/schedules/${encodeURIComponent(name)}/run`, 'POST', {});
        if (!r.ok) return notify(box, error(r), true);
        await load(el('p', { class: 'form-status ok-text' }, 'Started run ', el('a', { href: `#run=${r.body.run_id}` }, r.body.run_id), '.'));
      }

      function edit(s: Schedule | null): void {
        const name = el('input', { id: 'sched-name', required: '', maxlength: '48', ...(s && { readonly: '' }) }) as HTMLInputElement;
        const principal = el('select', { id: 'sched-principal' }, [...new Set([...data.principals, ...(s ? [s.principal] : [])])].map((p) => el('option', {}, p))) as HTMLSelectElement;
        const query = el('textarea', { id: 'sched-query', rows: '3', required: '' }) as HTMLTextAreaElement;
        const cron = el('input', { id: 'sched-cron', class: 'mono', required: '', placeholder: '0 9 * * 1' }) as HTMLInputElement;
        const paused = el('input', { type: 'checkbox' }) as HTMLInputElement;
        const preview = el('ul', { class: 'hint cron-next', 'aria-live': 'polite', 'aria-label': 'Next runs' });
        if (s) { name.value = s.name; principal.value = s.principal; query.value = s.query; cron.value = s.cron; paused.checked = s.paused; }
        let timer = 0, seq = 0;
        const showNext = async () => {
          const mine = ++seq, r = await adminCall(`/v1/admin/schedules/next?cron=${encodeURIComponent(cron.value)}`);
          if (mine !== seq) return;
          preview.replaceChildren(...(!r.ok ? [el('li', { class: 'error' }, error(r))]
            : r.body.times.length ? r.body.times.map((t: number) => el('li', {}, when(t))) : [el('li', {}, 'Never runs')]));
        };
        cron.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(showNext, 250); });
        if (s) void showNext();
        form.replaceChildren(el('form', { class: 'setup-form', onsubmit: async (e: Event) => {
          e.preventDefault();
          if (await save(s ? 'PUT' : 'POST', name.value.trim(), { principal: principal.value, query: query.value, cron: cron.value.trim(), paused: paused.checked })) form.replaceChildren();
        } },
          el('h3', {}, s ? `Edit ${s.name}` : 'Add schedule'),
          el('div', {}, el('label', { for: 'sched-name' }, 'Name'), name),
          el('div', {}, el('label', { for: 'sched-principal' }, 'Principal'), principal),
          el('div', {}, el('label', { for: 'sched-query' }, 'Query'), query),
          el('div', {}, el('label', { for: 'sched-cron' }, 'Cron'), cron, el('p', { class: 'hint' }, 'Minute, hour, day of month, month and day of week'), preview),
          el('label', { class: 'check' }, paused, 'Paused'),
          el('div', {}, el('button', { type: 'submit' }, 'Save'), ' ', el('button', { type: 'button', class: 'secondary', onclick: () => form.replaceChildren() }, 'Cancel'))));
        (s ? query : name).focus();
      }

      await load();
    },
  });
}
