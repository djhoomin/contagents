// Verifies JWTs from configured OIDC providers with node:crypto, and runs the browser sign-in for the dashboard.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { LOOPBACK, type Oidc, type Who } from './policy.ts';

type Meta = { issuer: string; jwks_uri: string; authorization_endpoint: string; token_endpoint: string; device_authorization_endpoint?: string };
type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };
// Each algorithm is tied to one key type, so a public key can never be used as an HMAC secret and "none" has no entry.
const TABLE: Record<string, { kty: string; crv?: string; hash: string | null; dsaEncoding?: 'ieee-p1363' }> = {
  RS256: { kty: 'RSA', hash: 'sha256' },
  ES256: { kty: 'EC', crv: 'P-256', hash: 'sha256', dsaEncoding: 'ieee-p1363' },
  EdDSA: { kty: 'OKP', crv: 'Ed25519', hash: null },
};
const SKEW = 60, HOUR = 3_600_000, MINUTE = 60_000;

export class BadToken extends Error {}
const bad = (why: string): never => { throw new BadToken(why); };
// A part such as null would pass as JSON and then fail on its first field, which the caller would see as a server error.
const part = (s: string) => {
  let v: unknown;
  try { v = JSON.parse(Buffer.from(s, 'base64url').toString()); } catch { /* refused below */ }
  return v !== null && typeof v === 'object' ? v as Record<string, any> : bad('a part of the token is not a JSON object');
};

// The issuer a JWT claims, read without trusting it, to pick which configured provider checks it.
export function claimedIssuer(jwt: string): string | null {
  const p = jwt.length <= 8192 ? jwt.split('.') : [];
  try { return p.length === 3 ? String(JSON.parse(Buffer.from(p[1], 'base64url').toString()).iss ?? '') || null : null; } catch { return null; }
}

// Checks a JWT against known keys. It is synchronous and pure, so every fault can be tested without a network.
// A token for the MCP endpoint names that endpoint as its audience instead, and its client is the MCP client, so azp is not checked.
export function checkJwt(jwt: string, o: Oidc, keys: Jwk[], now = Date.now() / 1000, resource?: string): Record<string, any> {
  if (jwt.length > 8192) bad('the token is over 8 KB');
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) bad('the token is not a JWT');
  const header = part(parts[0]), claims = part(parts[1]);
  if (['crit', 'jku', 'x5u', 'jwk'].some((k) => k in header)) bad('the token header names an outside key or a critical extension');
  const alg = String(header.alg), spec = Object.hasOwn(TABLE, alg) && (o.algorithms ?? ['RS256', 'ES256']).includes(alg) ? TABLE[alg] : bad(`algorithm ${alg} is not allowed`);
  const fits = (k: Jwk) => k.kty === spec.kty && (!spec.crv || k.crv === spec.crv) && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === alg);
  const key = keys.find((k) => (header.kid === undefined || k.kid === header.kid) && fits(k)) ?? bad('no known key matches the token');
  const ok = verify(spec.hash, Buffer.from(`${parts[0]}.${parts[1]}`), { key: createPublicKey({ key: key, format: 'jwk' }), ...(spec.dsaEncoding && { dsaEncoding: spec.dsaEncoding }) },
    Buffer.from(parts[2], 'base64url'));
  if (!ok) bad('the signature is wrong');
  if (claims.iss !== o.issuer) bad('the issuer is wrong');
  const aud = typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (!aud.includes(resource ?? o.audience ?? o.clientId)) bad('the audience is wrong');
  if (!resource && aud.length > 1 && claims.azp !== o.clientId) bad('a token with several audiences must name this client as azp');
  if (typeof claims.exp !== 'number' || now > claims.exp + SKEW) bad('the token has expired');
  if (typeof claims.nbf === 'number' && claims.nbf > now + SKEW) bad('the token is not valid yet');
  if (typeof claims.iat === 'number' && claims.iat > now + SKEW) bad('the token was issued in the future');
  if (typeof claims.sub !== 'string' || !claims.sub) bad('the token has no subject');
  return claims;
}

// The claim values that map to roles. Email is only trusted when the provider verified it.
export function claimValues(claims: Record<string, any>, o: Oidc): string[] {
  const name = o.claim ?? 'groups';
  if (name === 'groups' && claims._claim_names?.groups) bad('the provider sent a groups overage marker, so assign groups to the application instead');
  if (name === 'email' && claims.email_verified !== true) bad('the email address is not verified');
  const v = claims[name];
  return typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

// Fetches small JSON documents from a provider. Redirects are refused so a provider cannot send us elsewhere.
export async function fetchJson(url: string, init: RequestInit = {}): Promise<any> {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.test(u.hostname))) bad(`${url} must use https`);
  const r = await fetch(u, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
  const text = await r.text();
  if (text.length > 65_536) bad(`${url} sent more than 64 KB`);
  const body = (() => { try { return JSON.parse(text); } catch { return bad(`${url} did not send JSON`); } })();
  if (!r.ok && !body?.error) bad(`${url} replied ${r.status}`);
  return body;
}

// One cache entry per issuer. An unknown key ID refetches the keys at most once a minute, and the last good keys stay in use if a fetch fails.
// shortcut: keys are kept for an hour regardless of Cache-Control, read the header if a provider rotates faster.
const cache = new Map<string, { meta: Meta; keys: Jwk[]; at: number; tried: number; pending?: Promise<void> }>();

export async function discover(issuer: string): Promise<Meta> {
  const hit = cache.get(issuer);
  if (hit) return hit.meta;
  const meta = await fetchJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (meta.issuer !== issuer) bad('the discovery document names a different issuer');
  for (const k of ['jwks_uri', 'authorization_endpoint', 'token_endpoint'] as const) if (typeof meta[k] !== 'string') bad(`the discovery document has no ${k}`);
  const { keys } = await fetchJson(meta.jwks_uri);
  cache.set(issuer, { meta, keys: Array.isArray(keys) ? keys : [], at: Date.now(), tried: Date.now() });
  return meta;
}

async function keysFor(issuer: string, kid: unknown): Promise<Jwk[]> {
  await discover(issuer);
  const e = cache.get(issuer)!;
  const stale = Date.now() - e.at > HOUR, unknown = !e.keys.some((k) => k.kid === kid);
  if ((stale || unknown) && Date.now() - e.tried > MINUTE) {
    e.tried = Date.now();
    e.pending ??= fetchJson(e.meta.jwks_uri).then(({ keys }) => { if (Array.isArray(keys)) Object.assign(e, { keys, at: Date.now() }); })
      .catch(() => {}).finally(() => { e.pending = undefined; });
  }
  await e.pending;
  return e.keys;
}

// Returns the caller for a JWT from a configured provider, or throws BadToken.
export async function verifyJwt(oidc: Record<string, Oidc>, jwt: string, resource?: string): Promise<Who> {
  const iss = claimedIssuer(jwt) ?? bad('the token is not a JWT');
  const [name, o] = Object.entries(oidc).find(([, x]) => x.issuer === iss) ?? bad('the token comes from an unknown issuer');
  const header = part(jwt.split('.')[0]);
  const claims = checkJwt(jwt, o, await keysFor(o.issuer, header.kid), undefined, resource);
  return { name: `${name}:${claims.sub}`, oidc: { issuer: name, values: claimValues(claims, o) } };
}

// Browser sign-in for the dashboard, with the authorization code flow and PKCE. The token never appears in a URL: the callback gives the page
// a one-time ticket, which it trades for the token.
const pending = new Map<string, { name: string; verifier: string; nonce: string; binding: string; at: number }>();
const tickets = new Map<string, { token: string; refresh?: string; provider: string; binding: string; at: number }>();
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const fresh = (m: Map<string, { at: number }>, ms: number) => { for (const [k, v] of m) if (Date.now() - v.at > ms) m.delete(k); };

export async function loginStart(name: string, o: Oidc, redirect: string): Promise<{ url: string; binding: string }> {
  fresh(pending, 10 * MINUTE);
  if (pending.size > 1000) bad('too many sign-ins are in progress');
  const meta = await discover(o.issuer);
  const state = randomBytes(16).toString('base64url'), verifier = randomBytes(32).toString('base64url'), nonce = randomBytes(16).toString('base64url'), binding = randomBytes(24).toString('base64url');
  pending.set(state, { name, verifier, nonce, binding, at: Date.now() });
  const u = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: o.clientId, redirect_uri: redirect, scope: (o.scopes ?? ['openid']).join(' '), state, nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
  return { url: u.href, binding };
}

export async function loginFinish(oidc: Record<string, Oidc>, state: string, code: string, redirect: string, binding: string): Promise<string> {
  const p = pending.get(state);
  pending.delete(state);
  if (!p || Date.now() - p.at > 10 * MINUTE || !Object.hasOwn(oidc, p.name)) bad('the sign-in expired or was not started here');
  if (!same(p!.binding, binding)) bad('the sign-in cookie does not match');
  const o = oidc[p!.name], meta = await discover(o.issuer);
  const t = await fetchJson(meta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: o.clientId, code_verifier: p!.verifier }) });
  const token = pick(t, o.token ?? 'id');
  if (typeof t.id_token === 'string' && part(t.id_token.split('.')[1] ?? '').nonce !== p!.nonce) bad('the sign-in nonce does not match');
  await verifyJwt(oidc, token);
  fresh(tickets, MINUTE);
  const ticket = randomBytes(24).toString('base64url');
  tickets.set(ticket, { token, refresh: typeof t.refresh_token === 'string' ? t.refresh_token : undefined, provider: p!.name, binding, at: Date.now() });
  return ticket;
}

// A ticket travels in a link, so it only works in the browser that signed in, which holds the sign-in cookie. Otherwise someone could
// send a teammate their own ticket, and the teammate's questions would land in the sender's history.
export function redeem(ticket: string, binding: string): { token: string; refresh?: string; provider: string } | null {
  const t = tickets.get(ticket);
  tickets.delete(ticket);
  return t && Date.now() - t.at <= MINUTE && same(t.binding, binding) ? { token: t.token, refresh: t.refresh, provider: t.provider } : null;
}

const pick = (t: any, kind: 'id' | 'access'): string => {
  const token = kind === 'id' ? t.id_token : t.access_token;
  return typeof token === 'string' ? token : bad(`the provider sent no ${kind} token${t.error ? `, because ${t.error}` : ''}`);
};

// Trades a refresh token for a new token. The CLI and the dashboard both use it. A provider may rotate the refresh token, so the new one is returned too.
export async function refresh(tokenEndpoint: string, clientId: string, kind: 'id' | 'access', refreshToken: string): Promise<{ token: string; refresh: string }> {
  const t = await fetchJson(tokenEndpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }) });
  return { token: pick(t, kind), refresh: typeof t.refresh_token === 'string' ? t.refresh_token : refreshToken };
}
