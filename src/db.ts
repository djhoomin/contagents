import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type ImageRow = { fingerprint: string; packages: string; ref: string; hot: number; uses: number; last_used: number; built: number };

export function openDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS images (
      fingerprint TEXT PRIMARY KEY, packages TEXT NOT NULL, ref TEXT NOT NULL,
      hot INTEGER NOT NULL, uses INTEGER NOT NULL, last_used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, principal TEXT NOT NULL, query TEXT NOT NULL,
      plan TEXT, image TEXT, cache TEXT, status TEXT NOT NULL, detail TEXT, ms INTEGER);
    CREATE TABLE IF NOT EXISTS events (
      run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS plans (key TEXT PRIMARY KEY, plan TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS schedules (name TEXT PRIMARY KEY, last INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS config_changes (at INTEGER NOT NULL, principal TEXT NOT NULL, note TEXT, changes TEXT NOT NULL);
  `);
  // Images from before expiry have no build time, so 0 marks them as old and they are rebuilt once.
  if (!(db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).some((c) => c.name === 'session')) db.exec('ALTER TABLE runs ADD COLUMN session TEXT');
  if (!(db.prepare('PRAGMA table_info(images)').all() as { name: string }[]).some((c) => c.name === 'built')) db.exec('ALTER TABLE images ADD COLUMN built INTEGER NOT NULL DEFAULT 0');
  // The run each schedule last started, so the schedules page can link to it.
  if (!(db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).some((c) => c.name === 'run_id')) db.exec('ALTER TABLE schedules ADD COLUMN run_id TEXT');
  if (file !== ':memory:') for (const p of [file, `${file}-wal`, `${file}-shm`]) try { chmodSync(p, 0o600); } catch {}
  return db;
}
export type Db = ReturnType<typeof openDb>;

// Removes runs older than the limit with their events, and keeps any that are still running. Zero days keeps everything.
export function prune(db: Db, days: number, now = Date.now()): number {
  db.prepare('DELETE FROM plans WHERE at < ?').run(now - 86_400_000);
  if (!days) return 0;
  const old = "SELECT id FROM runs WHERE at < ? AND status <> 'running'", cutoff = now - days * 86_400_000;
  db.exec('BEGIN IMMEDIATE');
  let removed: number;
  try {
    db.prepare(`DELETE FROM events WHERE run_id IN (${old})`).run(cutoff);
    removed = Number(db.prepare(`DELETE FROM runs WHERE id IN (${old})`).run(cutoff).changes);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  if (removed) db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // the write-ahead log would otherwise keep the deleted text
  return removed;
}
