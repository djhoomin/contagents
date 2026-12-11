import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { docker, quiet } from './docker.ts';
import { fromPi, type Emit } from './events.ts';
import { readSecret } from './secrets.ts';
import { ROOT } from './images.ts';
import { folderOf, type Config, type ModelRef, type Plan } from './policy.ts';
import { sign } from './token.ts';

const REGISTRY = 'registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373';
const DELETABLE = 'REGISTRY_STORAGE_DELETE_ENABLED=true';
const HARDEN = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--init'];

export type Outcome = { answer: string } | { missing: string };

export class Runner {
  rootless = false; selinux = false;
  config: Config; secret = randomBytes(32).toString('hex');
  constructor(config: Config) { this.config = config; }

  get prefix() { return `contagents-${this.config.instance}`; }
  get broker() { return `${this.prefix}-broker`; }
  get registry() { return `${this.prefix}-registry`; }
  get keys() { return `${this.prefix}-broker-keys`; }
  get label() { return `contagents.run=${this.config.instance}`; }

  async start(stateDir: string, dir: string) {
    if (process.getuid?.() === 0) throw new Error('refusing to run as root, because agents run with this user ID');
    const security = await docker(['info', '-f', '{{json .SecurityOptions}}']);
    this.rootless = security.includes('name=rootless');
    this.selinux = security.includes('name=selinux');
    await this.sweep();
    await this.startRegistry();
    await this.startBroker(stateDir, dir);
  }

  // Starts the broker again with a newer config so it learns new services and secrets. Only call it with no runs active,
  // because runs reach the broker over their own networks. The instance and registry port are kept, since containers are named after them.
  async restartBroker(config: Config, stateDir: string, dir: string) {
    this.config = { ...config, instance: this.config.instance, registryPort: this.config.registryPort };
    await quiet(['rm', '-f', this.broker]);
    await this.startBroker(stateDir, dir);
  }

  private async startBroker(stateDir: string, dir: string) {
    const c = this.config;
    // The broker gets only what it needs. Principals and token hashes stay on the host, and only the secrets that providers and services name reach it.
    const needed = [...Object.values(c.providers).map((p) => p.keyEnv), ...Object.values(c.services).map((s) => s.auth?.secretEnv ?? s.auth?.githubApp?.keyEnv)];
    const keys: Record<string, string> = { CTA_HMAC: this.secret };
    for (const n of new Set(needed)) {
      if (!n || /^CTA_/i.test(n)) continue;
      const v = readSecret(dir, c.instance, n);
      if (v !== undefined) keys[n] = v;
    }
    mkdirSync(stateDir, { recursive: true });
    const brokerDir = join(stateDir, 'broker');
    mkdirSync(brokerDir, { recursive: true });
    writeFileSync(join(brokerDir, 'broker.json'), JSON.stringify({ providers: c.providers, services: c.services }));
    // SELinux keeps containers out of files labelled for your home, so the broker's own config folder gets the container label.
    if (this.selinux) execFileSync('chcon', ['-R', '-t', 'container_file_t', brokerDir]);
    await docker(['build', '-q', '-t', 'contagents-broker', '-f', join(ROOT, 'broker/Dockerfile'), ROOT], { timeout: 600_000 });
    if (!(await quiet(['network', 'inspect', `${this.prefix}-egress`]))) await docker(['network', 'create', `${this.prefix}-egress`]);
    // The keys go into a volume through stdin, so they never appear in a command line, a host file or docker inspect, and survive a broker restart.
    const user = this.rootless ? '0:0' : `${process.getuid!()}:${process.getgid!()}`;
    await docker(['run', '--rm', '-i', '--network', 'none', '--user', '0:0', '--mount', `type=volume,src=${this.keys},dst=/keys`, '--entrypoint', 'sh', 'contagents-broker',
      '-c', `umask 077 && cat > /keys/keys.json && chown ${user} /keys/keys.json`], { input: JSON.stringify(keys) });
    await docker(['run', '-d', '--name', this.broker, '--restart', 'unless-stopped', '--network', `${this.prefix}-egress`, '--add-host', 'host.docker.internal:host-gateway', ...HARDEN,
      '--user', user, '--log-driver', 'json-file', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3', '--memory', '512m', '--pids-limit', '128', '--mount', `type=bind,src=${brokerDir},dst=/config,readonly`,
      '--mount', `type=volume,src=${this.keys},dst=/keys,readonly`, 'contagents-broker']);
    for (let i = 0; !(await quiet(['logs', this.broker])).includes('broker ready'); i++) {
      if (i > 40) throw new Error(`the broker did not start: ${await docker(['logs', this.broker]).catch(String)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async startRegistry() {
    // A registry made by an earlier version cannot delete, so it is made again. Its images are in the volume and stay.
    const env = await quiet(['inspect', '-f', '{{json .Config.Env}}', this.registry]);
    if (env && !env.includes(`"${DELETABLE}"`)) await docker(['rm', '-f', this.registry]);
    if (!(await quiet(['start', this.registry])))
      await docker(['run', '-d', '--name', this.registry, '--restart', 'unless-stopped', '-e', DELETABLE, '-p', `127.0.0.1:${this.config.registryPort}:5000`, '-v', `${this.registry}:/var/lib/registry`, REGISTRY], { timeout: 300_000 });
    await this.registryReady();
  }

  // Docker's published port answers before the registry does, so wait for the API.
  private async registryReady() {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`http://127.0.0.1:${this.config.registryPort}/v2/`)).ok) return; } catch { /* not up yet */ }
      if (i > 60) throw new Error('the cold store registry did not start');
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async collectGarbage() {
    try {
      await docker(['exec', this.registry, 'registry', 'garbage-collect', '--delete-untagged', '/etc/docker/registry/config.yml'], { timeout: 600_000 });
    } finally { // the registry remembers deleted layers until it restarts, which would corrupt later pushes
      await docker(['restart', this.registry]);
      await this.registryReady();
    }
  }

  // Broker lines for this run, including refused calls.
  async brokerCalls(id: string, since: number): Promise<{ method: string; url: string; status: number; note: string }[]> {
    const out = await quiet(['logs', '--since', new Date(since).toISOString(), this.broker]);
    return out.split('\n').flatMap((line) => {
      try {
        const { run, method, url, status, note } = JSON.parse(line);
        // run IDs are fixed-length hex, so a prefix cannot match another run
        return String(run).startsWith(id) && (status >= 400 || String(url).startsWith('/service/')) ? [{ method, url, status, note }] : [];
      } catch { return []; }
    }).slice(0, 200);
  }

  // Removes everything an earlier process left behind. The registry is kept.
  async sweep() {
    const ids = (await quiet(['ps', '-aq', '--filter', `label=${this.label}`])).split('\n').filter(Boolean);
    if (ids.length) await quiet(['rm', '-f', ...ids]);
    await quiet(['rm', '-f', this.broker]);
    await quiet(['volume', 'rm', '-f', this.keys]);
    const nets = (await quiet(['network', 'ls', '-q', '--filter', `label=${this.label}`])).split('\n').filter(Boolean);
    for (const n of nets) await quiet(['network', 'rm', n]);
    const volumes = (await quiet(['volume', 'ls', '-q', '--filter', `label=${this.label}`])).split('\n').filter(Boolean);
    if (volumes.length) await quiet(['volume', 'rm', '-f', ...volumes]);
  }

  async run(o: { id: string; image: string; model: ModelRef; plan: Plan; prompt: string; folders: Config['folders']; tools: Config['tools']; timeoutMs: number; signal: AbortSignal; agent: boolean; emit: Emit }): Promise<Outcome> {
    const name = `${this.prefix}-${o.id}`;
    const provider = this.config.providers[o.model.provider];
    // The broker learns providers only when it starts, and the Models page restarts it, so this happens only after a hand edit.
    if (!provider) throw new Error(`the broker does not know provider ${o.model.provider} yet, so restart the server`);
    // Reusing pi's built-in provider name keeps its model metadata for Claude.
    const piProvider = provider.api === 'anthropic-messages' ? 'anthropic' : o.model.provider;
    const openai = URL.parse(provider.upstream)?.hostname === 'api.openai.com';
    const models = { providers: { [piProvider]: {
      baseUrl: `http://broker:8080/model/${o.model.provider}`, apiKey: '$CTA_TOKEN',
      // pi picks OpenAI-only fields such as store from the base URL, which here is the broker's, so they are set from the real upstream. Mistral refuses store.
      ...(provider.api === 'openai-completions' && { api: provider.api, models: [{ id: o.model.model, compat: { supportsStore: openai, supportsDeveloperRole: openai } }] }),
      ...((provider.api === 'mistral-conversations' || provider.api === 'openai-responses') && { api: provider.api, models: [{ id: o.model.model }] }),
    } } };
    const token = sign(this.secret, { run: o.id, ...o.model, services: o.plan.services, exp: Date.now() + o.timeoutMs + 30_000 });
    const hasServices = Object.keys(o.plan.services).length > 0;
    const tools = [...o.plan.tools, ...(hasServices ? ['service_request'] : []), ...(o.agent ? ['request_access'] : [])];
    // A pinned tool is mounted read-only from its hash folder and loaded as a pi extension. The container stays the boundary, because an extension runs with pi's rights.
    const pinned = o.plan.tools.filter((t) => Object.hasOwn(o.tools, t)).map((t) => o.tools[t]);
    if (this.selinux) for (const t of pinned) execFileSync('chcon', ['-R', '-t', 'container_file_t', t.dir!]);
    // In rootless Docker, container root is you on the host. Docker's VM on macOS shows shared files as owned by root, and gVisor enforces that owner.
    // Either way agents run as container root with no capabilities, and their writes land as you.
    const asRoot = this.rootless || (!!this.config.runtime && process.platform === 'darwin');
    const uid = asRoot ? 0 : process.getuid!(), gid = asRoot ? 0 : process.getgid!();
    const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]);
    // A subfolder is mounted through a volume, because Docker then resolves the subpath itself and refuses symlinks that leave the folder.
    const folders = Object.entries(o.plan.folders).map(([key, mode], i) => ({ key, mode, base: o.folders[folderOf(key)].path, sub: key.split('/').slice(1).join('/'), volume: `${name}-f${i}` }));
    try {
      for (const f of folders.filter((f) => f.sub))
        await docker(['volume', 'create', '--label', this.label, '--driver', 'local', '--opt', 'type=none', '--opt', 'o=bind', '--opt', `device=${f.base}`, f.volume]);
      await docker(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', this.label, name]);
      await docker(['network', 'connect', '--alias', 'broker', name, this.broker]);
      // gVisor's own network stack bypasses Docker's embedded DNS, so the name goes in /etc/hosts.
      const ip = await docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, this.broker]);
      await docker(['create', '-i', '--pull', 'never', '--name', name, '--label', this.label, '--network', name, '--add-host', `broker:${ip}`, ...HARDEN,
        ...(this.config.runtime ? ['--runtime', this.config.runtime] : []),
        '--user', `${uid}:${gid}`, '--memory', '2g', '--memory-swap', '2g', '--cpus', '2', '--pids-limit', '256', '--log-driver', 'none',
        '--tmpfs', '/tmp:size=512m,mode=1777', '--tmpfs', `/home/agent:size=128m,uid=${uid},gid=${gid},mode=700`,
        ...folders.flatMap((f) => ['--mount', `${f.sub ? `type=volume,src=${f.volume},volume-subpath=${f.sub}` : `type=bind,src=${f.base}`},dst=/work/${f.key}${f.mode === 'ro' ? ',readonly' : ''}`]),
        ...pinned.flatMap((t) => ['--mount', `type=bind,src=${t.dir},dst=/opt/tools/${t.sha256},readonly`]),
        '-e', 'CTA_TOKEN', '-e', 'CTA_MODELS_JSON', o.image,
        '--mode', 'rpc', '--no-session', '-ne', '-ns', '-np', '-nc', '-na', '--no-mcp', '--offline',
        '--model', `${piProvider}/${o.model.model}`, ...(tools.length ? ['--tools', tools.join(',')] : ['--no-tools']),
        ...(hasServices ? ['-e', '/opt/contagents/service.ts'] : []),
        ...(o.agent ? ['-e', '/opt/contagents/access.ts'] : []),
        ...pinned.flatMap((t) => ['-e', `/opt/tools/${t.sha256}/tool.ts`]),
      ], { env: { CTA_TOKEN: token, CTA_MODELS_JSON: JSON.stringify(models) } });
      signal.throwIfAborted();
      return await converse(name, o.prompt, signal, o.agent, o.emit);
    } catch (e) {
      if (signal.aborted) throw new Error(o.signal.aborted ? 'the caller disconnected' : 'the run timed out');
      throw e;
    } finally {
      await quiet(['rm', '-f', name]);
      await quiet(['network', 'disconnect', '-f', name, this.broker]);
      await quiet(['network', 'rm', name]);
      for (const f of folders.filter((f) => f.sub)) await quiet(['volume', 'rm', '-f', f.volume]);
    }
  }
}

// Reads untrusted newline-delimited JSON from a container's stdout without letting malformed records crash the host process.
export function readPiOutput(stdout: NodeJS.ReadableStream, agent: boolean, emit: Emit, done: (got: Error | Outcome) => void): void {
  const decoder = new StringDecoder('utf8');
  let buffer = '', last: any = null, settled = false;
  const finish = (got: Error | Outcome) => { if (settled) return; settled = true; done(got); };
  stdout.on('data', (d) => {
    if (settled) return;
    try {
      buffer += decoder.write(d);
      if (buffer.length > 32 << 20) return finish(new Error('pi wrote an oversized record'));
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) { // LF only, as the pi RPC framing requires
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let e: any;
        try { e = JSON.parse(line); } catch { continue; }
        if (e === null || typeof e !== 'object') continue;
        const event = fromPi(e, agent ? 'agent' : 'planner');
        if (event) emit(event);
        if (e.type === 'response' && e.success === false) return finish(new Error(`pi rejected the prompt: ${e.error}`));
        if (e.type === 'response' && e.data?.disposition === 'handled') return finish(new Error('pi treated the prompt as a command'));
        // The caller removes the container once this returns.
        if (e.type === 'tool_execution_start' && e.toolName === 'request_access' && typeof e.args?.missing === 'string') return finish({ missing: e.args.missing.slice(0, 500) });
        if (e.type === 'message_end' && e.message && typeof e.message === 'object' && e.message.role === 'assistant') last = e.message;
        if (e.type === 'agent_settled') {
          if (!last || e.aborted || last.stopReason !== 'stop' || !Array.isArray(last.content))
            return finish(new Error(`the agent stopped early: ${last?.errorMessage ?? last?.stopReason ?? 'no answer'}`));
          const answer = last.content
            .filter((b: any) => b !== null && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
            .map((b: any) => b.text).join('');
          return finish({ answer });
        }
      }
    } catch (e) { finish(e instanceof Error ? e : new Error(String(e))); }
  });
}

function converse(container: string, prompt: string, signal: AbortSignal, agent: boolean, emit: Emit): Promise<Outcome> {
  return new Promise((ok, fail) => {
    const p = spawn('docker', ['start', '-ai', container], { signal, stdio: 'pipe' });
    let stderr = '', settled = false;
    const done = (got: Error | Outcome) => { if (settled) return; settled = true; p.kill(); got instanceof Error ? fail(got) : ok(got); };
    p.on('error', (e) => done(e));
    p.stdin.on('error', () => {});
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    readPiOutput(p.stdout, agent, emit, done);
    p.on('close', (code) => done(new Error(`pi exited with code ${code}: ${stderr}`)));
    p.stdin.write(JSON.stringify({ id: '1', type: 'prompt', message: prompt }) + '\n');
  });
}
