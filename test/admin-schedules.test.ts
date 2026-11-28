// The schedules page's routes and next(), called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { openDb } from '../src/db.ts';
import { loadConfig } from '../src/policy.ts';
import { next, parseCron } from '../src/schedule.ts';

test('next lists the coming times and stops after a year for a time that never comes', () => {
  const at = (s: string) => new Date(s).getTime();
  assert.deepEqual(next(parseCron('0 9 * * 1')!, at('2026-11-30T09:00:00'), 3), [at('2026-12-07T09:00:00'), at('2026-12-14T09:00:00'), at('2026-12-21T09:00:00')],
    'the time itself is not next');
  assert.deepEqual(next(parseCron('*/20 * * * *')!, at('2026-11-30T09:05:30'), 2), [at('2026-11-30T09:20:00'), at('2026-11-30T09:40:00')]);
  assert.deepEqual(next(parseCron('0 0 30 2 *')!, at('2026-01-01T00:00:00'), 3), []);
  assert.deepEqual(next(parseCron('0 0 29 2 *')!, at('2027-03-01T00:00:00'), 3), [at('2028-02-29T00:00:00')], 'a leap day within a year is found once');
});

test('the schedules table gains a run_id column', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'cta-db-')), 'old.db'), old = new DatabaseSync(file);
  old.exec('CREATE TABLE schedules (name TEXT PRIMARY KEY, last INTEGER NOT NULL) WITHOUT ROWID; INSERT INTO schedules VALUES (\'a\', 1)');
  old.close();
  const db = openDb(file);
  assert.deepEqual({ ...db.prepare('SELECT * FROM schedules').get() }, { name: 'a', last: 1, run_id: null });
  db.close();
});

test('an admin adds, edits, pauses, runs and removes a schedule through the config checks', async () => {
  const { call, file, db, configFile } = setup();
  let ticks = 0;
  const runs: [string, string][] = [];
  const hooks = { tick: () => { ticks++; }, run: async (who: { name: string }, query: string) => { runs.push([who.name, query]); return 'abcdef0123456789'; } };
  let v = (await call('GET', '/v1/admin/schedules')).body.version;
  const weekly = { principal: 'me', query: 'weekly summary', cron: '0 9 * * 1' };

  for (const name of ['', 'has space', '-x', '__proto__', 'a'.repeat(49)]) assert.equal((await call('POST', '/v1/admin/schedules', { name, ...weekly, version: v }, hooks)).code, 400, name);
  const badCron = await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly, cron: '0 9 * *', version: v }, hooks);
  assert.deepEqual([badCron.code, badCron.body.error], [400, 'schedule weekly needs a principal, a query and a five-field cron time'], 'loadConfig checks the schedule');
  assert.equal((await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly, paused: 'yes', version: v }, hooks)).code, 400);
  assert.equal((await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly }, hooks)).code, 400, 'a change needs the version the page read');
  assert.equal(ticks, 0);

  const added = await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly, extra: 1, version: v }, hooks);
  assert.equal(added.code, 200, JSON.stringify(added.body));
  assert.deepEqual(file().schedules, { weekly }, 'only the schedule fields are kept');
  assert.equal(ticks, 1, 'a saved schedule is registered at once');
  assert.equal((await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly, version: v }, hooks)).code, 409, 'a stale page cannot save');
  v = added.body.version;
  assert.equal((await call('POST', '/v1/admin/schedules', { name: 'weekly', ...weekly, version: v }, hooks)).code, 409, 'an existing name is not replaced');

  const list = (await call('GET', '/v1/admin/schedules')).body;
  assert.deepEqual(list.principals, ['boss', 'me']);
  assert.equal(list.schedules[0].next, next(parseCron('0 9 * * 1')!, Date.now(), 1)[0]);
  assert.equal(list.schedules[0].last, null);

  const preview = await call('GET', `/v1/admin/schedules/next?cron=${encodeURIComponent('0 0 30 2 *')}`);
  assert.deepEqual([preview.code, preview.body.times], [200, []]);
  assert.equal((await call('GET', '/v1/admin/schedules/next?cron=nope')).code, 400);
  assert.equal((await call('GET', '/v1/admin/schedules/next?cron=*%20*%20*%20*%20*')).body.times.length, 3);

  const paused = await call('PUT', '/v1/admin/schedules/weekly', { ...weekly, paused: true, version: v }, hooks);
  assert.equal(paused.code, 200, JSON.stringify(paused.body));
  v = paused.body.version;
  assert.equal(loadConfig(configFile).schedules.weekly.paused, true);
  assert.equal((await call('GET', '/v1/admin/schedules')).body.schedules[0].next, null, 'a paused schedule has no next run');
  assert.equal((await call('PUT', '/v1/admin/schedules/other', { ...weekly, version: v }, hooks)).code, 404);

  db.prepare("INSERT INTO runs (id, at, principal, query, status) VALUES ('0123456789abcdef', 5, 'me', 'weekly summary', 'ok')").run();
  db.prepare("INSERT INTO schedules (name, last, run_id) VALUES ('weekly', 7, '0123456789abcdef')").run();
  assert.deepEqual((await call('GET', '/v1/admin/schedules')).body.schedules[0].last, { run_id: '0123456789abcdef', at: 5, status: 'ok' });

  const ran = await call('POST', '/v1/admin/schedules/weekly/run', undefined, hooks);
  assert.deepEqual([ran.code, ran.body.run_id, runs], [200, 'abcdef0123456789', [['me', 'weekly summary']]], 'a run now starts as the principal, paused or not');
  assert.equal((db.prepare("SELECT last FROM schedules WHERE name = 'weekly'").get() as { last: number }).last, 7, 'a run now leaves the next time alone');
  const busy = await call('POST', '/v1/admin/schedules/weekly/run', undefined, { run: async () => { throw new Error('too many active runs'); } });
  assert.equal(busy.code, 429);

  const gone = structuredClone(file());
  gone.schedules.weekly.principal = 'nobody';
  const moved = await call('PUT', '/v1/admin/config', { config: gone, version: v });
  assert.equal(moved.code, 200, 'a schedule may name a missing principal');
  v = moved.body.version;
  const refused = await call('POST', '/v1/admin/schedules/weekly/run', undefined, hooks);
  assert.deepEqual([refused.code, refused.body.error, runs.length], [400, 'principal nobody is not in the config', 1]);

  assert.equal((await call('DELETE', '/v1/admin/schedules/weekly', { version: v }, hooks)).code, 200);
  assert.deepEqual(file().schedules, {});
  assert.equal((await call('DELETE', '/v1/admin/schedules/weekly', { version: v }, hooks)).code, 404);
  assert.deepEqual((await call('GET', '/v1/admin/changes')).body.changes.map((c: any) => c.note).filter(Boolean),
    ['Removed schedule weekly.', 'Changed schedule weekly.', 'Added schedule weekly.']);
});
