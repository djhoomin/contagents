import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db, ImageRow } from './db.ts';
import { docker, quiet } from './docker.ts';
import type { Emit } from './events.ts';
import type { Config, Package } from './policy.ts';

export const ROOT = join(import.meta.dirname, '..');
const IMAGE_FILES = ['Dockerfile', 'entrypoint.sh', 'service.ts', 'access.ts'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);

export const baseFingerprint = () => sha(IMAGE_FILES.map((f) => readFileSync(join(ROOT, 'image', f), 'utf8')).join('\0'));

export function fingerprint(base: string, packages: string[], catalogue: Record<string, Package>): string {
  const specs = packages.map((p) => `${catalogue[p].manager}:${catalogue[p].spec}`).sort();
  return sha(JSON.stringify([base, process.arch, specs]));
}

// Only validated catalogue specs reach this text.
export function dockerfile(baseTag: string, packages: string[], catalogue: Record<string, Package>): string {
  const of = (m: string) => packages.filter((p) => catalogue[p].manager === m).map((p) => catalogue[p].spec).sort();
  const pip = of('pip'), npm = of('npm');
  // Agents often type python, so python-is-python3 makes that work too.
  const apt = [...of('apt'), ...(pip.length ? ['python3', 'python3-pip', 'python-is-python3'] : [])];
  const out = [`FROM ${baseTag}`];
  if (apt.length) out.push(`RUN apt-get update && apt-get install -y --no-install-recommends ${apt.join(' ')} && rm -rf /var/lib/apt/lists/*`);
  if (pip.length) out.push(`RUN pip install --no-cache-dir --break-system-packages --only-binary :all: ${pip.join(' ')}`);
  if (npm.length) out.push(`RUN npm install -g --ignore-scripts ${npm.join(' ')}`);
  return out.join('\n') + '\n';
}

// Each instance has its own base name, so cleanup cannot remove one that another instance uses.
export const baseRepo = (instance: string) => (instance === 'main' ? 'contagents-base' : `contagents-base-${instance}`);

export type Cache = 'base' | 'hot' | 'cold' | 'built';

export class Images {
  config: Config; db: Db; base = baseFingerprint();
  pending = new Map<string, Promise<{ ref: string; cache: Cache }>>();
  inUse = new Map<string, number>();
  constructor(config: Config, db: Db) { this.config = config; this.db = db; }

  get baseTag() { return `${baseRepo(this.config.instance)}:${this.base}`; }
  get repo() { return `127.0.0.1:${this.config.registryPort}/contagents`; }

  // The base installs unpinned apt packages, so an old base is rebuilt without the build cache to pick up their patches.
  async ensureBase(now = Date.now()) {
    const created = Date.parse(await quiet(['image', 'inspect', '-f', '{{.Created}}', this.baseTag]));
    const stale = !!this.config.maxImageDays && created < now - this.config.maxImageDays * 86_400_000;
    await docker(['build', '-q', ...(stale ? ['--no-cache'] : []), '-t', this.baseTag, join(ROOT, 'image')], { timeout: 900_000 });
  }

  expired(row: ImageRow, now = Date.now()) { return !!this.config.maxImageDays && row.built < now - this.config.maxImageDays * 86_400_000; }

  // Package sets the planner may reuse, limited to what the caller holds.
  known(granted: string[]): string[][] {
    const rows = this.db.prepare('SELECT packages FROM images ORDER BY last_used DESC LIMIT 50').all() as { packages: string }[];
    return rows.map((r) => JSON.parse(r.packages) as string[]).filter((set) => set.every((p) => granted.includes(p)));
  }

  // Holds the image against eviction until release() is called.
  async acquire(packages: string[], catalogue: Record<string, Package>, emit: Emit = () => {}): Promise<{ ref: string; cache: Cache; release: () => void }> {
    if (!packages.length) return { ref: this.baseTag, cache: 'base', release: () => {} };
    const fp = fingerprint(this.base, packages, catalogue);
    this.inUse.set(fp, (this.inUse.get(fp) ?? 0) + 1);
    const release = () => {
      const n = this.inUse.get(fp)! - 1;
      if (n) this.inUse.set(fp, n); else this.inUse.delete(fp);
    };
    try {
      let job = this.pending.get(fp);
      if (!job) {
        job = this.resolve(fp, packages, catalogue, emit).finally(() => this.pending.delete(fp));
        this.pending.set(fp, job);
      }
      const got = await job;
      this.db.prepare('UPDATE images SET uses = uses + 1, last_used = ? WHERE fingerprint = ?').run(Date.now(), fp);
      await this.evict();
      return { ...got, release };
    } catch (e) { release(); throw e; }
  }

  private async resolve(fp: string, packages: string[], catalogue: Record<string, Package>, emit: Emit): Promise<{ ref: string; cache: Cache }> {
    const row = this.db.prepare('SELECT * FROM images WHERE fingerprint = ?').get(fp) as ImageRow | undefined;
    const expired = !!row && this.expired(row);
    if (row && !expired) {
      if (await quiet(['image', 'inspect', '-f', 'ok', row.ref])) return { ref: row.ref, cache: 'hot' };
      emit({ type: 'image', stage: 'pulling', packages });
      try {
        await docker(['pull', '-q', row.ref], { timeout: 600_000 }); // the digest in ref is verified by Docker
        this.db.prepare('UPDATE images SET hot = 1 WHERE fingerprint = ?').run(fp);
        return { ref: row.ref, cache: 'cold' };
      } catch (e) { console.error(`cold copy of ${fp} is unavailable, rebuilding: ${(e as Error).message}`); }
    }
    emit({ type: 'image', stage: 'building', packages, ...(expired && { expired: true }) });
    const tag = `${this.repo}:${fp}`;
    // Without the build cache, an expired image gets current apt and pip versions.
    await docker(['build', '-q', '--provenance=false', '--no-cache', '-t', tag, '-'], { timeout: 900_000, input: dockerfile(this.baseTag, packages, catalogue) });
    await docker(['push', '-q', tag], { timeout: 600_000 });
    const digests = JSON.parse(await docker(['image', 'inspect', '-f', '{{json .RepoDigests}}', tag])) as string[];
    const ref = digests.find((d) => d.startsWith(`${this.repo}@`));
    if (!ref) throw new Error('the pushed image has no digest');
    this.db.prepare(`INSERT INTO images (fingerprint, packages, ref, hot, uses, last_used, built) VALUES (?, ?, ?, 1, 0, ?, ?)
      ON CONFLICT (fingerprint) DO UPDATE SET ref = excluded.ref, hot = 1, last_used = excluded.last_used, built = excluded.built`).run(fp, JSON.stringify(packages), ref, Date.now(), Date.now());
    if (row && row.ref !== ref) await this.forget(row.ref);
    return { ref, cache: 'built' };
  }

  // Drops an image that a rebuild replaced. shortcut: its layers stay in the cold store until the next garbage collection, which runs when cleanup removes an image.
  private async forget(ref: string) {
    await quiet(['rmi', ref]);
    await fetch(`http://127.0.0.1:${this.config.registryPort}/v2/contagents/manifests/${ref.split('@')[1]}`, { method: 'DELETE' }).catch(() => {});
  }

  // Every image is already in the cold store, so eviction only drops the local copy.
  async evict() {
    const rows = this.db.prepare('SELECT * FROM images WHERE hot = 1 ORDER BY last_used DESC').all() as ImageRow[];
    for (const row of rows.slice(this.config.hotImages)) {
      if (this.inUse.has(row.fingerprint)) continue;
      this.db.prepare('UPDATE images SET hot = 0 WHERE fingerprint = ?').run(row.fingerprint);
      await quiet(['rmi', `${this.repo}:${row.fingerprint}`]);
      await quiet(['rmi', row.ref]);
    }
  }

  // Removes images that no request can reach any more, and those unused for coldDays.
  // Runs only before requests are accepted, because garbage collection must not meet a push.
  async cleanup(collectGarbage: () => Promise<void>, now = Date.now()): Promise<number> {
    const { packages: catalogue, coldDays, registryPort } = this.config;
    const keep = new Map<string, string>();
    for (const row of this.db.prepare('SELECT * FROM images').all() as ImageRow[]) {
      const packages = JSON.parse(row.packages) as string[];
      const reachable = packages.every((p) => Object.hasOwn(catalogue, p)) && fingerprint(this.base, packages, catalogue) === row.fingerprint;
      if (reachable && (!coldDays || row.last_used >= now - coldDays * 86_400_000)) keep.set(row.fingerprint, row.ref);
      else {
        await quiet(['rmi', row.ref]);
        this.db.prepare('DELETE FROM images WHERE fingerprint = ?').run(row.fingerprint);
      }
    }

    const local = async (repo: string) => (await quiet(['images', '--format', '{{.Tag}}', repo])).split('\n').filter((t) => t && t !== '<none>');
    for (const tag of await local(this.repo)) if (!keep.has(tag)) await quiet(['rmi', `${this.repo}:${tag}`]);
    const bases = this.baseTag.split(':')[0];
    for (const tag of await local(bases)) if (tag !== this.base) await quiet(['rmi', `${bases}:${tag}`]);

    const api = `http://127.0.0.1:${registryPort}/v2/contagents`;
    const headers = { accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json' };
    const listed = await fetch(`${api}/tags/list`);
    if (listed.status === 404) return 0; // nothing was ever pushed
    if (!listed.ok) throw new Error(`the registry replied ${listed.status} to a tag listing`);
    const tags = ((await listed.json()) as { tags: string[] | null }).tags ?? [];
    const keptDigests = new Set([...keep.values()].map((ref) => ref.split('@')[1]));
    let removed = 0;
    for (const tag of tags) {
      if (keep.has(tag)) continue;
      const head = await fetch(`${api}/manifests/${encodeURIComponent(tag)}`, { method: 'HEAD', headers });
      const digest = head.headers.get('docker-content-digest');
      if (!head.ok || !digest || keptDigests.has(digest)) continue; // deleting a digest removes every tag on it
      const gone = await fetch(`${api}/manifests/${digest}`, { method: 'DELETE' });
      if (!gone.ok) throw new Error(`the registry replied ${gone.status} to a delete`);
      removed++;
    }
    if (removed) await collectGarbage();
    return removed;
  }
}
