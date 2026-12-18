/**
 * Print a sorted score table from all completed baseline runs.
 *
 * Usage:
 *   npm run baseline:report
 *   npm run baseline:report -- --md   # markdown table (default)
 *   npm run baseline:report -- --csv  # CSV for spreadsheets
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINES = path.join(ROOT, 'baselines');

interface Meta {
  model: string;
  status: 'done' | 'pending';
  granular?: number;
  durationMs?: number;
  runAt?: string;
  protocol?: string;
}

function collectMeta(dir: string, depth = 0): Meta[] {
  const results: Meta[] = [];
  if (!existsSync(dir) || depth > 2) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === 'negative-controls' || entry === 'README.md' || entry === 'EVAL_PROMPT.md') continue;
    const full = path.join(dir, entry);
    try { if (!statSync(full).isDirectory()) continue; } catch { continue; }
    const meta = path.join(full, 'meta.json');
    if (existsSync(meta)) {
      try { results.push(JSON.parse(readFileSync(meta, 'utf8')) as Meta); } catch { /* skip */ }
    }
    if (depth < 1) results.push(...collectMeta(full, depth + 1));
  }
  return results;
}

// Deduplicate: keep latest done run per (model, protocol) key.
function dedupe(all: Meta[]): Meta[] {
  const seen = new Map<string, Meta>();
  for (const m of all) {
    const key = m.protocol ? `${m.model}||${m.protocol}` : m.model;
    const prev = seen.get(key);
    if (
      !prev ||
      (m.status === 'done' && prev.status !== 'done') ||
      (m.status === 'done' && prev.status === 'done' && (m.runAt ?? '') > (prev.runAt ?? ''))
    ) {
      seen.set(key, m);
    }
  }
  return [...seen.values()];
}

const args = process.argv.slice(2);
const csv = args.includes('--csv');

const all = dedupe(collectMeta(BASELINES));
const done = all.filter((m) => m.status === 'done' && !m.protocol)
                 .sort((a, b) => (a.granular ?? 0) - (b.granular ?? 0));
const pending = all.filter((m) => m.status !== 'done' && !m.protocol);

if (csv) {
  process.stdout.write('score,model,duration_s,run_at\n');
  for (const m of done) {
    const dur = m.durationMs != null ? (m.durationMs / 1000).toFixed(1) : '';
    process.stdout.write(`${(m.granular ?? 0).toFixed(4)},${m.model},${dur},${m.runAt ?? ''}\n`);
  }
} else {
  process.stdout.write('## Baseline score distribution\n\n');
  process.stdout.write('| Score | Model | Time |\n');
  process.stdout.write('|---|---|---|\n');
  for (const m of done) {
    const score = (m.granular ?? 0).toFixed(4);
    const dur = m.durationMs != null ? `${(m.durationMs / 1000).toFixed(0)}s` : '-';
    process.stdout.write(`| ${score} | \`${m.model}\` | ${dur} |\n`);
  }
  process.stdout.write(`\n${done.length} completed, ${pending.length} pending/blocked.\n`);
  if (pending.length > 0) {
    process.stdout.write('\n**Pending/blocked:** ' +
      pending.map((m) => `\`${m.model}\``).join(', ') + '\n');
  }
}
