// Routes for the services page. A service's secret is written to secrets.env next to the config and never sent back,
// so the page learns only whether each secret is set and when the file last changed.
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { change, readRaw, type Ctx, type Route } from '../admin.ts';
import { secretNames } from '../home.ts';
import { ConfigError, safeServiceUrl } from '../policy.ts';

const bad = (error: string) => ({ code: 400, body: { error } });
const secretsFile = (ctx: Ctx) => join(dirname(ctx.configFile), 'secrets.env');
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);

// Checks the fields the page edits and returns the error, or null when the service is valid. The page never sends plainHttp, so only the file can set it.
export function serviceError(s: any): string | null {
  if (!isObject(s) || typeof s.description !== 'string' || !s.description.trim()) return 'a service needs a description';
  const url = typeof s.baseUrl === 'string' ? URL.parse(s.baseUrl) : null;
  if (!url || /[?#]/.test(s.baseUrl) || !(s.plainHttp === true || safeServiceUrl(s.baseUrl))) return 'the base URL must be https, or http on this machine (localhost or host.docker.internal), with no query or fragment';
  if (s.auth === undefined) return null;
  const a = s.auth;
  if (!isObject(a) || Object.keys(a).some((k) => !['header', 'prefix', 'secretEnv'].includes(k))) return 'auth has an unknown field';
  if (typeof a.header !== 'string' || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(a.header)) return 'the auth header must be a valid header name';
  if (a.prefix !== undefined && (typeof a.prefix !== 'string' || /[\0\r\n]/.test(a.prefix))) return 'the auth prefix must be text on one line';
  // CTA_HMAC signs the run tokens, so no service may be handed a CTA_ variable as its secret.
  if (typeof a.secretEnv !== 'string' || !/^[A-Za-z_]\w{0,63}$/.test(a.secretEnv) || /^CTA_/i.test(a.secretEnv))
    return 'the secret name must be letters, digits and underscores, and cannot start with CTA_';
  return null;
}

// Replaces one KEY=value line and keeps every other line. The file is written whole and renamed, so a reader never sees half of it.
function writeSecret(file: string, key: string, value: string) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  const kept = lines.filter((l) => !l.startsWith(`${key}=`));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  const tmp = `${file}.new`;
  writeFileSync(tmp, [...kept, `${key}=${value}`, ''].join('\n'), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// The broker reads services and secrets only when it starts, so a change restarts it through the server's hook.
async function apply(ctx: Ctx): Promise<string> {
  if (!ctx.hooks.restartBroker) return 'Restart the server to apply.';
  try { return (await ctx.hooks.restartBroker()) ?? 'The broker restarted.'; } catch (e) {
    console.error('the broker did not restart:', (e as Error).message);
    return 'The broker did not restart, so check the server log.';
  }
}

export const route: Route = async (ctx) => {
  if (ctx.path === '/v1/admin/services' && ctx.method === 'GET') {
    const { raw } = readRaw(ctx.configFile), file = secretsFile(ctx), names = secretNames(file);
    const secrets = Object.fromEntries(Object.entries<any>(raw.services ?? {}).map(([n, s]) => [n, typeof s?.auth?.secretEnv === 'string' && names.has(s.auth.secretEnv)]));
    return { code: 200, body: { secrets, secretsChanged: existsSync(file) ? statSync(file).mtimeMs : null } };
  }
  const m = /^\/v1\/admin\/services\/([^/]+)(?:\/(secret|rules))?$/.exec(ctx.path);
  if (!m) return undefined;
  const [, name, part] = m, body = ctx.body ?? {};

  if (!part && ctx.method === 'PUT') {
    if (typeof body.version !== 'string') return bad('send {"service": {...}, "version": "..."}');
    const problem = serviceError(body.service);
    if (problem) return bad(problem);
    const { description, baseUrl, auth } = body.service;
    const r = change(ctx, body.version, (raw) => {
      raw.services ??= {};
      // Fields this page does not edit, such as fixed headers, are kept.
      const s = { ...raw.services[name], description, baseUrl, auth };
      if (auth === undefined) delete s.auth;
      raw.services[name] = s;
    });
    return { code: 200, body: { version: r.version, broker: await apply(ctx) } };
  }
  if (!part && ctx.method === 'DELETE') {
    const v = body.version;
    if (typeof v !== 'string') return bad('send {"version": "..."}');
    const { raw } = readRaw(ctx.configFile);
    if (!Object.hasOwn(raw.services ?? {}, name)) return { code: 404, body: { error: `there is no service ${name}` } };
    const users = Object.entries<any>(raw.roles ?? {}).filter(([, r]) => isObject(r?.services) && Object.hasOwn(r.services, name)).map(([n]) => n);
    if (users.length) return bad(`service ${name} is used by ${users.length === 1 ? 'role' : 'roles'} ${users.join(', ')}, so remove it from them first`);
    const r = change(ctx, v, (raw) => { delete raw.services[name]; });
    return { code: 200, body: { version: r.version, broker: await apply(ctx) } };
  }
  if (part === 'secret' && ctx.method === 'PUT') {
    const services = readRaw(ctx.configFile).raw.services ?? {}, service = Object.hasOwn(services, name) ? services[name] : undefined;
    const key = service?.auth?.secretEnv;
    if (typeof key !== 'string' || serviceError(service)) return bad(`service ${name} has no valid auth with a secret name`);
    // The value never appears in a reply, a log line or the change record, so the errors describe it without quoting it.
    if (typeof body.secret !== 'string' || !/^\S[^\r\n\0]{0,8191}$/.test(body.secret)) return bad('the secret must be one line of up to 8192 characters that does not start with a space');
    writeSecret(secretsFile(ctx), key, body.secret);
    ctx.db.prepare('INSERT INTO config_changes (at, principal, note, changes) VALUES (?, ?, ?, ?)').run(Date.now(), ctx.who.name, `set the secret for ${name}`, '[]');
    return { code: 200, body: { broker: await apply(ctx) } };
  }
  // The methods and path prefixes each role may use on this service. Roles left out lose the service, and the rest of each role is kept.
  if (part === 'rules' && ctx.method === 'PUT') {
    const { rules, version: v } = body;
    if (!isObject(rules) || typeof v !== 'string') return bad('send {"rules": {"<role>": [{"methods": [...], "pathPrefix": "/..."}]}, "version": "..."}');
    const r = change(ctx, v, (raw) => {
      if (!Object.hasOwn(raw.services ?? {}, name)) throw new ConfigError(`there is no service ${name}`);
      for (const role of Object.keys(rules)) if (!Object.hasOwn(raw.roles ?? {}, role)) throw new ConfigError(`there is no role ${role}`);
      for (const [role, g] of Object.entries<any>(raw.roles ?? {})) {
        const list = Object.hasOwn(rules, role) ? rules[role] : [];
        if (!Array.isArray(list)) throw new ConfigError(`the rules for role ${role} must be a list`);
        if (list.length) { g.services = { ...g.services, [name]: list }; continue; }
        if (isObject(g.services)) delete g.services[name];
      }
    }, `set the rules for ${name}`);
    return { code: 200, body: { version: r.version } };
  }
  return undefined;
};
