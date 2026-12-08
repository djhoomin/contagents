// The packages page's routes, called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';

const sqlite = { manager: 'apt', spec: 'sqlite3', description: 'Reads SQLite databases', reads: ['db'] };

test('a package is checked, saved, and removed only when no role or tool uses it', async () => {
  const { call, file } = setup({ roles: { r: { tools: ['read'] } }, tools: {} });
  const v = async () => (await call('GET', '/v1/admin/config')).body.version;
  for (const [name, pkg, error] of [
    ['Bad Name', sqlite, /lowercase/],
    ['sqlite', { ...sqlite, extra: 1 }, /only manager/],
    ['sqlite', { ...sqlite, description: ' ' }, /description/],
    ['sqlite', { ...sqlite, manager: 'brew' }, /unknown manager/],
    ['sqlite', { ...sqlite, spec: 'sqlite3; rm -rf /' }, /invalid spec/],
    ['sqlite', { ...sqlite, reads: ['.DB'] }, /reads/],
  ] as const) {
    const r = await call('PUT', `/v1/admin/packages/${encodeURIComponent(name)}`, { package: pkg, version: await v() });
    assert.deepEqual([r.code, error.test(r.body.error)], [400, true], JSON.stringify(r.body));
  }
  const saved = await call('PUT', '/v1/admin/packages/sqlite', { package: sqlite, version: await v() });
  assert.equal(saved.code, 200, JSON.stringify(saved.body));
  assert.deepEqual(file().packages.sqlite, sqlite);
  assert.equal((await call('PUT', '/v1/admin/packages/sqlite', { package: sqlite, version: 'stale' })).code, 409);

  assert.equal((await call('PUT', '/v1/admin/roles/r', { tools: ['read'], packages: ['sqlite'], version: await v() })).code, 200);
  const used = await call('DELETE', '/v1/admin/packages/sqlite', { version: await v() });
  assert.deepEqual([used.code, /role r uses package sqlite/.test(used.body.error)], [400, true], JSON.stringify(used.body));
  assert.equal((await call('PUT', '/v1/admin/roles/r', { tools: ['read'], version: await v() })).code, 200);
  assert.equal((await call('DELETE', '/v1/admin/packages/sqlite', { version: await v() })).code, 200);
  assert.deepEqual(file().packages, {});
  assert.equal((await call('DELETE', '/v1/admin/packages/sqlite', { version: await v() })).code, 400);
});
