#!/usr/bin/env node
import { configPath } from './home.ts';

const USAGE = `usage:
  contagents setup              create or repair the configuration
  contagents doctor             check this machine and the configuration
  contagents serve [config]     start the server
  contagents service <action>   run in the background (install, uninstall, status, logs)
  contagents run "<query>"      ask for something (--file <path> to attach a file, up to 5, --continue to follow up on your last run, --json for the full result)
  contagents approve <run-id>   allow the extra access a stopped run asked for
  contagents tools add <file>   pin a reviewed tool by hash and print its config entry
  contagents runs               list your recent runs
  contagents show <run-id>      show what a run did (--json for everything)
  contagents token              make a token for another caller
  contagents login [provider]   sign in with your organisation's identity provider
  contagents logout             forget that sign-in`;

const argv = process.argv.slice(2), files: string[] = [];
for (let i; (i = argv.indexOf('--file')) !== -1;) {
  const [, path] = argv.splice(i, 2);
  if (!path) { console.error(USAGE); process.exit(2); }
  files.push(path);
}
const args = argv.filter((a) => a !== '--json' && a !== '--continue');
const follow = process.argv.includes('--continue');
const json = process.argv.includes('--json');
const [cmd, arg] = args;

try {
  // Loaded on demand, so a client command does not start the database or print its warnings.
  if (cmd === 'serve') {
    if (process.env.CONTAGENTS_SERVICE) {
      const { existsSync, statSync, truncateSync } = await import('node:fs');
      const { logFile } = await import('./service.ts');
      if (process.platform === 'darwin' && existsSync(logFile()) && statSync(logFile()).size > 10 << 20) truncateSync(logFile());
      const { docker } = await import('./docker.ts');
      // At login the service can start long before Docker does.
      for (let last = ''; ;) {
        const reason = await docker(['version', '-f', '{{.Server.Version}}'], { timeout: 20_000 }).then(() => '', (e: Error) => e.message.trim());
        if (!reason) break;
        if (reason !== last) console.log(`Waiting for Docker. ${reason}${/permission denied/i.test(reason) && process.platform === 'linux' ? '\nThe login session may be older than your docker group membership. Restart the computer to refresh it.' : ''}`);
        last = reason;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    const { startServer } = await import('./server.ts');
    const s = await startServer(arg ?? configPath(), console.log);
    console.log(`Ready on http://127.0.0.1:${s.port}. Press Ctrl-C to stop.`);
    let stopping = false;
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      console.log('Stopping.');
      void s.stop().then(() => process.exit(0));
    });
  } else if (cmd === 'setup') process.exitCode = (await (await import('./setup.ts')).setup()) ? 0 : 1;
  else if (cmd === 'doctor') {
    const { checkConfig, checkDocker, report } = await import('./doctor.ts');
    const machine = report(await checkDocker());
    process.exitCode = machine && report(await checkConfig()) ? 0 : 1;
  } else if (cmd === 'service' && ['install', 'uninstall', 'status', 'logs'].includes(arg)) {
    const service = await import('./service.ts');
    const ok = await service[arg as 'install' | 'uninstall' | 'status' | 'logs']();
    if (ok === false) process.exitCode = 1;
  } else if (cmd === 'token') {
    const { randomBytes } = await import('node:crypto');
    const { hashToken } = await import('./policy.ts');
    const token = randomBytes(32).toString('base64url');
    console.log(`token (give to the caller)  ${token}\ntokenSha256 (put in config) ${hashToken(token)}`);
  } else if (cmd === 'login') process.exitCode = (await (await import('./login.ts')).login(arg)) ? 0 : 1;
  else if (cmd === 'logout') (await import('./login.ts')).logout();
  else if (cmd === 'run' && arg) await (await import('./client.ts')).run(args.slice(1).join(' '), json, follow, files);
  else if (cmd === 'approve' && arg) await (await import('./client.ts')).approve(arg, json);
  else if (cmd === 'tools' && arg === 'add' && args[2]) (await import('./tools.ts')).addTool(args[2]);
  else if (cmd === 'runs') await (await import('./client.ts')).runs();
  else if (cmd === 'show' && arg) await (await import('./client.ts')).show(arg, json);
  else if (cmd === 'help' || cmd === '--help' || cmd === '-h') console.log(USAGE);
  else { console.error(USAGE); process.exitCode = 2; }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
