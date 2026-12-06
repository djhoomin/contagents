// The models page's routes, called directly with a temporary config, so these tests need no Docker.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { setup } from './admin-helper.ts';
import { readSecrets } from '../src/home.ts';

const openai = { api: 'openai-completions', upstream: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' };

test('a provider is checked, saved with its key, chosen for a model, and removed only when no model uses it', async () => {
  const { call, file, dir } = setup();
  const v = async () => (await call('GET', '/v1/admin/config')).body.version;
  for (const [provider, error] of [
    [{ ...openai, api: 'responses' }, /api must be/],
    [{ ...openai, upstream: 'not a url' }, /base URL/],
    [{ ...openai, extra: 1 }, /only api/],
    [{ ...openai, keyEnv: 'CTA_HMAC' }, /CTA_/],
    [{ ...openai, keyEnv: 'BAD-NAME' }, /keyEnv/],
    [{ ...openai, upstream: 'http://192.168.1.20/v1' }, /plain http/],
  ] as const) {
    const r = await call('PUT', '/v1/admin/models/providers/openai', { provider, version: await v() });
    assert.deepEqual([r.code, error.test(r.body.error)], [400, true], JSON.stringify(r.body));
  }
  const added = await call('PUT', '/v1/admin/models/providers/openai', { provider: openai, version: await v() });
  assert.equal(added.code, 200, JSON.stringify(added.body));
  assert.equal(added.body.broker, 'Restart the server to apply.');
  assert.deepEqual(file().providers.openai, openai);
  assert.deepEqual((await call('GET', '/v1/admin/models')).body.keys, { p: false, openai: false });

  assert.equal((await call('PUT', '/v1/admin/models/providers/openai/key', { key: 'has a space' })).code, 400);
  assert.equal((await call('PUT', '/v1/admin/models/providers/p/key', { key: 'k' })).code, 400, 'a provider without a key name takes no key');
  const saved = await call('PUT', '/v1/admin/models/providers/openai/key', { key: 'sk-test' });
  assert.equal(saved.code, 200, JSON.stringify(saved.body));
  assert.equal(readSecrets(join(dir, 'secrets.env')).OPENAI_API_KEY, 'sk-test');
  assert.ok(!JSON.stringify((await call('GET', '/v1/admin/models')).body).includes('sk-test'), 'the key never comes back');
  assert.equal((await call('GET', '/v1/admin/models')).body.keys.openai, true);

  const models = { planner: { provider: 'openai', model: 'small' }, agent: { provider: 'openai', model: 'large' } };
  assert.equal((await call('PUT', '/v1/admin/models', { models: { ...models, agent: { provider: 'nope', model: 'x' } }, version: await v() })).code, 400, 'a model needs a known provider');
  assert.equal((await call('PUT', '/v1/admin/models', { models: { ...models, agent: { provider: 'openai', model: ' ' } }, version: await v() })).code, 400);
  assert.equal((await call('PUT', '/v1/admin/models', { models, version: await v() })).code, 200);
  assert.deepEqual(file().models, models);

  const used = await call('DELETE', '/v1/admin/models/providers/openai', { version: await v() });
  assert.deepEqual([used.code, /planner and agent use provider openai/.test(used.body.error)], [400, true], JSON.stringify(used.body));
  assert.equal((await call('DELETE', '/v1/admin/models/providers/p', { version: await v() })).code, 200);
  assert.deepEqual(Object.keys(file().providers), ['openai']);
});

