// Routes for the schedules page. Changes go through change(), so loadConfig validates each schedule and the change is recorded.
import { Conflict, change, readRaw, type Ctx, type Route } from '../admin.ts';
import { next, parseCron } from '../schedule.ts';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const bad = (error: string) => ({ code: 400, body: { error } });

// The schedule as the page sent it. Only these fields reach the config, and loadConfig checks their values.
function fields(b: any) {
  return { principal: b.principal, query: b.query, cron: b.cron, ...(b.paused !== undefined && { paused: b.paused }) };
}

// Saves a change against the version the page read. The tick then registers a new schedule straight away, so it does not miss
// a time that comes before the next minute's tick, and a pause takes effect at once.
function save(ctx: Ctx, edit: (raw: any) => void, note: string) {
  if (typeof ctx.body?.version !== 'string') return bad('send the version the page read');
  const { version } = change(ctx, ctx.body.version, edit, note);
  void ctx.hooks.tick?.();
  return { code: 200, body: { version } };
}

export const route: Route = async (ctx) => {
  if (!ctx.path.startsWith('/v1/admin/schedules')) return;
  // The test helper passes the query string in the path, so it is dropped here.
  const path = ctx.path.split('?')[0];
  const b = ctx.body ?? {};
  if (ctx.path === '/v1/admin/schedules' && ctx.method === 'GET') {
    const { raw, version } = readRaw(ctx.configFile), now = Date.now();
    const rows = new Map((ctx.db.prepare('SELECT s.name, s.run_id, r.at, r.status FROM schedules s LEFT JOIN runs r ON r.id = s.run_id').all() as any[]).map((r) => [r.name, r]));
    const schedules = Object.entries<any>(raw.schedules ?? {}).map(([name, s]) => {
      const f = typeof s.cron === 'string' ? parseCron(s.cron) : null, r = rows.get(name);
      return { name, principal: s.principal, query: s.query, cron: s.cron, paused: s.paused === true,
        next: f && !s.paused ? next(f, now, 1)[0] ?? null : null, last: r?.at ? { run_id: r.run_id, at: r.at, status: r.status } : null };
    });
    return { code: 200, body: { schedules, principals: Object.keys(raw.principals ?? {}), version } };
  }
  if (path === '/v1/admin/schedules/next' && ctx.method === 'GET') {
    const cron = ctx.query.get('cron') ?? '', f = cron.length <= 200 ? parseCron(cron) : null;
    return f ? { code: 200, body: { times: next(f, Date.now(), 3) } } : bad('the cron time needs five fields: minute, hour, day of month, month and day of week');
  }
  if (ctx.path === '/v1/admin/schedules' && ctx.method === 'POST') {
    if (typeof b.name !== 'string' || !NAME.test(b.name)) return bad('a schedule name has up to 48 letters, digits, hyphens and underscores, and starts with a letter or digit');
    return save(ctx, (raw) => {
      raw.schedules ??= {};
      if (Object.hasOwn(raw.schedules, b.name)) throw new Conflict(`there is already a schedule ${b.name}`);
      raw.schedules[b.name] = fields(b);
    }, `Added schedule ${b.name}.`);
  }
  const m = /^\/v1\/admin\/schedules\/([^/]+)(\/run)?$/.exec(ctx.path);
  if (!m) return;
  // A valid name needs no URL decoding, so anything else is simply not found.
  const name = m[1], { raw } = readRaw(ctx.configFile), s = NAME.test(name) && Object.hasOwn(raw.schedules ?? {}, name) ? raw.schedules[name] : undefined;
  if (!s) return { code: 404, body: { error: 'there is no such schedule' } };
  if (m[2] && ctx.method === 'POST') {
    // A run started by hand leaves the schedule's last start alone, so it does not move the next time.
    if (!Object.hasOwn(raw.principals ?? {}, s.principal)) return bad(`principal ${s.principal} is not in the config`);
    try { return { code: 200, body: { run_id: await ctx.hooks.run({ name: s.principal }, s.query) } }; } catch (e) {
      if ((e as Error).message === 'too many active runs') return { code: 429, body: { error: 'the server is at its run limit, so try again shortly' } };
      throw e;
    }
  }
  if (m[2]) return;
  if (ctx.method === 'PUT') return save(ctx, (c) => { c.schedules[name] = fields(b); }, `Changed schedule ${name}.`);
  if (ctx.method === 'DELETE') return save(ctx, (c) => { delete c.schedules[name]; }, `Removed schedule ${name}.`);
};
