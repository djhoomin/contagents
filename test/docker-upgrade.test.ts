// Starts the latest release on a fresh home, asks a question, then starts the current code on the same home and checks
// that the config, the stored key, the old run and the schedule all still work. It needs Docker and the git tags.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { hashToken } from '../src/policy.ts';
import { startServer } from '../src/server.ts';

const repo = realpathSync(join(import.meta.dirname, '..'));
const root = join(repo, '.test-upgrade'), old = join(root, 'old'), file = join(root, 'home/config.json');
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tag = (() => { try { return git('describe', '--tags', '--abbrev=0', '--match', 'v*'); } catch { return ''; } })();
const dk = (...a: string[]) => { try { return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

// The planner gets a plan with no access, and the agent answers without calling a tool.
const fake = createServer(async (req, res) => {
  let b = '';
  for await (const c of req) b += c;
  if (req.url!.startsWith('/v1/models/')) return res.end('{}');
  const planner = b.includes('You choose the minimum access');
  const content = planner ? JSON.stringify({ tools: ['read'], packages: [], folders: {}, services: {} }) : 'answered';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});

const wipe = () => {
  for (const c of dk('ps', '-aq', '--filter', 'name=contagents-upgrade').split('\n').filter(Boolean)) dk('rm', '-f', c);
  dk('volume', 'rm', 'contagents-upgrade-registry', 'contagents-upgrade-broker-keys');
  for (const i of dk('images', '-q', '127.0.0.1:15056/contagents').split('\n').filter(Boolean)) dk('rmi', '-f', i);
  for (const t of dk('images', '--format', '{{.Tag}}', 'contagents-base-upgrade').split('\n').filter(Boolean)) dk('rmi', `contagents-base-upgrade:${t}`);
  dk('network', 'rm', 'contagents-upgrade-egress');
  try { git('worktree', 'remove', '--force', old); } catch {}
  rmSync(root, { recursive: true, force: true });
};
const ask = async (query: string) => {
  const r = await fetch('http://127.0.0.1:18788/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ query }) });
  return { code: r.status, ...(await r.json() as any) };
};

let child: ChildProcess | undefined, app: Awaited<ReturnType<typeof startServer>> | undefined;
after(async () => { child?.kill('SIGKILL'); await app?.stop(); fake.close(); wipe(); });

test(`a home made by ${tag || 'the latest release'} keeps working after an upgrade`, { skip: !tag && 'no v* tag, so fetch the tags first', timeout: 900_000 }, async () => {
  wipe();
  mkdirSync(join(root, 'home'), { recursive: true });
  git('worktree', 'add', '--detach', old, tag);
  await new Promise<void>((r) => fake.listen(0, '0.0.0.0', r));
  const host = `http://${process.env.TEST_HOST ?? 'host.docker.internal'}:${(fake.address() as AddressInfo).port}`;
  writeFileSync(join(root, 'home/secrets.env'), 'MODEL_KEY=k\n');
  writeFileSync(file, JSON.stringify({
    instance: 'upgrade', port: 18788, registryPort: 15056, runtime: process.env.CTA_TEST_RUNTIME,
    models: { planner: { provider: 'fake', model: 'small' }, agent: { provider: 'fake', model: 'big' } },
    providers: { fake: { api: 'openai-completions', upstream: `${host}/v1`, keyEnv: 'MODEL_KEY' } },
    roles: { r: { tools: ['read'] } },
    principals: { me: { tokenSha256: hashToken('tok'), roles: ['r'] } },
    schedules: { weekly: { principal: 'me', query: 'weekly summary', cron: '0 9 * * 1' } },
  }));

  // The old release runs as its own process, the way a service would.
  child = spawn(process.execPath, [join(old, 'src/cli.ts'), 'serve', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child!.stdout!.on('data', (d) => { if (String(d).includes('Ready on')) resolve(); });
    child!.on('exit', (code) => reject(new Error(`${tag} exited with ${code} before it was ready`)));
  });
  const before = await ask('before the upgrade');
  assert.equal(before.status, 'ok', JSON.stringify(before));
  const stopped = new Promise((r) => child!.on('exit', r));
  child.kill('SIGTERM');
  await stopped;
  child = undefined;

  app = await startServer(file);
  const list = await (await fetch('http://127.0.0.1:18788/v1/runs', { headers: { authorization: 'Bearer tok' } })).json() as any;
  assert.ok(list.runs.some((r: any) => r.id === before.run_id), 'the run from before the upgrade is still listed');
  const afterRun = await ask('after the upgrade');
  assert.equal(afterRun.status, 'ok', JSON.stringify(afterRun));
  await app.tick(new Date('2026-11-30T09:00:00').getTime() - 60_000);
  await app.tick(new Date('2026-11-30T09:00:00').getTime());
  assert.equal((app.db.prepare("SELECT status FROM runs WHERE query = 'weekly summary'").get() as any)?.status, 'ok', 'the schedule still runs');
});
