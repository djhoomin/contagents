// Routes for the identity page. A provider is saved only after its discovery document and keys were fetched, so a wrong issuer never reaches the config.
import type { Route } from '../admin.ts';
import { fetchJson } from '../oidc.ts';

// The same names GET /v1/login/<name> accepts in server.ts.
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;

// Fetches the discovery document and keys without discover(), which caches per issuer, so every check sees the provider as it is now.
export async function checkIssuer(issuer: unknown): Promise<{ ok: true; keys: number; device: boolean } | { ok: false; error: string }> {
  try {
    if (typeof issuer !== 'string' || !issuer) return { ok: false, error: 'the issuer URL is missing' };
    const meta = await fetchJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
    if (meta?.issuer !== issuer) return { ok: false, error: `the discovery document names the issuer ${JSON.stringify(meta?.issuer)}, which differs from ${issuer}` };
    for (const k of ['jwks_uri', 'authorization_endpoint', 'token_endpoint']) if (typeof meta[k] !== 'string') return { ok: false, error: `the discovery document has no ${k}` };
    const { keys } = await fetchJson(meta.jwks_uri);
    if (!Array.isArray(keys) || !keys.length) return { ok: false, error: 'the provider published no signing keys' };
    return { ok: true, keys: keys.length, device: typeof meta.device_authorization_endpoint === 'string' };
  } catch (e) {
    const cause = (e as any).cause?.code ?? (e as any).cause?.message;
    return { ok: false, error: `${(e as Error).message}${cause ? ` (${cause})` : ''}` };
  }
}

export const route: Route = async (ctx) => {
  // admin.ts imports this file during its top-level await, so a static value import from it would never settle.
  const { change, readRaw } = await import('../admin.ts');
  if (ctx.path === '/v1/admin/identity/check' && ctx.method === 'POST') return { code: 200, body: await checkIssuer(ctx.body?.issuer) };
  const name = /^\/v1\/admin\/identity\/([^/]+)$/.exec(ctx.path)?.[1];
  if (name === undefined || !['PUT', 'DELETE'].includes(ctx.method)) return;
  if (!NAME.test(name) || name === 'callback') return { code: 400, body: { error: 'a provider name has up to 41 lowercase letters, digits, dashes or underscores, starts with a letter or digit, and is not "callback"' } };
  const { version, issuer, clientId, roles } = ctx.body ?? {};
  if (typeof version !== 'string') return { code: 400, body: { error: 'send the config version the page read' } };
  if (ctx.method === 'DELETE') {
    const r = change(ctx, version, (raw) => { if (raw.oidc) delete raw.oidc[name]; }, `removed provider ${name}`);
    return { code: 200, body: { version: r.version } };
  }
  if (typeof issuer !== 'string' || typeof clientId !== 'string' || roles === null || typeof roles !== 'object' || Array.isArray(roles))
    return { code: 400, body: { error: 'send {"version", "issuer", "clientId", "roles": {"group": ["role"]}}' } };
  // The issuer is checked when it is new, so a mapping can still be removed while the provider is down.
  const before = readRaw(ctx.configFile).raw.oidc?.[name];
  const checked = before?.issuer === issuer ? undefined : await checkIssuer(issuer);
  if (checked && !checked.ok) return { code: 400, body: { error: `nothing was saved because ${checked.error}`, check: checked } };
  const r = change(ctx, version, (next) => {
    next.oidc ??= {};
    // Fields the page does not edit, such as scopes and the admin group, are kept as the file has them.
    next.oidc[name] = { ...next.oidc[name], issuer, clientId, roles };
  }, `${before ? 'changed' : 'added'} provider ${name}`);
  return { code: 200, body: { version: r.version, check: checked } };
};
