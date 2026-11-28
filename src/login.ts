// Signs the CLI in with an OIDC provider through the device flow (RFC 8628), and keeps the token fresh.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiUrl, home } from './home.ts';
import { discover, fetchJson, refresh } from './oidc.ts';

type Saved = { provider: string; clientId: string; tokenEndpoint: string; kind: 'id' | 'access'; token: string; refresh?: string; expires: number };
const file = () => join(home(), 'login.json');
const form = (o: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });
const expiry = (jwt: string) => { try { return Number(JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp) * 1000 || 0; } catch { return 0; } };
const save = (s: Saved) => writeFileSync(file(), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });

export async function login(name?: string): Promise<boolean> {
  const r = await fetch(`${apiUrl()}/v1/login`).catch(() => null);
  if (!r?.ok) { console.error(`Could not reach Contagents at ${apiUrl()}.`); return false; }
  const { providers } = await r.json() as { providers: Record<string, { issuer: string; clientId: string; scopes: string[]; token: 'id' | 'access' }> };
  const names = Object.keys(providers);
  if (!names.length) { console.error('This server has no sign-in providers. Add one under "oidc" in its config.'); return false; }
  const pick = name ?? (names.length === 1 ? names[0] : '');
  if (!Object.hasOwn(providers, pick)) { console.error(`Choose a provider: contagents login <${names.join('|')}>`); return false; }
  const p = providers[pick], meta = await discover(p.issuer);
  if (!meta.device_authorization_endpoint) { console.error(`${pick} does not offer the device flow.`); return false; }
  const d = await fetchJson(meta.device_authorization_endpoint, form({ client_id: p.clientId, scope: p.scopes.join(' ') }));
  if (d.error || typeof d.device_code !== 'string') { console.error(`${pick} refused the sign-in: ${d.error_description ?? d.error ?? 'no device code'}.`); return false; }
  console.log(`Open ${d.verification_uri_complete ?? d.verification_uri} and confirm the code ${d.user_code}.`);
  let wait = (Number(d.interval) || 5) * 1000;
  const until = Date.now() + (Number(d.expires_in) || 600) * 1000;
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, wait));
    const t = await fetchJson(meta.token_endpoint, form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: d.device_code, client_id: p.clientId }));
    if (t.error === 'authorization_pending') continue;
    if (t.error === 'slow_down') { wait += 5000; continue; }
    if (t.error) { console.error(`The sign-in stopped: ${t.error_description ?? t.error}.`); return false; }
    const token = p.token === 'id' ? t.id_token : t.access_token;
    if (typeof token !== 'string') { console.error(`${pick} sent no ${p.token} token.`); return false; }
    save({ provider: pick, clientId: p.clientId, tokenEndpoint: meta.token_endpoint, kind: p.token, token, refresh: t.refresh_token, expires: expiry(token) });
    const sub = (() => { try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub; } catch { return undefined; } })();
    console.log(`Signed in with ${pick}${sub ? ` as ${pick}:${sub}, which is the name to use as an agent's owner` : ''}.`);
    return true;
  }
  console.error('The code expired before it was confirmed. Run "contagents login" again.');
  return false;
}

export function logout() {
  const had = existsSync(file());
  rmSync(file(), { force: true });
  console.log(had ? 'Signed out.' : 'You were not signed in.');
}

// The saved token, refreshed when it expires within a minute. A failed refresh returns the old token, so the server's 401 tells the user to sign in again.
export async function savedToken(): Promise<string | null> {
  if (!existsSync(file())) return null;
  const s: Saved = JSON.parse(readFileSync(file(), 'utf8'));
  if (s.expires - Date.now() > 60_000 || !s.refresh) return s.token;
  try {
    const t = await refresh(s.tokenEndpoint, s.clientId, s.kind, s.refresh);
    save({ ...s, token: t.token, refresh: t.refresh, expires: expiry(t.token) });
    return t.token;
  } catch { return s.token; }
}
