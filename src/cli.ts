#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { hashToken } from './policy.ts';
import { startServer } from './server.ts';

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'serve') {
  const s = await startServer(arg ?? 'config.json').catch((e: Error) => { console.error(e.message); process.exit(1); });
  console.log(`contagents is listening on http://127.0.0.1:${s.port}`);
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { if (!stopping) { stopping = true; void s.stop().then(() => process.exit(0)); } });
} else if (cmd === 'token') {
  const token = randomBytes(32).toString('base64url');
  console.log(`token (give to the caller)  ${token}\ntokenSha256 (put in config) ${hashToken(token)}`);
} else if (cmd === 'run' && arg) {
  // node:http has no response timeout, and fetch gives up after five minutes.
  const req = request(process.env.CONTAGENTS_URL ?? 'http://127.0.0.1:8787/v1/runs', {
    method: 'POST', headers: { authorization: `Bearer ${process.env.CONTAGENTS_TOKEN ?? ''}`, 'content-type': 'application/json' },
  }, async (res) => {
    let text = '';
    for await (const c of res.setEncoding('utf8')) text += c;
    const { answer, ...rest } = JSON.parse(text);
    if (answer !== undefined) console.log(answer);
    console.error(JSON.stringify(rest, null, 2));
    process.exitCode = res.statusCode === 200 ? 0 : 1;
  });
  req.on('error', (e) => { console.error(e.message); process.exitCode = 1; });
  req.end(JSON.stringify({ query: arg }));
} else {
  console.error('usage: contagents serve [config.json] | run "<query>" | token');
  process.exitCode = 2;
}
