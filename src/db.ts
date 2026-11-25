import { DatabaseSync } from 'node:sqlite';

export type ImageRow = { fingerprint: string; packages: string; ref: string; hot: number; uses: number; last_used: number };

export function openDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS images (
      fingerprint TEXT PRIMARY KEY, packages TEXT NOT NULL, ref TEXT NOT NULL,
      hot INTEGER NOT NULL, uses INTEGER NOT NULL, last_used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, principal TEXT NOT NULL, query TEXT NOT NULL,
      plan TEXT, image TEXT, cache TEXT, status TEXT NOT NULL, detail TEXT, ms INTEGER);
  `);
  return db;
}
export type Db = ReturnType<typeof openDb>;
