// The services page's routes, called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { readSecrets } from '../src/home.ts';

const api = { description: 'An API', baseUrl: 'https://api.example.com', auth: { header: 'Authorization', prefix: 'Bearer ', secretEnv: 'API_TOKEN' } };

test('a service is added, checked, edited and removed only when no role uses it', async () => {
  const { call, file } = setup();
  const v = async () => (await call('GET', '/v1/admin/config')).body.version;
  for (const [service, error] of [
    [{ ...api, baseUrl: 'http://api.example.com' }, /https/],
    [{ ...api, baseUrl: 'https://api.example.com/?x=1' }, /https/],
    [{ ...api, auth: { ...api.auth, secretEnv: 'BAD-NAME' } }, /secret name/],
    [{ ...api, auth: { ...api.auth, secretEnv: 'CTA_HMAC' } }, /CTA_/],
    [{ ...api, auth: { ...api.auth, header: 'Bad Header' } }, /header/],
    [{ ...api, auth: { ...api.auth, prefix: 'a\nb' } }, /one line/],
    [{ ...api, description: '' }, /description/],
  ] as const) {
    const r = await call('PUT', '/v1/admin/services/api', { service, version: await v() });
    assert.equal(r.code, 400);
    assert.match(r.body.error, error);
  }
  const local = await call('PUT', '/v1/admin/services/local', { service: { description: 'L', baseUrl: 'http://127.0.0.1:9000' }, version: await v() });
  assert.equal(local.code, 200, JSON.stringify(local.body));
  const host = await call('PUT', '/v1/admin/services/host', { service: { description: 'H', baseUrl: 'http://host.docker.internal:9000' }, version: await v() });
  assert.equal(host.code, 200, 'the broker reaches this machine as host.docker.internal');
  // Saving the whole config gets the same rule, and only an explicit flag in the file lets plain http leave this machine.
  const plain = structuredClone(file());
  plain.services.local.baseUrl = 'http://192.168.1.20:9000';
  const refused = await call('PUT', '/v1/admin/config', { config: plain, version: await v() });
  assert.deepEqual([refused.code, /plain http to 192\.168\.1\.20:9000.*plainHttp/.test(refused.body.error)], [400, true], JSON.stringify(refused.body));
  plain.services.local.plainHttp = true;
  const blockedPlain = await call('PUT', '/v1/admin/config', { config: plain, version: await v() });
  assert.deepEqual([blockedPlain.code, /config file/.test(blockedPlain.body.error)], [400, true], 'PUT /v1/admin/config cannot set plainHttp');
  const leakHmac = structuredClone(file());
  leakHmac.services.local.auth = { header: 'X-Leak', secretEnv: 'CTA_HMAC' };
  const blockedHmac = await call('PUT', '/v1/admin/config', { config: leakHmac, version: await v() });
  assert.deepEqual([blockedHmac.code, /CTA_/.test(blockedHmac.body.error)], [400, true], 'PUT /v1/admin/config cannot bind a service to CTA_HMAC');
  const added = await call('PUT', '/v1/admin/services/api', { service: api, version: await v() });
  assert.equal(added.code, 200, JSON.stringify(added.body));
  assert.equal(added.body.broker, 'Restart the server to apply.', 'without the server hook the page says to restart');
  assert.deepEqual(file().services.api, api);

  const rules = await call('PUT', '/v1/admin/services/api/rules', { rules: { r: [{ methods: ['GET'], pathPrefix: '/v1/' }] }, version: await v() });
  assert.equal(rules.code, 200, JSON.stringify(rules.body));
  assert.deepEqual(file().roles.r, { tools: ['read'], services: { api: [{ methods: ['GET'], pathPrefix: '/v1/' }] } }, 'the rest of the role is kept');
  const badRule = await call('PUT', '/v1/admin/services/api/rules', { rules: { r: [{ methods: ['FETCH'], pathPrefix: '/' }] }, version: await v() });
  assert.equal(badRule.code, 400);

  const used = await call('DELETE', '/v1/admin/services/api', { version: await v() });
  assert.deepEqual([used.code, used.body.error], [400, 'service api is used by role r, so remove it from them first']);
  await call('PUT', '/v1/admin/services/api/rules', { rules: {}, version: await v() });
  assert.deepEqual(file().roles.r, { tools: ['read'], services: {} });
  const gone = await call('DELETE', '/v1/admin/services/api', { version: await v() });
  assert.equal(gone.code, 200, JSON.stringify(gone.body));
  assert.equal(file().services.api, undefined);
  assert.equal((await call('DELETE', '/v1/admin/services/api', { version: await v() })).code, 404);
});

test('a secret is written next to the config and never sent back, logged or recorded', async () => {
  const { call, configFile, db } = setup({ services: { api } });
  const secrets = join(configFile, '..', 'secrets.env'), value = 'sk-very-secret-value-123';
  writeFileSync(secrets, 'OTHER=keep me\nAPI_TOKEN=old\n# a comment\n');
  const logged: string[] = [], { error, log } = console;
  console.error = console.log = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
  let restarted = 0;
  const replies: unknown[] = [];
  try {
    replies.push(await call('GET', '/v1/admin/services'));
    for (const secret of [`${value}\nEVIL=1`, ` ${value}`, '']) {
      const r = await call('PUT', '/v1/admin/services/api/secret', { secret });
      assert.equal(r.code, 400);
      replies.push(r);
    }
    replies.push(await call('PUT', '/v1/admin/services/nope/secret', { secret: value }));
    const ok = await call('PUT', '/v1/admin/services/api/secret', { secret: value }, { restartBroker: async () => { restarted++; return null; } });
    assert.deepEqual(ok, { code: 200, body: { broker: 'The broker restarted.' } });
    replies.push(ok);
    const busy = await call('PUT', '/v1/admin/services/api/secret', { secret: value }, { restartBroker: async () => '1 run is active, so restart the broker when they finish' });
    assert.match(busy.body.broker, /active/);
    const failed = await call('PUT', '/v1/admin/services/api/secret', { secret: value }, { restartBroker: async () => { throw new Error('docker said no'); } });
    assert.equal(failed.body.broker, 'The broker did not restart, so check the server log.');
    replies.push(busy, failed, await call('GET', '/v1/admin/services'), await call('GET', '/v1/admin/config'), await call('GET', '/v1/admin/changes'));
  } finally { Object.assign(console, { error, log }); }
  assert.equal(restarted, 1);

  assert.equal(readFileSync(secrets, 'utf8'), `OTHER=keep me\n# a comment\nAPI_TOKEN=${value}\n`, 'only that key is replaced');
  assert.equal(readSecrets(secrets).API_TOKEN, value);
  assert.equal(statSync(secrets).mode & 0o777, 0o600);
  const status = (await call('GET', '/v1/admin/services')).body;
  assert.deepEqual(status.secrets, { api: true });
  assert.equal(typeof status.secretsChanged, 'number');

  const audit = JSON.stringify(db.prepare('SELECT * FROM config_changes').all());
  assert.match(audit, /set the secret for api/);
  for (const [where, text] of [['a reply', JSON.stringify(replies)], ['a log line', logged.join('\n')], ['the change record', audit]])
    assert.ok(!text.includes(value), `the secret is not in ${where}`);
});

test('a service the file allows plain http can be removed on the page but not moved', async () => {
  const { call, file } = setup({ services: { lan: { description: 'L', baseUrl: 'http://192.168.1.20:9000', plainHttp: true } } });
  const v = async () => (await call('GET', '/v1/admin/config')).body.version;
  const moved = structuredClone(file());
  moved.services.lan.baseUrl = 'http://192.168.1.21:9000';
  assert.equal((await call('PUT', '/v1/admin/config', { config: moved, version: await v() })).code, 400, 'a plain http service keeps its address');
  const removed = await call('DELETE', '/v1/admin/services/lan', { version: await v() });
  assert.equal(removed.code, 200, JSON.stringify(removed.body));
  assert.deepEqual(file().services, {});
});
