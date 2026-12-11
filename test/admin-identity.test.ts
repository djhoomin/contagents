// The identity page's routes, against a fake provider on a loopback port, so these tests need no Docker.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { loadConfig, rolesOf } from '../src/policy.ts';

test('providers are checked before they are saved, and mappings change the next request', async () => {
  let claimed = '', device = true, up = true;
  const idp = createServer((req, res) => {
    if (!up) { res.writeHead(500); return res.end('{}'); }
    if (req.url === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer: claimed || iss, jwks_uri: `${iss}/jwks`, authorization_endpoint: `${iss}/a`,
      token_endpoint: `${iss}/t`, ...(device && { device_authorization_endpoint: `${iss}/d` }) }));
    res.end(JSON.stringify({ keys: [{ kty: 'EC', kid: 'k' }] }));
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
  const iss = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  try {
    const { call, file, configFile } = setup({ oidc: { ops: { issuer: iss, clientId: 'c', roles: {}, admin: 'admins', scopes: ['openid'] } } });
    const version = async () => (await call('GET', '/v1/admin/config')).body.version as string;
    const put = async (name: string, body: object) => call('PUT', `/v1/admin/identity/${name}`, { version: await version(), ...body });

    for (const name of ['Kc', 'callback', '-x', 'a'.repeat(42)])
      assert.equal((await put(name, { issuer: iss, clientId: 'c', roles: {} })).code, 400, name);

    claimed = 'https://elsewhere.example';
    const wrong = await put('kc', { issuer: iss, clientId: 'c', roles: {} });
    assert.deepEqual([wrong.code, /nothing was saved .*elsewhere/.test(wrong.body.error)], [400, true], wrong.body.error);
    assert.equal(file().oidc.kc, undefined, 'a wrong issuer is not saved');
    const closed = await put('kc', { issuer: 'http://127.0.0.1:1', clientId: 'c', roles: {} });
    assert.equal(closed.code, 400, 'an unreachable issuer is not saved');
    assert.equal((await put('kc', { issuer: 'http://id.example', clientId: 'c', roles: {} })).code, 400, 'plain http is refused');
    claimed = '';

    const added = await put('kc', { issuer: iss, clientId: 'c', roles: { dev: ['r'], ops: ['r'] } });
    assert.equal(added.code, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.check, { ok: true, keys: 1, device: true });
    assert.deepEqual(file().oidc.kc, { issuer: iss, clientId: 'c', roles: { dev: ['r'], ops: ['r'] } });
    const who = { name: 'kc:alice', oidc: { issuer: 'kc', values: ['dev'] } };
    assert.deepEqual(rolesOf(loadConfig(configFile), who), ['r']);

    // A mapping can be removed while the provider is down, because only a new issuer is checked.
    up = false;
    assert.equal((await put('kc', { issuer: iss, clientId: 'c', roles: { ops: ['r'] } })).code, 200);
    assert.deepEqual(rolesOf(loadConfig(configFile), who), [], 'the removed mapping grants nothing on the next request');
    assert.equal((await put('kc', { issuer: iss, clientId: 'c', roles: { ops: ['nope'] } })).code, 400, 'an unknown role is refused');
    up = true;

    device = false;
    assert.deepEqual((await call('POST', '/v1/admin/identity/check', { issuer: iss })).body, { ok: true, keys: 1, device: false });

    // The page cannot touch an admin provider's trust settings or admin group, while role mappings stay editable.
    assert.equal((await put('ops', { issuer: iss, clientId: 'c', roles: { x: ['r'] } })).code, 200);
    assert.deepEqual(file().oidc.ops, { issuer: iss, clientId: 'c', roles: { x: ['r'] }, admin: 'admins', scopes: ['openid'] });
    const hijackClient = await put('ops', { issuer: iss, clientId: 'c2', roles: { x: ['r'] } });
    assert.deepEqual([hijackClient.code, /config file/.test(hijackClient.body.error)], [400, true], 'an admin provider clientId is changed only in the file');
    const hijackClaim = structuredClone(file());
    hijackClaim.oidc.ops.claim = 'sub';
    const claimRes = await call('PUT', '/v1/admin/config', { config: hijackClaim, version: await version() });
    assert.deepEqual([claimRes.code, /config file/.test(claimRes.body.error)], [400, true], 'an admin provider claim is changed only in the file');
    const drop = await call('DELETE', '/v1/admin/identity/ops', { version: await version() });
    assert.deepEqual([drop.code, /config file/.test(drop.body.error)], [400, true], 'a provider with an admin group is removed only in the file');

    const stale = await call('GET', '/v1/admin/config');
    assert.equal((await call('DELETE', '/v1/admin/identity/kc', { version: stale.body.version })).code, 200);
    assert.equal(file().oidc.kc, undefined);
    assert.equal((await call('DELETE', '/v1/admin/identity/ops', { version: stale.body.version })).code, 409, 'a stale page cannot change the file');

    const log = (await call('GET', '/v1/admin/changes')).body.changes;
    assert.deepEqual(log.map((c: any) => c.note), ['removed provider kc', 'changed provider ops', 'changed provider kc', 'added provider kc']);
  } finally { idp.close(); }
});
