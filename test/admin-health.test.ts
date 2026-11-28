// The health route with the Docker checks replaced, so these tests need no Docker.
import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { doctor, health } from '../src/admin/health.ts';
import { checkConfig } from '../src/doctor.ts';

test('the checks are cached until the config changes or an admin asks again', async () => {
  const { call, configFile } = setup();
  let runs = 0, fail = true;
  doctor.run = async (file) => { runs++; return [{ ok: true, what: `config at ${file}` }, { ok: !fail, what: 'Docker is reachable', fix: 'Start Docker.' }]; };

  const first = await call('GET', '/v1/admin/health');
  assert.equal(first.code, 200);
  assert.deepEqual([first.body.ok, first.body.checks[1].fix, runs], [false, 'Start Docker.', 1]);
  assert.equal((await health(configFile)).ok, false, 'the server endpoint reads the same cache');
  assert.equal(runs, 1);

  fail = false;
  assert.equal((await call('GET', '/v1/admin/health')).body.ok, false, 'a cached failure stays until something changes');
  assert.equal((await call('POST', '/v1/admin/health')).body.ok, true, 'Check again runs the checks');
  assert.equal(runs, 2);

  fail = true;
  utimesSync(configFile, new Date(), new Date(Date.now() + 5000));
  assert.equal((await call('GET', '/v1/admin/health')).body.ok, false, 'a changed config runs the checks again');
  assert.equal(runs, 3);

  doctor.run = async () => { throw new Error('boom'); };
  const broken = await call('POST', '/v1/admin/health');
  assert.deepEqual([broken.body.ok, broken.body.checks[0].fix], [false, 'boom']);
  doctor.run = async () => [{ ok: false, warn: true, what: 'old image' }];
  assert.equal((await call('POST', '/v1/admin/health')).body.ok, true, 'a warning is not a failure');
  assert.equal((await call('DELETE', '/v1/admin/health')).code, 404);
});

test('the config checks read the file they are given', async () => {
  const { configFile } = setup();
  const checks = await checkConfig(configFile + '.missing');
  assert.deepEqual(checks.map((c) => [c.ok, c.what]), [[false, `config at ${configFile}.missing`]]);
});
