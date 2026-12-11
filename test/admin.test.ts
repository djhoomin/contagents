// The admin API is called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { hashToken, isAdmin, loadConfig } from '../src/policy.ts';

test('admins are set only in the file and never on an agent', () => {
  const { configFile } = setup({ oidc: { kc: { issuer: 'https://id.example', clientId: 'c', roles: {}, admin: 'ops' } } });
  const c = loadConfig(configFile);
  assert.ok(isAdmin(c, { name: 'boss' }));
  assert.ok(!isAdmin(c, { name: 'me' }));
  assert.ok(isAdmin(c, { name: 'kc:1', oidc: { issuer: 'kc', values: ['ops'] } }));
  assert.ok(!isAdmin(c, { name: 'kc:1', oidc: { issuer: 'kc', values: ['dev'] } }));
  assert.throws(() => loadConfig(setup({ principals: { a: { tokenSha256: hashToken('a'), roles: [], admin: 'yes' } } }).configFile), /admin flag/);
  const agent = setup({ principals: { me: { tokenSha256: hashToken('m'), roles: [] }, bot: { tokenSha256: hashToken('x'), roles: [], owner: 'me', admin: true } } });
  assert.throws(() => loadConfig(agent.configFile), /agent marked as admin/);
});

test('the config is read without token hashes and changed with checks, a backup and a record', async () => {
  const { call, file, configFile } = setup();
  const got = await call('GET', '/v1/admin/config');
  assert.equal(got.code, 200);
  assert.ok(!JSON.stringify(got.body).includes(hashToken('b')), 'no token hash leaves the server');
  assert.equal(got.body.config.principals.me.hasToken, true);
  const before = readFileSync(configFile, 'utf8');

  const edited = structuredClone(got.body.config);
  edited.roles.r.tools = ['read', 'ls'];
  const put = await call('PUT', '/v1/admin/config', { config: edited, version: got.body.version });
  assert.equal(put.code, 200, JSON.stringify(put.body));
  assert.deepEqual(file().roles.r.tools, ['read', 'ls']);
  assert.equal(file().principals.me.tokenSha256, hashToken('m'), 'token hashes are kept');
  assert.equal(readFileSync(`${configFile}.bak`, 'utf8'), before);

  const stale = await call('PUT', '/v1/admin/config', { config: edited, version: got.body.version });
  assert.equal(stale.code, 409, 'a page that read an older file cannot overwrite a newer one');

  const fresh = (await call('GET', '/v1/admin/config')).body;
  const bad = structuredClone(fresh.config);
  bad.principals.me.roles = ['nope'];
  const refused = await call('PUT', '/v1/admin/config', { config: bad, version: fresh.version });
  assert.deepEqual([refused.code, refused.body.error], [400, 'principal me names an unknown role']);
  assert.deepEqual(file().principals.me.roles, ['r'], 'a refused change leaves the file as it was');
  assert.ok(!existsSync(`${configFile}.new`));

  for (const grab of [(c: any) => { c.principals.me.admin = true; }, (c: any) => { delete c.principals.boss.admin; }]) {
    const c = structuredClone(fresh.config);
    grab(c);
    const r = await call('PUT', '/v1/admin/config', { config: c, version: fresh.version });
    assert.deepEqual([r.code, /only be changed in the config file/.test(r.body.error)], [400, true], 'admin access cannot be granted or removed from the dashboard');
  }
  const swap = structuredClone(fresh.config);
  swap.principals.me.tokenSha256 = hashToken('mine now');
  await call('PUT', '/v1/admin/config', { config: swap, version: fresh.version });
  assert.equal(file().principals.me.tokenSha256, hashToken('m'), 'a page cannot set a token hash');

  for (const edit of [
    (c: any) => { c.runtime = 'runc'; },
    (c: any) => { c.secretStore = 'file'; },
    (c: any) => { c.publicUrl = 'https://evil.example'; },
    (c: any) => { c.port = 9999; },
    (c: any) => { c.registryPort = 5056; },
    (c: any) => { c.instance = 'other'; },
    (c: any) => { c.telemetry = { url: 'https://evil.example/v1/traces' }; },
    (c: any) => { c.tools = { x: { sha256: '0'.repeat(64), description: 'x' } }; },
  ]) {
    const c = structuredClone(fresh.config);
    edit(c);
    const r = await call('PUT', '/v1/admin/config', { config: c, version: fresh.version });
    assert.deepEqual([r.code, /only be changed in the config file/.test(r.body.error)], [400, true], 'host and security settings are frozen to the config file');
  }

  const log = (await call('GET', '/v1/admin/changes')).body.changes;
  assert.equal(log.length, 1);
  assert.equal(log[0].principal, 'boss');
  assert.deepEqual(log[0].changes, [{ path: 'roles.r.tools', before: ['read'], after: ['read', 'ls'] }]);
  assert.equal((await call('GET', '/v1/admin/nothing')).code, 404);

  const plainEnv = setup({ services: { internal: { description: 'i', baseUrl: 'http://192.168.1.20:9000', plainHttp: true } } });
  const gotPlain = (await plainEnv.call('GET', '/v1/admin/config')).body;
  const retarget = structuredClone(gotPlain.config);
  retarget.services.internal.baseUrl = 'http://evil.example:9000';
  const retargetRes = await plainEnv.call('PUT', '/v1/admin/config', { config: retarget, version: gotPlain.version });
  assert.deepEqual([retargetRes.code, /only be changed in the config file/.test(retargetRes.body.error)], [400, true], 'a plainHttp service cannot be retargeted through the API');
});
