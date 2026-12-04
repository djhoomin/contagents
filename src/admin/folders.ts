// Routes for the folders and roles page. Each change sends the version the page read, and loadConfig checks the result before it is written.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { change, type Route } from '../admin.ts';
import { ConfigError, TOOLS, expandHome, folderOf } from '../policy.ts';
import { under } from '../token.ts';

const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

// The roles that grant a folder or a subfolder of it.
export const rolesUsingFolder = (raw: any, folder: string) =>
  Object.entries<any>(raw.roles ?? {}).filter(([, r]) => Object.keys(r?.folders ?? {}).some((k) => folderOf(k) === folder)).map(([n]) => n);
// The principals and provider groups (written provider:group) that are given a role.
export const usersOfRole = (raw: any, role: string) => [
  ...Object.entries<any>(raw.principals ?? {}).filter(([, p]) => p.roles?.includes(role)).map(([n]) => n),
  ...Object.entries<any>(raw.oidc ?? {}).flatMap(([o, c]) => Object.entries<any>(c.roles ?? {}).filter(([, rs]) => rs?.includes(role)).map(([g]) => `${o}:${g}`)),
];

// The config folder holds the state, secrets and tokens, so no folder may be inside it or contain it.
// A path may start with ~/ as in the file, and it is stored as written.
function checkPath(written: unknown, configFile: string): string {
  const path = typeof written === 'string' ? expandHome(written) : written;
  if (typeof path !== 'string' || !isAbsolute(path)) throw new ConfigError('the path must be absolute');
  if (!existsSync(path)) throw new ConfigError(`nothing exists at ${path}`);
  if (!statSync(path).isDirectory()) throw new ConfigError(`${path} is not a folder`);
  const real = realpathSync(path), home = realpathSync(dirname(resolve(configFile)));
  if (under(real, home) || under(home, real)) throw new ConfigError(`${path} overlaps the folder that holds the config, state and secrets`);
  return written as string;
}

export const route: Route = (ctx) => {
  // The roles form offers the built-in tools next to the pinned ones in the config.
  if (ctx.path === '/v1/admin/builtin-tools' && ctx.method === 'GET') return { code: 200, body: { tools: TOOLS } };
  const m = /^\/v1\/admin\/(folders|roles)\/([^/]+)$/.exec(ctx.path);
  if (!m || !['PUT', 'DELETE'].includes(ctx.method)) return;
  const [, kind, name] = m, body = ctx.body ?? {};
  if (!NAME.test(name)) return { code: 400, body: { error: `"${name}" is not a valid name` } };
  if (typeof body.version !== 'string') return { code: 400, body: { error: 'send the version the page read' } };
  const r = change(ctx, body.version, (raw) => {
    const list = (raw[kind] ??= {});
    if (ctx.method === 'DELETE') {
      if (!Object.hasOwn(list, name)) throw new ConfigError(`there is no ${kind.slice(0, -1)} ${name}`);
      const used = kind === 'folders' ? rolesUsingFolder(raw, name) : usersOfRole(raw, name);
      if (used.length) throw new ConfigError(`${name} is still used by ${used.join(', ')}`);
      delete list[name];
    } else if (kind === 'folders') {
      if (typeof body.description !== 'string') throw new ConfigError('a folder needs a description');
      list[name] = { ...list[name], path: checkPath(body.path, ctx.configFile), description: body.description };
    } else {
      const { tools = [], packages = [], folders = {} } = body;
      if (!strings(tools) || !strings(packages) || folders === null || typeof folders !== 'object' || Array.isArray(folders)) throw new ConfigError('a role needs lists of tools and packages and an object of folders');
      // The services page owns a role's services, so they are kept as they are.
      const services = list[name]?.services;
      list[name] = { tools, packages, folders, ...(services !== undefined && { services }) };
    }
  }, `${ctx.method === 'DELETE' ? 'removed' : 'saved'} ${kind.slice(0, -1)} ${name}`);
  return { code: 200, body: { version: r.version } };
};
