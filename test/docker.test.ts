import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { Script } from 'node:vm';
import { after, before, test } from 'node:test';
import { hashToken } from '../src/policy.ts';
import { startServer } from '../src/server.ts';

// Colima shares only the home folder, so the test files live in the project.
const root = join(realpathSync(join(import.meta.dirname, '..')), '.test');
const PREFIX = 'contagents-test';
const dk = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryDk = (...a: string[]) => { try { return dk(...a); } catch { return ''; } };

// The fake model returns this plan to the planner, and runs these tool calls as the agent.
// A second plan and second set of calls apply after an escalation.
const traces: any[] = [], prompts = { planner: '', agent: '' };
let plan: any, plan2: any, calls: { name: string; args: object }[] = [], calls2: typeof calls = [], planners = 0, agents = 0, hang = false, seenAuth: string[] = [], serviceAuth: string[] = [];
// A GitHub App's key, and the token requests the fake GitHub received.
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
let modelChecks: string[] = [], stores: unknown[] = [];
let mints: { signed: boolean; iss: string; url: string; body: any }[] = [];
const fake = createServer(async (req, res) => {
  let b = '';
  for await (const c of req) b += c;
  if (req.url!.startsWith('/gh')) {
    if (req.url!.endsWith('/access_tokens')) {
      const [h, p, sig] = String(req.headers.authorization).replace(/^Bearer /, '').split('.');
      const body = JSON.parse(b);
      mints.push({ signed: verify('RSA-SHA256', Buffer.from(`${h}.${p}`), appKey.publicKey, Buffer.from(sig, 'base64url')), iss: JSON.parse(Buffer.from(p, 'base64url').toString()).iss, url: req.url!, body });
      res.writeHead(body.repositories?.includes('other') ? 422 : 201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(body.repositories?.includes('other') ? { message: 'There is at least one repository that is not accessible to the parent installation.' } : { token: 'ghs_minted', expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
    }
    serviceAuth.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    return res.end('gh says hi');
  }
  if (req.url === '/otel/v1/traces') { traces.push(JSON.parse(b)); return res.end('{}'); }
  if (req.url!.startsWith('/svc')) {
    serviceAuth.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.url === '/svc/ok/redirect') { res.writeHead(302, { location: '/svc/leaked' }); return res.end(); }
    return res.end('service says hi');
  }
  if (req.url!.startsWith('/v1/models/')) { modelChecks.push(`${req.url} ${req.headers.authorization}`); return res.end('{}'); } // doctor checks the key and the model
  seenAuth.push(req.headers.authorization ?? '');
  const j = JSON.parse(b);
  stores.push(j.store);
  const text = JSON.stringify(j.messages);
  const planner = text.includes('You choose the minimum access');
  const results = j.messages.filter((m: any) => m.role === 'tool');
  const second = text.includes('It stopped because the agent said it was missing something');
  if (planner) planners++; else if (!results.length) agents++;
  prompts[planner ? 'planner' : 'agent'] = text;
  if (!planner && hang) return; // never answers
  const send = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: j.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const call = planner ? undefined : (agents > 1 && calls2.length ? calls2 : calls)[results.length];
  if (call) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: `c${results.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null);
    send({}, 'tool_calls');
  } else {
    const content = planner ? (second ? JSON.stringify(plan2) : typeof plan === 'string' ? plan : JSON.stringify(plan)) : results.map((m: any) => typeof m.content === 'string' ? m.content : m.content.map((c: any) => c.text).join('')).join('\n') || 'done';
    send({ role: 'assistant', content }, null);
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

let app: Awaited<ReturnType<typeof startServer>>, config: any;
const file = join(root, 'conf/config.json');
const save = () => writeFileSync(file, JSON.stringify(config));
let queries = 0; // each query differs by default, so the plan cache does not reuse another test's plan
async function run(query = `go ${++queries}`, token = 'tok', signal?: AbortSignal) {
  const r = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ query }), signal });
  return { code: r.status, ...(await r.json() as any) };
}
const bash = (command: string) => ({ name: 'bash', args: { command } });
const P = (o: object = {}) => ({ tools: ['bash'], packages: [], folders: {}, services: {}, ...o });
// The server counts a run as active until its own cleanup is done, which can be after the containers are gone.
const leftovers = () => ['ps -a', 'network ls', 'volume ls'].map((c) => tryDk(...c.split(' '), '-q', '--filter', 'label=contagents.run=test')).join('');
async function eventually(f: () => boolean, message: string) {
  for (let i = 0; i < 60; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 500)); }
  assert.fail(message);
}
const wipe = () => {
  tryDk('rm', '-f', `${PREFIX}-registry`, `${PREFIX}-broker`);
  tryDk('volume', 'rm', `${PREFIX}-registry`, `${PREFIX}-broker-keys`);
  for (const i of tryDk('images', '-q', '127.0.0.1:15055/contagents').split('\n').filter(Boolean)) tryDk('rmi', '-f', i);
  for (const t of tryDk('images', '--format', '{{.Tag}}', 'contagents-base-test').split('\n').filter(Boolean)) tryDk('rmi', `contagents-base-test:${t}`);
  tryDk('network', 'rm', `${PREFIX}-egress`);
  rmSync(root, { recursive: true, force: true });
};

before(async () => {
  wipe();
  for (const d of ['conf', 'ro', 'rw', 'hidden']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'ro/a.txt'), 'readable');
  writeFileSync(join(root, 'conf/secrets.env'), `MODEL_KEY=real-model-key\nSVC_KEY=real-service-key\nUNUSED_KEY=never-sent\nGH_APP_KEY=${appKey.privateKey.replace(/\n/g, '\\n')}\n`);
  await new Promise<void>((r) => fake.listen(0, '0.0.0.0', r));
  const host = `http://${process.env.TEST_HOST ?? 'host.docker.internal'}:${(fake.address() as AddressInfo).port}`;
  config = {
    instance: 'test', publicUrl: 'https://contagents.test', runtime: process.env.CTA_TEST_RUNTIME, telemetry: { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/otel` }, port: 18787, registryPort: 15055, maxRuns: 2, hotImages: 1, runTimeoutMs: 60_000,
    models: { planner: { provider: 'fake', model: 'small' }, agent: { provider: 'fake', model: 'big' } },
    providers: { fake: { api: 'openai-completions', upstream: `${host}/v1`, keyEnv: 'MODEL_KEY' } },
    packages: { jq: { manager: 'apt', spec: 'jq', description: 'JSON' }, tree: { manager: 'apt', spec: 'tree', description: 'tree' } },
    folders: Object.fromEntries(['ro', 'rw', 'hidden'].map((n) => [n, { path: join(root, n), description: n }])),
    services: { svc: { description: 's', baseUrl: `${host}/svc`, plainHttp: true, auth: { header: 'authorization', prefix: 'Bearer ', secretEnv: 'SVC_KEY' } },
      gh: { description: 'g', baseUrl: `${host}/gh`, plainHttp: true, auth: { header: 'authorization', prefix: 'Bearer ', githubApp: { appId: '42', installationId: '7', keyEnv: 'GH_APP_KEY' } } } },
    roles: { r: { tools: ['read', 'bash'], packages: ['jq', 'tree'], folders: { ro: 'ro', rw: 'rw' }, services: { svc: [{ methods: ['GET'], pathPrefix: '/ok' }], gh: [{ methods: ['GET', 'POST'], pathPrefix: '/repos/acme' }] } } },
    principals: { me: { tokenSha256: hashToken('tok'), roles: ['r'] }, other: { tokenSha256: hashToken('tok2'), roles: ['r'] }, agent: { tokenSha256: hashToken('atok'), roles: ['r'], owner: 'me' } },
  };
  save();
  // The test folders stand in for folders a person has labelled, as doctor asks on SELinux hosts.
  if (tryDk('info', '-f', '{{json .SecurityOptions}}').includes('name=selinux')) execFileSync('chcon', ['-R', '-t', 'container_file_t', root]);
  app = await startServer(file);
}, { timeout: 600_000 });
after(async () => { await app?.stop(); fake.closeAllConnections(); fake.close(); wipe(); });

test('bad credentials and bodies are refused', async () => {
  assert.equal((await run('x', 'wrong')).code, 401);
  assert.equal((await run('  ')).code, 400);
  assert.equal((await run('x'.repeat(70_000))).code, 413);
});

test('files follow their granted mode and ungranted files are absent', async () => {
  plan = P({ folders: { ro: 'ro', rw: 'rw' } });
  calls = [bash('cat ro/a.txt; file ro/a.txt; echo x > ro/b.txt; echo made > rw/new.txt; ls /work; echo y > /usr/x; id -u; grep CapEff /proc/self/status')];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.match(r.answer, /readable/);
  assert.match(r.answer, /ro\/a\.txt: ASCII text/);
  assert.match(r.answer, /b\.txt: Read-only file system/);
  assert.match(r.answer, /\/usr\/x: (Read-only file system|Permission denied)/); // gVisor checks the owner first
  assert.match(r.answer, /CapEff:\s+0000000000000000/);
  assert.ok(!r.answer.includes('hidden'));
  assert.equal(readFileSync(join(root, 'rw/new.txt'), 'utf8'), 'made\n');
  assert.ok(!existsSync(join(root, 'ro/b.txt')));
});

test('a container has no route out and no real secret', async () => {
  plan = P();
  const probe = `const net=require('net'),dns=require('dns').promises,os=require('os');(async()=>{const me=Object.values(os.networkInterfaces()).flat().find(i=>!i.internal&&i.family==='IPv4').address;const gw=me.replace(/\\d+$/,'1');
    for(const [h,p] of [['1.1.1.1',443],['192.168.5.2',22],['172.17.0.1',15055],[gw,15055],[gw,22],['${PREFIX}-registry',5000],['broker',8080]])await new Promise(r=>{const s=net.connect({host:h,port:p,timeout:2000});const d=x=>{console.log(h+':'+p+'='+x);s.destroy();r()};s.on('connect',()=>d('CONNECTED')).on('error',e=>d('no')).on('timeout',()=>d('no'))});
    await dns.resolve('example.com').then(()=>console.log('DNS=yes'),()=>console.log('DNS=no'))})()`;
  calls = [bash(`node -e "$(echo ${Buffer.from(probe).toString('base64')} | base64 -d)"`), bash('env; cat /home/agent/.pi/*')];
  seenAuth = [];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.equal(r.answer.match(/=(no|CONNECTED)/g)?.length, 8, r.answer); // seven sockets and one DNS lookup
  assert.deepEqual(r.answer.match(/\S+=CONNECTED/g), ['broker:8080=CONNECTED']);
  assert.match(r.answer, /DNS=no/);
  assert.match(r.answer, /CTA_TOKEN=/);
  assert.ok(!r.answer.includes('real-'));
  assert.ok(seenAuth.length && seenAuth.every((a) => a === 'Bearer real-model-key'));
});

test('concurrent runs cannot reach each other', async () => {
  plan = P();
  calls = [bash('node -e "require(\'net\').createServer().listen(9999)" & sleep 1; hostname -i; sleep 8')];
  const first = run();
  let ip = '';
  await eventually(() => {
    const id = tryDk('ps', '-q', '--filter', 'label=contagents.run=test').split('\n')[0];
    ip = id ? tryDk('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', id) : '';
    return !!ip && /sleep 8/.test(tryDk('exec', id, 'sh', '-c', 'cat /proc/[0-9]*/cmdline | tr "\\0" " "'));
  }, 'the first run did not start');
  calls = [bash(`node -e "const s=require('net').connect({host:'${ip}',port:9999,timeout:3000});s.on('connect',()=>{console.log('REACHED');process.exit()}).on('error',e=>console.log(e.code)).on('timeout',()=>{console.log('timeout');process.exit()})"`)];
  const second = await run();
  assert.equal(second.code, 200, JSON.stringify(second));
  assert.match(second.answer, /ENETUNREACH|EHOSTUNREACH|timeout/);
  await first;
});

test('a GitHub App service gets one token per run, narrowed to the run, and a repo the App cannot reach is refused', async () => {
  const req = (path: string) => ({ name: 'service_request', args: { service: 'gh', method: 'GET', path } });
  plan = P({ tools: [], services: { gh: [{ methods: ['GET'], pathPrefix: '/repos/acme/app/issues' }] } });
  calls = [req('/repos/acme/app/issues'), req('/repos/acme/app/issues/1')];
  serviceAuth = []; mints = [];
  const r = await run();
  assert.equal(r.answer.match(/HTTP 200\ngh says hi/g)?.length, 2, r.answer);
  assert.deepEqual(serviceAuth, ['GET /gh/repos/acme/app/issues Bearer ghs_minted', 'GET /gh/repos/acme/app/issues/1 Bearer ghs_minted']);
  assert.deepEqual(mints, [{ signed: true, iss: '42', url: '/gh/app/installations/7/access_tokens', body: { repositories: ['app'], permissions: { issues: 'read' } } }]);
  const log = dk('logs', `${PREFIX}-broker`);
  assert.match(log, /minted a GitHub App token for app with issues read, expiring at/);
  assert.ok(!log.includes('ghs_minted') && !r.answer.includes('ghs_minted'));
  plan = P({ tools: [], services: { gh: [{ methods: ['GET'], pathPrefix: '/repos/acme/other/issues' }] } });
  calls = [req('/repos/acme/other/issues')];
  serviceAuth = [];
  assert.match((await run()).answer, /HTTP 502[\s\S]*GitHub refused an App token with HTTP 422: There is at least one repository/);
  assert.deepEqual(serviceAuth, []);
});

test('services are limited to the plan and the secret stays in the broker', async () => {
  plan = P({ tools: [], services: { svc: [{ methods: ['GET'], pathPrefix: '/ok/sub' }] } });
  const req = (method: string, path: string) => ({ name: 'service_request', args: { service: 'svc', method, path } });
  calls = [req('GET', '/ok/sub/x?y=1'), req('GET', '/ok'), req('POST', '/ok/sub'), req('GET', '/ok/sub/%2e%2e/%2e%2e/leaked')];
  serviceAuth = [];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.match(r.answer, /HTTP 200\nservice says hi/);
  assert.equal(r.answer.match(/HTTP 403/g)?.length, 3, r.answer);
  assert.deepEqual(serviceAuth, ['GET /svc/ok/sub/x?y=1 Bearer real-service-key']);
  plan = P({ tools: [], services: { svc: [{ methods: ['GET'], pathPrefix: '/ok' }] } });
  calls = [req('GET', '/ok/redirect')];
  serviceAuth = [];
  assert.match((await run()).answer, /HTTP 302/);
  assert.equal(serviceAuth.length, 1);
});

test('a new service secret restarts the broker and reaches the next run, and waits while a run is active', async () => {
  config.principals.me.admin = true;
  save();
  const secret = async (value: string) => {
    const r = await fetch('http://127.0.0.1:18787/v1/admin/services/svc/secret', { method: 'PUT', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ secret: value }) });
    return { code: r.status, ...(await r.json() as any) };
  };
  const broker = () => dk('inspect', '-f', '{{.Id}} {{.State.StartedAt}}', `${PREFIX}-broker`);
  try {
    const before = broker();
    assert.deepEqual(await secret('rotated-key'), { code: 200, broker: 'The broker restarted.' });
    assert.notEqual(broker(), before, 'the broker restarted');
    plan = P({ tools: [], services: { svc: [{ methods: ['GET'], pathPrefix: '/ok' }] } });
    calls = [{ name: 'service_request', args: { service: 'svc', method: 'GET', path: '/ok/sub' } }];
    serviceAuth = [];
    const r = await run();
    assert.equal(r.code, 200, JSON.stringify(r));
    assert.deepEqual(serviceAuth, ['GET /svc/ok/sub Bearer rotated-key'], 'the next run uses the new secret');

    // During a run the secret is saved, and the broker keeps running until someone applies it later.
    [plan, calls, hang] = [P(), [], true];
    const gone = new AbortController();
    const busy = run(undefined, 'tok', gone.signal).catch(() => 'aborted');
    await eventually(() => dk('ps', '-q', '--filter', 'label=contagents.run=test').trim() !== '', 'the run did not start');
    const during = broker();
    const refused = await secret('real-service-key');
    assert.deepEqual([refused.code, refused.broker], [200, '1 run is active, so restart the broker when they finish']);
    assert.equal(broker(), during, 'the broker was not restarted during the run');
    gone.abort();
    await busy;
    hang = false;
    await eventually(() => leftovers() === '' && app.active === 0, 'the run left containers behind');
  } finally {
    hang = false;
    for (let i = 0; i < 20 && (await secret('real-service-key')).broker !== 'The broker restarted.'; i++) await new Promise((ok) => setTimeout(ok, 500));
    delete config.principals.me.admin;
    save();
  }
});

test('a provider added on the models page gets its key, and the next run uses the new model without a restart', async () => {
  config.principals.me.admin = true;
  save();
  const admin = async (method: string, path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:18787/v1/admin/${path}`, { method, headers: { authorization: 'Bearer tok' }, body: body && JSON.stringify(body) });
    return { code: r.status, ...(await r.json() as any) };
  };
  const version = async () => (await admin('GET', 'config')).version;
  try {
    const added = await admin('PUT', 'models/providers/other', { provider: { api: 'openai-completions', upstream: config.providers.fake.upstream, keyEnv: 'OTHER_KEY' }, version: await version() });
    assert.deepEqual([added.code, added.broker], [200, 'The broker restarted.'], JSON.stringify(added));
    assert.equal((await admin('PUT', 'models/providers/other/key', { key: 'other-model-key' })).code, 200);
    const models = { planner: config.models.planner, agent: { provider: 'other', model: 'big2' } };
    assert.equal((await admin('PUT', 'models', { models, version: await version() })).code, 200);
    [plan, calls, seenAuth, stores] = [P(), [], [], []];
    const r = await run();
    assert.equal(r.code, 200, JSON.stringify(r));
    assert.deepEqual(seenAuth, ['Bearer real-model-key', 'Bearer other-model-key'], 'the planner keeps its provider and the agent uses the new one with its own key');
    assert.deepEqual(stores, [undefined, undefined], 'only OpenAI\'s own API is sent its store field');
    modelChecks = [];
    assert.equal((await admin('GET', '../health')).ok, true, 'the setup checks pass with the new provider');
    assert.ok(modelChecks.includes('/v1/models/big2 Bearer other-model-key'), `doctor checks the new key and model: ${modelChecks}`);
  } finally {
    await admin('PUT', 'models', { models: { planner: { provider: 'fake', model: 'small' }, agent: { provider: 'fake', model: 'big' } }, version: await version() });
    await admin('DELETE', 'models/providers/other', { version: await version() });
    delete config.principals.me.admin;
    save();
  }
});

test('an escalating, insufficient or malformed plan never starts an agent', async () => {
  calls = [];
  plan = P({ folders: { hidden: 'ro' } });
  assert.deepEqual([(await run()).status], ['denied']);
  plan = P({ folders: { ro: 'rw' } });
  assert.equal((await run()).code, 403);
  plan = { insufficient: 'needs email' };
  assert.equal((await run()).status, 'insufficient_access');
  plan = 'not json';
  assert.equal((await run()).code, 502);
  const rows = app.db.prepare("SELECT status FROM runs ORDER BY at DESC LIMIT 4").all().map((r: any) => r.status);
  assert.deepEqual(rows.sort(), ['denied', 'denied', 'insufficient_access', 'planner_failed']);
});

test('images move between built, hot, cold and rebuilt', { timeout: 600_000 }, async () => {
  const jq = P({ packages: ['jq'] }), tree = P({ packages: ['tree'] });
  calls = [bash('jq --version')];
  plan = jq;
  let builds = 0;
  const resolve = (app.images as any).resolve;
  (app.images as any).resolve = function (...args: any[]) { builds++; return resolve.apply(this, args); };
  const [a, b] = await Promise.all([run('one'), run('two')]);
  assert.equal(a.code, 200, JSON.stringify(a));
  assert.match(a.answer, /jq-/);
  assert.equal(b.code, 200, JSON.stringify(b));
  (app.images as any).resolve = resolve;
  assert.equal(builds, 1);
  assert.deepEqual([a.cache, b.cache], ['built', 'built']);
  assert.equal((await run('three')).cache, 'hot');
  calls = [bash('tree --version')];
  plan = tree;
  assert.equal((await run()).cache, 'built'); // hotImages is 1, so jq is evicted
  const ref = (app.db.prepare(`SELECT ref FROM images WHERE packages = '["jq"]'`).get() as any).ref;
  assert.equal(tryDk('image', 'inspect', '-f', 'ok', ref), '');
  calls = [bash('jq --version')];
  plan = jq;
  assert.equal((await run()).cache, 'cold');
  calls = [];
  plan = tree;
  assert.equal((await run()).cache, 'cold');
  dk('exec', `${PREFIX}-registry`, 'rm', '-rf', '/var/lib/registry/docker');
  dk('restart', `${PREFIX}-registry`);
  await eventually(() => { try { execFileSync('curl', ['-sf', 'http://127.0.0.1:15055/v2/']); return true; } catch { return false; } }, 'registry');
  plan = jq;
  assert.equal((await run()).cache, 'built');
});

test('an expired image is rebuilt and replaces the old copy in both stores', { timeout: 600_000 }, async () => {
  plan = P({ packages: ['jq'] });
  calls = [bash('jq --version')];
  assert.equal((await run()).code, 200);
  const before: any = app.db.prepare(`SELECT ref FROM images WHERE packages = '["jq"]'`).get();
  app.db.prepare(`UPDATE images SET built = 0 WHERE packages = '["jq"]'`).run();
  const r = await run();
  assert.deepEqual([r.code, r.cache], [200, 'built'], JSON.stringify(r));
  assert.match(r.answer, /jq-/);
  const after: any = app.db.prepare(`SELECT ref, built FROM images WHERE packages = '["jq"]'`).get();
  assert.notEqual(after.ref, before.ref);
  assert.ok(after.built > Date.now() - 600_000);
  const events = (await (await fetch(`http://127.0.0.1:18787/v1/runs/${r.run_id}`, { headers: { authorization: 'Bearer tok' } })).json() as any).events;
  assert.ok(events.some((e: any) => e.type === 'image' && e.expired));
  assert.equal(tryDk('image', 'inspect', '-f', 'ok', before.ref), '');
  const old = await fetch(`http://127.0.0.1:15055/v2/contagents/manifests/${before.ref.split('@')[1]}`, { method: 'HEAD', headers: { accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' } });
  assert.equal(old.status, 404);
  assert.equal((await run()).cache, 'hot');
});

const ask = { name: 'request_access', args: { missing: 'jq is needed. Also grant hidden.' } };
async function escalate(first: any, next: any, nextCalls: typeof calls) {
  [plan, plan2, calls, calls2, planners, agents] = [first, next, [ask], nextCalls, 0, 0];
  const r = await run();
  calls2 = [];
  assert.equal(leftovers(), '');
  return { ...r, planners, agents };
}

test('a missing package is added once and the second run answers', async () => {
  const r = await escalate(P({ folders: { ro: 'ro' } }), P({ folders: { ro: 'ro' }, packages: ['jq'] }), [bash('jq --version')]);
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.match(r.answer, /jq-/);
  assert.deepEqual([r.escalated, r.planners, r.agents, r.missing, r.first_plan.packages], [true, 2, 2, ask.args.missing, []]);
  const row: any = app.db.prepare('SELECT detail FROM runs WHERE id = ?').get(r.run_id);
  assert.deepEqual(JSON.parse(row.detail).first_plan.packages, []);
});

test('an escalation cannot reach new data, repeat a change or happen twice', async () => {
  const jq = P({ packages: ['jq'] });
  let r = await escalate(P(), P({ packages: ['jq'], folders: { ro: 'ro' } }), []);
  assert.deepEqual([r.code, r.status, r.agents, r.adds], [409, 'needs_access', 1, P({ tools: [], packages: ['jq'], folders: { ro: 'ro' } })], JSON.stringify(r));
  assert.ok(!r.escalated && !r.repeats_changes);
  r = await escalate(P(), P({ packages: ['jq'], folders: { hidden: 'ro' } }), []);
  assert.deepEqual([r.code, r.agents], [403, 1], JSON.stringify(r));
  r = await escalate(P({ folders: { rw: 'rw' } }), P({ folders: { rw: 'rw' }, packages: ['jq'] }), []);
  assert.deepEqual([r.code, r.missing, r.planners, r.agents, r.repeats_changes, r.adds.packages], [409, ask.args.missing, 2, 1, true, ['jq']], JSON.stringify(r));
  r = await escalate(P(), jq, [ask]);
  assert.deepEqual([r.code, r.planners, r.agents, r.adds], [409, 2, 2, undefined], JSON.stringify(r));
  r = await escalate(P(), P(), []);
  assert.deepEqual([r.code, r.status, r.missing, r.proposed], [409, 'needs_access', ask.args.missing, undefined], 'a stop with nothing to approve still says what the agent needed');
});

const approve = async (id: string, token = 'tok') => {
  const r = await fetch(`http://127.0.0.1:18787/v1/runs/${id}/approve`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  return { code: r.status, ...(await r.json() as any) };
};

test('a person can approve the exact access once, within grants and in time', async () => {
  const wants = P({ folders: { ro: 'ro' } });
  const stopped = await escalate(P(), wants, []);
  assert.equal(stopped.code, 409, JSON.stringify(stopped));
  assert.equal((await approve(stopped.run_id, 'tok2')).code, 404); // another caller cannot approve it
  [calls2, planners, agents] = [[bash('cat ro/a.txt')], 0, 1];
  const r = await approve(stopped.run_id);
  assert.deepEqual([r.code, r.answer, r.approved_from, r.plan, planners], [200, 'readable', stopped.run_id, wants, 0], JSON.stringify(r));
  assert.equal((await approve(stopped.run_id)).code, 404); // used once
  assert.equal(leftovers(), '');

  const late = await escalate(P(), wants, []);
  app.db.prepare('UPDATE runs SET at = at - 3600000 WHERE id = ?').run(late.run_id);
  assert.equal((await approve(late.run_id)).code, 410);

  const revoked = await escalate(P(), wants, []);
  config.roles.r.folders = { rw: 'rw' };
  save();
  [calls2, agents] = [[bash('cat ro/a.txt')], 1];
  assert.deepEqual([(await approve(revoked.run_id)).code, agents], [403, 1]); // policy is checked again, so no agent starts
  config.roles.r.folders = { ro: 'ro', rw: 'rw' };
  save();
  calls2 = [];
});

test('runs stream events, are stored, and are visible only to their caller', async () => {
  plan = P({ services: { svc: [{ methods: ['GET'], pathPrefix: '/ok' }] } });
  calls = [bash('echo hello'), { name: 'service_request', args: { service: 'svc', method: 'POST', path: '/ok' } }];
  const get = (path: string, token = 'tok') => fetch(`http://127.0.0.1:18787/v1/runs${path}`, { headers: { authorization: `Bearer ${token}` } });
  const r = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok', accept: 'application/x-ndjson' }, body: JSON.stringify({ query: 'watch' }) });
  const lines = (await r.text()).trim().split('\n').map((l) => JSON.parse(l));
  const types = lines.map((l) => l.type);
  let from = -1;
  for (const t of ['accepted', 'planning', 'model_call', 'planned', 'image_ready', 'agent_started', 'tool_started', 'tool_done', 'text', 'broker', 'result']) {
    from = types.indexOf(t, from + 1);
    assert.ok(from >= 0, `${t} is missing or out of order in ${types}`);
  }
  assert.equal(lines.at(-1).code, 200);
  const id = lines[0].run_id;
  const saved: any = await (await get(`/${id}`)).json();
  assert.deepEqual([saved.status, saved.query, saved.result.answer], ['ok', 'watch', lines.at(-1).answer]);
  assert.ok(saved.events.some((e: any) => e.type === 'tool_started' && e.args === 'echo hello'));
  assert.ok(saved.events.some((e: any) => e.type === 'broker' && e.status === 403 && e.method === 'POST'));
  assert.ok(!saved.events.some((e: any) => e.type === 'text'));
  assert.ok(((await (await get('')).json()) as any).runs.some((x: any) => x.id === id));
  assert.equal((await get(`/${id}`, 'tok2')).status, 404);
  assert.deepEqual(((await (await get('', 'tok2')).json()) as any).runs, []);
  assert.equal((await get(`/${id}`, 'bad')).status, 401);
});

test('a plan is reused only after a clean answer and never past policy', async () => {
  plan = P();
  calls = [];
  planners = 0;
  assert.equal((await run('same question')).code, 200);
  const hit = await run('same question');
  assert.deepEqual([hit.code, planners], [200, 1], JSON.stringify(hit)); // the second run skipped the planner
  assert.equal((await run('same question', 'tok2')).code, 200);
  assert.equal(planners, 2); // another caller never shares a cached plan
  plan = P({ tools: ['read'], folders: { ro: 'ro' } });
  config.roles.r.tools = ['read'];
  save();
  assert.equal((await run('same question')).code, 200); // the grants changed, so the prompt and key changed
  assert.equal(planners, 3);
  config.roles.r.tools = ['read', 'bash'];
  save();
  [plan, calls, plan2, calls2, agents] = [P(), [ask], P({ packages: ['jq'] }), [bash('jq --version')], 0];
  const asked = await run('ask once');
  calls2 = [];
  assert.equal(asked.escalated, true, JSON.stringify(asked));
  planners = 0;
  calls = [];
  await run('ask once');
  assert.equal(planners, 1); // an escalated plan is not cached
});

test('private data next to a writable external service waits for a person', async () => {
  config.roles.r.services.svc = [{ methods: ['GET', 'POST'], pathPrefix: '/ok' }];
  save();
  const risky = P({ folders: { ro: 'ro' }, services: { svc: [{ methods: ['POST'], pathPrefix: '/ok' }] } });
  [plan, calls, agents] = [risky, [bash('cat ro/a.txt')], 0];
  const stopped = await run();
  assert.deepEqual([stopped.code, stopped.flow, agents], [409, P({ tools: [], folders: { ro: 'ro' }, services: risky.services }), 0], JSON.stringify(stopped));
  const r = await approve(stopped.run_id);
  assert.deepEqual([r.code, r.answer, agents], [200, 'readable', 1], JSON.stringify(r));
  config.folders.ro.private = false;
  save();
  assert.equal((await run()).code, 200);
  delete config.folders.ro.private;
  config.services.svc.external = false;
  save();
  assert.equal((await run()).code, 200);
  delete config.services.svc.external;
  config.roles.r.services.svc = [{ methods: ['GET'], pathPrefix: '/ok' }];
  save();
});

test('each run is exported as one trace without private content', async () => {
  plan = P();
  calls = [bash('echo PRIVATE-OUTPUT')];
  traces.length = 0;
  const r = await run('PRIVATE-QUERY');
  // Exports finish after their runs, so an earlier test's trace can arrive here too.
  const mine = () => traces.find((t) => JSON.stringify(t).includes(`"stringValue":"${r.run_id}"`));
  await eventually(() => !!mine(), 'no trace arrived for this run');
  const spans = mine().resourceSpans[0].scopeSpans[0].spans;
  assert.ok(spans.some((s: any) => s.name === 'execute_tool bash') && spans.some((s: any) => s.name.startsWith('chat ')));
  assert.ok(!/PRIVATE/.test(JSON.stringify(traces)));
});

test('the dashboard is served locally with strict headers and other host names are refused', async () => {
  const page = await fetch('http://127.0.0.1:18787/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.match(await page.text(), /<title>Contagents<\/title>/);
  const script = await fetch('http://localhost:18787/app.js');
  assert.match(script.headers.get('content-type') ?? '', /javascript/);
  new Script(await script.text()); // the stripped TypeScript must parse as JavaScript
  const font = await fetch('http://127.0.0.1:18787/fonts/unbounded-500.woff2');
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(new TextDecoder().decode((await font.arrayBuffer()).slice(0, 4)), 'wOF2'); // binary files must not be read as text
  const rebound = await new Promise<number>((ok) => request('http://127.0.0.1:18787/v1/runs', { headers: { host: 'evil.example:18787', authorization: 'Bearer tok' } }, (r) => ok(r.statusCode!)).end());
  assert.equal(rebound, 421);
  const proxied = await new Promise<number>((ok) => request('http://127.0.0.1:18787/', { headers: { host: 'contagents.test' } }, (r) => ok(r.statusCode!)).end());
  assert.equal(proxied, 200, 'the public host name a TLS proxy forwards is served');
});

test('a follow-up sees earlier answers, and only its own caller can continue', async () => {
  plan = P();
  calls = [bash('echo the budget is 41000')];
  const first = await run('what is the budget?');
  calls = [bash('echo noted')];
  const second = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ query: 'and in euro?', continue: first.run_id }) }).then((r) => r.json()) as any;
  assert.equal(second.session, first.run_id, JSON.stringify(second));
  for (const p of [prompts.planner, prompts.agent]) assert.ok(p.includes('what is the budget?') && p.includes('the budget is 41000'), p);
  const third = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ query: 'thanks', continue: second.run_id }) }).then((r) => r.json()) as any;
  assert.equal(third.session, first.run_id);
  assert.ok(prompts.agent.includes('and in euro?'));
  const other = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok2' }, body: JSON.stringify({ query: 'x', continue: first.run_id }) });
  assert.equal(other.status, 404);
  calls = [];
  await run('a fresh question');
  assert.ok(!prompts.agent.includes('the budget is 41000'));
});

test('uploaded files reach only their own conversation, read-only, and are checked first', async () => {
  const post = async (body: object) => {
    const r = await fetch('http://127.0.0.1:18787/v1/runs', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify(body) });
    return { code: r.status, ...(await r.json() as any) };
  };
  const files = [{ name: 'q3 sales.csv', data: Buffer.from('north,120\n').toString('base64') }];
  plan = P(); // the planner forgets the upload folder, and attaching files grants it anyway
  calls = [bash('cat /work/upload/q3_sales.csv; touch /work/upload/x')];
  const first = await post({ query: `which region? ${++queries}`, files });
  assert.equal(first.code, 200, JSON.stringify(first));
  assert.match(first.answer, /north,120/);
  assert.match(first.answer, /Read-only file system|Permission denied/);
  assert.match(prompts.planner, /Files the caller uploaded in this conversation: q3_sales\.csv/);
  assert.match(prompts.agent, /Files attached to this request: \\?"\/work\/upload\/q3_sales\.csv\\?"\./, 'the agent is told the file by name, with the space replaced');
  plan = P({ folders: { upload: 'ro' } });
  calls = [bash('cat /work/upload/q3_sales.csv')];
  const next = await post({ query: `and again? ${++queries}`, continue: first.run_id });
  assert.match(next.answer, /north,120/, 'a follow-up sees the upload');
  assert.match(prompts.planner, /uploaded in this conversation: q3_sales\.csv/, 'the follow-up planner is told the earlier file by name');
  calls = [];
  assert.equal((await run()).code, 403, 'another conversation has no upload to read');
  for (const bad of [[{ name: 'a b.csv', data: '' }, { name: 'a_b.csv', data: '' }], [{ name: '../x.csv', data: '' }], [{ name: 'run.sh', data: '' }], Array(6).fill(files[0]), 'x'])
    assert.equal((await post({ query: 'x', files: bad })).code, 400, JSON.stringify(bad).slice(0, 60));
  const big = await post({ query: 'x', files: [{ name: 'big.csv', data: Buffer.alloc(6 * 1024 * 1024).toString('base64') }, { name: 'big2.csv', data: Buffer.alloc(4 * 1024 * 1024 + 1024).toString('base64') }] });
  assert.equal(big.code, 413, 'files over 10 MB are refused before they are written');
});

test('the CLI and MCP attach files the way the dashboard does', async () => {
  plan = P();
  calls = [bash('cat /work/upload/churn_notes.txt')];
  const data = Buffer.from('churn is 4%\n').toString('base64');
  const viaMcp = await runTool({ query: `what is churn? ${++queries}`, files: [{ name: 'churn notes.txt', data }] });
  assert.equal(viaMcp.last.result?.structuredContent.status, 'ok', JSON.stringify(viaMcp.last));
  assert.match(viaMcp.last.result.structuredContent.answer, /churn is 4%/);
  for (const files of [[{ name: '../x.txt', data }], 'x', [{ name: 'x.txt' }]]) assert.equal((await runTool({ query: 'x', files })).last.error?.code, -32602, JSON.stringify(files));
  // The test server runs in this process, so the CLI must run without blocking it.
  writeFileSync(join(root, 'churn notes.txt'), 'churn is 4%\n');
  calls = [bash('cat /work/upload/churn_notes.txt')];
  const env = { ...process.env, CONTAGENTS_URL: 'http://127.0.0.1:18787', CONTAGENTS_TOKEN: 'tok' };
  const cli = (...a: string[]) => new Promise<{ code: number; out: string; err: string }>((ok) =>
    execFile(process.execPath, ['src/cli.ts', 'run', ...a], { env }, (e, out, err) => ok({ code: e ? Number(e.code) : 0, out, err })));
  const viaCli = await cli('--file', join(root, 'churn notes.txt'), `what is churn? ${++queries}`);
  assert.equal(viaCli.code, 0, viaCli.err);
  assert.match(viaCli.out, /churn is 4%/);
  assert.match((await cli('--file', join(root, 'missing.txt'), 'x')).err, /Cannot read .*missing\.txt: ENOENT/);
  assert.equal((await cli('x', '--file')).code, 2, 'a --file with no path prints the usage');
});

test('a subfolder plan mounts only that subfolder and cannot follow a symlink out', async () => {
  mkdirSync(join(root, 'ro/sub'), { recursive: true });
  writeFileSync(join(root, 'ro/sub/s.txt'), 'inside');
  writeFileSync(join(root, 'hidden/secret.txt'), 'SECRET');
  symlinkSync(join(root, 'hidden'), join(root, 'ro/escape'));
  plan = P({ folders: { 'ro/sub': 'ro' } });
  calls = [bash('ls /work/ro; cat /work/ro/sub/s.txt; cat /work/ro/a.txt; touch /work/ro/sub/new')];
  let r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.match(r.answer, /^sub\ninside/);
  assert.match(r.answer, /a\.txt: No such file/);
  assert.match(r.answer, /Read-only file system|Permission denied/);
  plan = P({ folders: { 'ro/escape': 'ro' } });
  calls = [bash('cat /work/ro/escape/secret.txt')];
  r = await run();
  assert.equal(r.code, 500, JSON.stringify(r));
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.equal(leftovers(), '');
  config.roles.r.folders = { 'ro/sub': 'ro', rw: 'rw' };
  save();
  plan = P({ folders: { ro: 'ro' } });
  assert.equal((await run()).code, 403);
  plan = P({ folders: { 'ro/sub': 'ro' } });
  calls = [bash('cat /work/ro/sub/s.txt')];
  assert.equal((await run()).answer, 'inside');
  config.roles.r.folders = { ro: 'ro', rw: 'rw' };
  save();
  rmSync(join(root, 'ro/escape'));
  rmSync(join(root, 'ro/sub'), { recursive: true });
});

test('the broker receives only the secrets that providers and services name, and docker inspect shows none', () => {
  const keys = JSON.parse(dk('exec', `${PREFIX}-broker`, 'cat', '/keys/keys.json'));
  assert.deepEqual([keys.MODEL_KEY, keys.SVC_KEY, 'UNUSED_KEY' in keys], ['real-model-key', 'real-service-key', false]);
  for (const what of [`${PREFIX}-broker`, `${PREFIX}-broker-keys`]) assert.ok(!/real-|CTA_HMAC/.test(dk('inspect', what)), `docker inspect ${what} shows a key`);
});

test('a pinned tool loads by hash and an edited file is refused', async () => {
  const source = `import { Type } from "typebox";
export default function (pi: any) {
  pi.registerTool({ name: "echo_x", label: "Echo", description: "Echoes text.", parameters: Type.Object({ text: Type.String() }),
    async execute(_id: string, p: { text: string }) { return { content: [{ type: "text", text: "echo " + p.text }], details: {} }; } });
}
`;
  const sha = createHash('sha256').update(source).digest('hex');
  mkdirSync(join(root, 'conf/tools', sha), { recursive: true });
  writeFileSync(join(root, 'conf/tools', sha, 'tool.ts'), source);
  if (tryDk('info', '-f', '{{json .SecurityOptions}}').includes('name=selinux')) execFileSync('chcon', ['-R', '-t', 'container_file_t', join(root, 'conf/tools')]);
  config.tools = { echo_x: { sha256: sha, description: 'Echoes text back.' } };
  config.roles.r.tools.push('echo_x');
  save();
  plan = P({ tools: ['echo_x'] });
  calls = [{ name: 'echo_x', args: { text: 'hi' } }];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.equal(r.answer, 'echo hi');
  writeFileSync(join(root, 'conf/tools', sha, 'tool.ts'), source + '// changed\n');
  const edited = await run();
  assert.deepEqual([edited.code, edited.status], [403, 'denied'], JSON.stringify(edited));
  plan = P();
  calls = [];
  assert.equal((await run()).code, 200); // other runs are unaffected
  delete config.tools;
  config.roles.r.tools = ['read', 'bash'];
  save();
});

// Calls /mcp as an MCP client does, and returns the JSON reply or every SSE message.
test('an OIDC token authenticates, maps groups, follows the config and signs in the dashboard', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let jwksHits = 0, auth: URL | undefined;
  const idp = createServer(async (req, res) => {
    const u = new URL(req.url!, iss);
    let body = '';
    for await (const c of req) body += c;
    const json = (o: object) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: iss, jwks_uri: `${iss}/jwks`, authorization_endpoint: `${iss}/auth`, token_endpoint: `${iss}/token` });
    if (u.pathname === '/jwks') { jwksHits++; return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] }); }
    if (u.pathname === '/auth') { auth = u; res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=c1&state=${u.searchParams.get('state')}` }); return res.end(); }
    if (u.pathname === '/token' && new URLSearchParams(body).get('grant_type') === 'refresh_token') {
      const ok = new URLSearchParams(body).get('refresh_token') === 'r1';
      return json(ok ? { id_token: jwt({ groups: ['analysts'], renewed: true }), refresh_token: 'r2' } : { error: 'invalid_grant' });
    }
    if (u.pathname === '/token') {
      const verified = createHash('sha256').update(new URLSearchParams(body).get('code_verifier') ?? '').digest('base64url') === auth?.searchParams.get('code_challenge');
      return json(verified ? { id_token: jwt({ groups: ['analysts'], nonce: auth!.searchParams.get('nonce') }), refresh_token: 'r1' } : { error: 'invalid_grant' });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
  const iss = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  function jwt(extra: object) {
    const data = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss, aud: 'cli', sub: 'alice', exp: Math.floor(Date.now() / 1000) + 300, ...extra })}`;
    return `${data}.${sign('sha256', Buffer.from(data), privateKey).toString('base64url')}`;
  }
  try {
    config.oidc = { kc: { issuer: iss, clientId: 'cli', roles: { analysts: ['r'] } } };
    save();
    plan = P();
    calls = [bash('echo hi')];
    const ok = await run(undefined, jwt({ groups: ['analysts'] }));
    assert.equal(ok.code, 200, JSON.stringify(ok));
    assert.equal((await run(undefined, jwt({ groups: ['other'] }))).code, 403);
    assert.equal((await run(undefined, jwt({ groups: ['analysts'], exp: 1 }))).code, 401);
    assert.equal((await run(undefined, jwt({ groups: ['analysts'], aud: 'someone-else' }))).code, 401);

    // The dashboard round trip: provider, callback, one-time ticket, token.
    const hop = async (url: string, cookie = '') => fetch(url, { redirect: 'manual', ...(cookie && { headers: { cookie } }) });
    const startRes = await hop('http://127.0.0.1:18787/v1/login/kc');
    const loginCookie = startRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(loginCookie.startsWith('cta_login='), 'login sets a binding cookie');
    const callback = (await hop(startRes.headers.get('location')!)).headers.get('location')!;
    assert.match(callback, /^http:\/\/127\.0\.0\.1:18787\/v1\/login\/callback\?/, 'a local sign-in returns to the local address');
    const publicStart = await new Promise<{ location: string; cookie: string }>((ok) =>
      request('http://127.0.0.1:18787/v1/login/kc', { headers: { host: 'contagents.test' } }, (r) => ok({ location: r.headers.location!, cookie: String(r.headers['set-cookie']?.[0] ?? '') })).end());
    assert.equal(new URL(publicStart.location).searchParams.get('redirect_uri'), 'https://contagents.test/v1/login/callback', 'a sign-in through the proxy returns to the public address');
    assert.match(publicStart.cookie, /; Secure/, 'a sign-in through the proxy marks its cookie Secure');
    const finishRes = await hop(callback, loginCookie);
    const ticket = /#signin=(.+)$/.exec(finishRes.headers.get('location') ?? '')?.[1];
    assert.ok(ticket, 'the callback hands the page a ticket');
    assert.match(finishRes.headers.get('set-cookie') ?? '', /Max-Age=0/, 'the callback clears the binding cookie');
    const ticketCookie = finishRes.headers.getSetCookie().find((c) => c.startsWith('cta_ticket='))?.split(';')[0] ?? '';
    assert.ok(ticketCookie, 'the callback ties the ticket to this browser');
    const redeem = () => fetch('http://127.0.0.1:18787/v1/login/redeem', { method: 'POST', headers: { cookie: ticketCookie }, body: JSON.stringify({ ticket }) });
    const { token, refresh, provider } = await (await redeem()).json() as { token: string; refresh: string; provider: string };
    assert.deepEqual([refresh, provider], ['r1', 'kc']);
    assert.equal((await redeem()).status, 404, 'a ticket works once');
    const renew = (o: object) => fetch('http://127.0.0.1:18787/v1/login/refresh', { method: 'POST', body: JSON.stringify(o) });
    const renewed = await (await renew({ provider: 'kc', refresh: 'r1' })).json() as { token: string; refresh: string };
    assert.equal(renewed.refresh, 'r2', 'a rotated refresh token is passed on');
    assert.equal((await fetch('http://127.0.0.1:18787/v1/runs', { headers: { authorization: `Bearer ${renewed.token}` } })).status, 200);
    assert.equal((await renew({ provider: 'kc', refresh: 'stolen' })).status, 401);
    assert.equal((await renew({ provider: 'nope', refresh: 'r1' })).status, 400);
    const list = await (await fetch('http://127.0.0.1:18787/v1/runs', { headers: { authorization: `Bearer ${token}` } })).json() as any;
    assert.ok(list.runs.some((r: any) => r.id === ok.run_id && r.principal === 'kc:alice'), 'the signed-in person sees their own run');
    assert.equal((await fetch('http://127.0.0.1:18787/v1/login/callback?state=forged&code=c1', { redirect: 'manual' })).headers.get('location'), '/#signin-failed');
    assert.equal(jwksHits, 1, 'the keys are fetched once and cached');

    // MCP clients sign in through the marked provider, and their tokens name the MCP endpoint, so each kind of token works only where it belongs.
    const metadata = 'http://127.0.0.1:18787/.well-known/oauth-protected-resource/mcp';
    assert.equal((await fetch(metadata)).status, 404, 'no provider is marked for MCP yet');
    config.oidc.kc.mcp = true;
    save();
    assert.deepEqual(await (await fetch(metadata)).json(), { resource: 'http://127.0.0.1:18787/mcp', authorization_servers: [iss], bearer_methods_supported: ['header'],
      resource_name: 'Contagents', scopes_supported: ['openid'] });
    const challenge = await fetch('http://127.0.0.1:18787/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual([challenge.status, challenge.headers.get('www-authenticate')], [401, `Bearer resource_metadata="${metadata}"`]);
    const forMcp = jwt({ groups: ['analysts'], aud: 'http://127.0.0.1:18787/mcp', azp: 'claude' });
    assert.equal((await mcp('tools/list', {}, { token: forMcp })).status, 200);
    assert.equal((await mcp('tools/list', {}, { token: jwt({ groups: ['analysts'], aud: ['http://127.0.0.1:18787/mcp', 'account'], azp: 'claude' }) })).status, 200, 'other audiences may come along');
    assert.equal((await mcp('tools/list', {}, { token })).status, 401, 'a dashboard token is not for MCP');
    assert.equal((await mcp('tools/list', {}, { token: jwt({ groups: ['analysts'], aud: 'https://elsewhere.example/mcp' }) })).status, 401);
    assert.equal((await fetch('http://127.0.0.1:18787/v1/runs', { headers: { authorization: `Bearer ${forMcp}` } })).status, 401, 'an MCP client cannot use the REST API, so it cannot approve');
    assert.equal((await mcp('tools/list')).status, 200, 'agent tokens keep working');
    const named = (await runTool({ query: 'who am i' }, { token: forMcp })).last.result.structuredContent;
    const seen = await (await fetch(`http://127.0.0.1:18787/v1/runs/${named.run_id}`, { headers: { authorization: `Bearer ${token}` } })).json() as any;
    assert.equal(seen.principal, 'kc:alice', 'an MCP run is the same person as in the dashboard');

    // A person who signs in through the provider can own an agent, and can only approve access they hold.
    Object.assign(config.roles, { basic: { tools: ['read', 'bash'] } });
    Object.assign(config.oidc.kc.roles, { visitors: ['basic'] });
    config.principals.agent.owner = 'kc:alice';
    save();
    [plan, plan2, calls, calls2, planners, agents] = [P(), P({ folders: { ro: 'ro' } }), [ask], [], 0, 0];
    const stopped = (await runTool({ query: 'needs more for alice' })).last.result.structuredContent;
    assert.equal(stopped.status, 'needs_access', JSON.stringify(stopped));
    assert.equal((await approve(stopped.run_id)).code, 404, 'the old owner no longer sees it');
    const short = await approve(stopped.run_id, jwt({ groups: ['visitors'] }));
    assert.deepEqual([short.code, /do not have yourself/.test(short.error)], [403, true], JSON.stringify(short));
    [calls2, agents] = [[bash('cat ro/a.txt')], 1];
    const approved = await approve(stopped.run_id, jwt({ groups: ['analysts'] }));
    assert.deepEqual([approved.code, approved.answer, approved.approved_by], [200, 'readable', 'kc:alice'], JSON.stringify(approved));
    calls2 = [];

    config.oidc.kc.roles = {};
    save();
    assert.equal((await run(undefined, jwt({ groups: ['analysts'] }))).code, 403, 'removing the mapping denies the next run');
  } finally { delete config.oidc; delete config.roles.basic; config.principals.agent.owner = 'me'; save(); idp.closeAllConnections(); idp.close(); }
});

test('a schedule starts its run at its time as its principal, once, and stops with its principal', async () => {
  plan = P();
  calls = [bash('echo hi')];
  const runs = () => app.db.prepare("SELECT principal, status FROM runs WHERE query = 'weekly summary'").all().map((r) => ({ ...r })) as { principal: string; status: string }[];
  const t0 = new Date('2026-11-29T12:00:00').getTime(), monday = new Date('2026-11-30T09:00:00').getTime(), day = 86_400_000;
  try {
    config.schedules = { weekly: { principal: 'me', query: 'weekly summary', cron: '0 9 * * 1' } };
    save();
    await app.tick(t0);
    assert.equal(runs().length, 0, 'a new schedule waits for its next time');
    await app.tick(monday - 60_000);
    assert.equal(runs().length, 0);
    await app.tick(monday + 3 * day); // the Monday was missed, so it runs once on catching up
    await app.tick(monday + 3 * day + 60_000);
    assert.deepEqual(runs(), [{ principal: 'me', status: 'ok' }]);
    const runId = (app.db.prepare("SELECT id FROM runs WHERE query = 'weekly summary'").get() as { id: string }).id;
    assert.equal((app.db.prepare("SELECT run_id FROM schedules WHERE name = 'weekly'").get() as { run_id: string }).run_id, runId, 'the schedule keeps its last run');
    config.schedules.weekly.paused = true;
    save();
    await app.tick(monday + 7 * day);
    assert.equal(runs().length, 1, 'a paused schedule does not run');
    delete config.schedules.weekly.paused;
    save();
    await app.tick(monday + 7 * day + 60_000);
    assert.equal(runs().length, 1, 'a resumed schedule does not catch up');
    config.schedules.weekly.principal = 'gone';
    save();
    await app.tick(monday + 14 * day);
    assert.equal(runs().length, 1, 'a removed principal stops its schedule');
  } finally { delete config.schedules; save(); }
});

test('the setup pages are served, and only an admin reaches the admin routes', async () => {
  const get = (path: string, token: string) => fetch(`http://127.0.0.1:18787${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(await (await get('/v1/me', 'tok')).json(), { name: 'me', admin: false });
  assert.equal((await get('/v1/admin/config', 'tok')).status, 403);
  assert.equal((await get('/v1/admin/config', 'nope')).status, 401);
  try {
    config.principals.me.admin = true;
    save();
    assert.deepEqual(await (await get('/v1/me', 'tok')).json(), { name: 'me', admin: true });
    const r = await (await get('/v1/admin/config', 'tok')).json() as any;
    assert.equal(r.config.principals.me.hasToken, true);
    assert.ok(!JSON.stringify(r).includes(hashToken('tok')));
    const js = await fetch('http://127.0.0.1:18787/setup.js');
    assert.equal(js.status, 200);
    assert.match(await js.text(), /setupPage\(/);
  } finally { delete config.principals.me.admin; save(); }
});

async function mcp(method: string, params: any = {}, o: { token?: string; version?: string; headers?: Record<string, string>; raw?: string; signal?: AbortSignal; accept?: string } = {}) {
  const version = o.version ?? '2026-07-28';
  const body = { jsonrpc: '2.0', id: 7, method, params: version === '2026-07-28' ? { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, ...params._meta } } : params };
  const r = await fetch('http://127.0.0.1:18787/mcp', { method: 'POST', signal: o.signal, body: o.raw ?? JSON.stringify(body), headers: {
    authorization: `Bearer ${o.token ?? 'atok'}`, 'content-type': 'application/json', accept: o.accept ?? 'application/json, text/event-stream',
    'mcp-protocol-version': version, 'mcp-method': method, ...(params.name && { 'mcp-name': params.name }), ...o.headers } });
  const text = await r.text();
  const messages = r.headers.get('content-type')?.includes('event-stream') ? text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))) : text ? [JSON.parse(text)] : [];
  return { status: r.status, messages, last: messages.at(-1) as any };
}
const runTool = (args: object, o = {}) => mcp('tools/call', { name: 'run', arguments: args, _meta: { progressToken: 'p1' } }, o);

test('the MCP endpoint answers discovery and refuses bad requests', async () => {
  const d = await mcp('server/discover');
  assert.deepEqual([d.status, d.last.result.supportedVersions[0], d.last.result.resultType], [200, '2026-07-28', 'complete']);
  const tools = (await mcp('tools/list')).last.result;
  assert.deepEqual(tools.tools.map((t: any) => t.name), ['get_run', 'list_runs', 'run']);
  assert.equal(tools.ttlMs, 3600000);
  assert.equal((await mcp('tools/list', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch('http://127.0.0.1:18787/mcp')).status, 405);
  assert.equal((await mcp('tools/list', {}, { token: 'wrong' })).status, 401);
  const mismatch = await mcp('tools/list', {}, { headers: { 'mcp-method': 'tools/call' } });
  assert.deepEqual([mismatch.status, mismatch.last.error.code], [400, -32020]);
  const name = await mcp('tools/call', { name: 'run', arguments: { query: 'x' } }, { headers: { 'mcp-name': 'get_run' } });
  assert.deepEqual([name.status, name.last.error.code], [400, -32020]);
  const old = await mcp('tools/list', {}, { version: '1900-01-01' });
  assert.deepEqual([old.status, old.last.error.code], [400, -32022]);
  assert.deepEqual([(await mcp('resources/list')).last.error.code], [-32601]);
  assert.equal((await mcp('tools/list', {}, { raw: '[]' })).status, 400);
  assert.equal((await mcp('tools/list', {}, { raw: 'x'.repeat(14_100_000) })).status, 413);
  assert.equal((await mcp('tools/call', { name: 'approve', arguments: {} })).last.error.code, -32602);
  assert.equal((await mcp('tools/call', { name: 'run', arguments: { query: 'x', extra: 1 } })).last.error.code, -32602);
});

test('a legacy MCP client initialises and runs without a session', async () => {
  const init = await fetch('http://127.0.0.1:18787/mcp', { method: 'POST', headers: { authorization: 'Bearer atok', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
  const result = (await init.json() as any).result;
  assert.deepEqual([result.protocolVersion, init.headers.get('mcp-session-id')], ['2025-11-25', null]);
  assert.equal((await fetch('http://127.0.0.1:18787/mcp', { method: 'POST', headers: { authorization: 'Bearer atok', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202);
  assert.deepEqual((await mcp('ping', {}, { version: '2025-11-25' })).last.result, {});
  plan = P();
  calls = [bash('echo legacy')];
  const r = await mcp('tools/call', { name: 'run', arguments: { query: 'legacy run' } }, { version: '2025-11-25', accept: 'application/json' });
  assert.equal(r.last.result.structuredContent.status, 'ok', JSON.stringify(r.last));
});

test('an MCP run streams progress and returns the answer as the agent', async () => {
  plan = P({ folders: { ro: 'ro' } });
  calls = [bash('cat ro/a.txt')];
  const r = await runTool({ query: 'read a via mcp' });
  const progress = r.messages.filter((m) => m.method === 'notifications/progress').map((m) => m.params);
  assert.ok(progress.length >= 2 && progress.every((p, i) => i === 0 || p.progress > progress[i - 1].progress), JSON.stringify(progress));
  assert.equal(progress[0].message, 'Choosing the least access needed'); // the terminal's wording, at most one message a second
  const out = r.last.result;
  assert.deepEqual([out.isError, out.structuredContent.status, out.structuredContent.answer], [false, 'ok', 'readable'], JSON.stringify(out));
  const row = await (await fetch(`http://127.0.0.1:18787/v1/runs/${out.structuredContent.run_id}`, { headers: { authorization: 'Bearer tok' } })).json() as any;
  assert.equal(row.principal, 'agent'); // the owner sees the agent's run, and the record names the agent
  assert.equal((await fetch(`http://127.0.0.1:18787/v1/runs/${out.structuredContent.run_id}`, { headers: { authorization: 'Bearer tok2' } })).status, 404);
});

test('an agent gets needs_access with a link and only its owner can approve', async () => {
  [plan, plan2, calls, calls2, planners, agents] = [P(), P({ folders: { ro: 'ro' } }), [ask], [], 0, 0];
  const stopped = (await runTool({ query: 'needs more' })).last.result;
  const id = stopped.structuredContent.run_id;
  assert.deepEqual([stopped.isError, stopped.structuredContent.status, stopped.structuredContent.adds.folders], [false, 'needs_access', { ro: 'ro' }], JSON.stringify(stopped));
  assert.equal(stopped.structuredContent.approve_url, `https://contagents.test/#run=${id}`);
  assert.match(stopped.content[0].text, /Ask the user to approve it/);
  const asAgent = await fetch(`http://127.0.0.1:18787/v1/runs/${id}/approve`, { method: 'POST', headers: { authorization: 'Bearer atok' } });
  assert.equal(asAgent.status, 403);
  assert.equal((await approve(id, 'tok2')).code, 404);
  [calls2, agents] = [[bash('cat ro/a.txt')], 1];
  const approved = await approve(id);
  assert.deepEqual([approved.code, approved.answer, approved.approved_by], [200, 'readable', 'me'], JSON.stringify(approved));
  const got = (await mcp('tools/call', { name: 'get_run', arguments: { run_id: id } })).last.result.structuredContent;
  assert.deepEqual([got.status, got.next_run_id], ['approved', approved.run_id]);
  const next = (await mcp('tools/call', { name: 'get_run', arguments: { run_id: approved.run_id } })).last.result.structuredContent;
  assert.deepEqual([next.answer, next.approved_by], ['readable', 'me']);
  const theirs = (await mcp('tools/call', { name: 'get_run', arguments: { run_id: id } }, { token: 'tok2' })).last.result;
  assert.equal(theirs.isError, true);
  assert.ok(!(await mcp('tools/call', { name: 'list_runs', arguments: {} }, { token: 'tok2' })).last.result.structuredContent.runs.some((r: any) => r.run_id === id));
  calls2 = [];
});

test('closing an MCP stream cancels the run and removes its container', async () => {
  plan = P();
  hang = true;
  const gone = new AbortController();
  const call = runTool({ query: 'hangs' }, { signal: gone.signal }).catch(() => 'aborted');
  await eventually(() => tryDk('ps', '-q', '--filter', 'label=contagents.run=test') !== '', 'the agent did not start');
  await new Promise((r) => setTimeout(r, 1500));
  gone.abort();
  assert.equal(await call, 'aborted');
  await eventually(() => leftovers() === '' && app.active === 0, 'the run was not cleaned up');
  hang = false;
});

test('revoking a grant denies the next run even with a cached image', async () => {
  plan = P({ packages: ['jq'] });
  calls = [];
  assert.equal((await run()).code, 200);
  config.roles.r.packages = ['tree'];
  save();
  assert.equal((await run()).code, 403);
  config.roles.r.packages = ['jq', 'tree'];
  save();
});

test('the concurrency cap and a disconnect are handled cleanly', async () => {
  plan = P();
  hang = true;
  const gone = new AbortController();
  const runs = [run('1', 'tok', gone.signal), run('2', 'tok', gone.signal)].map((p) => p.catch(() => 'aborted'));
  await eventually(() => dk('ps', '-q', '--filter', 'label=contagents.run=test').split('\n').filter(Boolean).length === 2, 'runs did not start');
  assert.equal((await run('3')).code, 429);
  gone.abort();
  assert.deepEqual(await Promise.all(runs), ['aborted', 'aborted']);
  await eventually(() => leftovers() === '' && app.active === 0, 'containers or networks were left behind');
  hang = false;
});

test('a second server is refused and leaves the first one working', async () => {
  const broker = dk('inspect', '-f', '{{.Id}}', `${PREFIX}-broker`);
  await assert.rejects(startServer(file), /Port 18787 is already in use/);
  // Another port with the same instance name is refused before it touches Docker.
  const other = join(dirname(file), 'other', 'config.json');
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), port: 18788, registryPort: 15056 }));
  await assert.rejects(startServer(other), /already running as instance "test"/);
  assert.equal(dk('inspect', '-f', '{{.Id}}', `${PREFIX}-broker`), broker);
  plan = P();
  calls = [bash('echo still here')];
  assert.match((await run()).answer, /still here/);
});

test('startup removes unreachable and unused images and keeps the rest', { timeout: 300_000 }, async () => {
  const tags = async () => ((await (await fetch('http://127.0.0.1:15055/v2/contagents/tags/list')).json()) as any).tags ?? [];
  const row = (p: string) => app.db.prepare('SELECT * FROM images WHERE packages = ?').get(`["${p}"]`) as any;
  calls = [];
  for (const p of ['jq', 'tree']) { plan = P({ packages: [p] }); assert.equal((await run()).code, 200); }
  const jq = row('jq'), tree = row('tree'), repo = '127.0.0.1:15055/contagents';
  dk('tag', app.images.baseTag, `${repo}:orphan`);
  dk('push', '-q', `${repo}:orphan`);
  dk('tag', app.images.baseTag, 'contagents-base-test:old');
  app.db.prepare('UPDATE images SET last_used = ? WHERE fingerprint = ?').run(Date.now() - 31 * 86_400_000, tree.fingerprint);
  app.db.prepare('INSERT INTO images (fingerprint, packages, ref, hot, uses, last_used) VALUES (?, ?, ?, 0, 0, ?)').run('oldbase', '["jq"]', `${repo}@sha256:${'0'.repeat(64)}`, Date.now());
  const size = () => Number(dk('exec', `${PREFIX}-registry`, 'du', '-sk', '/var/lib/registry').split(/\s/)[0]);
  const before = size();
  await app.stop();
  // A registry from an earlier version, which cannot delete.
  dk('rm', '-f', `${PREFIX}-registry`);
  dk('run', '-d', '--name', `${PREFIX}-registry`, '-p', '127.0.0.1:15055:5000', '-v', `${PREFIX}-registry:/var/lib/registry`, 'registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373');
  const mainBases = dk('images', '-q', 'contagents-base');
  app = await startServer(file);
  assert.deepEqual(await tags(), [jq.fingerprint]);
  assert.ok(size() < before, 'the registry did not shrink');
  assert.deepEqual([row('tree'), app.db.prepare("SELECT 1 FROM images WHERE fingerprint = 'oldbase'").get()], [undefined, undefined]);
  assert.equal(dk('images', '--format', '{{.Tag}}', 'contagents-base-test'), app.images.base);
  assert.equal(dk('images', '-q', 'contagents-base'), mainBases);
  // The kept image still pulls from cold, and a removed one can be pushed and pulled again.
  tryDk('rmi', `${repo}:${jq.fingerprint}`);
  tryDk('rmi', jq.ref);
  plan = P({ packages: ['jq'] });
  calls = [bash('jq --version')];
  let r = await run();
  assert.deepEqual([r.code, r.cache], [200, 'cold'], JSON.stringify(r));
  plan = P({ packages: ['tree'] });
  calls = [bash('tree --version')];
  assert.equal((await run()).cache, 'built');
  plan = P({ packages: ['jq'] });
  calls = [];
  assert.equal((await run()).cache, 'cold');
  plan = P({ packages: ['tree'] });
  r = await run();
  assert.deepEqual([r.code, r.cache], [200, 'cold'], JSON.stringify(r));
});

test('the broker returns with the same key after it is killed', async () => {
  const pid = dk('inspect', '-f', '{{.State.Pid}}', `${PREFIX}-broker`);
  // The exec often dies with the container it stops, so only the restart below is checked.
  tryDk('exec', `${PREFIX}-broker`, 'node', '-e', 'process.kill(1, "SIGTERM"); process.kill(7, "SIGKILL")');
  await eventually(() => { const p = tryDk('inspect', '-f', '{{.State.Pid}}', `${PREFIX}-broker`); return p !== '0' && p !== pid; }, 'the broker did not restart');
  await eventually(() => (tryDk('logs', `${PREFIX}-broker`).match(/broker ready/g) ?? []).length >= 2, 'the broker is not ready');
  plan = P();
  calls = [bash('echo back again')];
  assert.match((await run()).answer, /back again/);
});

test('a timeout removes everything', { timeout: 120_000 }, async () => {
  hang = true;
  app.runner.config.runTimeoutMs = 8_000;
  const r = await run();
  hang = false;
  app.runner.config.runTimeoutMs = 60_000;
  assert.equal(r.code, 500);
  assert.match(r.error, /timed out/);
  assert.equal(leftovers(), '');
});

test('a restart removes what a crash left behind', async () => {
  dk('network', 'create', '--internal', '--label', 'contagents.run=test', `${PREFIX}-stale`);
  dk('run', '-d', '--label', 'contagents.run=test', '--network', `${PREFIX}-stale`, '--entrypoint', 'sleep', app.images.baseTag, '60');
  await app.stop();
  app = await startServer(file);
  assert.equal(leftovers(), '');
  plan = P();
  calls = [bash('echo alive')];
  assert.match((await run()).answer, /alive/);
});
