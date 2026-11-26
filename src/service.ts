import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { apiUrl, configPath, home } from './home.ts';
import { ROOT } from './images.ts';
import { loadConfig } from './policy.ts';

const mac = process.platform === 'darwin';
type Result = { code: number; out: string };
const sh = (cmd: string, ...args: string[]): Promise<Result> =>
  new Promise((ok) => execFile(cmd, args, (e, stdout, stderr) => ok({ code: e ? 1 : 0, out: (stdout + stderr).trim() || (e?.message ?? '') })));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const logFile = () => join(home(), 'state', 'server.log');
function names() {
  const { instance } = loadConfig(configPath());
  const name = instance === 'main' ? 'contagents' : `contagents-${instance}`;
  const label = `dev.${name}`;
  return { name, label, target: `gui/${process.getuid!()}/${label}`, file: mac ? join(homedir(), 'Library/LaunchAgents', `${label}.plist`)
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user', `${name}.service`) };
}

// A package manager's link such as /opt/homebrew/bin/node survives upgrades, and the real path does not.
function nodePath(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, 'node');
    if (dir.startsWith('/') && existsSync(p) && realpathSync(p) === realpathSync(process.execPath)) return p;
  }
  return process.execPath;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function plist(label: string, args: string[], env: Record<string, string>, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}
const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
export function unit(args: string[], env: Record<string, string>): string {
  return `[Unit]
Description=Contagents server
StartLimitIntervalSec=0

[Service]
ExecStart=${args.map((a) => quote(a).replace(/\$/g, '$$$$')).join(' ')}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join('\n')}
UMask=0077
Restart=on-failure
RestartSec=15

[Install]
WantedBy=default.target
`;
}

async function state(): Promise<'ready' | 'starting' | 'down'> {
  try { return (await fetch(`${apiUrl()}/v1/runs`, { signal: AbortSignal.timeout(3000) })).status === 503 ? 'starting' : 'ready'; } catch { return 'down'; }
}
async function unload() {
  const { name, target } = names();
  if (!mac) {
    const r = await sh('systemctl', '--user', 'stop', name);
    if (r.code) throw new Error(`The service could not be stopped, so nothing was changed. ${r.out}`);
    return;
  }
  await sh('launchctl', 'bootout', target);
  for (let i = 0; i < 60 && (await sh('launchctl', 'print', target)).code === 0; i++) await pause(500);
}
const running = async () => { const n = names(); return mac ? /state = running/.test((await sh('launchctl', 'print', n.target)).out) : (await sh('systemctl', '--user', 'is-active', n.name)).code === 0; };

// Running it again restarts the server, which is also how an update is picked up.
export async function install(): Promise<boolean> {
  const { name, label, file } = names();
  if (await running()) await unload();
  if ((await state()) !== 'down') { console.error(`Something is already listening at ${apiUrl()}. Stop the server in the other terminal first.`); return false; }
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', CONTAGENTS_HOME: home(), CONTAGENTS_SERVICE: '1' };
  for (const k of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']) if (process.env[k]) env[k] = process.env[k]!;
  if (Object.values(env).some((v) => /[\n\r]/.test(v))) throw new Error('PATH or a Docker variable contains a line break');
  const args = [nodePath(), join(ROOT, 'src/cli.ts'), 'serve'];
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(home(), 'state'), { recursive: true });
  let r: Result;
  if (mac) {
    await unload(); // a loaded job that is not running would block the new one
    writeFileSync(file, plist(label, args, env, logFile()), { mode: 0o600 });
    r = await sh('launchctl', 'bootstrap', `gui/${process.getuid!()}`, file);
  } else {
    writeFileSync(file, unit(args, env), { mode: 0o600 });
    r = await sh('systemctl', '--user', 'daemon-reload');
    if (!r.code) r = await sh('systemctl', '--user', 'enable', '--now', name);
  }
  if (r.code) { console.error(`The service could not be started. ${r.out}`); return false; }
  console.log(`Installed ${file}.`);
  for (let i = 0; i < 60; i++) {
    if ((await state()) === 'ready') {
      console.log(`Ready at ${apiUrl()}. It starts when you log in.`);
      if (!mac) console.log('To start it at boot without a login, run "sudo loginctl enable-linger $USER".');
      return true;
    }
    await pause(1000);
  }
  console.log('It is not ready yet. A first start builds the base image, and the service waits if it cannot reach Docker. See why with "contagents service logs".');
  return true;
}

export async function uninstall() {
  const { name, file } = names();
  if (!existsSync(file)) return console.log('The service is not installed.');
  await unload();
  if (!mac) await sh('systemctl', '--user', 'disable', name);
  rmSync(file);
  if (!mac) await sh('systemctl', '--user', 'daemon-reload');
  console.log('Removed the service. Your configuration and history are unchanged.');
}

export async function status(): Promise<boolean> {
  const { file } = names(), server = await state();
  console.log(`Service  ${!existsSync(file) ? 'not installed' : (await running()) ? 'running' : 'installed, not running'}\nServer   ${{ ready: `ready at ${apiUrl()}`, starting: 'starting', down: 'not reachable' }[server]}`);
  return server === 'ready';
}

export function logs() {
  if (!mac) spawn('journalctl', ['--user', '-u', names().name, '-n', '50', '--no-pager', '-o', 'cat'], { stdio: 'inherit' });
  else console.log(existsSync(logFile()) ? readFileSync(logFile(), 'utf8').split('\n').slice(-51).join('\n').trimEnd() : 'There is no log yet.');
}
