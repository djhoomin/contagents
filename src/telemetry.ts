import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { access } from './ui.ts';

export type Telemetry = { url: string; headers?: Record<string, string>; content?: boolean };
export type RunRecord = { id: string; principal: string; query: string; status: string; at: number; end: number; plan?: unknown; cache?: string; answer?: string; error?: string };
type Stored = { at: number; type: string; [k: string]: any };
type Value = string | number | boolean | undefined;

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
const attributes = (o: Record<string, Value>) => Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([key, v]) => ({
  key, value: typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === 'boolean' ? { boolValue: v } : { stringValue: v },
}));

// One trace per run. Queries, answers, tool arguments, URLs and the agent's reasons are private, so they are left out unless content is on.
export function toSpans(run: RunRecord, events: Stored[], content: boolean) {
  const traceId = hex(16), rootId = hex(8), spans: object[] = [];
  const add = (name: string, parent: string, start: number, end: number, attrs: Record<string, Value>, failed = false, spanId = hex(8)) => {
    spans.push({ traceId, spanId, parentSpanId: parent, name, kind: 1, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(Math.max(start, end)),
      attributes: attributes(attrs), status: { code: failed ? 2 : 1 } });
  };
  let planning: { id: string; at: number } | undefined, agent: { id: string; at: number } | undefined;
  const closeAgent = (at: number) => { if (agent) add('agent', rootId, agent.at, at, {}, false, agent.id); agent = undefined; };
  for (const e of events) {
    if (e.type === 'planning') { closeAgent(e.at); planning = { id: hex(8), at: e.at }; }
    else if (e.type === 'planned' && planning) {
      add('plan', rootId, planning.at, e.at, { 'contagents.access': access(e.plan), 'contagents.plan_cached': !!e.cached }, false, planning.id);
      planning = undefined;
    } else if (e.type === 'image_ready') add('image', rootId, e.at - e.ms, e.at, { 'contagents.cache': e.cache });
    else if (e.type === 'agent_started') agent = { id: hex(8), at: e.at };
    else if (e.type === 'model_call') add(`chat ${e.model}`, (e.phase === 'planner' ? planning?.id : agent?.id) ?? rootId, e.at - e.ms, e.at, {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': e.model, 'gen_ai.usage.input_tokens': e.input, 'gen_ai.usage.output_tokens': e.output,
      'contagents.phase': e.phase, 'contagents.cost_usd': e.cost,
    });
    else if (e.type === 'tool_done') add(`execute_tool ${e.tool}`, agent?.id ?? rootId, e.at - e.ms, e.at, {
      'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': e.tool,
      'contagents.tool.args': content ? [...events].reverse().find((s) => s.type === 'tool_started' && s.tool === e.tool && s.at <= e.at)?.args : undefined,
    }, !e.ok);
    else if (e.type === 'broker') add('service call', agent?.id ?? rootId, e.at, e.at, {
      'http.request.method': e.method, 'http.response.status_code': e.status, 'url.full': content ? e.url : undefined,
    }, e.status >= 400);
    else if (e.type === 'escalating') add('escalation', agent?.id ?? rootId, e.at, e.at, { 'contagents.missing': content ? e.missing : undefined });
  }
  closeAgent(run.end);
  add('contagents.run', '', run.at, run.end, {
    'contagents.run_id': run.id, 'enduser.id': run.principal, 'contagents.status': run.status, 'contagents.cache': run.cache,
    'contagents.access': run.plan ? access(run.plan) : undefined,
    'contagents.query': content ? run.query : undefined, 'contagents.answer': content ? run.answer : undefined, 'contagents.error': content ? run.error : undefined,
  }, run.status !== 'ok', rootId);
  return { resourceSpans: [{ resource: { attributes: attributes({ 'service.name': 'contagents' }) }, scopeSpans: [{ scope: { name: 'contagents' }, spans }] }] };
}

// Header values can name secrets as ${NAME}, read from secrets.env, so keys stay out of the config.
export function exporter(t: Telemetry, secretsFile: string): (run: RunRecord, events: Stored[]) => void {
  const secrets: Record<string, string> = {};
  if (existsSync(secretsFile)) for (const line of readFileSync(secretsFile, 'utf8').split('\n')) {
    const m = /^([A-Za-z_]\w*)=(\S.*)$/.exec(line);
    if (m) secrets[m[1]] = m[2];
  }
  const headers = Object.fromEntries(Object.entries(t.headers ?? {}).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_, n) => {
    if (!(n in secrets)) throw new Error(`telemetry header ${k} names ${n}, which is not in secrets.env`);
    return secrets[n];
  })]));
  const url = /\/v1\/traces\/?$/.test(t.url) ? t.url : `${t.url.replace(/\/$/, '')}/v1/traces`;
  // Export never delays or fails a run, so errors are only logged.
  return (run, events) => void fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(toSpans(run, events, !!t.content)), signal: AbortSignal.timeout(5_000),
  }).then((r) => { if (!r.ok) console.error(`telemetry export got HTTP ${r.status}`); }, (e) => console.error(`telemetry export failed: ${(e as Error).message}`));
}
