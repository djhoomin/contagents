import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { safePath, under, type ServiceRule } from './token.ts';
import { parseCron } from './schedule.ts';
import type { Telemetry } from './telemetry.ts';
import { STORES, type Store } from './secrets.ts';

export type Mode = 'ro' | 'rw';
export const expandHome = (path: string) => path.replace(/^~(?=\/)/, homedir());
// reads lists file extensions the package can open, so a plan that forgets it can be completed in code.
export type Package = { manager: 'apt' | 'pip' | 'npm'; spec: string; description: string; reads?: string[] };
// The APIs pi speaks that the broker knows how to check. OpenAI's newer models need Responses to use tools while they reason, and Mistral's own API
// is needed for its models that think, whose replies the OpenAI-compatible one garbles.
export const APIS = ['anthropic-messages', 'openai-completions', 'openai-responses', 'mistral-conversations'] as const;
export type Provider = { api: typeof APIS[number]; upstream: string; keyEnv?: string };
export type ModelRef = { provider: string; model: string };
export type Service = {
  description: string; baseUrl: string; headers?: Record<string, string>;
  // A GitHub App service gets a short-lived installation token per run instead of a fixed secret.
  auth?: { header: string; prefix?: string; secretEnv?: string; githubApp?: { appId: string | number; installationId: string | number; keyEnv: string } };
  external?: boolean;
  // Allows plain http to a host that is not this machine, such as the host's own address under rootless Docker. The secret then crosses that network unencrypted.
  plainHttp?: boolean;
};
export type Grants = {
  tools: string[]; packages: string[]; folders: Record<string, Mode>; services: Record<string, ServiceRule[]>;
};
export type Plan = Grants;
export type Config = {
  // The https address a TLS proxy serves this server at, for teammates on other machines. Local addresses keep working.
  publicUrl?: string;
  instance: string; secretStore: Store; runtime?: string; telemetry?: Telemetry; port: number; registryPort: number; maxRuns: number; hotImages: number; runTimeoutMs: number; retentionDays: number; coldDays: number; maxImageDays: number;
  models: { planner: ModelRef; agent: ModelRef };
  providers: Record<string, Provider>;
  packages: Record<string, Package>;
  folders: Record<string, { path: string; description: string; private?: boolean }>;
  services: Record<string, Service>;
  // Tools a person wrote or reviewed, pinned by the SHA-256 of tool.ts in tools/<sha256>/ next to the config. dir and problem are set by loadConfig.
  tools: Record<string, { sha256: string; description: string; packages?: string[]; dir?: string; problem?: string }>;
  roles: Record<string, Partial<Grants>>;
  // An agent principal has an owner, the person who approves its extra access. Its roles must be a subset of a static owner's. An owner who signs in
  // through a provider is named <provider>:<sub>, and because their roles come from their groups, the server checks them when they approve.
  // An admin may read and change the config from the dashboard. Admin access is set only in the file, and never on an agent.
  principals: Record<string, { tokenSha256: string; roles: string[]; owner?: string; admin?: boolean }>;
  // People who sign in with an OIDC provider get roles from a claim such as groups, so the provider's groups decide their access.
  oidc: Record<string, Oidc>;
  // Runs the server starts by itself. The principal is checked on every tick, so removing it stops its schedules without breaking the config.
  // A paused schedule does not run, and it does not catch up on the times it missed when it is resumed.
  schedules: Record<string, { principal: string; query: string; cron: string; paused?: boolean }>;
};
export type Oidc = {
  issuer: string; clientId: string; audience?: string; token?: 'id' | 'access'; scopes?: string[]; algorithms?: string[]; claim?: string;
  // MCP clients such as Claude sign in with this provider. Only one provider may be marked, because Claude reads only the first one listed.
  mcp?: boolean;
  roles: Record<string, string[]>;
  // The group whose members are admins. Members can give themselves any access, so name a small group.
  admin?: string;
};
// A caller is a static principal, or an OIDC subject with the claim values its token carried.
export type Who = { name: string; oidc?: { issuer: string; values: string[] } };

export class Denied extends Error {}
export class NeedsAccess extends Error {}
export class ConfigError extends Error {}
export const TOOLS = ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'];
const RESERVED = [...TOOLS, 'service_request', 'request_access'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
// Every name is also an object key, so lookups must ignore inherited properties.
const has = (o: object, k: string) => Object.hasOwn(o, k);
// A folder key is a folder name, optionally narrowed to a subfolder such as "reports/2024". Segments start with a letter or digit, so ".." cannot appear.
const FOLDER_KEY = /^[a-z0-9][a-z0-9_-]{0,40}(\/[A-Za-z0-9][A-Za-z0-9 ._-]{0,100}){0,8}$/;
export const folderOf = (key: string) => key.split('/')[0];
export const covers = (outer: string, key: string) => key === outer || key.startsWith(`${outer}/`);

function must(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ConfigError(`config: ${message}`);
}

export function validRule(r: any): r is ServiceRule {
  return isObject(r) && keysAre(r, ['methods', 'pathPrefix']) && strings(r.methods) && r.methods.length > 0
    && r.methods.every((m: string) => METHODS.includes(m))
    && typeof r.pathPrefix === 'string' && !r.pathPrefix.includes('?') && safePath(r.pathPrefix);
}
const isObject = (v: any): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: any): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const keysAre = (o: object, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));

export function loadConfig(file: string): Config {
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`); }
  const c: Config = {
    instance: 'main', secretStore: 'file', port: 8790, registryPort: 5055, maxRuns: 4, hotImages: 5, runTimeoutMs: 600_000, retentionDays: 90, coldDays: 30, maxImageDays: 30,
    packages: {}, folders: {}, services: {}, tools: {}, oidc: {}, schedules: {}, ...raw,
  };
  for (const key of ['providers', 'packages', 'folders', 'services', 'tools', 'roles', 'principals', 'models', 'oidc'] as const) must(isObject(c[key]), `${key} must be an object`);
  must(NAME.test(c.instance), 'instance name is invalid');
  must(STORES.includes(c.secretStore), `secretStore must be one of ${STORES.join(', ')}`);
  must(c.telemetry === undefined || (isObject(c.telemetry) && keysAre(c.telemetry, ['url', 'headers', 'content']) && typeof c.telemetry.url === 'string'
    && safeServiceUrl(c.telemetry.url) && (c.telemetry.headers === undefined || (isObject(c.telemetry.headers) && Object.values(c.telemetry.headers).every((v) => typeof v === 'string')))
    && (c.telemetry.content === undefined || typeof c.telemetry.content === 'boolean')), 'telemetry needs an https url (or http on this machine), string headers and a true or false content flag');
  const pub = typeof c.publicUrl === 'string' ? URL.parse(c.publicUrl) : null;
  must(c.publicUrl === undefined || (pub?.protocol === 'https:' && pub.pathname === '/' && !pub.search && !pub.hash && !pub.username && !pub.password),
    'publicUrl needs an https address with no path, such as https://contagents.example.com');
  must(c.runtime === undefined || (typeof c.runtime === 'string' && NAME.test(c.runtime)), 'runtime name is invalid');
  for (const key of ['port', 'registryPort', 'maxRuns', 'hotImages', 'runTimeoutMs'] as const) must(Number.isInteger(c[key]) && c[key] > 0, `${key} must be a positive integer`);
  for (const key of ['retentionDays', 'coldDays', 'maxImageDays'] as const) must(Number.isInteger(c[key]) && c[key] >= 0, `${key} must be a whole number of days, or 0 for no limit`);
  for (const key of ['providers', 'packages', 'folders', 'services', 'principals', 'roles', 'oidc'] as const)
    for (const n of Object.keys(c[key])) must(NAME.test(n), `${key} name "${n}" is invalid`);
  for (const [n, p] of Object.entries(c.providers)) {
    must(APIS.includes(p.api), `provider ${n} has an unknown api`);
    must(URL.canParse(p.upstream) && /^https?:$/.test(URL.parse(p.upstream)!.protocol), `provider ${n} has an invalid upstream`);
    // CTA_HMAC signs the run tokens, so no provider may be handed a CTA_ variable as its key.
    must(p.keyEnv === undefined || (typeof p.keyEnv === 'string' && /^[A-Za-z_]\w{0,63}$/.test(p.keyEnv) && !/^CTA_/i.test(p.keyEnv)), `provider ${n} needs a keyEnv of letters, digits and underscores that does not start with CTA_`);
    // A key sent over plain http to another machine could be read on the way.
    must(p.keyEnv === undefined || safeServiceUrl(p.upstream), `provider ${n} sends its key over plain http, so use https, or http on this machine`);
  }
  for (const which of ['planner', 'agent'] as const) {
    const m = c.models[which];
    must(isObject(m) && has(c.providers, m.provider) && typeof m.model === 'string' && !!m.model, `models.${which} is invalid`);
  }
  for (const [n, p] of Object.entries(c.packages)) {
    must(['apt', 'pip', 'npm'].includes(p.manager), `package ${n} has an unknown manager`);
    must(typeof p.spec === 'string' && /^[A-Za-z0-9@][A-Za-z0-9._@/+=:~-]*$/.test(p.spec), `package ${n} has an invalid spec`);
    must(p.reads === undefined || (Array.isArray(p.reads) && p.reads.every((e) => typeof e === 'string' && /^[a-z0-9]{1,8}$/.test(e))), `package ${n} needs reads to list lowercase file extensions such as "pdf"`);
  }
  // A tool whose file is missing or changed stays in the config but cannot be used, so one edited file does not stop every request.
  for (const [n, t] of Object.entries(c.tools)) {
    must(NAME.test(n) && !RESERVED.includes(n), `tool name "${n}" is invalid or reserved`);
    must(isObject(t) && keysAre(t, ['sha256', 'description', 'packages']) && /^[0-9a-f]{64}$/.test(t.sha256) && typeof t.description === 'string'
      && (t.packages === undefined || (strings(t.packages) && t.packages.every((p) => has(c.packages, p)))), `tool ${n} needs a sha256, a description and known packages`);
    t.dir = resolve(dirname(file), 'tools', t.sha256);
    const source = resolve(t.dir, 'tool.ts');
    if (!existsSync(source)) t.problem = `tool ${n} has no file at ${source}`;
    else if (createHash('sha256').update(readFileSync(source)).digest('hex') !== t.sha256) t.problem = `tool ${n} does not match its pinned hash`;
  }
  for (const [n, s] of Object.entries(c.services)) {
    must(isObject(s) && typeof s.baseUrl === 'string' && /^https?:$/.test(URL.parse(s.baseUrl)?.protocol ?? '') && !/[?#]/.test(s.baseUrl), `service ${n} has an invalid baseUrl`);
    must(s.plainHttp === undefined || typeof s.plainHttp === 'boolean', `service ${n} has a plainHttp flag that is not true or false`);
    must(s.plainHttp === true || safeServiceUrl(s.baseUrl),
      `service ${n} sends its requests over plain http to ${URL.parse(s.baseUrl)?.host}. Use https, or set "plainHttp": true on the service if that host is this machine or a network you trust`);
    must(s.external === undefined || typeof s.external === 'boolean', `service ${n} has an external flag that is not true or false`);
    must(s.headers === undefined || (isObject(s.headers) && Object.entries(s.headers).every(([k, v]) => /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(k) && typeof v === 'string' && !/[\0\r\n]/.test(v))),
      `service ${n} has invalid headers`);
    if (s.auth !== undefined) {
      const a: any = s.auth;
      must(isObject(a) && keysAre(a, ['header', 'prefix', 'secretEnv', 'githubApp']), `service ${n} auth has an unknown field`);
      must(typeof a.header === 'string' && /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(a.header), `service ${n} auth header must be a valid header name`);
      must(a.prefix === undefined || (typeof a.prefix === 'string' && !/[\0\r\n]/.test(a.prefix)), `service ${n} auth prefix must be text on one line`);
      const app: any = a.githubApp;
      if (app === undefined) {
        // CTA_HMAC signs the run tokens, so no service may be handed a CTA_ variable as its secret.
        must(typeof a.secretEnv === 'string' && /^[A-Za-z_]\w{0,63}$/.test(a.secretEnv) && !/^CTA_/i.test(a.secretEnv),
          `service ${n} needs a secretEnv of letters, digits and underscores that does not start with CTA_`);
      } else {
        must(isObject(app) && keysAre(app, ['appId', 'installationId', 'keyEnv']) && /^\d+$/.test(String(app.appId)) && /^\d+$/.test(String(app.installationId))
          && typeof app.keyEnv === 'string' && /^[A-Za-z_]\w{0,63}$/.test(app.keyEnv) && !/^CTA_/i.test(app.keyEnv) && a.secretEnv === undefined,
          `service ${n} needs githubApp to have a numeric appId and installationId and a keyEnv name, and no secretEnv`);
      }
    }
  }
  must(!has(c.folders, 'upload'), 'the folder name "upload" is kept for files people upload with a question');
  for (const [n, f] of Object.entries(c.folders)) must(f.private === undefined || typeof f.private === 'boolean', `folder ${n} has a private flag that is not true or false`);

  // A symlink or a writable parent could redirect a mount, so both are refused.
  const seen: [string, string][] = [['the config folder', realpathSync(dirname(resolve(file)))]];
  for (const [n, f] of Object.entries(c.folders)) {
    if (typeof f.path === 'string') f.path = expandHome(f.path);
    must(typeof f.path === 'string' && isAbsolute(f.path) && !/[,"\n]/.test(f.path), `folder ${n} needs an absolute path with no comma or quote`);
    must(existsSync(f.path), `folder ${n} does not exist at ${f.path}. Create it or change its path`);
    must(realpathSync(f.path) === f.path && statSync(f.path).isDirectory(), `folder ${n} must be a real directory with no symlinks in its path`);
    for (const [other, p] of seen) must(!under(f.path, p) && !under(p, f.path), `folder ${n} overlaps ${other}`);
    seen.push([n, f.path]);
  }
  for (const [n, r] of Object.entries(c.roles)) {
    must(isObject(r) && keysAre(r, ['tools', 'packages', 'folders', 'services']), `role ${n} has an unknown field`);
    const g = normalise(r);
    must(g, `role ${n} is malformed`);
    for (const t of g.tools) must(TOOLS.includes(t) || has(c.tools, t), `role ${n} names unknown tool ${t}`);
    for (const p of g.packages) must(has(c.packages, p), `role ${n} names unknown package ${p}`);
    for (const f of Object.keys(g.folders)) must(has(c.folders, folderOf(f)), `role ${n} names unknown folder ${f}`);
    for (const s of Object.keys(g.services)) must(has(c.services, s), `role ${n} names unknown service ${s}`);
  }
  for (const [n, p] of Object.entries(c.principals)) {
    must(/^[0-9a-f]{64}$/.test(p.tokenSha256), `principal ${n} needs a SHA-256 hex token hash`);
    must(strings(p.roles) && p.roles.every((r) => has(c.roles, r)), `principal ${n} names an unknown role`);
    must(p.admin === undefined || (typeof p.admin === 'boolean' && !(p.admin && p.owner !== undefined)), `principal ${n} has an admin flag that is not true or false, or is an agent marked as admin`);
    if (p.owner !== undefined && !(typeof p.owner === 'string' && has(c.oidc, p.owner.split(':')[0]) && /^[^:]+:.+$/.test(p.owner))) {
      const o = typeof p.owner === 'string' && has(c.principals, p.owner) ? c.principals[p.owner] : undefined;
      must(o && o.owner === undefined && p.owner !== n, `principal ${n} needs an owner that is a person, not an agent`);
      must(p.roles.every((r) => o!.roles.includes(r)), `principal ${n} has a role its owner ${p.owner} lacks`);
    }
  }
  for (const [n, s] of Object.entries(c.schedules)) {
    must(isObject(s) && keysAre(s, ['principal', 'query', 'cron', 'paused']) && typeof s.principal === 'string' && typeof s.query === 'string' && !!s.query.trim()
      && typeof s.cron === 'string' && parseCron(s.cron), `schedule ${n} needs a principal, a query and a five-field cron time`);
    must(s.paused === undefined || typeof s.paused === 'boolean', `schedule ${n} has a paused flag that is not true or false`);
  }
  for (const [n, o] of Object.entries(c.oidc)) {
    const url = isObject(o) && typeof o.issuer === 'string' ? URL.parse(o.issuer) : null;
    must(url && (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.test(url.hostname))), `oidc ${n} needs an https issuer, or http on a loopback host for testing`);
    must(keysAre(o, ['issuer', 'clientId', 'audience', 'token', 'scopes', 'algorithms', 'claim', 'roles', 'admin', 'mcp']) && typeof o.clientId === 'string' && !!o.clientId
      && (o.admin === undefined || (typeof o.admin === 'string' && !!o.admin)) && (o.mcp === undefined || typeof o.mcp === 'boolean')
      && (o.audience === undefined || typeof o.audience === 'string') && (o.token === undefined || ['id', 'access'].includes(o.token))
      && (o.scopes === undefined || strings(o.scopes)) && (o.claim === undefined || (typeof o.claim === 'string' && !!o.claim))
      && (o.algorithms === undefined || (strings(o.algorithms) && o.algorithms.every((a) => ALGORITHMS.includes(a)))), `oidc ${n} needs a clientId and valid optional fields`);
    must(isObject(o.roles) && Object.values(o.roles).every((r) => strings(r) && r.every((x) => has(c.roles, x))), `oidc ${n} maps a claim value to an unknown role`);
  }
  must(Object.values(c.oidc).filter((o) => o.mcp).length <= 1, 'only one oidc provider can have mcp set to true');
  return c;
}

// The address links point at, which is the public one when there is one.
export const baseUrl = (c: Config) => (c.publicUrl ? new URL(c.publicUrl).origin : `http://127.0.0.1:${c.port}`);
export const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
// https anywhere, or http to this machine, which the broker container reaches as host.docker.internal.
export const safeServiceUrl = (url: string) => { const u = URL.parse(url); return u?.protocol === 'https:' || (u?.protocol === 'http:' && (LOOPBACK.test(u.hostname) || u.hostname === 'host.docker.internal')); };
export const ALGORITHMS = ['RS256', 'ES256', 'EdDSA'];

// Static principals keep their configured roles. An OIDC caller gets the roles its claim values map to in the current config, so removing a mapping denies the next run.
export function rolesOf(c: Config, who: Who): string[] {
  if (!who.oidc) return has(c.principals, who.name) ? c.principals[who.name].roles : [];
  const map = has(c.oidc, who.oidc.issuer) ? c.oidc[who.oidc.issuer].roles : {};
  return [...new Set(who.oidc.values.flatMap((v) => (has(map, v) ? map[v] : [])))];
}
// A static principal marked admin, or a provider user in that provider's admin group.
export function isAdmin(c: Config, who: Who): boolean {
  if (!who.oidc) return has(c.principals, who.name) && c.principals[who.name].admin === true;
  const group = has(c.oidc, who.oidc.issuer) ? c.oidc[who.oidc.issuer].admin : undefined;
  return !!group && who.oidc.values.includes(group);
}
export const known = (c: Config, who: Who) => (who.oidc ? rolesOf(c, who).length > 0 : has(c.principals, who.name));

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function authenticate(c: Config, token: string): string | null {
  const hash = Buffer.from(hashToken(token), 'hex');
  let matched: string | null = null;
  for (const [name, p] of Object.entries(c.principals)) {
    const stored = Buffer.from(p.tokenSha256, 'hex');
    if (stored.length === hash.length && timingSafeEqual(stored, hash)) matched ??= name;
  }
  return matched;
}

// A person sees and approves the runs of the agents they own.
export const owned = (c: Config, principal: string) => [principal, ...Object.keys(c.principals).filter((n) => c.principals[n].owner === principal)];

export function grantsFor(c: Config, who: Who): Grants {
  const out: Grants = { tools: [], packages: [], folders: {}, services: {} };
  for (const name of rolesOf(c, who)) {
    const r = normalise(c.roles[name])!;
    out.tools = [...new Set([...out.tools, ...r.tools])];
    out.packages = [...new Set([...out.packages, ...r.packages])];
    for (const [f, m] of Object.entries(r.folders)) if (out.folders[f] !== 'rw') out.folders[f] = m;
    for (const [s, rules] of Object.entries(r.services)) out.services[s] = [...(has(out.services, s) ? out.services[s] : []), ...rules];
  }
  return out;
}

// Returns null when the shape is wrong. Names are checked by the caller.
export function normalise(v: any): Grants | null {
  if (!isObject(v) || !keysAre(v, ['tools', 'packages', 'folders', 'services'])) return null;
  const { tools = [], packages = [], folders = {}, services = {} } = v;
  if (!strings(tools) || !strings(packages) || !isObject(folders) || !isObject(services)) return null;
  if (!Object.entries(folders).every(([k, m]) => FOLDER_KEY.test(k) && (m === 'ro' || m === 'rw'))) return null;
  if (!Object.values(services).every((rs) => Array.isArray(rs) && rs.length > 0 && rs.every(validRule))) return null;
  return { tools: [...new Set(tools)], packages: [...new Set(packages)].sort(), folders, services };
}

// The only gate between a model's proposal and a container.
export function authorize(plan: Plan, g: Grants): void {
  for (const t of plan.tools) if (!g.tools.includes(t)) throw new Denied(`tool "${t}" is not granted`);
  for (const p of plan.packages) if (!g.packages.includes(p)) throw new Denied(`package "${p}" is not granted`);
  for (const [f, mode] of Object.entries(plan.folders)) {
    if (!Object.entries(g.folders).some(([k, m]) => covers(k, f) && (mode === 'ro' || m === 'rw'))) throw new Denied(`folder "${f}" is not granted as ${mode}`);
    if (Object.keys(plan.folders).some((o) => o !== f && covers(o, f))) throw new Denied(`folder "${f}" overlaps another folder in the plan`);
  }
  for (const [s, rules] of Object.entries(plan.services)) for (const r of rules) for (const m of r.methods)
    if (!has(g.services, s) || !g.services[s].some((x) => x.methods.includes(m) && under(r.pathPrefix, x.pathPrefix)))
      throw new Denied(`service "${s}" ${m} ${r.pathPrefix} is not granted`);
}

// A pinned tool is usable only while its file matches the hash, and it brings the packages it was reviewed with.
export function checkTools(plan: Plan, c: Config): void {
  for (const t of plan.tools) {
    if (!has(c.tools, t)) continue;
    if (c.tools[t].problem) throw new Denied(c.tools[t].problem!);
    for (const p of c.tools[t].packages ?? []) if (!plan.packages.includes(p)) throw new Denied(`tool "${t}" needs package "${p}" in the plan`);
  }
}

// A rerun must not repeat a change the first run may have made.
export const canEscalate = (first: Plan) =>
  Object.values(first.folders).every((m) => m === 'ro') && Object.values(first.services).flat().every((r) => r.methods.every((m) => m === 'GET'));

// Private data next to a service that can send it out is the exfiltration path, so the pair needs a person's approval.
// Folders are private and services external unless the config says otherwise. Returns the risky parts as a plan, or null.
// shortcut: a GET can still carry data out in its URL, so block query strings for these runs if that matters.
export function dataFlow(plan: Plan, c: Config, priorFolders: Record<string, Mode> = {}): Plan | null {
  const folders = Object.fromEntries(Object.entries({ ...priorFolders, ...plan.folders }).filter(([f]) => c.folders[folderOf(f)]?.private !== false));
  const services = Object.fromEntries(Object.entries(plan.services)
    .map(([s, rules]) => [s, c.services[s]?.external === false ? [] : rules.filter((r) => r.methods.some((m) => m !== 'GET'))] as const).filter(([, r]) => r.length));
  return Object.keys(folders).length && Object.keys(services).length ? { tools: [], packages: [], folders, services } : null;
}

// What a second plan adds to the first, as a plan, or null when it adds nothing.
export function additions(first: Plan, second: Plan): Plan | null {
  const rule = (r: ServiceRule) => `${[...new Set(r.methods)].sort()} ${r.pathPrefix}`;
  const adds: Plan = {
    tools: second.tools.filter((t) => !first.tools.includes(t)),
    packages: second.packages.filter((p) => !first.packages.includes(p)),
    folders: Object.fromEntries(Object.entries(second.folders).filter(([f, m]) => !Object.entries(first.folders).some(([k, fm]) => covers(k, f) && (m === 'ro' || fm === 'rw')))),
    services: Object.fromEntries(Object.entries(second.services)
      .map(([s, rules]) => [s, rules.filter((r) => !(has(first.services, s) ? first.services[s] : []).some((o) => rule(o) === rule(r)))] as const).filter(([, r]) => r.length)),
  };
  return adds.tools.length || adds.packages.length || Object.keys(adds.folders).length || Object.keys(adds.services).length ? adds : null;
}

// The reason for an escalation can come from a hostile document, so it may never reach new data or a new destination.
export function authorizeEscalation(first: Plan, second: Plan): void {
  const reach = (p: Plan) => ({
    folders: { ...p.folders },
    services: Object.fromEntries(Object.entries(p.services).map(([s, rules]) => [s, rules.map((r) => `${[...new Set(r.methods)].sort()} ${r.pathPrefix}`).sort()])),
  });
  if (!isDeepStrictEqual(reach(first), reach(second))) throw new NeedsAccess('more folders or services cannot be added during a run');
  if (second.tools.every((t) => first.tools.includes(t)) && second.packages.every((p) => first.packages.includes(p)))
    throw new NeedsAccess('the planner found no other tool or package that could help');
}
