import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { home } from './home.ts';

// Copies a reviewed tool into its hash folder and prints the config entry. It never edits config.json, so pinning and granting stay a person's decisions.
export function addTool(file: string): void {
  const source = readFileSync(file);
  const sha256 = createHash('sha256').update(source).digest('hex');
  const dir = join(home(), 'tools', sha256);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const target = join(dir, 'tool.ts');
  if (!existsSync(target)) { copyFileSync(file, target); chmodSync(target, 0o444); }
  const name = basename(file).replace(/\.ts$/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  console.log(`Copied to ${target}.\n\nAdd this to "tools" in config.json, write a description the planner will see, and add the name to a role's "tools":\n`);
  console.log(JSON.stringify({ [name]: { sha256, description: 'What the tool does, in one line.', packages: [] } }, null, 2));
}
