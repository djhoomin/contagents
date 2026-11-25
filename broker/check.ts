import { safePath, under, type ServiceRule } from '../src/token.ts';

const COMMON = ['model', 'messages', 'max_tokens', 'stream', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k'];
const KEYS: Record<string, string[]> = {
  'anthropic-messages': [...COMMON, 'system', 'thinking', 'output_config', 'stop_sequences', 'metadata', 'cache_control'],
  'openai-completions': [...COMMON, 'stream_options', 'store', 'max_completion_tokens', 'reasoning_effort', 'parallel_tool_calls',
    'prompt_cache_key', 'stop', 'enable_thinking', 'chat_template_kwargs'],
};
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
  if (path !== (api === 'anthropic-messages' ? '/v1/messages' : '/chat/completions')) return 'this model endpoint is not allowed';
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'body must be an object';
  if (body.model !== model) return 'this model is not allowed';
  const extra = Object.keys(body).find((k) => !KEYS[api].includes(k));
  if (extra) return `field ${extra} is not allowed`;
  if (body.tools !== undefined && !Array.isArray(body.tools)) return 'tools must be a list';
  for (const t of body.tools ?? []) if (![undefined, null, 'custom', 'function'].includes(t?.type)) return `provider tool ${t.type} is not allowed`;
  if (!Array.isArray(body.messages)) return 'messages must be a list';
  for (const content of [body.system, ...body.messages.map((m: any) => m?.content)]) {
    const bad = badContent(content);
    if (bad) return bad;
  }
  return null;
}

export function allowedService(rules: ServiceRule[] | undefined, method: string, path: string): boolean {
  return safePath(path) && (rules ?? []).some((r) => r.methods.includes(method) && under(path, r.pathPrefix));
}
