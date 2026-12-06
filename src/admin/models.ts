// Routes for the models page. Like a service's secret, a provider's key goes to the configured store and never comes back,
// so the page learns only whether each key is set.
import { dirname } from 'node:path';
import { change, readRaw, type Ctx, type Route } from '../admin.ts';
import { secretSource, writeSecret } from '../secrets.ts';
import { APIS, ConfigError } from '../policy.ts';

const bad = (error: string) => ({ code: 400, body: { error } });
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);

// Checks the fields the page edits and returns the error, or null. loadConfig checks the key name and the https rule when the change is saved.
export function providerError(p: any): string | null {
  if (!isObject(p) || Object.keys(p).some((k) => !['api', 'upstream', 'keyEnv'].includes(k))) return 'a provider has only api, upstream and keyEnv';
  if (!APIS.includes(p.api)) return `the api must be one of ${APIS.join(', ')}`;
  if (typeof p.upstream !== 'string' || !URL.canParse(p.upstream) || /[?#]/.test(p.upstream)) return 'the base URL must be a URL with no query or fragment';
  return null;
}

// The broker reads providers and keys only when it starts, so a change restarts it through the server's hook.
async function apply(ctx: Ctx): Promise<string> {
  if (!ctx.hooks.restartBroker) return 'Restart the server to apply.';
  try { return (await ctx.hooks.restartBroker()) ?? 'The broker restarted.'; } catch (e) {
    console.error('the broker did not restart:', (e as Error).message);
    return 'The broker did not restart, so check the server log.';
  }
}

export const route: Route = async (ctx) => {
  if (ctx.path === '/v1/admin/models' && ctx.method === 'GET') {
    const { raw } = readRaw(ctx.configFile);
    const keys = Object.fromEntries(Object.entries<any>(raw.providers ?? {}).map(([n, p]) => [n, typeof p.keyEnv === 'string' && !!secretSource(dirname(ctx.configFile), raw.instance ?? 'main', p.keyEnv)]));
    return { code: 200, body: { keys, store: raw.secretStore ?? 'file' } };
  }
  const body = ctx.body ?? {};
  // The planner and agent models. The broker checks each run's model against its signed token, so this needs no restart.
  if (ctx.path === '/v1/admin/models' && ctx.method === 'PUT') {
    const { models, version: v } = body;
    if (!isObject(models) || typeof v !== 'string') return bad('send {"models": {"planner": {...}, "agent": {...}}, "version": "..."}');
    for (const which of ['planner', 'agent']) {
      const m = models[which];
      if (!isObject(m) || typeof m.provider !== 'string' || typeof m.model !== 'string' || !m.model.trim() || Object.keys(m).length !== 2) return bad(`the ${which} needs a provider and a model name`);
    }
    const r = change(ctx, v, (raw) => { raw.models = { planner: models.planner, agent: models.agent }; }, 'set the models');
    return { code: 200, body: { version: r.version } };
  }
  const m = /^\/v1\/admin\/models\/providers\/([^/]+)(\/key)?$/.exec(ctx.path);
  if (!m) return undefined;
  const [, name, key] = m;

  if (!key && ctx.method === 'PUT') {
    if (typeof body.version !== 'string') return bad('send {"provider": {...}, "version": "..."}');
    const problem = providerError(body.provider);
    if (problem) return bad(problem);
    const { api, upstream, keyEnv } = body.provider;
    const r = change(ctx, body.version, (raw) => { raw.providers ??= {}; raw.providers[name] = { api, upstream, ...(keyEnv && { keyEnv }) }; });
    return { code: 200, body: { version: r.version, broker: await apply(ctx) } };
  }
  if (!key && ctx.method === 'DELETE') {
    if (typeof body.version !== 'string') return bad('send {"version": "..."}');
    const r = change(ctx, body.version, (raw) => {
      if (!Object.hasOwn(raw.providers ?? {}, name)) throw new ConfigError(`there is no provider ${name}`);
      const users = ['planner', 'agent'].filter((w) => raw.models?.[w]?.provider === name);
      if (users.length) throw new ConfigError(`the ${users.join(' and ')} ${users.length === 1 ? 'uses' : 'use'} provider ${name}, so choose another model first`);
      delete raw.providers[name];
    });
    return { code: 200, body: { version: r.version, broker: await apply(ctx) } };
  }
  if (key && ctx.method === 'PUT') {
    const { raw } = readRaw(ctx.configFile), p = Object.hasOwn(raw.providers ?? {}, name) ? raw.providers[name] : undefined;
    if (providerError(p) || typeof p?.keyEnv !== 'string') return bad(`provider ${name} has no valid key name`);
    // The value never appears in a reply, a log line or the change record, so the errors describe it without quoting it.
    if (typeof body.key !== 'string' || !/^\S{1,8192}$/.test(body.key)) return bad('the key must be up to 8192 characters with no spaces');
    writeSecret(dirname(ctx.configFile), raw.instance ?? 'main', raw.secretStore ?? 'file', p.keyEnv, body.key);
    ctx.db.prepare('INSERT INTO config_changes (at, principal, note, changes) VALUES (?, ?, ?, ?)').run(Date.now(), ctx.who.name, `set the key for ${name}`, '[]');
    return { code: 200, body: { broker: await apply(ctx) } };
  }
  return undefined;
};
