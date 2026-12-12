// The admin API behind the dashboard's setup pages. Every change to the config goes through change(), which validates it like loadConfig,
// refuses it if the file changed since the page read it, keeps the previous file, and records who changed what.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigError, loadConfig, type Config, type Who } from './policy.ts';
import type { Db } from './db.ts';

export type Ctx = { configFile: string; db: Db; who: Who; method: string; path: string; query: URLSearchParams; body: any;
  // Hooks the server provides, such as restarting the broker after a secret changes.
  hooks: Record<string, (...a: any[]) => any> };
export type Reply = { code: number; body: object };
// A route returns a reply when it handles the request, or undefined to let the next one try.
export type Route = (ctx: Ctx) => Promise<Reply | undefined> | Reply | undefined;
export class Conflict extends Error {}

export const version = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

// The config as written in the file, before loadConfig fills in defaults.
export function readRaw(file: string): { raw: any; version: string } {
  const text = readFileSync(file, 'utf8');
  try { return { raw: JSON.parse(text), version: version(text) }; } catch (e) { throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`); }
}

// Token hashes never leave the server. A principal shows only that it has one.
export function publicConfig(raw: any): any {
  const out = structuredClone(raw);
  for (const p of Object.values<any>(out.principals ?? {})) { p.hasToken = typeof p.tokenSha256 === 'string'; delete p.tokenSha256; }
  return out;
}

type Diff = { path: string; before?: unknown; after?: unknown };
export function diff(a: any, b: any, path = ''): Diff[] {
  const obj = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (obj(a) && obj(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], path ? `${path}.${k}` : k));
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (path.endsWith('.tokenSha256')) return [{ path, ...(a !== undefined && { before: 'a token' }), ...(b !== undefined && { after: 'a new token' }) }];
  // A whole principal added or removed carries its hash inside the value, so the hash is hidden there too.
  const hide = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'tokenSha256' ? 'a token' : x)));
  return [{ path, ...(a !== undefined && { before: hide(a) }), ...(b !== undefined && { after: hide(b) }) }];
}

const byName = (a: [string, ...unknown[]], b: [string, ...unknown[]]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const adminFields = (raw: any) => JSON.stringify([
  Object.entries<any>(raw.principals ?? {}).filter(([, p]) => p?.admin !== undefined)
    .map(([n, p]): [string, ...unknown[]] => [n, p.admin, p.tokenSha256]).sort(byName),
  Object.entries<any>(raw.oidc ?? {}).filter(([, o]) => o?.admin !== undefined)
    .map(([n, o]): [string, ...unknown[]] => [n, o.admin, o.issuer, o.clientId, o.audience, o.token, o.algorithms, o.claim]).sort(byName),
]);

const FILE_ONLY = ['instance', 'runtime', 'secretStore', 'publicUrl', 'port', 'registryPort', 'telemetry'] as const;
const fileOnlyFields = (raw: any) => ({
  top: Object.fromEntries(FILE_ONLY.map((k) => [k, raw[k]])),
  tools: raw.tools ?? {},
});
// The base URL of each service that may use plain http. A change may remove one but not add or move one.
const plainHttp = (raw: any): Record<string, unknown> => Object.fromEntries(Object.entries<any>(raw.services ?? {}).filter(([, s]) => s?.plainHttp === true).map(([n, s]) => [n, s.baseUrl]));

// Applies edit to a copy of the file's config and writes it if it is valid. It is synchronous, so two changes cannot interleave.
// Pass the version the page read to refuse the change when the file changed since, or null when the edit reads the current file itself.
export function change(ctx: Ctx, expected: string | null, edit: (raw: any) => void, note?: string): { version: string; config: Config } {
  const { raw, version: now } = readRaw(ctx.configFile);
  if (expected !== null && expected !== now) throw new Conflict('the config changed since this page loaded it, so reload and try again');
  const next = structuredClone(raw);
  edit(next);
  // The config is the policy, so a page that could grant admin access would let any admin keep it forever. It is set in the file.
  if (adminFields(next) !== adminFields(raw)) throw new ConfigError('admin access can only be changed in the config file on the server');
  const wasPlain = plainHttp(raw);
  if (!isDeepStrictEqual(fileOnlyFields(next), fileOnlyFields(raw)) || Object.entries(plainHttp(next)).some(([n, url]) => !Object.hasOwn(wasPlain, n) || wasPlain[n] !== url)) throw new ConfigError('host and security settings can only be changed in the config file on the server');
  const changes = diff(raw, next);
  if (!changes.length) return { version: now, config: loadConfig(ctx.configFile) };
  const text = JSON.stringify(next, null, 2) + '\n', tmp = `${ctx.configFile}.new`;
  writeFileSync(tmp, text, { mode: 0o600 });
  let config: Config;
  try { config = loadConfig(tmp); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  copyFileSync(ctx.configFile, `${ctx.configFile}.bak`);
  renameSync(tmp, ctx.configFile);
  ctx.db.prepare('INSERT INTO config_changes (at, principal, note, changes) VALUES (?, ?, ?, ?)').run(Date.now(), ctx.who.name, note ?? null, JSON.stringify(changes));
  return { version: version(text), config };
}

const core: Route = (ctx) => {
  if (ctx.path === '/v1/admin/config' && ctx.method === 'GET') {
    const { raw, version: v } = readRaw(ctx.configFile);
    return { code: 200, body: { config: publicConfig(raw), version: v } };
  }
  // The whole config, as GET returned it. Token hashes are kept from the file, so a page cannot set or swap one.
  if (ctx.path === '/v1/admin/config' && ctx.method === 'PUT') {
    const { config, version: v } = ctx.body ?? {};
    if (config === null || typeof config !== 'object' || Array.isArray(config) || typeof v !== 'string') return { code: 400, body: { error: 'send {"config": {...}, "version": "..."}' } };
    const r = change(ctx, v, (raw) => {
      const hashes = Object.fromEntries(Object.entries<any>(raw.principals ?? {}).map(([n, p]) => [n, p.tokenSha256]));
      for (const k of Object.keys(raw)) delete raw[k];
      Object.assign(raw, structuredClone(config));
      for (const [n, p] of Object.entries<any>(raw.principals ?? {})) {
        delete p.hasToken;
        if (hashes[n] !== undefined) p.tokenSha256 = hashes[n]; else delete p.tokenSha256;
      }
    });
    return { code: 200, body: { version: r.version } };
  }
  if (ctx.path === '/v1/admin/changes' && ctx.method === 'GET') {
    const rows = ctx.db.prepare('SELECT at, principal, note, changes FROM config_changes ORDER BY at DESC, rowid DESC LIMIT 100').all() as any[];
    return { code: 200, body: { changes: rows.map((r) => ({ ...r, changes: JSON.parse(r.changes) })) } };
  }
};

// Each setup page keeps its routes in its own file under src/admin/, exporting `route`. They are loaded on the first admin request,
// because a route file imports change() from this module and a top-level load here would wait on itself.
const dir = join(import.meta.dirname, 'admin');
let routes: Promise<Route[]> | undefined;
const load = () => (routes ??= Promise.all((existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ts')).sort() : [])
  .map(async (f) => (await import(join(dir, f))).route as Route)).then((found) => [core, ...found]));

export async function handleAdmin(ctx: Ctx): Promise<Reply> {
  try {
    for (const r of await load()) { const reply = await r(ctx); if (reply) return reply; }
    return { code: 404, body: { error: 'not found' } };
  } catch (e) {
    if (e instanceof Conflict) return { code: 409, body: { error: e.message } };
    if (e instanceof ConfigError) return { code: 400, body: { error: e.message.replace(/^config: /, '') } };
    throw e;
  }
}
