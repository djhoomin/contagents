// Keys live in the OS secret store or in secrets.env. The store is read first, so a key moved there wins over a line left in the file.
// Keychain items are named after the instance, so a test server never picks up the keys of the live one.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSecrets } from './home.ts';

export type Store = 'file' | 'keychain' | 'systemd';
export const STORES: Store[] = ['file', 'keychain', 'systemd'];
export const storeName = { file: 'secrets.env', keychain: 'the Keychain', systemd: 'a systemd credential' } as const;

const run = (cmd: string, args: string[], input?: string) => execFileSync(cmd, args, { input, stdio: 'pipe' }).toString();
const item = (instance: string, name: string) => ['-s', `contagents-${instance}`, '-a', name];
const credential = (dir: string, name: string) => join(dir, 'credentials', `${name}.cred`);

// With -g the value comes on stderr, quoted when it is plain printable text and as hex otherwise, so neither form is ambiguous.
function fromKeychain(instance: string, name: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const r = spawnSync('security', ['find-generic-password', ...item(instance, name), '-g'], { encoding: 'utf8' });
  if (r.status !== 0) return undefined;
  const hex = /^password: 0x([0-9A-F]*)/m.exec(r.stderr), text = /^password: "(.*)"$/m.exec(r.stderr);
  return hex ? Buffer.from(hex[1], 'hex').toString() : text ? text[1] : '';
}

// Says where a key comes from without returning it, for doctor and the Services page.
export function secretSource(dir: string, instance: string, name: string): Store | null {
  if (process.platform === 'darwin') try { run('security', ['find-generic-password', ...item(instance, name)]); return 'keychain'; } catch { /* not there */ }
  if (existsSync(credential(dir, name))) return 'systemd';
  return Object.hasOwn(readSecrets(join(dir, 'secrets.env')), name) ? 'file' : null;
}

export function readSecret(dir: string, instance: string, name: string): string | undefined {
  const k = fromKeychain(instance, name);
  if (k !== undefined) return k;
  if (existsSync(credential(dir, name))) return run('systemd-creds', ['decrypt', '--user', `--name=${name}`, credential(dir, name), '-']);
  const file = readSecrets(join(dir, 'secrets.env'));
  return Object.hasOwn(file, name) ? file[name] : undefined;
}

// Replaces or removes one line of secrets.env, and leaves the other lines as they were.
function writeFile(dir: string, name: string, value: string | null) {
  const file = join(dir, 'secrets.env');
  if (!existsSync(file) && value === null) return;
  const kept = (existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []).filter((l) => !l.startsWith(`${name}=`));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  const tmp = `${file}.new`;
  writeFileSync(tmp, [...kept, ...(value === null ? [] : [`${name}=${value}`]), ''].join('\n'), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function writeSecret(dir: string, instance: string, store: Store, name: string, value: string) {
  if (store === 'file') return writeFile(dir, name, value);
  if (store === 'keychain') {
    // The value goes in as hex on stdin, so it never appears in a command line and needs no quoting.
    run('security', ['-i'], `add-generic-password -U ${item(instance, name).join(' ')} -X ${Buffer.from(value).toString('hex')}\n`);
    if (fromKeychain(instance, name) !== value) throw new Error(`${name} could not be saved in the Keychain`);
  } else {
    mkdirSync(join(dir, 'credentials'), { recursive: true, mode: 0o700 });
    run('systemd-creds', ['encrypt', '--user', `--name=${name}`, '-', credential(dir, name)], value);
  }
  // An old copy in the file would otherwise stay readable after the move.
  writeFile(dir, name, null);
}

// Checks that the configured store works on this machine, and returns the problem or null.
export function storeProblem(store: Store): string | null {
  if (store === 'file') return null;
  if (store === 'keychain') return process.platform === 'darwin' ? null : 'the Keychain exists only on macOS';
  try {
    const version = Number(/systemd (\d+)/.exec(run('systemd-creds', ['--version']))?.[1]);
    return version >= 256 ? null : `systemd ${version} is too old for credentials of your own user, which need 256 or newer`;
  } catch { return 'systemd-creds is not installed'; }
}
