// Routes for the packages page. loadConfig checks the manager, spec and reads when the change is saved, and the image
// for a changed package is built on the next run that needs it, so nothing restarts.
import { change, type Route } from '../admin.ts';
import { ConfigError } from '../policy.ts';

const bad = (error: string) => ({ code: 400, body: { error } });
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);

// Checks the fields loadConfig leaves alone and returns the error, or null.
export function packageError(name: string, p: any): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(name)) return 'a package name is lowercase letters, digits, - and _';
  if (!isObject(p) || Object.keys(p).some((k) => !['manager', 'spec', 'description', 'reads'].includes(k))) return 'a package has only manager, spec, description and reads';
  // The planner reads the description, so it needs one, and a short one keeps the prompt small.
  if (typeof p.description !== 'string' || !p.description.trim() || p.description.length > 300) return 'a package needs a description of up to 300 characters';
  return null;
}

export const route: Route = async (ctx) => {
  const name = /^\/v1\/admin\/packages\/([^/]+)$/.exec(ctx.path)?.[1];
  if (name === undefined) return undefined;
  const body = ctx.body ?? {};
  if (typeof body.version !== 'string') return bad('send {"package": {...}, "version": "..."}');

  if (ctx.method === 'PUT') {
    const problem = packageError(name, body.package);
    if (problem) return bad(problem);
    const { manager, spec, description, reads } = body.package;
    const r = change(ctx, body.version, (raw) => {
      raw.packages ??= {};
      raw.packages[name] = { manager, spec, description: description.trim(), ...(reads?.length && { reads }) };
    });
    return { code: 200, body: { version: r.version } };
  }
  if (ctx.method === 'DELETE') {
    const r = change(ctx, body.version, (raw) => {
      if (!Object.hasOwn(raw.packages ?? {}, name)) throw new ConfigError(`there is no package ${name}`);
      const users = [
        ...Object.entries<any>(raw.roles ?? {}).filter(([, g]) => g.packages?.includes(name)).map(([n]) => `role ${n}`),
        ...Object.entries<any>(raw.tools ?? {}).filter(([, t]) => t.packages?.includes(name)).map(([n]) => `tool ${n}`),
      ];
      if (users.length) throw new ConfigError(`${users.join(', ')} ${users.length === 1 ? 'uses' : 'use'} package ${name}, so remove it there first`);
      delete raw.packages[name];
    });
    return { code: 200, body: { version: r.version } };
  }
  return undefined;
};
