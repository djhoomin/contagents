import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { basename } from 'node:path';
import { request as secure } from 'node:https';
import { createInterface } from 'node:readline/promises';
import { apiUrl, readToken } from './home.ts';
import { savedToken } from './login.ts';
import { Progress, access, clean, describe, secs, usage } from './ui.ts';

// A refused credential is named, because a saved sign-in wins over the token file and is easy to forget.
let used: 'env' | 'login' | 'file' = 'file';
const UNACCEPTED = {
  env: 'The token in CONTAGENTS_TOKEN was not accepted. Fix it, or unset it to use your sign-in or the token file.',
  login: 'Your saved sign-in was not accepted. Run "contagents login" to sign in again, or "contagents logout" to use the token file instead.',
  file: 'The token file was not accepted. Run "contagents setup" to make a new token, or set CONTAGENTS_TOKEN.',
};
const hint = (code: number) => (code === 401 ? UNACCEPTED[used] : code === 429 ? 'Too many runs are active. Try again when one finishes.' : undefined);
const STUCK = 'Try asking again in other words, for example by naming the file type or the tool it needs, or ask an admin for more access.';
const fail = (message: string) => { console.error(message); process.exitCode = 1; };

// node:http has no response timeout, and fetch gives up after five minutes.
// An explicit token wins, then a sign-in, then the token file.
async function call(method: string, path: string, body?: object): Promise<{ code: number; res: import('node:http').IncomingMessage }> {
  const signedIn = process.env.CONTAGENTS_TOKEN === undefined ? await savedToken() : null;
  used = process.env.CONTAGENTS_TOKEN !== undefined ? 'env' : signedIn !== null ? 'login' : 'file';
  const token = process.env.CONTAGENTS_TOKEN ?? signedIn ?? readToken();
  return new Promise((ok, bad) => {
    const url = apiUrl();
    const req = (url.startsWith('https:') ? secure : request)(url + path, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/x-ndjson', 'content-type': 'application/json' } },
      (res) => ok({ code: res.statusCode!, res }));
    req.on('error', (e: NodeJS.ErrnoException) => bad(e.code === 'ECONNREFUSED' ? new Error(`Nothing is listening at ${url}. Start it with "contagents service install" or "contagents serve".`) : e));
    req.end(body && JSON.stringify(body));
  });
}
async function json(res: AsyncIterable<any>): Promise<any> {
  let text = '';
  for await (const c of res) text += c;
  return JSON.parse(text);
}
const refused = async (code: number, res: any) => fail(hint(code) ?? clean((await json(res).catch(() => ({}))).error ?? `The server replied ${code}.`));

export async function run(query: string, asJson: boolean, follow = false, paths: string[] = []) {
  const files = [];
  for (const p of paths) {
    try { files.push({ name: basename(p), data: readFileSync(p).toString('base64') }); } catch (e) { return fail(`Cannot read ${p}: ${(e as NodeJS.ErrnoException).code}.`); }
  }
  const attach = files.length ? { files } : {};
  if (!follow) return stream('/v1/runs', { query, ...attach }, asJson);
  const { code, res } = await call('GET', '/v1/runs');
  if (code !== 200) return refused(code, res);
  const last = (await json(res)).runs[0];
  if (!last) return fail('There is no earlier run to follow up on.');
  return stream('/v1/runs', { query, continue: last.id, ...attach }, asJson);
}
export const approve = (id: string, asJson: boolean) =>
  /^[0-9a-f]{16}$/.test(id) ? stream(`/v1/runs/${id}/approve`, {}, asJson) : fail('A run ID has 16 letters and digits. "contagents runs" lists them.');

async function stream(path: string, payload: object, asJson: boolean): Promise<void> {
  const { code, res } = await call('POST', path, payload);
  res.setEncoding('utf8');
  if (code !== 200) return refused(code, res);
  const began = Date.now(), progress = new Progress();
  let buffer = '', result: any, id = '', shown = '', input = 0, output = 0, cost = 0;
  progress.start();
  process.once('SIGINT', () => { progress.stop(); console.error('Cancelled. The container is being removed.'); process.exit(130); });
  try {
    for await (const chunk of res) {
      buffer += chunk;
      for (let i: number; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
        const e = JSON.parse(buffer.slice(0, i));
        if (e.type === 'accepted') id = e.run_id;
        else if (e.type === 'result') result = e;
        else {
          if (e.type === 'model_call') { input += e.input; output += e.output; cost += e.cost; }
          if (e.type === 'text') shown += e.delta; else if (e.type === 'thinking') shown = '';
          if (!(asJson && e.type === 'text')) progress.event(e);
        }
      }
    }
  } catch { /* reported below, because there is no result */ }
  progress.stop();
  if (!result) return fail(`The server closed the connection before run ${id} finished.`);
  const { type: _, code: status, ...body } = result;
  if (asJson) console.log(JSON.stringify(body, null, 2));
  else if (status === 200 && !(process.stdout.isTTY && shown === body.answer)) console.log(clean(body.answer)); // not already streamed
  // An approvable stop is explained by the prompt below, so it is not shown as a failure.
  else if (status !== 200 && !body.proposed) console.error(`✗ ${clean(body.status)}. ${clean(body.error)}${body.missing ? `\n  The agent needed this. ${clean(body.missing)}` : ''}${body.status === 'needs_access' ? `\n  ${STUCK}` : ''}`);
  console.error(`\n${status === 200 ? 'Done' : body.proposed ? 'Paused' : 'Stopped'} in ${secs(Date.now() - began)}, ${usage({ input, output, cost })}. Details: contagents show ${id}`);
  if (status !== 200) process.exitCode = 1;
  if (!body.proposed) return;
  // The caller sees the exact access and never the agent's reasoning alone.
  console.error([
    '',
    ...(body.adds ? [`The agent asks for this extra access: ${clean(access(body.adds))}.`] : []),
    ...(body.flow ? [`This run would let an agent read private data and send data out: ${clean(access(body.flow))}.`] : []),
    ...(body.repeats_changes ? ['Approving runs the query again, including any changes the first run already made.'] : []),
  ].join('\n'));
  if (asJson || !process.stdin.isTTY || !process.stderr.isTTY) return console.error(`To allow it, run "contagents approve ${id}" within ${secs(body.approve_within_ms)}.`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const yes = /^y(es)?$/i.test((await rl.question('Allow this access for one run? [y/N] ')).trim());
  rl.close();
  if (yes) { process.exitCode = 0; return approve(id, asJson); }
}

export async function runs() {
  const { code, res } = await call('GET', '/v1/runs');
  if (code !== 200) return refused(code, res);
  const list = (await json(res)).runs;
  if (!list.length) return console.log('There are no runs yet.');
  for (const r of list) console.log([r.id, new Date(r.at).toLocaleString().padEnd(22), clean(r.status).padEnd(19), (r.ms == null ? '' : secs(r.ms)).padStart(8),
    (r.usage.cost ? `$${r.usage.cost.toFixed(4)}` : '').padStart(8), (r.cache ?? '').padEnd(5), clean(r.query).replace(/\s+/g, ' ').slice(0, 60)].join('  '));
}

export async function show(id: string, asJson: boolean) {
  if (!/^[0-9a-f]{16}$/.test(id)) return fail('A run ID has 16 letters and digits. "contagents runs" lists them.');
  const { code, res } = await call('GET', `/v1/runs/${id}`);
  if (code !== 200) return refused(code, res);
  const r = await json(res);
  if (asJson) return console.log(JSON.stringify(r, null, 2));
  console.log(`Query    ${clean(r.query)}\nStatus   ${clean(r.status)}\nTime     ${new Date(r.at).toLocaleString()}${r.ms == null ? '' : `, took ${secs(r.ms)}`}\nAccess   ${clean(access(r.plan))}\nImage    ${r.cache ?? 'none'}\nUsage    ${usage(r.usage)}\n`);
  for (const e of r.events) {
    const text = e.type === 'model_call' ? `  ${clean(e.phase)} called ${clean(e.model)}, ${usage(e)}, ${secs(e.ms)}` : describe(e).line ?? (describe(e).status && `… ${describe(e).status}`);
    if (text) console.log(`${`+${secs(e.at - r.at)}`.padStart(9)}  ${text}`);
  }
  if (r.result?.answer) console.log(`\n${clean(r.result.answer)}`);
  else if (r.result?.error) console.log(`\n${clean(r.result.error)}`);
}
