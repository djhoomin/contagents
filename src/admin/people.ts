// Adds, re-keys and revokes principals for the people page. The server makes each token, stores only its hash and returns the token once.
// Roles and owners are changed through PUT /v1/admin/config, which loadConfig checks like any other change.
import { randomBytes } from 'node:crypto';
import { ConfigError, hashToken, type Config } from '../policy.ts';
import type { Ctx, Route } from '../admin.ts';

// A colon marks a provider user such as kc:1234, so a static principal never has one.
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,63}';
const nameOk = new RegExp(`^${NAME}$`), one = new RegExp(`^/v1/admin/principals/(${NAME})(/token)?$`);

// The new token goes only into this reply. The audit record sees its hash as "a new token".
async function issue(ctx: Ctx, name: string, edit: (p: any) => void, note: string) {
  const token = randomBytes(32).toString('base64url'), { change } = await admin();
  const { version, config } = change(ctx, null, (raw) => { raw.principals ??= {}; edit(raw.principals); raw.principals[name].tokenSha256 = hashToken(token); }, note);
  return { name, token, version, ...(config.principals[name].owner !== undefined && { mcp: mcpCommand(config, token) }) };
}
const mcpCommand = (c: Config, token: string) => `claude mcp add --transport http contagents http://127.0.0.1:${c.port}/mcp --header "Authorization: Bearer ${token}"`;

// admin.ts loads this file while it starts, so importing it at the top would wait on itself.
const admin = () => import('../admin.ts');

export const route: Route = async (ctx) => {
  if (ctx.path === '/v1/admin/principals' && ctx.method === 'POST') {
    const { name, roles, owner } = ctx.body ?? {};
    if (typeof name !== 'string' || !nameOk.test(name)) throw new ConfigError('a name needs 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit');
    if (!Array.isArray(roles) || !roles.every((r) => typeof r === 'string') || !(owner === undefined || typeof owner === 'string')) {
      return { code: 400, body: { error: 'send {"name": "...", "roles": ["..."]} with an optional "owner"' } };
    }
    return { code: 201, body: await issue(ctx, name, (ps) => {
      if (Object.hasOwn(ps, name)) throw new ConfigError(`principal ${name} already exists`);
      ps[name] = { roles, ...(owner !== undefined && { owner }) };
    }, `added ${name}`) };
  }
  const m = one.exec(ctx.path);
  if (!m) return;
  const [, name, token] = m;
  const exists = (ps: any) => { if (!Object.hasOwn(ps, name)) throw new ConfigError(`there is no principal ${name}`); };
  if (token && ctx.method === 'POST') return { code: 200, body: await issue(ctx, name, exists, `replaced the token of ${name}`) };
  // The server reloads the config on every request, so a revoked token fails on its next use and its schedules stop on the next tick.
  if (!token && ctx.method === 'DELETE') {
    const r = (await admin()).change(ctx, null, (raw) => { exists(raw.principals ?? {}); delete raw.principals[name]; }, `revoked ${name}`);
    return { code: 200, body: { version: r.version } };
  }
};
