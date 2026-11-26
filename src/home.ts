import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const home = () => resolve(process.env.CONTAGENTS_HOME ?? join(homedir(), '.contagents'));
export const configPath = () => join(home(), 'config.json');

export function readToken(): string {
  const file = join(home(), 'token');
  return process.env.CONTAGENTS_TOKEN ?? (existsSync(file) ? readFileSync(file, 'utf8').trim() : '');
}

export function apiUrl(): string {
  if (process.env.CONTAGENTS_URL) return process.env.CONTAGENTS_URL.replace(/\/v1\/runs\/?$/, '');
  let port = 8787;
  try { port = JSON.parse(readFileSync(configPath(), 'utf8')).port ?? port; } catch { /* the default applies */ }
  return `http://127.0.0.1:${port}`;
}

// Reads secrets.env in the KEY=value form that docker --env-file uses. The object has no prototype, so a name like "constructor" is never inherited.
export function readSecrets(file: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Za-z_]\w*)=(\S.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// Parses the same KEY=value form that docker --env-file reads.
export function secretNames(file: string): Set<string> {
  if (!existsSync(file)) return new Set();
  return new Set(readFileSync(file, 'utf8').split('\n').filter((l) => /^[A-Za-z_]\w*=\S/.test(l)).map((l) => l.split('=')[0]));
}
