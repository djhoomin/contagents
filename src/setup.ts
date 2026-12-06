import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { checkConfig, checkDocker, report } from './doctor.ts';
import { docker } from './docker.ts';
import { configPath, home } from './home.ts';
import { secretSource, storeName, storeProblem, writeSecret } from './secrets.ts';
import { ROOT } from './images.ts';
import { hashToken, loadConfig, type Provider } from './policy.ts';

async function ask(question: string, fallback = '', secret = false): Promise<string> {
  if (!process.stdin.isTTY) return fallback;
  let muted = false;
  const output = new Writable({ write(chunk, _enc, done) { if (!muted) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  rl.on('SIGINT', () => { console.log('\nSetup stopped. Run it again to continue.'); process.exit(130); });
  try {
    const pending = rl.question(`${question}${fallback && !secret ? ` [${fallback}]` : ''} `);
    muted = secret;
    const answer = (await pending).trim();
    if (secret) process.stdout.write('\n');
    return answer || fallback;
  } finally { rl.close(); }
}
// A container cannot use the host's own localhost.
export const forContainer = (url: string) => url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/, '$1host.docker.internal');

// Hosted providers that were checked with a real key. Any other OpenAI-compatible API can be named in the config file.
const PRESETS: Record<string, Provider> = {
  claude: { api: 'anthropic-messages', upstream: 'https://api.anthropic.com', keyEnv: 'ANTHROPIC_API_KEY' },
  openai: { api: 'openai-responses', upstream: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  mistral: { api: 'mistral-conversations', upstream: 'https://api.mistral.ai', keyEnv: 'MISTRAL_API_KEY' },
};

// Replaces the file in one step, so a running server never reads half of it.
function save(file: string, text: string) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

// Safe to run again. It fills in what is missing and never replaces a config or a key.
export async function setup(): Promise<boolean> {
  console.log('Checking this machine.');
  if (!report(await checkDocker())) { console.log('\nFix the items above, then run setup again.'); return false; }
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  chmodSync(home(), 0o700); // an existing folder keeps its mode otherwise, and the history is inside

  if (!existsSync(configPath())) {
    console.log(`\nCreating ${home()}.`);
    const c = JSON.parse(readFileSync(join(ROOT, 'config.example.json'), 'utf8'));
    const choice = (await ask(`Which model provider do you want, ${Object.keys(PRESETS).join(', ')} or local?`, 'claude')).toLowerCase();
    if (choice.startsWith('l')) {
      const url = await ask('What is the base URL of the OpenAI-compatible server?', 'http://localhost:8000/v1');
      const model = await ask('What is the model name?', 'qwen');
      c.providers.local.upstream = forContainer(url);
      c.models = { planner: { provider: 'local', model }, agent: { provider: 'local', model } };
    } else if (choice !== 'claude') {
      if (!Object.hasOwn(PRESETS, choice)) throw new Error(`there is no provider "${choice}"`);
      // Model names change too often for a default, so the provider's own list is the place to look.
      const model = await ask(`Which ${choice} model should the agent use? The provider's model list has the names.`);
      if (!model) throw new Error('a model name is needed');
      const planner = await ask('Which model should the planner use? A smaller, faster one is enough.', model);
      c.providers = { [choice]: PRESETS[choice], local: c.providers.local };
      c.models = { planner: { provider: choice, model: planner }, agent: { provider: choice, model } };
    }
    const folder = resolve((await ask('Which folder may agents read?', join(homedir(), 'contagents-data'))).replace(/^~(?=\/|$)/, homedir()));
    mkdirSync(folder, { recursive: true });
    c.folders.data = { path: realpathSync(folder), description: 'Documents and data' };
    // gVisor gives each agent its own kernel, so a kernel exploit stays inside the sandbox.
    if (/"runsc"/.test(await docker(['info', '-f', '{{json .Runtimes}}']).catch(() => ''))) c.runtime = 'runsc';
    else console.log('Docker has no gVisor runtime, so agents share its kernel. The README explains how to add it.');
    c.principals.me.roles = ['analyst']; // the GitHub role in the example needs editing first
    c.principals.me.admin = true; // the person who installs it runs the setup pages, so nobody needs to edit the file
    const pub = await ask('Which https address will teammates use? Leave it empty if only this machine uses Contagents.');
    if (pub) c.publicUrl = pub;
    // The OS store keeps keys out of a plain text file, so it is offered whenever this machine has one.
    const os = process.platform === 'darwin' ? 'keychain' : 'systemd';
    if (!storeProblem(os) && (await ask(`Where should keys be kept, ${os} or file?`, os)).toLowerCase().startsWith(os[0])) c.secretStore = os;
    writeFileSync(`${configPath()}.new`, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
    loadConfig(`${configPath()}.new`); // a bad answer stops here, before anything is kept
    renameSync(`${configPath()}.new`, configPath());
  } else console.log(`\nKeeping the config at ${configPath()}.`);

  const c = loadConfig(configPath());
  const secrets = join(home(), 'secrets.env');
  for (const key of new Set([c.models.planner, c.models.agent].map((m) => c.providers[m.provider].keyEnv))) {
    if (!key || secretSource(home(), c.instance, key)) continue;
    const value = await ask(`Paste ${key}. It is not shown.`, process.env[key] ?? '', true);
    if (!value) { console.log(`${key} is still missing. Run setup again to paste it.`); continue; }
    if (/\s/.test(value)) throw new Error(`${key} must not contain spaces`);
    writeSecret(home(), c.instance, c.secretStore, key, value);
    console.log(`Saved ${key} in ${storeName[c.secretStore]}.`);
  }
  if (existsSync(secrets)) chmodSync(secrets, 0o600);

  const tokenFile = join(home(), 'token');
  const saved = existsSync(tokenFile) ? hashToken(readFileSync(tokenFile, 'utf8').trim()) : '';
  if (!Object.values(c.principals).some((p) => p.tokenSha256 === saved)) {
    const names = Object.keys(c.principals);
    const name = names.length === 1 ? names[0] : await ask(`Which principal is this machine (${names.join(', ')})?`, names[0]);
    if (!Object.hasOwn(c.principals, name)) throw new Error(`there is no principal "${name}"`);
    const old = c.principals[name].tokenSha256;
    const fresh = /^0+$/.test(old);
    if (fresh || (await ask(`Principal ${name} already has a token. Replace it? The old one stops working.`, 'no')).toLowerCase().startsWith('y')) {
      const token = randomBytes(32).toString('base64url');
      const raw = JSON.parse(readFileSync(configPath(), 'utf8'));
      raw.principals[name].tokenSha256 = hashToken(token);
      save(tokenFile, token + '\n');
      save(configPath(), JSON.stringify(raw, null, 2) + '\n');
      console.log(`Saved a new token for ${name} in ${tokenFile}.`);
    }
  }

  console.log('\nChecking the setup.');
  const ok = report(await checkConfig());
  console.log(ok ? `\nReady. Run "contagents service install" to start the server, then "contagents run \\"your question\\"". The dashboard is at ${c.publicUrl ?? `http://127.0.0.1:${c.port}`}, and the token in ${tokenFile} signs you in.${c.publicUrl ? ' Put a TLS proxy in front first, as the README describes.' : ''}` : '\nFix the items above, then run "contagents doctor".');
  return ok;
}
