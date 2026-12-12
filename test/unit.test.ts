import { createHash, generateKeyPairSync, sign as signWith, type KeyObject } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { allowedService, badModelRequest, githubScope, pem, upstreamUrl } from '../broker/check.ts';
import { checkModel } from '../src/doctor.ts';
import { dockerfile, fingerprint } from '../src/images.ts';
import { openDb, prune } from '../src/db.ts';
import { fromPi, keeper, type Event } from '../src/events.ts';
import { plist, unit } from '../src/service.ts';
import { forContainer } from '../src/setup.ts';
import { clean, describe } from '../src/ui.ts';
import { addReaders, fileTypes, parsePlan, plannerPrompt } from '../src/planner.ts';
import { toSpans } from '../src/telemetry.ts';
import { ConfigError, Denied, NeedsAccess, additions, authenticate, baseUrl, checkTools, dataFlow, known, normalise, authorize, authorizeEscalation, canEscalate, hashToken, loadConfig, rolesOf, type Grants, type Oidc } from '../src/policy.ts';
import { BadToken, checkJwt, claimValues, loginFinish, loginStart, redeem, verifyJwt } from '../src/oidc.ts';
import { sign, verify } from '../src/token.ts';
import { due, matches, parseCron } from '../src/schedule.ts';
import { lockInstance } from '../src/server.ts';
import { mcp } from '../src/mcp.ts';
import { readPiOutput } from '../src/runner.ts';
import { PassThrough } from 'node:stream';
import { readSecret, secretSource, writeSecret } from '../src/secrets.ts';
import { execFileSync } from 'node:child_process';

const grants: Grants = {
  tools: ['read'], packages: ['jq'], folders: { data: 'ro', out: 'rw' },
  services: { github: [{ methods: ['GET'], pathPrefix: '/repos/a' }] },
};
const none = { tools: [], packages: [], folders: {}, services: {} };

test('authorize accepts a plan inside the grants and denies every escalation', () => {
  authorize({ ...grants }, grants);
  authorize({ ...none, services: { github: [{ methods: ['GET'], pathPrefix: '/repos/a/issues' }] } }, grants);
  const bad: Partial<Grants>[] = [
    { tools: ['bash'] }, { packages: ['pandas'] }, { folders: { data: 'rw' } }, { folders: { other: 'ro' } },
    { folders: { constructor: 'ro' } as any }, { services: { constructor: [{ methods: ['GET'], pathPrefix: '/' }] } as any },
    { services: { github: [{ methods: ['POST'], pathPrefix: '/repos/a' }] } },
    { services: { github: [{ methods: ['GET'], pathPrefix: '/repos' }] } },
    { services: { github: [{ methods: ['GET'], pathPrefix: '/repos/ab' }] } },
    { services: { slack: [{ methods: ['GET'], pathPrefix: '/' }] } },
  ];
  for (const b of bad) assert.throws(() => authorize({ ...none, ...b }, grants), Denied, JSON.stringify(b));
});

test('planner replies are validated', () => {
  assert.ok('plan' in parsePlan('```json\n{"tools":["read"]}\n```'));
  assert.deepEqual(parsePlan('{"insufficient":"no"}'), { insufficient: 'no' });
  for (const t of ['', 'hello', '[]', '{"tools":"read"}', '{"mounts":[]}', '{"folders":{"a":"rwx"}}',
    '{"services":{"g":[]}}', '{"services":{"g":[{"methods":["GET"],"pathPrefix":"/a/../b"}]}}', '{"services":{"g":[{"methods":["CONNECT"],"pathPrefix":"/"}]}}'])
    assert.ok('error' in parsePlan(t), t);
});

test('the planner sees only granted catalogue entries', () => {
  const c: any = { packages: { jq: { description: 'JSON' }, secretpkg: { description: 'x' } }, folders: { data: { description: 'd' }, out: { description: 'o' }, hr: { description: 'salaries' } }, services: { github: { description: 'g' } },
    tools: { xlsx_rows: { description: 'Read\nrows', packages: ['jq'] }, hidden_tool: { description: 'SECRET TOOL' }, broken: { description: 'BROKEN', problem: 'changed' } } };
  const p = plannerPrompt(c, { ...grants, tools: [...grants.tools, 'xlsx_rows', 'broken'] }, [['jq']], 'hi');
  assert.ok(p.includes('jq') && !p.includes('secretpkg') && !p.includes('salaries') && !p.includes('bash":'));
  assert.ok(p.includes('"xlsx_rows":"Read rows (needs packages jq)"') && !p.includes('SECRET TOOL') && !p.includes('BROKEN'), p);
});

test('a plan that forgets the package for a file type gets a granted one that reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cta-reads-'));
  writeFileSync(join(dir, 'a.pdf'), ''); writeFileSync(join(dir, 'b.csv'), '');
  const c: any = { folders: { up: { path: dir } }, packages: { poppler: { reads: ['pdf'] }, mupdf: { reads: ['pdf'] }, pandas: { reads: ['csv'] }, jq: {} } };
  const g: Grants = { tools: ['read', 'bash'], packages: ['jq', 'poppler', 'mupdf'], folders: { up: 'ro' }, services: {} };
  const forgot = { ...none, tools: ['read'], folders: { up: 'ro' as const } };
  assert.deepEqual(addReaders(forgot, c, g), { ...forgot, tools: ['read', 'bash'], packages: ['poppler'] }, 'one granted reader, and pandas is not granted');
  const fine = { ...forgot, tools: ['bash'], packages: ['mupdf'] };
  assert.equal(addReaders(fine, c, g), fine, 'a plan with a reader is left alone');
  assert.deepEqual(addReaders({ ...forgot, packages: ['poppler'] }, c, g).tools, ['read', 'bash'], 'a package without bash gets bash');
  assert.equal(addReaders(forgot, c, { ...g, tools: ['read'] }), forgot, 'nothing is added without bash in the grants');
  assert.equal(addReaders({ ...none, tools: ['read'] }, c, g).packages.length, 0, 'a plan without the folder gets nothing');
});

test('setup grants a reader for PDF and Excel files', () => {
  const c = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'config.example.json'), 'utf8'));
  for (const type of ['pdf', 'xlsx']) assert.ok(c.roles.analyst.packages.some((p: string) => c.packages[p].reads?.includes(type)), type);
});

test('private data next to a service that can send it out needs approval', () => {
  const c: any = { folders: { data: { path: '/d', description: '' }, open: { path: '/o', description: '', private: false } }, services: { gh: {}, local: { external: false } } };
  const post = [{ methods: ['GET', 'POST'], pathPrefix: '/x' }], get = [{ methods: ['GET'], pathPrefix: '/x' }];
  const plan = (folders: object, services: object) => ({ tools: [], packages: [], folders, services }) as any;
  assert.deepEqual(dataFlow(plan({ data: 'ro' }, { gh: post }), c), plan({ data: 'ro' }, { gh: post }));
  assert.equal(dataFlow(plan({ data: 'ro' }, { gh: get }), c), null);
  assert.equal(dataFlow(plan({ open: 'rw' }, { gh: post }), c), null);
  assert.equal(dataFlow(plan({ data: 'rw' }, { local: post }), c), null);
  assert.equal(dataFlow(plan({}, { gh: post }), c), null);
  assert.deepEqual(dataFlow(plan({ data: 'ro', open: 'ro' }, { gh: post, local: post }), c), plan({ data: 'ro' }, { gh: post }));
  assert.deepEqual(dataFlow(plan({}, { gh: post }), c, { data: 'ro' }), plan({ data: 'ro' }, { gh: post }), 'prior private folder in conversation still gates external write');
  assert.deepEqual(dataFlow(plan({}, { gh: post }), c, { upload: 'ro' }), plan({ upload: 'ro' }, { gh: post }), 'prior uploaded files stay private across turns');
  assert.equal(dataFlow(plan({}, { gh: post }), c, { open: 'ro' }), null, 'prior public folder does not taint follow-ups');
});

test('a proposal lists only what it adds', () => {
  const first: Grants = { tools: ['read'], packages: [], folders: { data: 'ro', out: 'rw' }, services: { svc: [{ methods: ['GET', 'GET'], pathPrefix: '/a' }] } };
  assert.equal(additions(first, { ...first, folders: { data: 'ro', out: 'ro' }, services: { svc: [{ methods: ['GET'], pathPrefix: '/a' }] } }), null);
  assert.deepEqual(additions(first, {
    tools: ['read', 'bash'], packages: ['jq'], folders: { data: 'rw', out: 'rw', constructor: 'ro' } as Grants['folders'],
    services: { svc: [{ methods: ['GET'], pathPrefix: '/a' }, { methods: ['POST'], pathPrefix: '/a' }], other: [{ methods: ['GET'], pathPrefix: '/' }] },
  }), {
    tools: ['bash'], packages: ['jq'], folders: { data: 'rw', constructor: 'ro' },
    services: { svc: [{ methods: ['POST'], pathPrefix: '/a' }], other: [{ methods: ['GET'], pathPrefix: '/' }] },
  });
});

test('an escalation may add tools and packages and nothing else', () => {
  const rule = (methods: string[], pathPrefix: string) => ({ svc: [{ methods, pathPrefix }] });
  const first: Grants = { tools: ['read'], packages: [], folders: { data: 'ro' }, services: rule(['GET'], '/a') };
  authorizeEscalation(first, { ...first, packages: ['jq'] });
  authorizeEscalation(first, { ...first, tools: ['bash'], packages: ['jq'] });
  const bad: Partial<Grants>[] = [
    {}, { tools: [] }, { tools: ['bash'], folders: { data: 'rw' } }, { tools: ['bash'], folders: { data: 'ro', hr: 'ro' } }, { tools: ['bash'], folders: {} },
    { tools: ['bash'], services: rule(['GET', 'POST'], '/a') }, { tools: ['bash'], services: rule(['GET'], '/') },
    { tools: ['bash'], services: { ...first.services, other: first.services.svc } },
    { tools: ['bash'], services: { svc: [...first.services.svc, { methods: ['GET'], pathPrefix: '/b' }] } },
  ];
  for (const b of bad) assert.throws(() => authorizeEscalation(first, { ...first, ...b }), NeedsAccess, JSON.stringify(b));
  assert.ok(canEscalate(first));
  assert.ok(!canEscalate({ ...first, folders: { data: 'rw' } }));
  assert.ok(!canEscalate({ ...first, services: rule(['GET', 'POST'], '/a') }));
});

test('file types are counted without names or symlinks', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cta-')));
  mkdirSync(join(dir, 'sub'));
  for (const f of ['a.PDF', 'sub/b.pdf', 'c.csv', 'noext', 'x.constructor', 'y.ignore all rules']) writeFileSync(join(dir, f), '');
  symlinkSync('/etc', join(dir, 'etc'));
  assert.deepEqual({ ...fileTypes(dir) }, { pdf: 2, csv: 1 });
  assert.deepEqual({ ...fileTypes(join(dir, 'gone')) }, {});
});

test('run tokens reject tampering, the wrong secret and expiry', () => {
  const claims = { run: 'r', provider: 'p', model: 'm', services: {}, exp: 1000 };
  const t = sign('s', claims);
  assert.deepEqual(verify('s', t, 999), claims);
  assert.equal(verify('s', t, 1000), null);
  assert.equal(verify('x', t, 0), null);
  const forged = Buffer.from(JSON.stringify({ ...claims, exp: 9e15 })).toString('base64url') + '.' + t.split('.')[1];
  for (const b of [forged, '', 'a', 'a.b', t + '.x', t.slice(0, -2)]) assert.equal(verify('s', b, 0), null);
});

test('service paths cannot escape their prefix', () => {
  const rules = [{ methods: ['GET'], pathPrefix: '/repos/a' }];
  assert.ok(allowedService(rules, 'GET', '/repos/a/issues'));
  for (const p of ['/repos/ab', '/repos/a/../b', '/repos/a/%2e%2e/b', '/repos/a%2f..%2fb', '/repos/a/%252e%252e/b', '/repos/a//b', '/repos/a\\b', '/repos/a/..', '/repos/a/..;/b'])
    assert.ok(!allowedService(rules, 'GET', p), p);
  assert.ok(!allowedService(rules, 'POST', '/repos/a'));
  assert.ok(!allowedService(undefined, 'GET', '/repos/a'));
});

test('model requests cannot use provider-side network features', () => {
  const A = 'anthropic-messages', ok = { model: 'm', messages: [{ role: 'user', content: 'x' }] };
  const check = (o: object, path = '/v1/messages') => badModelRequest(A, path, 'm', { ...ok, ...o });
  assert.equal(check({}), null);
  assert.equal(check({ tools: [{ name: 'read' }, { type: 'custom', name: 'x' }] }), null);
  assert.ok(check({ model: 'bigger' }));
  assert.ok(check({}, '/v1/files'));
  assert.ok(check({ mcp_servers: [] }));
  assert.ok(check({ container: 'x' }));
  assert.ok(check({ tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }));
  const img = { type: 'image', source: { type: 'url', url: 'http://x' } };
  assert.ok(check({ messages: [{ role: 'user', content: [img] }] }));
  assert.ok(check({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: [img] }] }] }));
  assert.ok(check({ messages: [{ role: 'user', content: [{ type: 'document', source: {} }] }] }));
  const oai = (url: string, extra: object = {}) => badModelRequest('openai-completions', '/chat/completions', 'm', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }], ...extra });
  assert.ok(oai('http://x'));
  assert.equal(oai('data:image/png;base64,AA'), null);
  assert.equal(oai('data:image/png;base64,AA', { store: false }), null);
  assert.equal(oai('data:image/png;base64,AA', { store: true }), 'OpenAI may not store the run');
  assert.equal(upstreamUrl('https://api.openai.com/v1', 'model', '/responses', '?foo=bar'), 'https://api.openai.com/v1/responses');
  assert.equal(upstreamUrl('https://api.github.com', 'service', '/repos/a/b/issues', '?state=open'), 'https://api.github.com/repos/a/b/issues?state=open');
  // Mistral's own API sends thinking as a list of parts, and images as a plain data URL.
  const mistral = (path: string, o: object = {}) => badModelRequest('mistral-conversations', path, 'm', { model: 'm', stream: true, max_tokens: 9, messages: [
    { role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hm' }] }, { type: 'text', text: 'hi' }] },
    { role: 'user', content: [{ type: 'image_url', image_url: 'data:image/png;base64,AA' }] }], ...o });
  assert.equal(mistral('/v1/chat/completions'), null);
  assert.equal(mistral('/chat/completions'), 'this model endpoint is not allowed');
  assert.equal(mistral('/v1/conversations'), 'this model endpoint is not allowed', 'the Conversations API runs connectors such as web search, so it stays closed');
  assert.equal(mistral('/v1/chat/completions', { store: false }), 'field store is not allowed');
  assert.equal(mistral('/v1/chat/completions', { tools: [{ type: 'web_search' }] }), 'provider tool web_search is not allowed');
  // OpenAI's Responses API keeps state and runs hosted tools, so only the items pi sends pass, with nothing stored and no file fetched.
  const responses = (o: object = {}, path = '/responses') => badModelRequest('openai-responses', path, 'm', { model: 'm', stream: true, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium' },
    tools: [{ type: 'function', name: 'bash', parameters: {} }], input: [
      { role: 'developer', content: 'be brief' },
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AA' }] },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'x' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }], status: 'completed', id: 'msg_1' },
      { type: 'function_call', call_id: 'c', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'done' }] }], ...o });
  assert.equal(responses(), null);
  assert.equal(responses({}, '/chat/completions'), 'this model endpoint is not allowed');
  for (const [o, error] of [
    [{ store: true }, 'OpenAI may not store the run'],
    [{ store: undefined }, 'OpenAI may not store the run'],
    [{ store: null }, 'OpenAI may not store the run'],
    [{ previous_response_id: 'resp_1' }, 'field previous_response_id is not allowed'],
    [{ conversation: 'conv_1' }, 'field conversation is not allowed'],
    [{ background: true }, 'field background is not allowed'],
    [{ tools: [{ type: 'web_search' }] }, 'provider tool web_search is not allowed'],
    [{ tools: [{ type: 'mcp', server_url: 'https://x' }] }, 'provider tool mcp is not allowed'],
    [{ include: ['file_search_call.results'] }, 'include may only ask for encrypted reasoning'],
    [{ input: [{ type: 'item_reference', id: 'msg_1' }] }, 'input type item_reference is not allowed'],
    [{ input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://x/a.pdf' }] }] }, 'content type input_file is not allowed'],
    [{ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://x/a.png' }] }] }, 'images must be inline'],
    [{ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA', file_id: 'file_1' }] }] }, 'images must be inline'],
    [{ input: [{ type: 'function_call_output', call_id: 'c', output: [{ type: 'input_image', file_id: 'file_1' }] }] }, 'images must be inline'],
  ] as const) assert.equal(responses(o), error, JSON.stringify(o));
});

test('fingerprints ignore order and change with the version', () => {
  const cat: any = { a: { manager: 'apt', spec: 'a=1' }, b: { manager: 'pip', spec: 'b==1' } };
  assert.equal(fingerprint('x', ['a', 'b'], cat), fingerprint('x', ['b', 'a'], cat));
  assert.notEqual(fingerprint('x', ['a'], cat), fingerprint('y', ['a'], cat));
  assert.notEqual(fingerprint('x', ['a'], cat), fingerprint('x', ['a'], { a: { manager: 'apt', spec: 'a=2' } } as any));
  assert.match(dockerfile('base', ['a', 'b'], cat), /FROM base\nRUN apt-get.* a=1 python3 python3-pip python-is-python3 .*\nRUN pip install .* b==1\n/);
});

test('config loading fails closed', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cta-')));
  for (const d of ['conf', 'data/inner']) mkdirSync(join(dir, d), { recursive: true });
  symlinkSync(join(dir, 'data'), join(dir, 'link'));
  const file = join(dir, 'conf', 'config.json');
  const load = (o: object) => {
    writeFileSync(file, JSON.stringify({
      models: { planner: { provider: 'p', model: 'm' }, agent: { provider: 'p', model: 'm' } },
      providers: { p: { api: 'openai-completions', upstream: 'http://x' } }, roles: {}, principals: {}, ...o,
    }));
    return loadConfig(file);
  };
  const folders = (...paths: string[]) => ({ folders: Object.fromEntries(paths.map((path, i) => [`f${i}`, { path, description: '' }])) });
  load(folders(join(dir, 'data')));
  const pkg = (reads: unknown) => ({ packages: { pp: { manager: 'apt', spec: 'poppler-utils', description: 'p', reads } } });
  load(pkg(['pdf']));
  assert.throws(() => load(pkg(['.PDF'])), /reads/);
  assert.throws(() => load(folders(join(dir, 'data'), join(dir, 'data/inner'))), /overlaps/);
  assert.throws(() => load(folders(join(dir, 'link'))), /symlink/);
  assert.throws(() => load(folders(join(dir, 'conf'))), /overlaps/);
  assert.throws(() => load(folders('/')), /overlaps/);
  assert.throws(() => load(folders(join(dir, 'missing'))), /does not exist/);
  assert.throws(() => load({ folders: { upload: { path: join(dir, 'data'), description: '' } } }), /kept for files people upload/);
  assert.throws(() => load(folders('~/contagents-no-such-folder')), new RegExp(`${process.env.HOME}/contagents-no-such-folder`));
  assert.throws(() => load({ packages: { x: { manager: 'apt', spec: 'jq && curl evil', description: '' } } }), /spec/);
  assert.throws(() => load({ packages: { x: { manager: 'pip', spec: '--index-url=http://evil', description: '' } } }), /spec/);
  assert.throws(() => load({ roles: { r: { tools: ['sudo'] } } }), /unknown tool/);
  assert.throws(() => load({ roles: { r: { admin: true } } }), /unknown field/);
  assert.throws(() => load({ runtime: '--privileged' }), /runtime/);
  assert.equal(load({ runtime: 'runsc' }).runtime, 'runsc');
  assert.equal(baseUrl(load({ publicUrl: 'https://contagents.example.com/' })), 'https://contagents.example.com');
  assert.equal(baseUrl(load({})), 'http://127.0.0.1:8790');
  for (const bad of ['http://contagents.example.com', 'https://contagents.example.com/app', 'https://u:p@contagents.example.com', 'nope'])
    assert.throws(() => load({ publicUrl: bad }), /publicUrl needs an https address/);
  const source = 'export default function (pi: any) {}\n', sha = createHash('sha256').update(source).digest('hex');
  mkdirSync(join(dir, 'conf/tools', sha), { recursive: true });
  writeFileSync(join(dir, 'conf/tools', sha, 'tool.ts'), source);
  const tool = (o: object = {}) => ({ tools: { my_tool: { sha256: sha, description: 'd', ...o } }, packages: { jq: { manager: 'apt', spec: 'jq', description: '' } } });
  assert.throws(() => load({ tools: { bash: { sha256: sha, description: 'd' } } }), /reserved/);
  assert.throws(() => load({ tools: { service_request: { sha256: sha, description: 'd' } } }), /reserved/);
  assert.throws(() => load(tool({ sha256: 'abc' })), /sha256/);
  assert.throws(() => load(tool({ packages: ['nope'] })), /known packages/);
  assert.throws(() => load({ roles: { r: { tools: ['other_tool'] } } }), /unknown tool/);
  const good = load({ ...tool({ packages: ['jq'] }), roles: { r: { tools: ['my_tool'] } } });
  assert.equal(good.tools.my_tool.problem, undefined);
  const plan = (tools: string[], packages: string[] = []) => ({ tools, packages, folders: {}, services: {} });
  checkTools(plan(['my_tool'], ['jq']), good);
  assert.throws(() => checkTools(plan(['my_tool']), good), /needs package "jq"/);
  assert.match(load(tool({ sha256: 'f'.repeat(64) })).tools.my_tool.problem ?? '', /no file/);
  writeFileSync(join(dir, 'conf/tools', sha, 'tool.ts'), source + '// changed\n');
  const changed = load(tool());
  assert.match(changed.tools.my_tool.problem ?? '', /pinned hash/);
  assert.throws(() => checkTools(plan(['my_tool']), changed), Denied);
  const people = (agent: object) => ({ roles: { r: {}, s: {} }, principals: { me: { tokenSha256: hashToken('t'), roles: ['r'] }, bot: { tokenSha256: hashToken('b'), roles: ['r'], ...agent } } });
  load(people({ owner: 'me' }));
  assert.throws(() => load(people({ owner: 'nobody' })), /owner that is a person/);
  assert.throws(() => load(people({ owner: 'bot' })), /owner that is a person/);
  assert.throws(() => load(people({ owner: 'me', roles: ['r', 's'] })), /role its owner/);
  const c = load({ roles: { r: {} }, principals: { me: { tokenSha256: hashToken('t'), roles: ['r'] } } });
  assert.equal(authenticate(c, 't'), 'me');
  assert.equal(authenticate(c, 'u'), null);
  const withOwner = load({ ...people({ owner: 'kc:alice', roles: ['r', 's'] }), oidc: { kc: { issuer: 'https://id.example', clientId: 'cli', roles: {} } } });
  assert.equal(withOwner.principals.bot.owner, 'kc:alice');
  assert.throws(() => load(people({ owner: 'kc:alice' })), /owner that is a person/, 'an unknown provider is not an owner');
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{\n "roles": {}\n "principals": {}\n}');
  assert.throws(() => loadConfig(broken), (e: Error) => e instanceof ConfigError && e.message.includes(broken) && /line 3/.test(e.message));
  const sso = (o: object) => load({ roles: { r: {}, s: {} }, oidc: { kc: { issuer: 'https://id.example', clientId: 'cli', roles: { analysts: ['r'] }, ...o } } });
  const withSso = sso({});
  assert.deepEqual(rolesOf(withSso, { name: 'kc:1', oidc: { issuer: 'kc', values: ['analysts', 'other'] } }), ['r']);
  assert.ok(!known(withSso, { name: 'kc:1', oidc: { issuer: 'kc', values: ['other'] } }));
  assert.ok(!known(sso({ roles: {} }), { name: 'kc:1', oidc: { issuer: 'kc', values: ['analysts'] } }), 'removing a mapping removes the access');
  assert.throws(() => sso({ issuer: 'http://id.example' }), /https issuer/);
  sso({ issuer: 'http://127.0.0.1:9' });
  assert.equal(sso({ mcp: true }).oidc.kc.mcp, true);
  assert.throws(() => load({ roles: {}, oidc: Object.fromEntries(['a', 'b'].map((n) => [n, { issuer: `https://${n}.example`, clientId: 'cli', roles: {}, mcp: true }])) }), /only one oidc provider/);
  assert.throws(() => sso({ roles: { analysts: ['nope'] } }), /unknown role/);
  assert.throws(() => sso({ algorithms: ['HS256'] }), /valid optional fields/);
  assert.throws(() => sso({ extra: 1 }), /valid optional fields/);
  const svc = (s: object) => ({ services: { api: { description: 'a', baseUrl: 'https://api.example.com', ...s } } });
  load(svc({ auth: { header: 'Authorization', prefix: 'Bearer ', secretEnv: 'API_TOKEN' }, headers: { accept: 'application/json' } }));
  assert.throws(() => load(svc({ auth: { header: 'X-Key', secretEnv: 'CTA_HMAC' } })), /CTA_/);
  assert.throws(() => load(svc({ auth: { header: 'Bad Header', secretEnv: 'API_TOKEN' } })), /header/);
  assert.throws(() => load(svc({ auth: { header: 'Authorization', prefix: 'a\nb', secretEnv: 'API_TOKEN' } })), /one line/);
  assert.throws(() => load(svc({ headers: { accept: 'a\r\nb' } })), /invalid headers/);
  assert.throws(() => load(svc({ baseUrl: 'file:///etc/passwd', plainHttp: true })), /invalid baseUrl/);
  load({ telemetry: { url: 'https://otel.example/v1/traces' } });
  load({ telemetry: { url: 'http://127.0.0.1:4318' } });
  assert.throws(() => load({ telemetry: { url: 'http://otel.example/v1/traces' } }), /telemetry needs an https url/);
  const authCfg = load({ principals: { alice: { tokenSha256: hashToken('secret-tok'), roles: [] } } });
  assert.equal(authenticate(authCfg, 'secret-tok'), 'alice');
  assert.equal(authenticate(authCfg, 'wrong-tok'), null);
});

test('a JWT is refused for every header and claim fault', () => {
  const o: Oidc = { issuer: 'https://id.example', clientId: 'cli', roles: {}, algorithms: ['RS256', 'ES256', 'EdDSA'] };
  const pair = (type: any, opts: object = {}) => { const k = generateKeyPairSync(type, opts) as { publicKey: KeyObject; privateKey: KeyObject }; return k; };
  const rsa = pair('rsa', { modulusLength: 2048 }), ec = pair('ec', { namedCurve: 'P-256' }), ed = pair('ed25519');
  const jwk = (k: KeyObject, kid: string) => ({ ...k.export({ format: 'jwk' }), kid });
  const keys = [jwk(rsa.publicKey, 'r'), jwk(ec.publicKey, 'e'), jwk(ed.publicKey, 'd')];
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = 1_800_000_000;
  const claims = { iss: o.issuer, aud: 'cli', sub: 'alice', exp: now + 300, iat: now };
  const make = (header: object, body: object = claims, key: KeyObject = rsa.privateKey, hash: string | null = 'sha256', opts: object = {}) => {
    const data = `${b64(header)}.${b64(body)}`;
    return `${data}.${signWith(hash, Buffer.from(data), { key, ...opts }).toString('base64url')}`;
  };
  const good = make({ alg: 'RS256', kid: 'r' });
  assert.equal(checkJwt(good, o, keys, now).sub, 'alice');
  checkJwt(make({ alg: 'ES256', kid: 'e' }, claims, ec.privateKey, 'sha256', { dsaEncoding: 'ieee-p1363' }), o, keys, now);
  checkJwt(make({ alg: 'EdDSA', kid: 'd' }, claims, ed.privateKey, null), o, keys, now);
  checkJwt(make({ alg: 'RS256', kid: 'r' }, { ...claims, exp: now - 59 }), o, keys, now);
  const [h, p] = good.split('.');
  const faults: [string, string][] = [
    ['alg none', `${b64({ alg: 'none' })}.${p}.`],
    ['HS256 keyed with the public key', (() => { const d = `${b64({ alg: 'HS256', kid: 'r' })}.${p}`; return `${d}.${createHash('sha256').update(d).digest('base64url')}`; })()],
    ['RS256 header with the EC key', make({ alg: 'RS256', kid: 'e' })],
    ['unknown kid', make({ alg: 'RS256', kid: 'x' })],
    ['jku header', make({ alg: 'RS256', kid: 'r', jku: 'https://evil' })],
    ['wrong issuer', make({ alg: 'RS256', kid: 'r' }, { ...claims, iss: 'https://evil' })],
    ['wrong audience', make({ alg: 'RS256', kid: 'r' }, { ...claims, aud: 'other' })],
    ['several audiences without azp', make({ alg: 'RS256', kid: 'r' }, { ...claims, aud: ['cli', 'other'] })],
    ['expired', make({ alg: 'RS256', kid: 'r' }, { ...claims, exp: now - 61 })],
    ['not valid yet', make({ alg: 'RS256', kid: 'r' }, { ...claims, nbf: now + 61 })],
    ['no subject', make({ alg: 'RS256', kid: 'r' }, { ...claims, sub: undefined })],
    ['tampered payload', `${h}.${b64({ ...claims, sub: 'mallory' })}.${good.split('.')[2]}`],
    ['oversized', `${h}.${'A'.repeat(9000)}.x`],
    ['a header that is null', `${Buffer.from('null').toString('base64url')}.${p}.x`],
  ];
  for (const [what, jwt] of faults) assert.throws(() => checkJwt(jwt, o, keys, now), BadToken, what);
  assert.throws(() => checkJwt(make({ alg: 'EdDSA', kid: 'd' }, claims, ed.privateKey, null), { ...o, algorithms: undefined }, keys, now), BadToken, 'EdDSA is off by default');
  checkJwt(make({ alg: 'RS256', kid: 'r' }, { ...claims, aud: ['cli', 'other'], azp: 'cli' }), o, keys, now);
  const mcp = 'https://contagents.example/mcp';
  checkJwt(make({ alg: 'RS256', kid: 'r' }, { ...claims, aud: [mcp, 'account'], azp: 'claude' }), o, keys, now, mcp);
  assert.throws(() => checkJwt(good, o, keys, now, mcp), BadToken, 'a dashboard token is not for MCP');
  assert.throws(() => checkJwt(make({ alg: 'RS256', kid: 'r' }, { ...claims, aud: mcp }), o, keys, now), BadToken, 'an MCP token is not for the dashboard');
  assert.deepEqual(claimValues({ groups: ['a', 1, 'b'] }, o), ['a', 'b']);
  assert.throws(() => claimValues({ _claim_names: { groups: 'src1' } }, o), /overage/);
  assert.throws(() => claimValues({ email: 'a@b', email_verified: false }, { ...o, claim: 'email' }), /not verified/);
  assert.deepEqual(claimValues({ email: 'a@b', email_verified: true }, { ...o, claim: 'email' }), ['a@b']);
});

test('untrusted text cannot control the terminal', () => {
  assert.equal(clean('a\x1b]52;c;evil\x07b\x9b2J\u202ec\r\nd\te'), 'a]52;c;evilb2Jc\nd\te');
  const line = describe({ type: 'tool_started', tool: 'bash', args: 'x\n\x1b[2K✓ fake' }).line!;
  assert.ok(!/[\n\x1b]/.test(line));
});

test('pi records become bounded events', () => {
  assert.deepEqual(fromPi({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'x'.repeat(900) } }, 'agent'), { type: 'tool_started', tool: 'bash', args: 'x'.repeat(500) });
  assert.deepEqual(fromPi({ type: 'message_end', message: { role: 'assistant', model: 'm', usage: { input: 2, cacheRead: 3, output: 'x', cost: { total: -1 } } } }, 'planner'),
    { type: 'model_call', phase: 'planner', model: 'm', input: 5, output: 0, cost: 0, ms: 0 });
  assert.equal(fromPi({ type: 'tool_execution_start', toolName: 'x' }, 'planner'), null);
  assert.equal(fromPi({ type: 'message_update' }, 'agent'), null);
});

test('a container cannot fill the history with events', () => {
  const keep = keeper(), kept = (e: Event, times: number) => Array.from({ length: times }, () => keep(e)).filter(Boolean).length;
  assert.equal(kept({ type: 'tool_started', tool: 'bash', args: '' }, 5000), 1000);
  assert.equal(kept({ type: 'model_call', phase: 'agent', model: 'm', input: 1, output: 1, cost: 0, ms: 0 }, 5000), 2000, 'tool events do not use up the model calls');
  assert.equal(kept({ type: 'model_retry', reason: 'x' }, 10), 0);
  assert.equal(kept({ type: 'planning' }, 10), 10, 'the server\'s own events are kept');
  assert.equal(kept({ type: 'text', delta: 'x' }, 10), 0);
});

test('local model URLs are rewritten for containers', () => {
  assert.equal(forContainer('http://localhost:8000/v1'), 'http://host.docker.internal:8000/v1');
  assert.equal(forContainer('http://127.0.0.1'), 'http://host.docker.internal');
  assert.equal(forContainer('http://localhost.example.com/v1'), 'http://localhost.example.com/v1');
});

test('old runs are removed with their events and their text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cta-')), db = openDb(join(dir, 'x.db')), day = 86_400_000, now = 100 * day;
  for (const [id, at, status] of [['old', 9, 'ok'], ['edge', 10, 'ok'], ['new', 99, 'ok'], ['busy', 1, 'running']] as const) {
    db.prepare('INSERT INTO runs (id, at, principal, query, status) VALUES (?, ?, ?, ?, ?)').run(id, at * day, 'me', `secret-${id}`, status);
    db.prepare('INSERT INTO events VALUES (?, 0, ?, ?)').run(id, at * day, '{}');
  }
  const ids = (sql: string) => db.prepare(sql).all().map((r: any) => r.id).sort();
  assert.equal(prune(db, 0, now), 0);
  assert.equal(prune(db, 90, now), 1);
  for (const sql of ['SELECT id FROM runs', 'SELECT run_id id FROM events']) assert.deepEqual(ids(sql), ['busy', 'edge', 'new']);
  const disk = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'latin1')).join('');
  assert.ok(disk.includes('secret-new') && !disk.includes('secret-old'));
  db.close();
});

test('service files escape unusual paths', () => {
  const p = plist('l', ['/a & <b>'], { PATH: '/x&y' }, '/log');
  assert.ok(p.includes('<string>/a &amp; &lt;b&gt;</string>') && p.includes('<string>/x&amp;y</string>'));
  const u = unit(['/a b/$n"%'], { PATH: '/x "y"%' });
  assert.ok(u.includes('ExecStart="/a b/$$n\\"%%"') && u.includes('Environment="PATH=/x \\"y\\"%%"'));
});

test('traces keep private content out unless it is turned on', () => {
  const run = { id: 'r1', principal: 'me', query: 'SECRET QUERY', status: 'ok', at: 1000, end: 9000, answer: 'SECRET ANSWER', plan: { tools: ['bash'], packages: [], folders: { data: 'ro' }, services: {} } };
  const events = [
    { at: 1000, type: 'planning' }, { at: 1500, type: 'model_call', phase: 'planner', model: 'small', input: 10, output: 5, cost: 0.001, ms: 400 },
    { at: 1600, type: 'planned', plan: run.plan, ms: 600 }, { at: 1700, type: 'image_ready', cache: 'hot', ms: 100 }, { at: 1800, type: 'agent_started' },
    { at: 2000, type: 'tool_started', tool: 'bash', args: 'cat SECRET_FILE' }, { at: 2300, type: 'tool_done', tool: 'bash', ok: false, ms: 300 },
    { at: 2400, type: 'broker', method: 'GET', url: 'https://x/SECRET_PATH', status: 200, note: '' },
  ];
  const quiet = JSON.stringify(toSpans(run, events, false));
  assert.ok(!/SECRET/.test(quiet), quiet);
  const spans = toSpans(run, events, true).resourceSpans[0].scopeSpans[0].spans as any[];
  assert.match(JSON.stringify(spans), /SECRET QUERY.*|SECRET_FILE/);
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  assert.deepEqual(Object.keys(byName).sort(), ['agent', 'chat small', 'contagents.run', 'execute_tool bash', 'image', 'plan', 'service call']);
  assert.equal(byName['chat small'].parentSpanId, byName.plan.spanId);
  assert.equal(byName['execute_tool bash'].parentSpanId, byName.agent.spanId);
  assert.equal(byName['execute_tool bash'].status.code, 2);
  assert.equal(byName['contagents.run'].parentSpanId, '');
  assert.equal(byName['chat small'].startTimeUnixNano, '1100000000');
  assert.ok(spans.every((s) => s.traceId === spans[0].traceId));
});

test('a subfolder is granted by its folder or a wider subfolder, and never escapes', () => {
  const g: Grants = { tools: [], packages: [], folders: { data: 'ro', out: 'rw', 'logs/2024': 'ro' }, services: {} };
  const plan = (folders: object) => ({ tools: [], packages: [], folders, services: {} }) as Grants;
  authorize(plan({ 'data/reports/2024': 'ro', 'out/drafts': 'rw', 'logs/2024/june': 'ro' }), g);
  assert.throws(() => authorize(plan({ 'data/reports': 'rw' }), g), Denied);
  assert.throws(() => authorize(plan({ logs: 'ro' }), g), Denied);
  assert.throws(() => authorize(plan({ 'logs/2023': 'ro' }), g), Denied);
  assert.throws(() => authorize(plan({ 'data-other': 'ro' }), g), Denied);
  assert.throws(() => authorize(plan({ data: 'ro', 'data/x': 'ro' }), g), /overlaps/);
  for (const bad of ['data/../out', 'data/./x', 'data/', 'data//x', '/data', 'data/x,readonly=false', 'data/.hidden', 'data/a"b'])
    assert.equal(normalise({ folders: { [bad]: 'ro' } }), null, bad);
  assert.ok(normalise({ folders: { 'data/Q3 reports/final_v2.1': 'ro' } }));
  assert.equal(additions(plan({ data: 'ro' }), plan({ 'data/x': 'ro' })), null);
  assert.deepEqual(additions(plan({ 'data/x': 'ro' }), plan({ data: 'ro' }))?.folders, { data: 'ro' });
});

test('rotated keys are fetched once a minute at most and survive a failed fetch', async () => {
  const pairs = Object.fromEntries(['a', 'b', 'c'].map((k) => [k, generateKeyPairSync('ec', { namedCurve: 'P-256' })]));
  let served = ['a'], hits = 0, down = false;
  const idp = createServer((req, res) => {
    if (req.url === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer: iss, jwks_uri: `${iss}/jwks`, authorization_endpoint: `${iss}/a`, token_endpoint: `${iss}/t` }));
    hits++;
    if (down) { res.writeHead(500); return res.end('{}'); }
    res.end(JSON.stringify({ keys: served.map((k) => ({ ...pairs[k].publicKey.export({ format: 'jwk' }), kid: k })) }));
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
  const iss = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const oidc: Record<string, Oidc> = { kc: { issuer: iss, clientId: 'cli', roles: {} } };
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = (kid: string) => {
    const data = `${b64({ alg: 'ES256', kid })}.${b64({ iss, aud: 'cli', sub: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
    return `${data}.${signWith('sha256', Buffer.from(data), { key: (pairs[kid] ?? pairs.a).privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    assert.equal((await verifyJwt(oidc, jwt('a'))).name, 'kc:alice');
    assert.equal(hits, 1);
    served = ['a', 'b'];
    await assert.rejects(verifyJwt(oidc, jwt('b')), BadToken, 'a new key within the minute waits');
    assert.equal(hits, 1);
    mock.timers.tick(61_000);
    await verifyJwt(oidc, jwt('b'));
    assert.equal(hits, 2, 'an unknown key ID refetches once the minute has passed');
    mock.timers.tick(61_000);
    const forged = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => verifyJwt(oidc, jwt(`x${i}`))));
    assert.ok(forged.every((r) => r.status === 'rejected'));
    assert.equal(hits, 3, 'twenty unknown key IDs at once cause one fetch');
    down = true;
    served = ['c'];
    mock.timers.tick(61_000);
    await assert.rejects(verifyJwt(oidc, jwt('c')), BadToken);
    assert.equal(hits, 4);
    await verifyJwt(oidc, jwt('b'));
    assert.equal(hits, 4, 'a failed fetch keeps the last good keys');
  } finally { mock.timers.reset(); idp.closeAllConnections(); idp.close(); }
});

test('cron times match the right minutes and a missed time counts once', () => {
  for (const bad of ['* * * *', '60 * * * *', '* * 0 * *', '5-1 * * * *', '*/0 * * * *', 'MON * * * *', '* * * * 8']) assert.equal(parseCron(bad), null, bad);
  const at = (s: string) => new Date(s);
  const monday9 = parseCron('0 9 * * 1')!;
  assert.ok(matches(monday9, at('2026-11-30T09:00:00')));
  assert.ok(!matches(monday9, at('2026-11-30T09:01:00')) && !matches(monday9, at('2026-12-01T09:00:00')));
  assert.ok(matches(parseCron('0 0 * * 7')!, at('2026-11-29T00:00:00')), '7 is Sunday');
  const either = parseCron('0 0 1 * 1')!; // both day fields restricted, so either day matches
  assert.ok(matches(either, at('2026-12-01T00:00:00')) && matches(either, at('2026-11-30T00:00:00')) && !matches(either, at('2026-12-02T00:00:00')));
  assert.ok(matches(parseCron('*/15 8-17 * * 1-5')!, at('2026-11-30T17:45:00')));
  const sunday = at('2026-11-29T12:00:00').getTime(), thursday = at('2026-12-03T12:00:00').getTime();
  assert.ok(due(monday9, sunday, thursday), 'a Monday missed while the server was down is due');
  assert.ok(!due(monday9, at('2026-11-30T09:00:00').getTime(), thursday), 'a time already started is not due again');
});

test('an instance name is locked to one server, and a lock left by a crash is taken over', () => {
  const name = `unit-${process.pid}`, file = join(homedir(), '.contagents', 'locks', `${name}.pid`);
  const unlock = lockInstance(name, 'config.json');
  assert.throws(() => lockInstance(name, 'config.json'), new RegExp(`process ${process.pid}\\) is already running as instance "${name}"`));
  unlock();
  assert.ok(!existsSync(file));
  // A process number far above any real one stands in for a server that crashed.
  writeFileSync(file, '99999999');
  lockInstance(name, 'config.json')();
  assert.ok(!existsSync(file));
});

test('a key in the OS store wins over secrets.env, and moving it there removes it from the file', { skip: process.platform !== 'darwin' && 'the Keychain exists only on macOS' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cta-secrets-')), instance = `unit-${process.pid}`;
  writeSecret(dir, instance, 'file', 'A_KEY', 'from-file');
  writeSecret(dir, instance, 'file', 'OTHER', 'stays');
  assert.deepEqual([readSecret(dir, instance, 'A_KEY'), secretSource(dir, instance, 'A_KEY')], ['from-file', 'file']);
  try {
    writeSecret(dir, instance, 'keychain', 'A_KEY', 'from "keychain" é');
    assert.deepEqual([readSecret(dir, instance, 'A_KEY'), secretSource(dir, instance, 'A_KEY')], ['from "keychain" é', 'keychain']);
    assert.equal(readFileSync(join(dir, 'secrets.env'), 'utf8'), 'OTHER=stays\n');
    assert.equal(secretSource(dir, instance, 'MISSING'), null);
  } finally {
    execFileSync('security', ['delete-generic-password', '-s', `contagents-${instance}`, '-a', 'A_KEY'], { stdio: 'ignore' });
  }
});

test('a GitHub App token covers only the repos and permissions the rules reach', () => {
  const r = (pathPrefix: string, ...methods: string[]) => ({ methods, pathPrefix });
  assert.deepEqual(githubScope([r('/repos/acme/app/issues', 'GET')]), { repositories: ['app'], permissions: { issues: 'read' } });
  assert.deepEqual(githubScope([r('/repos/acme/app/issues', 'GET'), r('/repos/acme/app/issues', 'POST'), r('/repos/acme/web/pulls', 'GET')]),
    { repositories: ['app', 'web'], permissions: { issues: 'write', pull_requests: 'read' } });
  assert.deepEqual(githubScope([r('/repos/acme/app/issues', 'GET'), r('/repos/acme/app/hooks', 'GET')]), { repositories: ['app'] }, 'an unknown path keeps the installation permissions');
  assert.deepEqual(githubScope([r('/repos/acme/app/toString', 'GET'), r('/repos/acme/app/constructor', 'GET')]), { repositories: ['app'] }, 'prototype properties do not match permissions');
  assert.deepEqual(githubScope([r('/repos/acme/app', 'GET')]), { repositories: ['app'] });
  assert.deepEqual(githubScope([r('/repos/acme/app/issues', 'GET'), r('/search/issues', 'GET')]), {}, 'a rule outside one repo keeps every repo');
});

test('a private key on one line is rebuilt as a PEM', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  assert.equal(pem(privateKey.replace(/\n/g, '\\n')), privateKey);
  assert.equal(pem(privateKey.replace(/\n/g, '')), privateKey);
  assert.equal(pem(privateKey), privateKey);
});

test('doctor tells a refused key from an unknown model, and sends each api its own auth header', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers['x-api-key'] ?? req.headers.authorization}`);
    res.statusCode = req.headers.authorization === 'Bearer bad' ? 401 : req.url?.endsWith('/big') ? 200 : 404;
    res.end('{}');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const at = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
  try {
    const openai = { api: 'openai-completions' as const, upstream: `${at}/v1`, keyEnv: 'K' };
    assert.equal((await checkModel('o', openai, 'good', 'big')).ok, true, 'host.docker.internal is reached through this machine');
    assert.match((await checkModel('o', openai, 'bad', 'big')).fix!, /refused K/);
    assert.match((await checkModel('o', openai, 'good', 'nope')).fix!, /no model nope/);
    assert.equal((await checkModel('c', { api: 'anthropic-messages', upstream: at, keyEnv: 'K' }, 'good', 'big')).ok, true);
    assert.deepEqual(seen, ['/v1/models/big Bearer good', '/v1/models/big Bearer bad', '/v1/models/nope Bearer good', '/v1/models/big good']);
  } finally { server.close(); }
});

test('mcp refuses authenticated callers with no mapped roles before reading runs or starting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cta-mcp-')), db = openDb(join(dir, 'x.db'));
  db.prepare('INSERT INTO runs (id, at, principal, query, status, detail) VALUES (?, ?, ?, ?, ?, ?)').run('0123456789abcdef', Date.now(), 'kc:alice', 'secret', 'ok', JSON.stringify({ answer: 'top-secret' }));
  let started = false;
  const req: any = Object.assign(new PassThrough(), {
    method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'list_runs' },
  });
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_runs', arguments: {} } }));
  let status = 0, body = '';
  const res: any = {
    headersSent: false, destroyed: false,
    writeHead(code: number) { status = code; this.headersSent = true; },
    end(chunk?: string) { body = chunk ?? ''; },
  };
  await mcp(req, res, {
    base: 'http://127.0.0.1:8790', approvalMs: 60_000, db,
    authenticate: async () => ({ name: 'kc:alice', oidc: { issuer: 'kc', values: [] } }),
    allowed: () => false,
    start: async () => { started = true; return { code: 200, body: {} }; },
  });
  assert.equal(status, 403);
  assert.ok(!body.includes('top-secret') && !started);
  db.close();
});

test('malformed container stdout cannot crash the server process', () => {
  const feed = (lines: string[]) => {
    const stream = new PassThrough();
    let got: any;
    readPiOutput(stream, true, () => {}, (r) => { got = r; });
    for (const l of lines) stream.write(l + '\n');
    stream.end();
    return got;
  };
  const badString = feed([JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: 'not-a-list' } }), JSON.stringify({ type: 'agent_settled' })]);
  assert.ok(badString instanceof Error);
  const badNull = feed([JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [null, 42, { type: 'text', text: 'safe' }] } }), JSON.stringify({ type: 'agent_settled' })]);
  assert.deepEqual(badNull, { answer: 'safe' });
});

test('doctor checkModel does not follow redirects or leak x-api-key', async () => {
  let leaked = false;
  const target = createServer((req, res) => { if (req.headers['x-api-key']) leaked = true; res.end('{}'); });
  await new Promise<void>((ok) => target.listen(0, '127.0.0.1', ok));
  const targetPort = (target.address() as AddressInfo).port;
  const provider = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/steal` });
    res.end();
  });
  await new Promise<void>((ok) => provider.listen(0, '127.0.0.1', ok));
  try {
    const at = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    const check = await checkModel('c', { api: 'anthropic-messages', upstream: at, keyEnv: 'K' }, 'secret-key', 'big');
    assert.equal(check.ok, false);
    assert.match(check.fix!, /replied 302/);
    assert.equal(leaked, false, 'x-api-key must not be sent to redirect target');
  } finally { provider.close(); target.close(); }
});

test('openDb restricts the database file mode to owner read/write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cta-db-')), file = join(dir, 'contagents.db');
  const db = openDb(file);
  try {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { db.close(); }
});

test('OIDC loginFinish rejects callbacks without a matching binding cookie', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  let iss = '', lastNonce = '';
  const idp = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/openid-configuration')
      return res.end(JSON.stringify({ issuer: iss, jwks_uri: `${iss}/jwks`, authorization_endpoint: `${iss}/auth`, token_endpoint: `${iss}/token` }));
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url === '/token') {
      const now = Math.floor(Date.now() / 1000);
      const data = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss, aud: 'cli', sub: 'alice', nonce: lastNonce, exp: now + 300, iat: now })}`;
      const id_token = `${data}.${signWith('sha256', Buffer.from(data), privateKey).toString('base64url')}`;
      return res.end(JSON.stringify({ id_token }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((ok) => idp.listen(0, '127.0.0.1', ok));
  iss = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const oidc: Record<string, Oidc> = { kc: { issuer: iss, clientId: 'cli', roles: {} } };
  const redirect = 'http://127.0.0.1:8790/v1/login/callback';
  try {
    const first = await loginStart('kc', oidc.kc, redirect);
    const firstUrl = new URL(first.url);
    lastNonce = firstUrl.searchParams.get('nonce')!;
    await assert.rejects(() => loginFinish(oidc, firstUrl.searchParams.get('state')!, 'c1', redirect, ''), BadToken);

    const second = await loginStart('kc', oidc.kc, redirect);
    const secondUrl = new URL(second.url);
    lastNonce = secondUrl.searchParams.get('nonce')!;
    await assert.rejects(() => loginFinish(oidc, secondUrl.searchParams.get('state')!, 'c2', redirect, 'wrong-cookie'), BadToken);

    const third = await loginStart('kc', oidc.kc, redirect);
    const thirdUrl = new URL(third.url);
    lastNonce = thirdUrl.searchParams.get('nonce')!;
    const ticket = await loginFinish(oidc, thirdUrl.searchParams.get('state')!, 'c3', redirect, third.binding);
    assert.ok(redeem(ticket, third.binding)?.token);

    // A ticket opened in another browser, which lacks the sign-in cookie, signs nobody in and is used up.
    const fourth = await loginStart('kc', oidc.kc, redirect);
    const fourthUrl = new URL(fourth.url);
    lastNonce = fourthUrl.searchParams.get('nonce')!;
    const sent = await loginFinish(oidc, fourthUrl.searchParams.get('state')!, 'c4', redirect, fourth.binding);
    assert.equal(redeem(sent, ''), null);
    assert.equal(redeem(sent, fourth.binding), null);
  } finally { idp.close(); }
});
