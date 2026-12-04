// The folders and roles routes, called directly with a temporary config.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';

const outside = () => realpathSync(mkdtempSync(join(tmpdir(), 'cta-folder-')));
const version = async (call: ReturnType<typeof setup>['call']) => (await call('GET', '/v1/admin/config')).body.version;

test('folders are added, described and removed, and bad paths are refused', async () => {
  const { call, file, dir } = setup();
  const data = outside();
  const put = async (path: unknown, name = 'data') => call('PUT', `/v1/admin/folders/${name}`, { version: await version(call), path, description: 'Reports' });

  assert.deepEqual((await put(data)).code, 200);
  assert.deepEqual(file().folders.data, { path: data, description: 'Reports' });
  const described = await call('PUT', '/v1/admin/folders/data', { version: await version(call), path: data, description: 'Quarterly reports' });
  assert.equal(described.code, 200);
  assert.equal(file().folders.data.description, 'Quarterly reports');

  const missing = await put(join(data, 'nope'), 'other');
  assert.deepEqual([missing.code, /nothing exists/.test(missing.body.error)], [400, true]);
  assert.match((await put('relative/path', 'other')).body.error, /absolute/);
  const mine = mkdtempSync(join(homedir(), '.cta-folder-'));
  try {
    const written = `~/${basename(mine)}`;
    assert.equal((await put(written, 'home')).code, 200, 'a path under the home folder can be written as in the file');
    assert.equal(file().folders.home.path, written);
    assert.equal((await call('DELETE', '/v1/admin/folders/home', { version: await version(call) })).code, 200);
  } finally { rmSync(mine, { recursive: true }); }
  writeFileSync(join(data, 'f.txt'), 'x');
  assert.match((await put(join(data, 'f.txt'), 'other')).body.error, /is not a folder/);
  mkdirSync(join(dir, 'state'));
  assert.match((await put(join(dir, 'state'), 'other')).body.error, /holds the config/, 'a folder inside the config folder is refused');
  assert.match((await put(dir, 'other')).body.error, /holds the config/);
  assert.equal((await put(outside(), '__proto__')).code, 400);
  assert.equal((await call('PUT', '/v1/admin/folders/x', { path: data, description: '' })).code, 400, 'a change needs a version');

  const stale = await call('PUT', '/v1/admin/folders/data', { version: 'old', path: data, description: '' });
  assert.equal(stale.code, 409);

  const role = await call('PUT', '/v1/admin/roles/r', { version: await version(call), tools: ['read'], folders: { 'data/2024': 'ro' } });
  assert.equal(role.code, 200, JSON.stringify(role.body));
  const inUse = await call('DELETE', '/v1/admin/folders/data', { version: await version(call) });
  assert.deepEqual([inUse.code, inUse.body.error], [400, 'data is still used by r']);
  assert.ok(file().folders.data);
  await call('PUT', '/v1/admin/roles/r', { version: await version(call), tools: ['read'] });
  assert.equal((await call('DELETE', '/v1/admin/folders/data', { version: await version(call) })).code, 200);
  assert.deepEqual(file().folders, {});
  assert.equal((await call('DELETE', '/v1/admin/folders/data', { version: await version(call) })).code, 400);
});

test('roles are created and edited from fields, keep their services, and are not removed while in use', async () => {
  const data = outside();
  const { call, file } = setup({
    folders: { data: { path: data, description: 'd', private: false } },
    packages: { jq: { manager: 'apt', spec: 'jq', description: 'jq' } },
    services: { gh: { description: 'GitHub', baseUrl: 'https://api.github.com' } },
    roles: { r: { tools: ['read'], services: { gh: [{ methods: ['GET'], pathPrefix: '/repos' }] } } },
    oidc: { kc: { issuer: 'https://id.example', clientId: 'c', roles: { dev: ['r'] } } },
  });
  const save = async (name: string, body: object) => call('PUT', `/v1/admin/roles/${name}`, { version: await version(call), ...body });

  assert.equal((await save('r', { tools: ['read', 'bash'], packages: ['jq'], folders: { data: 'rw', 'data/sub dir': 'ro' } })).code, 200);
  assert.deepEqual(file().roles.r, { tools: ['read', 'bash'], packages: ['jq'], folders: { data: 'rw', 'data/sub dir': 'ro' }, services: { gh: [{ methods: ['GET'], pathPrefix: '/repos' }] } });
  assert.equal((await save('fresh', { tools: ['ls'] })).code, 200);
  assert.deepEqual(file().roles.fresh, { tools: ['ls'], packages: [], folders: {} });

  assert.match((await save('bad', { tools: ['nope'] })).body.error, /unknown tool nope/);
  assert.match((await save('bad', { folders: { gone: 'ro' } })).body.error, /unknown folder gone/);
  assert.match((await save('bad', { folders: { data: 'all' } })).body.error, /malformed/);
  assert.match((await save('bad', { folders: { 'data/..': 'ro' } })).body.error, /malformed/);
  assert.match((await save('bad', { tools: 'read' })).body.error, /lists of tools/);
  assert.equal(file().roles.bad, undefined);

  const inUse = await call('DELETE', '/v1/admin/roles/r', { version: await version(call) });
  assert.deepEqual([inUse.code, inUse.body.error], [400, 'r is still used by boss, me, kc:dev']);
  assert.equal((await call('DELETE', '/v1/admin/roles/fresh', { version: await version(call) })).code, 200);
  assert.equal(file().roles.fresh, undefined);
  assert.deepEqual((await call('GET', '/v1/admin/builtin-tools')).body.tools.slice(0, 2), ['read', 'grep']);

  const log = (await call('GET', '/v1/admin/changes')).body.changes;
  assert.equal(log[0].note, 'removed role fresh');
});
