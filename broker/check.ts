import { safePath, under, type ServiceRule } from '../src/token.ts';

const COMMON = ['model', 'messages', 'max_tokens', 'stream', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k'];
const KEYS: Record<string, string[]> = {
  'anthropic-messages': [...COMMON, 'system', 'thinking', 'output_config', 'stop_sequences', 'metadata', 'cache_control'],
  'openai-completions': [...COMMON, 'stream_options', 'store', 'max_completion_tokens', 'reasoning_effort', 'parallel_tool_calls',
    'prompt_cache_key', 'stop', 'enable_thinking', 'chat_template_kwargs'],
  'mistral-conversations': [...COMMON, 'stop', 'random_seed', 'response_format', 'presence_penalty', 'frequency_penalty', 'parallel_tool_calls', 'reasoning_effort',
    'prompt_mode', 'prompt_cache_key', 'safe_prompt'],
  // Fields that point at state OpenAI keeps, such as previous_response_id, conversation and prompt, are left out.
  'openai-responses': ['model', 'input', 'stream', 'store', 'tools', 'tool_choice', 'temperature', 'top_p', 'max_output_tokens', 'service_tier', 'reasoning', 'include',
    'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options', 'parallel_tool_calls'],
};
const PATH: Record<string, string> = { 'anthropic-messages': '/v1/messages', 'openai-completions': '/chat/completions', 'mistral-conversations': '/v1/chat/completions', 'openai-responses': '/responses' };
// The input items and parts pi sends. Files, item references and hosted tool calls are left out, because each makes OpenAI fetch or reuse something.
const ITEMS = [undefined, 'message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'reasoning'];
const PARTS = ['input_text', 'output_text', 'input_image'];

function badParts(content: any): string | null {
  if (content == null || typeof content === 'string') return null;
  if (!Array.isArray(content)) return 'content must be text or a list';
  for (const p of content) {
    if (!PARTS.includes(p?.type)) return `content type ${p?.type} is not allowed`;
    if (p.type === 'input_image' && (p.file_id !== undefined || !String(p.image_url).startsWith('data:'))) return 'images must be inline';
  }
  return null;
}

function badResponsesRequest(body: any): string | null {
  if (body.store !== false) return 'OpenAI may not store the run';
  if (body.include !== undefined && !(Array.isArray(body.include) && body.include.every((i: unknown) => i === 'reasoning.encrypted_content'))) return 'include may only ask for encrypted reasoning';
  if (!Array.isArray(body.input)) return 'input must be a list';
  for (const item of body.input) {
    if (!ITEMS.includes(item?.type)) return `input type ${item?.type} is not allowed`;
    const bad = badParts(item.type?.endsWith('_output') ? item.output : item.content);
    if (bad) return bad;
  }
  return null;
}
const BLOCKS = ['text', 'image', 'image_url', 'tool_use', 'tool_result', 'tool_reference', 'thinking', 'redacted_thinking'];

function badContent(content: any): string | null {
  if (content == null || typeof content === 'string') return null;
  if (!Array.isArray(content)) return 'content must be text or a list';
  for (const b of content) {
    if (typeof b === 'string') continue;
    if (!BLOCKS.includes(b?.type)) return `content type ${b?.type} is not allowed`;
    if (b.type === 'image' && b.source?.type !== 'base64') return 'images must be inline';
    if (b.type === 'image_url' && !String(b.image_url?.url ?? b.image_url).startsWith('data:')) return 'images must be inline';
    if (b.type === 'tool_result') { const bad = badContent(b.content); if (bad) return bad; }
  }
  return null;
}

// Blocks every feature that would make the provider fetch or run something for the agent.
export function badModelRequest(api: string, path: string, model: string, body: any): string | null {
  if (path !== PATH[api]) return 'this model endpoint is not allowed';
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'body must be an object';
  if (body.model !== model) return 'this model is not allowed';
  const extra = Object.keys(body).find((k) => !KEYS[api].includes(k));
  if (extra) return `field ${extra} is not allowed`;
  if (body.tools !== undefined && !Array.isArray(body.tools)) return 'tools must be a list';
  for (const t of body.tools ?? []) if (![undefined, null, 'custom', 'function'].includes(t?.type)) return `provider tool ${t.type} is not allowed`;
  if (api === 'openai-responses') return badResponsesRequest(body);
  if (api === 'openai-completions' && body.store !== undefined && body.store !== false) return 'OpenAI may not store the run';
  if (!Array.isArray(body.messages)) return 'messages must be a list';
  for (const content of [body.system, ...body.messages.map((m: any) => m?.content)]) {
    const bad = badContent(content);
    if (bad) return bad;
  }
  return null;
}

export const upstreamUrl = (base: string, kind: 'model' | 'service', rest: string, query?: string) =>
  base.replace(/\/$/, '') + rest + (kind === 'model' ? '' : (query ?? ''));

export function allowedService(rules: ServiceRule[] | undefined, method: string, path: string): boolean {
  return safePath(path) && (rules ?? []).some((r) => r.methods.includes(method) && under(path, r.pathPrefix));
}

// GitHub App installation tokens are narrowed to the repos and permissions a run's rules reach. A rule outside /repos/<owner>/<repo>
// keeps every repo of the installation, and a path whose permission is not known here keeps the installation's permissions.
const PERMISSION: Record<string, string> = { issues: 'issues', labels: 'issues', milestones: 'issues', pulls: 'pull_requests', contents: 'contents', commits: 'contents', git: 'contents', actions: 'actions' };
export function githubScope(rules: ServiceRule[]): { repositories?: string[]; permissions?: Record<string, string> } {
  const repos = new Set<string>(), permissions: Record<string, string> = {};
  let everyRepo = false, known = true;
  for (const r of rules) {
    const m = /^\/repos\/[^/]+\/([^/]+)(?:\/([^/]+))?/.exec(r.pathPrefix);
    if (!m) { everyRepo = true; known = false; continue; }
    repos.add(m[1]);
    const p = m[2] && Object.hasOwn(PERMISSION, m[2]) ? PERMISSION[m[2]] : undefined;
    if (!p) { known = false; continue; }
    if (permissions[p] !== 'write') permissions[p] = r.methods.some((x) => x !== 'GET' && x !== 'HEAD') ? 'write' : 'read';
  }
  return { ...(!everyRepo && repos.size && { repositories: [...repos] }), ...(known && Object.keys(permissions).length && { permissions }) };
}

// A private key may arrive on one line, from secrets.env or a password field, so the PEM is rebuilt with its line breaks.
export function pem(key: string): string {
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(key.replace(/\\n/g, '\n'));
  return m ? `-----BEGIN ${m[1]}-----\n${m[2].replace(/\s+/g, '').match(/.{1,64}/g)!.join('\n')}\n-----END ${m[1]}-----\n` : key;
}
