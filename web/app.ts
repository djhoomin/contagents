// Served as JavaScript after Node strips the types, so only erasable type syntax belongs here.
// Every piece of run data is untrusted, so it only ever reaches the page as text nodes.
type Plan = { tools?: string[]; packages?: string[]; folders?: Record<string, string>; services?: Record<string, { methods: string[]; pathPrefix: string }[]> };
type RunEvent = { type: string; at: number; [key: string]: any };
type Result = { error?: string; answer?: string; proposed?: Plan; adds?: Plan; flow?: Plan; repeats_changes?: boolean; approve_within_ms?: number; [key: string]: any };
type View = { id: string; principal?: string; query: string; status: string; at: number; ms?: number; finished?: number; plan?: Plan; cache?: string; events: RunEvent[]; answer?: string; result?: Result | null };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = 'contagents-token', AFTER = 'contagents-after', RENEW = 'contagents-renew';
let token = '';
try { token = sessionStorage.getItem(KEY) || ''; } catch { /* storage can be blocked */ }
let renewTimer = 0, selected = '', poll = 0, live = false, followUp: { id: string; query: string } | null = null;

function el(tag: string, props: Record<string, any> = {}, ...kids: unknown[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v as EventListener);
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}

const secs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const money = (n: number) => (n ? `$${n.toFixed(4)}` : '');
function access(p: Plan | undefined): string {
  const items = [...(p?.tools ?? []), ...(p?.packages ?? []), ...Object.entries(p?.folders ?? {}).map(([f, m]) => `${f} (${m})`),
    ...Object.entries(p?.services ?? {}).map(([s, rules]) => `${s} (${rules.map((r) => `${r.methods.join('/')} ${r.pathPrefix}`).join(', ')})`)];
  return items.join(', ') || 'no access needed';
}
// The same wording as the terminal.
function describe(e: RunEvent): string | null {
  switch (e.type) {
    case 'planned': return `✓ ${e.cached ? 'Reused a plan' : `Planned in ${secs(e.ms)}`}. Access is ${access(e.plan)}`;
    case 'image': return `… ${e.stage === 'building' ? (e.expired ? 'Rebuilding an expired image with' : 'Building an image with') : 'Fetching the cold image with'} ${e.packages.join(', ')}`;
    case 'image_ready': return `✓ Image ready in ${secs(e.ms)} (${e.cache})`;
    case 'agent_started': return '… Starting the agent';
    case 'tool_started': return `→ ${e.tool}  ${e.args}`;
    case 'tool_done': return e.ok ? null : `✗ ${e.tool} failed after ${secs(e.ms)}`;
    case 'model_call': return `${e.phase} called ${e.model}, ${e.input} tokens in, ${e.output} out${e.cost ? `, ${money(e.cost)}` : ''}, ${secs(e.ms)}`;
    case 'model_retry': return `! The model is being retried. ${e.reason}`;
    case 'escalating': return `! The agent needs more. ${e.missing}`;
    case 'broker': return `${e.status >= 400 ? '✗' : '✓'} Service call ${e.method} ${e.url} returned ${e.status}${e.note ? `, ${e.note}` : ''}`;
    default: return null;
  }
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) } });
  if (r.status === 401) { signOut('The token was not accepted.'); throw new Error('unauthorised'); }
  return r;
}

// Reads an NDJSON run stream and hands each record to onRecord.
async function stream(path: string, body: object, onRecord: (record: RunEvent & Result) => void): Promise<void> {
  const r = await api(path, { method: 'POST', body: JSON.stringify(body), headers: { accept: 'application/x-ndjson' } });
  if (r.headers.get('content-type') !== 'application/x-ndjson') {
    const j: { error?: string } = await r.json().catch(() => ({}));
    onRecord({ type: 'result', at: Date.now(), code: r.status, status: 'refused', error: j.error || `The server replied ${r.status}.` });
    return;
  }
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    for (let i: number; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) onRecord(JSON.parse(buffer.slice(0, i)));
  }
}

function render(view: View): void {
  const box = $('detail');
  const usage = view.events.filter((e) => e.type === 'model_call').reduce((u, e) => ({ input: u.input + e.input, output: u.output + e.output, cost: u.cost + e.cost }), { input: 0, output: 0, cost: 0 });
  const r: Result = view.result || {};
  const lines = view.events.map((e) => [e.at, describe(e)] as const).filter(([, text]) => text);
  box.replaceChildren(...[
    el('dl', {},
      el('dt', {}, 'Query'), el('dd', {}, view.query),
      ...(view.principal ? [el('dt', {}, 'Caller'), el('dd', {}, view.principal)] : []),
      el('dt', {}, 'Status'), el('dd', { class: `status-${view.status}` }, view.status),
      el('dt', {}, 'Access'), el('dd', {}, view.plan ? access(view.plan) : 'not planned yet'),
      el('dt', {}, 'Image'), el('dd', {}, view.cache || 'none'),
      el('dt', {}, 'Usage'), el('dd', {}, `${usage.input} tokens in, ${usage.output} out${usage.cost ? `, ${money(usage.cost)}` : ''}`),
      el('dt', {}, 'Time'), el('dd', {}, `${new Date(view.at).toLocaleString()}${view.ms != null ? `, took ${secs(view.ms)}` : ''}`)),
    el('ol', { class: 'timeline mono' }, lines.map(([at, text]) => el('li', {}, el('span', { class: 'at' }, `+${secs(at - view.at)}`), el('span', {}, text)))),
    approval(view),
    view.status === 'ok' && view.id ? el('button', { type: 'button', class: 'secondary', onclick: () => setFollowUp(view) }, 'Ask a follow-up') : null,
    view.answer ? el('pre', { class: 'answer' }, view.answer) : r.error ? el('p', { class: 'answer error' }, r.error) : null,
  ].filter((part): part is HTMLElement => part !== null));
  box.hidden = false;
}

function approval(view: View): HTMLElement | null {
  const r = view.result;
  if (view.status !== 'needs_access' || !r?.proposed) return null;
  if (r.approve_within_ms && Date.now() - (view.finished ?? 0) > r.approve_within_ms) return el('p', { class: 'hint' }, 'The approval time has passed, so run the query again.');
  const button = el('button', { type: 'button', onclick: () => { (button as HTMLButtonElement).disabled = true; follow(`/v1/runs/${view.id}/approve`, {}, view.query); } }, 'Allow for one run');
  return el('div', { class: 'approval' },
    r.adds ? el('p', {}, `The agent asks for this extra access: ${access(r.adds)}.`) : null,
    r.flow ? el('p', {}, `This run would let an agent read private data and send data out: ${access(r.flow)}.`) : null,
    r.repeats_changes ? el('p', {}, 'Approving runs the query again, including any changes the first run already made.') : null,
    button);
}

// Starts a run, or an approval, and shows it as it happens.
async function follow(path: string, body: object, query: string): Promise<void> {
  clearInterval(poll);
  live = true;
  const view: View = { id: '', query, status: 'running', at: Date.now(), events: [], answer: '', result: null };
  render(view);
  try {
    await stream(path, body, (rec) => {
      if (rec.type === 'accepted') { view.id = selected = rec.run_id; return; }
      if (rec.type === 'text') { view.answer += rec.delta; } else if (rec.type === 'thinking') { view.answer = ''; } else if (rec.type === 'result') {
        Object.assign(view, { status: rec.status, ms: Date.now() - view.at, finished: Date.now(), result: rec, answer: rec.answer || view.answer, plan: rec.plan || view.plan, cache: rec.cache });
      } else {
        if (rec.type === 'planned') view.plan = rec.plan;
        if (rec.type === 'image_ready') view.cache = rec.cache;
        view.events.push(rec);
      }
      render(view);
    });
  } catch (e) {
    if ((e as Error).message !== 'unauthorised') { view.status = 'failed'; view.result = { error: 'The connection closed before the run finished.' }; render(view); }
  } finally { live = false; }
  loadRuns();
}

async function show(id: string): Promise<void> {
  selected = id;
  clearInterval(poll);
  const load = async () => {
    const r = await api(`/v1/runs/${id}`);
    if (!r.ok || selected !== id || live) return;
    const run = await r.json();
    render({ ...run, answer: run.result?.answer, finished: run.at + (run.ms ?? 0) });
    if (run.status !== 'running') clearInterval(poll);
    for (const tr of $('runs').children) tr.setAttribute('aria-selected', String((tr as HTMLElement).dataset.id === id));
  };
  await load();
  poll = window.setInterval(load, 2000);
}

async function loadRuns(): Promise<void> {
  const r = await api('/v1/runs');
  if (!r.ok) return;
  const { runs }: { runs: any[] } = await r.json();
  $('empty').hidden = runs.length > 0;
  $('runs').replaceChildren(...runs.map((run) => {
    const tr = el('tr', { tabindex: '0', 'aria-selected': String(run.id === selected), onclick: () => show(run.id), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(run.id); } } },
      el('td', {}, new Date(run.at).toLocaleString()),
      el('td', { class: `status-${run.status}` }, run.status),
      el('td', { class: 'num' }, run.ms == null ? '' : secs(run.ms)),
      el('td', { class: 'num' }, money(run.usage.cost)),
      el('td', {}, run.cache || ''),
      el('td', { class: 'query', title: run.query }, run.query));
    tr.dataset.id = run.id;
    return tr;
  }));
}

function setFollowUp(view: View | null): void {
  followUp = view && { id: view.id, query: view.query };
  $('following').hidden = !followUp;
  $('following-query').textContent = followUp ? followUp.query : '';
  if (followUp) $('query').focus();
}

function signOut(message = ''): void {
  token = '';
  clearTimeout(renewTimer);
  try { sessionStorage.removeItem(KEY); sessionStorage.removeItem(RENEW); } catch { /* nothing kept */ }
  clearInterval(poll);
  $('app').hidden = true;
  $('signout').hidden = true;
  $('signin').hidden = false;
  $('signin-error').textContent = message;
}

function signIn(): void {
  $('signin').hidden = true;
  $('app').hidden = false;
  $('signout').hidden = false;
  loadRuns();
  openLinkedRun();
}

// An agent hands its owner a link such as /#run=<id>, which opens that run with its Allow button.
function openLinkedRun(): void {
  const id = /^#run=([0-9a-f]{16})$/.exec(location.hash)?.[1];
  if (id && token) show(id);
}
window.addEventListener('hashchange', openLinkedRun);

// Providers on the server sign in through the browser. The page keeps a linked run across the round trip.
async function listProviders(): Promise<void> {
  const r = await fetch('/v1/login').catch(() => null);
  const names = r?.ok ? Object.keys((await r.json()).providers ?? {}) : [];
  const keep = () => { try { sessionStorage.setItem(AFTER, location.hash); } catch { /* the link is lost */ } };
  $('providers').replaceChildren(...names.map((n) => el('a', { class: 'button', href: `/v1/login/${encodeURIComponent(n)}`, onclick: keep }, `Sign in with ${n}`)));
  $('providers').hidden = !names.length;
}

// The sign-in callback returns a one-time ticket in the hash, which is traded here for the token so the token never sits in a URL.
async function redeemTicket(): Promise<boolean> {
  const ticket = /^#signin=([A-Za-z0-9_-]+)$/.exec(location.hash)?.[1];
  if (!ticket && location.hash !== '#signin-failed') return false;
  let after = '';
  try { after = sessionStorage.getItem(AFTER) || ''; sessionStorage.removeItem(AFTER); } catch { /* no linked run */ }
  history.replaceState(null, '', location.pathname + after);
  const r = ticket ? await fetch('/v1/login/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) }).catch(() => null) : null;
  const j: { token?: string; refresh?: string; provider?: string } = r?.ok ? await r.json().catch(() => ({})) : {};
  if (typeof j.token !== 'string') { signOut('The sign-in was refused or expired. Try again.'); return true; }
  keep(j.token, j.refresh && j.provider ? { provider: j.provider, refresh: j.refresh } : null);
  signIn();
  return true;
}

// A provider's token expires, often within an hour, so the page renews it a minute before. If renewal fails, the next 401 signs the person out.
function keep(t: string, renew: { provider: string; refresh: string } | null): void {
  token = t;
  try { sessionStorage.setItem(KEY, t); if (renew) sessionStorage.setItem(RENEW, JSON.stringify(renew)); } catch { /* the token lasts until reload */ }
  schedule();
}
function schedule(): void {
  clearTimeout(renewTimer);
  let renew: { provider: string; refresh: string } | null = null, exp = 0;
  try { renew = JSON.parse(sessionStorage.getItem(RENEW) || 'null'); } catch { /* no renewal */ }
  try { exp = Number(JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp) * 1000; } catch { /* a static token does not expire */ }
  if (!renew || !exp) return;
  renewTimer = setTimeout(async () => {
    const r = await fetch('/v1/login/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(renew) }).catch(() => null);
    const j: { token?: string; refresh?: string } = r?.ok ? await r.json().catch(() => ({})) : {};
    if (typeof j.token === 'string') keep(j.token, { provider: renew!.provider, refresh: j.refresh ?? renew!.refresh });
  }, Math.max(0, exp - Date.now() - 60_000));
}

$('signin').addEventListener('submit', (e) => {
  e.preventDefault();
  try { sessionStorage.removeItem(RENEW); } catch { /* nothing kept */ }
  keep($<HTMLInputElement>('token').value.trim(), null);
  $<HTMLInputElement>('token').value = '';
  signIn();
});
$('signout').addEventListener('click', () => signOut());
$('unfollow').addEventListener('click', () => setFollowUp(null));
$('ask').addEventListener('submit', (e) => {
  e.preventDefault();
  const query = $<HTMLTextAreaElement>('query').value.trim();
  if (!query) return;
  follow('/v1/runs', followUp ? { query, continue: followUp.id } : { query }, query);
  $<HTMLTextAreaElement>('query').value = '';
  setFollowUp(null);
});
setInterval(() => { if (token && !document.hidden) loadRuns().catch(() => {}); }, 10_000);
void listProviders();
void redeemTicket().then((done) => { if (!done) { if (token) { schedule(); signIn(); } else signOut(); } });
