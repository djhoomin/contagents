import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { verify } from '../src/token.ts';
import { createSign } from 'node:crypto';
import { allowedService, badModelRequest, githubScope, pem, upstreamUrl } from './check.ts';

const { providers, services } = JSON.parse(readFileSync('/config/broker.json', 'utf8'));
// The server writes the keys to a volume when it starts the broker, so they stay out of its environment.
const keys: Record<string, string> = JSON.parse(readFileSync('/keys/keys.json', 'utf8'));
const secret = keys.CTA_HMAC;
if (!secret) throw new Error('CTA_HMAC is required');
const MAX_REQUESTS = 200, MAX_BODY = 20 << 20, MAX_SERVICE = 5 << 20, MAX_MODEL = 50 << 20;
const used = new Map<string, { n: number; exp: number }>();
const own = (o: object, k: string) => (Object.hasOwn(o, k) ? (o as any)[k] : undefined);

const minted = new Map<string, { token: string; exp: number }>();

// Mints a GitHub App installation token for one run and service, narrowed to the run's rules, and reuses it until a minute before it expires.
// The token never reaches the agent or a log, and the note says only what it covers.
async function appToken(run: string, name: string, s: any, rules: any): Promise<{ token: string; note: string } | { error: string }> {
  for (const [k, v] of minted) if (v.exp < Date.now()) minted.delete(k);
  const have = minted.get(`${run} ${name}`);
  if (have && have.exp > Date.now() + 60_000) return { token: have.token, note: '' };
  const { appId, installationId, keyEnv } = s.auth.githubApp, key = !/^CTA_/i.test(String(keyEnv ?? '')) ? own(keys, keyEnv) : undefined;
  if (!key) return { error: `${keyEnv} is not set` };
  const now = Math.floor(Date.now() / 1000), part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  let jwt: string;
  try { jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(pem(key), 'base64url')}`; } catch { return { error: `${keyEnv} is not a valid private key` }; }
  const scope = githubScope(rules);
  const r = await fetch(`${s.baseUrl.replace(/\/$/, '')}/app/installations/${installationId}/access_tokens`, {
    method: 'POST', redirect: 'manual', body: JSON.stringify(scope), signal: AbortSignal.timeout(30_000),
    headers: { ...s.headers, authorization: `Bearer ${jwt}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
  }).catch(() => null);
  const j: any = r && (await r.json().catch(() => null));
  if (!r?.ok || typeof j?.token !== 'string') return { error: `GitHub refused an App token${r ? ` with HTTP ${r.status}` : ''}${typeof j?.message === 'string' ? `: ${j.message}` : ''}` };
  minted.set(`${run} ${name}`, { token: j.token, exp: Date.parse(j.expires_at) || Date.now() + 3_000_000 });
  const what = scope.permissions ? Object.entries(scope.permissions).map(([p, l]) => `${p} ${l}`).join(', ') : "the installation's permissions";
  return { token: j.token, note: `minted a GitHub App token for ${scope.repositories?.join(', ') ?? 'every repo of the installation'} with ${what}, expiring at ${j.expires_at}` };
}

function spend(run: string, exp: number): boolean {
  for (const [k, v] of used) if (v.exp < Date.now()) used.delete(k);
  const u = used.get(run) ?? { n: 0, exp };
  used.set(run, u);
  return ++u.n <= MAX_REQUESTS;
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const log = (status: number, note = '') => console.log(JSON.stringify({ at: new Date().toISOString(), run: claims?.run, method: req.method, url: req.url?.split('?')[0], status, note }));
  const refuse = (status: number, error: string) => { log(status, error); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error })); };
  const given = (req.headers['x-api-key'] as string) ?? /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const claims = verify(secret, given);
  if (!claims) return refuse(401, 'invalid run token');
  if (!spend(claims.run, claims.exp)) return refuse(429, 'the run used its request budget');

  const [, kind, name, rest, query] = /^\/(model|service)\/([a-z0-9_-]+)(\/[^?]*)(\?.*)?$/.exec(req.url ?? '') ?? [];
  if (!kind) return refuse(404, 'not found');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { if ((size += c.length) > MAX_BODY) return refuse(413, 'body too large'); chunks.push(c); }
  let body: Buffer | string | undefined = size ? Buffer.concat(chunks) : undefined;

  const headers: Record<string, string> = {};
  for (const h of ['content-type', 'accept']) if (req.headers[h]) headers[h] = String(req.headers[h]);
  let base: string, note = '';
  if (kind === 'model') {
    const p = name === claims.provider ? own(providers, name) : undefined;
    if (!p || req.method !== 'POST') return refuse(403, 'this provider is not allowed');
    let json: any;
    try { json = JSON.parse(String(body)); } catch { return refuse(400, 'body must be JSON'); }
    const bad = badModelRequest(p.api, rest, claims.model, json);
    if (bad) return refuse(403, bad);
    body = JSON.stringify(json); // forward exactly what was checked
    base = p.upstream;
    for (const h of ['anthropic-version', 'anthropic-beta']) if (req.headers[h]) headers[h] = String(req.headers[h]);
    if (p.keyEnv) {
      const key = !/^CTA_/i.test(p.keyEnv) ? own(keys, p.keyEnv) : undefined;
      if (!key) return refuse(502, `${p.keyEnv} is not set`);
      if (p.api === 'anthropic-messages') headers['x-api-key'] = key; else headers.authorization = `Bearer ${key}`;
    }
  } else {
    const s = own(services, name);
    if (!s || !allowedService(own(claims.services, name), req.method!, rest)) return refuse(403, 'this service request is not allowed');
    base = s.baseUrl;
    Object.assign(headers, s.headers);
    if (s.auth?.githubApp) {
      const t = await appToken(claims.run, name, s, own(claims.services, name));
      if ('error' in t) return refuse(502, t.error);
      headers[s.auth.header] = (s.auth.prefix ?? '') + t.token;
      note = t.note;
    } else if (s.auth) {
      const key = !/^CTA_/i.test(String(s.auth.secretEnv ?? '')) ? own(keys, s.auth.secretEnv) : undefined;
      if (!key) return refuse(502, `${s.auth.secretEnv} is not set`);
      headers[s.auth.header] = (s.auth.prefix ?? '') + key;
    }
  }

  const gone = new AbortController();
  res.on('close', () => gone.abort());
  // Redirects are returned as they are, so a secret never follows one. Model endpoints never take caller query strings.
  const up = await fetch(upstreamUrl(base, kind as 'model' | 'service', rest, query), {
    method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.any([gone.signal, AbortSignal.timeout(600_000)]),
  });
  log(up.status, note);
  const out: Record<string, string> = { 'content-type': up.headers.get('content-type') ?? 'application/octet-stream' };
  for (const h of ['retry-after', 'retry-after-ms', 'x-should-retry', 'request-id']) if (up.headers.has(h)) out[h] = up.headers.get(h)!;
  res.writeHead(up.status, out);
  let sent = 0;
  for await (const c of up.body ?? []) {
    if ((sent += c.length) > (kind === 'model' ? MAX_MODEL : MAX_SERVICE)) { res.destroy(); return gone.abort(); }
    if (!res.write(c)) await new Promise<void>((r) => { res.once('drain', r); res.once('close', r); });
  }
  res.end();
}

createServer((req, res) => route(req, res).catch((e) => {
  console.error(e?.message, e?.cause?.code ?? '');
  if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'upstream request failed' }));
})).listen(8080, () => console.log('broker ready'));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
