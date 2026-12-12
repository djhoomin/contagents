import type { Plan } from './policy.ts';

export type Event =
  | { type: 'planning' } | { type: 'planned'; plan: Plan; ms: number; cached?: boolean }
  | { type: 'image'; stage: 'pulling' | 'building'; packages: string[]; expired?: boolean } | { type: 'image_ready'; cache: string; ms: number }
  | { type: 'agent_started' } | { type: 'thinking' } | { type: 'text'; delta: string }
  | { type: 'tool_started'; tool: string; args: string } | { type: 'tool_done'; tool: string; ok: boolean; ms: number }
  | { type: 'model_call'; phase: 'planner' | 'agent'; model: string; input: number; output: number; cost: number; ms: number }
  | { type: 'model_retry'; reason: string } | { type: 'escalating'; missing: string }
  | { type: 'broker'; method: string; url: string; status: number; note: string };
export type Emit = (e: Event) => void;

// Text chunks are streamed to the caller and not stored, because the answer is.
export const stored = (e: Event) => e.type !== 'text' && e.type !== 'thinking';

// A process in a container can write any record to the container's output, so the stored events a run can cause are capped.
// Tool events have their own cap, so a long run's tool calls cannot push out the model_call events that its usage is summed from.
// The events the server makes itself are few, so they are always kept.
export function keeper(): (e: Event) => boolean {
  let tools = 0, calls = 0;
  return (e) => stored(e) && (e.type === 'tool_started' || e.type === 'tool_done' ? ++tools <= 1000 : e.type === 'model_call' || e.type === 'model_retry' ? ++calls <= 2000 : true);
}

// Turns one pi RPC record into an event. The record comes from an untrusted container, so every field is checked.
export function fromPi(r: any, phase: 'planner' | 'agent'): Event | null {
  const str = (v: unknown, max = 500) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v) ?? '').slice(0, max);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  if (r.type === 'message_end' && r.message?.role === 'assistant') {
    const u = r.message.usage ?? {};
    return { type: 'model_call', phase, model: str(r.message.model, 100), input: num(u.input) + num(u.cacheRead) + num(u.cacheWrite), output: num(u.output), cost: num(u.cost?.total), ms: num(r.message.durationMs) };
  }
  if (r.type === 'auto_retry_start') return { type: 'model_retry', reason: str(r.errorMessage) };
  if (phase === 'planner') return null;
  if (r.type === 'turn_start') return { type: 'thinking' };
  if (r.type === 'message_update' && r.assistantMessageEvent?.type === 'text_delta') return { type: 'text', delta: str(r.assistantMessageEvent.delta, 10_000) };
  if (r.type === 'tool_execution_start') return { type: 'tool_started', tool: str(r.toolName, 50), args: str(r.args?.command ?? r.args?.path ?? r.args) };
  if (r.type === 'tool_execution_end') return { type: 'tool_done', tool: str(r.toolName, 50), ok: r.isError !== true, ms: num(r.durationMs) };
  return null;
}
