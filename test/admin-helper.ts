// Shared by the admin tests. Not a test file itself, so node --test test/*.test.ts does not run it.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleAdmin, type Ctx } from '../src/admin.ts';
import { openDb } from '../src/db.ts';
import { hashToken } from '../src/policy.ts';

// A fresh config and database, and a call() that sends one admin request as the given caller.
export function setup(extra: object = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cta-admin-')));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    models: { planner: { provider: 'p', model: 'm' }, agent: { provider: 'p', model: 'm' } },
    providers: { p: { api: 'openai-completions', upstream: 'http://x' } },
    roles: { r: { tools: ['read'] } },
    principals: { boss: { tokenSha256: hashToken('b'), roles: ['r'], admin: true }, me: { tokenSha256: hashToken('m'), roles: ['r'] } },
    ...extra,
  }, null, 2));
  const db = openDb(join(dir, 'state.db'));
  const call = (method: string, path: string, body?: unknown, hooks: Ctx['hooks'] = {}, who = { name: 'boss' }) =>
    handleAdmin({ configFile, db, who, method, path: path.split('?')[0], query: new URLSearchParams(path.split('?')[1] ?? ''), body, hooks }) as Promise<{ code: number; body: any }>;
  return { dir, configFile, db, call, file: () => JSON.parse(readFileSync(configFile, 'utf8')) };
}

