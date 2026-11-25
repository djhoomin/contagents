import { execFile } from 'node:child_process';

export function docker(args: string[], opts: { signal?: AbortSignal; env?: Record<string, string>; timeout?: number; input?: string } = {}): Promise<string> {
  return new Promise((ok, fail) => {
    const child = execFile('docker', args, {
      maxBuffer: 32 << 20, timeout: opts.timeout ?? 120_000, signal: opts.signal, env: { ...process.env, ...opts.env },
    }, (err, stdout, stderr) => (err ? fail(opts.signal?.aborted ? err : new Error(`docker ${args[0]} failed: ${stderr.slice(-2000) || err.message}`)) : ok(stdout.trim())));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}
export const quiet = (args: string[]) => docker(args).catch(() => '');
