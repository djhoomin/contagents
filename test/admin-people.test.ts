// The people routes are called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { authenticate, hashToken, loadConfig } from '../src/policy.ts';

test('adding a principal stores only its hash and returns the token once', async () => {
  const { call, file, configFile, db } = setup({ oidc: { kc: { issuer: 'https://id.example', clientId: 'c', roles: {} } } });
  const person = await call('POST', '/v1/admin/principals', { name: 'ann', roles: ['r'] });
  assert.equal(person.code, 201, JSON.stringify(person.body));
  assert.equal(file().principals.ann.tokenSha256, hashToken(person.body.token));
  assert.equal(person.body.mcp, undefined, 'a person gets no MCP command');
  assert.equal(authenticate(loadConfig(configFile), `${person.body.token}`), 'ann');

  const agent = await call('POST', '/v1/admin/principals', { name: 'ann-bot', roles: ['r'], owner: 'ann' });
  assert.equal(agent.code, 201, JSON.stringify(agent.body));
  assert.equal(agent.body.mcp, `claude mcp add --transport http contagents http://127.0.0.1:8790/mcp --header "Authorization: Bearer ${agent.body.token}"`);
  assert.equal((await call('POST', '/v1/admin/principals', { name: 'kc-bot', roles: ['r'], owner: 'kc:1234' })).code, 201, 'a provider user can own an agent');

  const config = JSON.stringify((await call('GET', '/v1/admin/config')).body);
  const audit = JSON.stringify(db.prepare('SELECT * FROM config_changes').all());
  for (const t of [person.body.token, agent.body.token]) {
    assert.ok(!config.includes(t) && !config.includes(hashToken(t)), 'the config route shows neither the token nor its hash');
    assert.ok(!audit.includes(t) && !audit.includes(hashToken(t)), 'the audit record shows neither the token nor its hash');
  }
  assert.match(audit, /a token/);
});

test('names, owners and roles are checked on the server', async () => {
  const { call, file } = setup({ roles: { r: { tools: ['read'] }, more: { tools: ['ls'] } } });
  for (const name of ['kc:1', '', 'a b', '-x', 'x'.repeat(65), 7]) {
    assert.equal((await call('POST', '/v1/admin/principals', { name, roles: [] })).code, 400, `name ${name} is refused`);
  }
  const cases: [object, RegExp][] = [
    [{ name: 'me', roles: [] }, /already exists/],
    [{ name: 'bot', roles: ['more'], owner: 'me' }, /role its owner me lacks/],
    [{ name: 'bot', roles: [], owner: 'nobody' }, /owner that is a person/],
    [{ name: 'bot', roles: ['nope'] }, /unknown role/],
    [{ name: 'bot', roles: 'r' }, /send/],
  ];
  for (const [body, error] of cases) {
    const r = await call('POST', '/v1/admin/principals', body);
    assert.deepEqual([r.code, error.test(r.body.error)], [400, true], `${JSON.stringify(body)} gave ${r.body.error}`);
  }
  assert.deepEqual(Object.keys(file().principals), ['boss', 'me']);
});

test('a token is replaced once and a revoked principal stops working', async () => {
  const { call, file, configFile, db } = setup();
  await call('POST', '/v1/admin/principals', { name: 'bot', roles: ['r'], owner: 'me' });
  const r = await call('POST', '/v1/admin/principals/me/token');
  assert.equal(r.code, 200);
  assert.equal(authenticate(loadConfig(configFile), 'm'), null, 'the old token stops working');
  assert.equal(authenticate(loadConfig(configFile), `${r.body.token}`), 'me');
  assert.equal((await call('POST', '/v1/admin/principals/ghost/token')).code, 400);

  assert.equal((await call('DELETE', '/v1/admin/principals/me')).code, 400, 'a person who owns an agent stays until the agent goes');
  assert.equal((await call('DELETE', '/v1/admin/principals/bot')).code, 200);
  assert.equal((await call('DELETE', '/v1/admin/principals/me')).code, 200);
  assert.equal(authenticate(loadConfig(configFile), `${r.body.token}`), null);
  assert.deepEqual(Object.keys(file().principals), ['boss']);
  const audit = JSON.stringify(db.prepare('SELECT * FROM config_changes').all());
  assert.ok(!audit.includes(r.body.token) && !audit.includes(hashToken(r.body.token)) && !audit.includes(hashToken('m')), 'replacing and revoking record no token or hash');
  assert.match((await call('DELETE', '/v1/admin/principals/boss')).body.error, /only be changed in the config file/, 'an admin is removed only in the file');
  const rekeyAdmin = await call('POST', '/v1/admin/principals/boss/token');
  assert.deepEqual([rekeyAdmin.code, /only be changed in the config file/.test(rekeyAdmin.body.error)], [400, true], 'an admin token is replaced only in the file');
  assert.equal(file().principals.boss.tokenSha256, hashToken('b'));
});
