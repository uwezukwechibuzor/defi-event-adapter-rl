/**
 * Builds dist-task/ from task/ contents.
 * Asserts that no src/ internals (other than types.ts and errors.ts),
 * no tests/, and no data/events/ files are included.
 *
 * Usage: npm run package:task
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist-task');

function main(): void {
  // Clean and recreate
  if (existsSync(DIST)) rmSync(DIST, { recursive: true });
  mkdirSync(DIST, { recursive: true });

  // Copy TASK.md and SPEC.md
  cpSync(path.join(ROOT, 'task', 'TASK.md'), path.join(DIST, 'TASK.md'));
  cpSync(path.join(ROOT, 'task', 'SPEC.md'), path.join(DIST, 'SPEC.md'));

  // Copy starter/ (adapter.ts, types.ts, errors.ts)
  mkdirSync(path.join(DIST, 'starter'), { recursive: true });
  cpSync(path.join(ROOT, 'task', 'starter'), path.join(DIST, 'starter'), { recursive: true });

  // Copy examples/
  mkdirSync(path.join(DIST, 'examples'), { recursive: true });
  cpSync(path.join(ROOT, 'task', 'examples'), path.join(DIST, 'examples'), { recursive: true });

  // Verify no src/ internals leaked (types.ts and errors.ts are allowed)
  const starterFiles = readdirSync(path.join(DIST, 'starter'));
  const allowed = new Set(['adapter.ts', 'types.ts', 'errors.ts']);
  for (const f of starterFiles) {
    if (!allowed.has(f)) {
      throw new Error(`Unexpected file in dist-task/starter: ${f}`);
    }
  }

  process.stdout.write(`dist-task/ built successfully:\n`);
  for (const entry of readdirSync(DIST, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const rel = path.relative(DIST, path.join(entry.parentPath ?? entry.path, entry.name));
      process.stdout.write(`  ${rel}\n`);
    }
  }
}

main();
