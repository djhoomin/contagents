import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openDb } from './db.ts';
import { Images } from './images.ts';
import { parsePlan, plannerPrompt } from './planner.ts';
import { Denied, NeedsAccess, authenticate, authorize, authorizeEscalation, canEscalate, grantsFor, loadConfig, type Plan } from './policy.ts';
import { Runner } from './runner.ts';

const NOTHING: Plan = { tools: [], packages: [], folders: {}, services: {} };

export async function startServer(configFile: string) {
  const boot = loadConfig(configFile);
  const dir = dirname(resolve(configFile));
  mkdirSync(join(dir, 'state'), { recursive: true });
  const db = openDb(join(dir, 'state', 'contagents.db'));
  const images = new Images(boot, db);
  const runner = new Runner(boot);
  await images.ensureBase();
  const secrets = join(dir, 'secrets.env');
  await runner.start(join(dir, 'state'), existsSync(secrets) ? secrets : null);
  let active = 0;

  async function handle(principal: string, query: string, signal: AbortSignal) {
    const id = randomBytes(8).toString('hex');
    const began = Date.now();
    const audit: { plan?: Plan; image?: string; cache?: string } = {};
    let retry: { first: Plan; missing: string } | undefined;
    const finish = (code: number, status: string, result: object) => {
      const body = { ...result, ...(retry && { escalated: true, first_plan: retry.first, missing: retry.missing }) };
      db.prepare('UPDATE runs SET plan = ?, image = ?, cache = ?, status = ?, detail = ?, ms = ? WHERE id = ?')
        .run(audit.plan ? JSON.stringify(audit.plan) : null, audit.image ?? null, audit.cache ?? null, status, JSON.stringify(body), Date.now() - began, id);
      return { code, body: { run_id: id, status, ...body } };
    };
    db.prepare('INSERT INTO runs (id, at, principal, query, status) VALUES (?, ?, ?, ?, ?)').run(id, began, principal, query, 'running');
    try {
      for (const turn of ['', '-e']) {
        const config = loadConfig(configFile);
        if (!Object.hasOwn(config.principals, principal)) throw new Denied('this credential was revoked');
        const grants = grantsFor(config, principal);
        let parsed: ReturnType<typeof parsePlan> = { error: '' };
        for (let attempt = 0; attempt < 2 && 'error' in parsed; attempt++) {
          const reply = await runner.run({
            id: `${id}${turn}-p${attempt}`, image: images.baseTag, model: boot.models.planner, plan: NOTHING, folders: {}, signal, agent: false,
            prompt: plannerPrompt(config, grants, images.known(grants.packages), query, parsed.error, retry), timeoutMs: Math.min(120_000, boot.runTimeoutMs),
          });
          parsed = parsePlan('answer' in reply ? reply.answer : '');
        }
        if ('error' in parsed) return finish(502, 'planner_failed', { error: `the planner's reply was unusable because ${parsed.error}` });
        if ('insufficient' in parsed) return finish(403, 'insufficient_access', { error: parsed.insufficient });
        const plan = parsed.plan;

        const check = () => { // policy is read again because it can change while a run is planned or built
          const now = loadConfig(configFile);
          if (!Object.hasOwn(now.principals, principal)) throw new Denied('this credential was revoked');
          authorize(plan, grantsFor(now, principal));
          return now;
        };
        audit.plan = plan;
        const { packages } = check();
        if (retry) authorizeEscalation(retry.first, plan);
        const image = await images.acquire(plan.packages, packages);
        let outcome;
        try {
          Object.assign(audit, { image: image.ref, cache: image.cache });
          signal.throwIfAborted();
          const folders = check().folders;
          const where = Object.entries(plan.folders).map(([f, m]) => `/work/${f} (${m === 'rw' ? 'read and write' : 'read only'})`).join(', ') || 'none';
          const svc = Object.entries(plan.services).map(([s, r]) => `${s} ${JSON.stringify(r)}`).join(', ') || 'none';
          outcome = await runner.run({
            id: `${id}${turn}`, image: image.ref, model: boot.models.agent, plan, folders, signal, timeoutMs: boot.runTimeoutMs, agent: true,
            prompt: `You run in an isolated container. Folders: ${where}. Services: ${svc}. Installed packages: ${plan.packages.join(', ') || 'none'}. There is no other network access. If you cannot finish without a tool or package you do not have, call request_access. Otherwise answer.\n\nRequest:\n${query}`,
          });
        } finally { image.release(); }
        if ('answer' in outcome) return finish(200, 'ok', { answer: outcome.answer, plan, cache: image.cache });
        if (retry) throw new NeedsAccess(`the second run also stopped, because ${outcome.missing}`);
        if (!canEscalate(plan)) return finish(409, 'needs_access', { error: 'the run could change data, so it is not repeated automatically', missing: outcome.missing, plan });
        retry = { first: plan, missing: outcome.missing };
      }
      throw new Error('unreachable');
    } catch (e) {
      if (e instanceof NeedsAccess) return finish(409, 'needs_access', { error: e.message, plan: audit.plan });
      if (e instanceof Denied) return finish(403, 'denied', { error: e.message });
      console.error(`run ${id}:`, e);
      return finish(500, 'failed', { error: (e as Error).message });
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, body: object) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json', ...(code === 413 ? { connection: 'close' } : {}) });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== 'POST' || req.url !== '/v1/runs') return send(404, { error: 'not found' });
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
      const principal = token && authenticate(loadConfig(configFile), token);
      if (!principal) return send(401, { error: 'invalid credential' });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) { if ((size += c.length) > 65_536) return send(413, { error: 'body is over 64 KB' }); chunks.push(c); }
      let query: unknown;
      try { query = JSON.parse(Buffer.concat(chunks).toString())?.query; } catch { /* handled below */ }
      if (typeof query !== 'string' || !query.trim()) return send(400, { error: 'send {"query": "..."}' });
      if (active >= boot.maxRuns) return send(429, { error: 'too many active runs' });
      const gone = new AbortController();
      res.on('close', () => { if (!res.writableFinished) gone.abort(); });
      active++;
      try { const r = await handle(principal, query, gone.signal); send(r.code, r.body); } finally { active--; }
    } catch (e) {
      console.error(e);
      send(500, { error: 'internal error' });
    }
  }

  db.prepare("UPDATE runs SET status = 'interrupted' WHERE status = 'running'").run();
  const server = createServer(route);
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(boot.port, '127.0.0.1', ok); });
  return {
    port: boot.port, db, images, runner,
    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      while (active) await new Promise((r) => setTimeout(r, 100));
      await runner.sweep();
      db.close();
    },
  };
}
