import type { Event } from './events.ts';

// Agents and services write much of this text, so terminal control codes and direction overrides are removed.
export const clean = (s: unknown) => String(s).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‎‏‪-‮⁦-⁩]/g, '');
const oneLine = (s: unknown, max = 90) => { const t = clean(s).replace(/\s+/g, ' '); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
export const secs = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

export function access(p: any): string {
  const items = [...(p?.tools ?? []), ...(p?.packages ?? []), ...Object.entries(p?.folders ?? {}).map(([f, m]) => `${f} (${m})`),
    ...Object.entries(p?.services ?? {}).map(([s, rules]: any) => `${s} (${rules.map((r: any) => `${r.methods.join('/')} ${r.pathPrefix}`).join(', ')})`)];
  return items.join(', ') || 'no access needed';
}
export const usage = (u: any) => `${u.input} tokens in, ${u.output} out${u.cost ? `, $${u.cost.toFixed(4)}` : ''}`;

// A finished step becomes a line. Steps in progress become the live status.
export function describe(e: Event): { line?: string; status?: string } {
  switch (e.type) {
    case 'planning': return { status: 'Choosing the least access needed' };
    case 'planned': return { line: `✓ ${e.cached ? 'Reused a plan' : `Planned in ${secs(e.ms)}`}. Access is ${oneLine(access(e.plan), 200)}`, status: 'Preparing the image' };
    case 'image': return { status: `${e.stage === 'building' ? `${e.expired ? 'Rebuilding an expired' : 'Building an'} image with` : 'Fetching the cold image with'} ${e.packages.join(', ')}` };
    case 'image_ready': return { line: `✓ Image ready in ${secs(e.ms)} (${e.cache})` };
    case 'agent_started': return { status: 'Starting the agent' };
    case 'thinking': return { status: 'Thinking' };
    case 'tool_started': return { status: `${oneLine(e.tool)}  ${oneLine(e.args)}`, line: `  → ${oneLine(e.tool)}  ${oneLine(e.args)}` };
    case 'tool_done': return { status: 'Thinking', ...(!e.ok && { line: `  ✗ ${oneLine(e.tool)} failed after ${secs(e.ms)}` }) };
    case 'model_retry': return { line: `! The model is being retried. ${oneLine(e.reason)}` };
    case 'escalating': return { line: `! The agent needs more. ${oneLine(e.missing, 200)}` };
    case 'broker': return { line: `${e.status >= 400 ? '✗' : '✓'} Service call ${oneLine(e.method)} ${oneLine(e.url)} returned ${e.status}${e.note ? `, ${oneLine(e.note)}` : ''}` };
    default: return {};
  }
}

export class Progress {
  private out = process.stderr; private live = !!process.stderr.isTTY; private status = ''; private began = Date.now(); private timer?: NodeJS.Timeout;
  private midText = false;
  start() { if (this.live) this.timer = setInterval(() => this.draw(), 200); }
  private erase() { if (this.live && !this.midText) this.out.write('\r\x1b[2K'); }
  private draw() {
    if (!this.live || this.midText || !this.status) return;
    const width = Math.max(20, (this.out.columns ?? 80) - 1);
    this.out.write(`\r\x1b[2K${`… ${this.status}  ${secs(Date.now() - this.began)}`.slice(0, width)}`);
  }
  // Answer text goes to stdout as it arrives when someone is watching.
  text(s: string) { this.erase(); this.midText = true; process.stdout.write(clean(s)); }
  event(e: Event) {
    if (e.type === 'text') { if (process.stdout.isTTY) this.text(e.delta); else this.status = 'Writing the answer'; return; }
    const { line, status } = describe(e);
    if (status) this.status = status;
    if (line || status) {
      this.endText();
      if (line) { this.erase(); this.out.write(line + '\n'); }
      this.draw();
    }
  }
  endText() { if (this.midText) { process.stdout.write('\n'); this.midText = false; } }
  stop() { clearInterval(this.timer); this.endText(); this.erase(); this.status = ''; }
}
