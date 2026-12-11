import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { docker, quiet } from './docker.ts';
import { configPath } from './home.ts';
import { readSecret, secretSource, storeName, storeProblem } from './secrets.ts';
import { ROOT, baseFingerprint, baseRepo } from './images.ts';
import { loadConfig, type Config, type Provider } from './policy.ts';

export type Check = { ok: boolean; what: string; fix?: string; warn?: boolean };
const linux = process.platform === 'linux';

export async function checkDocker(): Promise<Check[]> {
  const out: Check[] = [];
  const [major] = process.versions.node.split('.').map(Number);
  out.push({ ok: major >= 24, what: `Node ${process.versions.node}`, fix: 'Install Node 24 or newer.' });
  out.push({ ok: process.getuid?.() !== 0, what: 'not running as root', fix: 'Run as a normal user, because agents run with your user ID.' });
  let info: any;
  try { info = JSON.parse(await docker(['info', '-f', '{{json .}}'], { timeout: 20_000 })); } catch (e) {
    const m = (e as Error).message;
    out.push({ ok: false, what: 'Docker is reachable', fix: /ENOENT/.test(m) ? (linux ? 'Install Docker Engine from docs.docker.com/engine/install.' : 'Install Docker Desktop, or run "brew install colima docker" and "colima start".')
      : /permission denied/i.test(m) ? 'Run "sudo usermod -aG docker $USER", then log out and in. This group is equivalent to root.'
      : linux ? 'Run "sudo systemctl start docker".' : 'Start Docker Desktop, or run "colima start".' });
    return out;
  }
  if (!info.ServerVersion) return [...out, { ok: false, what: 'Docker is reachable', fix: linux ? 'Run "sudo systemctl start docker", and check that you may use Docker.' : 'Start Docker Desktop, or run "colima start".' }];
  out.push({ ok: parseInt(info.ServerVersion) >= 28, what: `Docker ${info.ServerVersion}`, fix: 'Update Docker to 28 or newer, which isolated networks need.' });
  // Package images are built with BuildKit options that the legacy builder refuses.
  const buildx = await docker(['buildx', 'version'], { timeout: 20_000 }).then(() => true, () => false);
  out.push({ ok: buildx, what: 'Docker has buildx', fix: linux ? 'Install the buildx plugin, with "sudo apt install docker-buildx" on Ubuntu or Debian.' : 'Run "brew install docker-buildx" and follow its note about ~/.docker/cli-plugins.' });
  const security = (info.SecurityOptions ?? []).join(' ');
  return out;
}

// The server passes its own config file. The secrets and token files sit next to it, as they do in the home folder.
export async function checkConfig(file = configPath()): Promise<Check[]> {
  const out: Check[] = [];
  let c: Config;
  if (!existsSync(file)) return [{ ok: false, what: `config at ${file}`, fix: 'Run "contagents setup".' }];
  try { c = loadConfig(file); } catch (e) { return [{ ok: false, what: 'config is valid', fix: (e as Error).message }]; }
  out.push({ ok: true, what: `config at ${file}` });
  if (c.runtime) {
    const runtimes = Object.keys(JSON.parse(await docker(['info', '-f', '{{json .Runtimes}}']).catch(() => '{}')));
    out.push({ ok: runtimes.includes(c.runtime), what: `Docker has the ${c.runtime} runtime`, fix: 'Install gVisor as the README describes, or remove "runtime" from the config.' });
  }
  const from = /^FROM (\S+)/m.exec(readFileSync(join(ROOT, 'image', 'Dockerfile'), 'utf8'))?.[1] ?? '';
  const made = Date.parse(await quiet(['image', 'inspect', '-f', '{{.Created}}', from]));
  if (c.maxImageDays && made) out.push({ ok: made >= Date.now() - c.maxImageDays * 86_400_000, warn: true, what: `the pinned base image is newer than ${c.maxImageDays} days`,
    fix: 'Run "scripts/bump-base.sh" to pick up operating system patches, then restart the server.' });
  if (c.publicUrl) {
    const r = await fetch(c.publicUrl, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    out.push({ ok: !!r?.ok, warn: true, what: `the dashboard answers at ${c.publicUrl}`, fix: 'Check that the TLS proxy runs and forwards to this server with the original host name, as the README describes.' });
  }
  out.push({ ok: !Object.values(c.principals).some((p) => /^0+$/.test(p.tokenSha256)), what: 'every principal has a token', fix: 'Run "contagents setup" to make one.' });
  const secrets = join(dirname(file), 'secrets.env'), problem = storeProblem(c.secretStore);
  if (problem) out.push({ ok: false, what: `secrets can be saved in ${storeName[c.secretStore]}`, fix: `${problem[0].toUpperCase()}${problem.slice(1)}, so set "secretStore" to "file" in ${file}.` });
  for (const f of [secrets, join(dirname(file), 'token')]) if (existsSync(f)) out.push({ ok: (statSync(f).mode & 0o077) === 0, what: `${f} is private`, fix: `Run "chmod 600 ${f}".` });
  const roles = Object.values(c.principals).flatMap((p) => p.roles).map((r) => c.roles[r]);
  const used = new Set(roles.flatMap((r) => Object.keys(r.services ?? {})));
  const needed = [...new Set([c.models.planner, c.models.agent].map((m) => c.providers[m.provider].keyEnv)), ...[...used].map((s) => c.services[s].auth?.secretEnv ?? c.services[s].auth?.githubApp?.keyEnv)].filter((n) => n !== undefined);
  for (const n of new Set(needed)) {
    const from = secretSource(dirname(file), c.instance, n);
    out.push({ ok: !!from, what: from ? `${n} is set, in ${storeName[from]}` : `${n} is set`, fix: c.secretStore === 'file' ? `Add ${n}=... to ${secrets}, with no quotes.` : `Save ${n} in ${storeName[c.secretStore]} as the README describes under "Keys".` });
  }
  // Each key is tried on its own provider by looking up the chosen model, so a wrong key or model name shows up before the first run.
  for (const [n, p] of Object.entries(c.providers)) {
    const key = p.keyEnv && readSecret(dirname(file), c.instance, p.keyEnv);
    if (!key) continue;
    for (const model of new Set([c.models.planner, c.models.agent].filter((m) => m.provider === n).map((m) => m.model))) out.push(await checkModel(n, p, key, model));
  }
  const base = `${baseRepo(c.instance)}:${baseFingerprint()}`;
  const haveBase = !!(await quiet(['image', 'inspect', '-f', 'ok', base]));
  const security = await quiet(['info', '-f', '{{json .SecurityOptions}}']), rootless = security.includes('name=rootless');
  // Anyone who controls root Docker is root on the host, and a server teammates reach should not hand that out by mistake.
  if (c.publicUrl) out.push({ ok: rootless, warn: true, what: 'Docker is rootless, which suits a shared host',
    fix: 'Teammates reach this server, and a server that can use root Docker can become root on this host. Switch to rootless Docker as the README describes under "Rootless Docker and SELinux".' });
  for (const [n, f] of Object.entries(c.folders)) {
    // Your folders are never relabelled for you, because the label also changes what other programs on this machine may do with them.
    if (security.includes('name=selinux')) {
      const label = await new Promise<string>((ok) => execFile('stat', ['-c', '%C', f.path], (e, out) => ok(e ? '' : out)));
      out.push({ ok: label.includes(':container_file_t:'), what: `folder ${n} is labelled for containers`,
        fix: `SELinux keeps containers out of it. Run "chcon -R -t container_file_t ${f.path}". To keep the label after a relabel, also add it with "semanage fcontext".` });
    }
    if (!haveBase) { out.push({ ok: true, what: `folder ${n} (container check waits for the first serve)` }); continue; }
    const expected = readdirSync(f.path).length;
    const seen = await docker(['run', '--rm', '--network', 'none', '--user', rootless ? '0:0' : `${process.getuid!()}:${process.getgid!()}`, '--mount', `type=bind,src=${f.path},dst=/x,readonly`, '--entrypoint', 'sh', base, '-c', 'ls -A /x | wc -l']).catch(() => '');
    out.push({ ok: seen !== '' && (Number(seen) > 0) === expected > 0, what: `containers can see folder ${n}`, fix: `Docker cannot see ${f.path}. Colima and Docker Desktop share your home folder, so move it there.` });
  }
  return out;
}

export async function checkModel(name: string, p: Provider, key: string, model: string): Promise<Check> {
  const claude = p.api === 'anthropic-messages';
  // The config names the address containers use, and this check runs on the host.
  const url = `${p.upstream.replace('//host.docker.internal', '//127.0.0.1').replace(/\/$/, '')}${p.api === 'anthropic-messages' || p.api === 'mistral-conversations' ? '/v1' : ''}/models/${encodeURIComponent(model)}`;
  const headers: Record<string, string> = claude ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` };
  const r = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const what = `provider ${name} accepts ${p.keyEnv} and has model ${model}`;
  if (r?.ok) return { ok: true, what };
  if (r?.status === 401 || r?.status === 403) return { ok: false, what, fix: `The provider refused ${p.keyEnv}. Save a working key, with "contagents setup" or on the Models page.` };
  if (r?.status === 404) return { ok: false, what, fix: `The provider has no model ${model}. Check the name in its model list and change it on the Models page.` };
  return { ok: false, warn: true, what, fix: r ? `The provider replied ${r.status}, so this could not be checked.` : `${p.upstream} did not answer, so this could not be checked.` };
}

export function report(checks: Check[]): boolean {
  for (const c of checks) console.log(c.ok ? `✓ ${c.what}` : `${c.warn ? '!' : '✗'} ${c.what}\n    ${c.fix}`);
  return checks.every((c) => c.ok || c.warn);
}
