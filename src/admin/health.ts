// The doctor checks for the setup health page. Docker checks are slow, so the result is kept until the config file changes or an admin asks again.
import { statSync } from 'node:fs';
import { checkConfig, checkDocker, type Check } from '../doctor.ts';
import type { Route } from '../admin.ts';

export type Health = { ok: boolean; at: number; checks: Check[] };
// Tests replace run, so they need no Docker.
export const doctor = { run: async (file: string): Promise<Check[]> => [...await checkDocker(), ...await checkConfig(file)] };

let cache: { key: string; result: Promise<Health> } | undefined;
const stamp = (file: string) => { try { return `${file}:${statSync(file).mtimeMs}`; } catch { return `${file}:missing`; } };

// The checks hold paths and hostnames, so only admins get them. The server tells everyone else only whether ok is true.
export function health(file: string, again = false): Promise<Health> {
  const key = stamp(file);
  if (again || cache?.key !== key) {
    const result = doctor.run(file).catch((e: Error): Check[] => [{ ok: false, what: 'the checks ran', fix: e.message }])
      .then((checks) => ({ ok: checks.every((c) => c.ok || c.warn), at: Date.now(), checks }));
    cache = { key, result };
  }
  return cache.result;
}

export const route: Route = async (ctx) => {
  if (ctx.path !== '/v1/admin/health') return;
  if (ctx.method === 'GET') return { code: 200, body: await health(ctx.configFile) };
  if (ctx.method === 'POST') return { code: 200, body: await health(ctx.configFile, true) };
};
