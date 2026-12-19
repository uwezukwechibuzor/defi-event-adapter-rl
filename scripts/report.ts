/**
 * Print a sorted score table from all completed baseline runs.
 *
 * Usage:
 *   npm run baseline:report              # print markdown table to stdout
 *   npm run baseline:report -- --csv     # CSV for spreadsheets
 *   npm run baseline:report -- --update  # update baselines/README.md + README.md in-place
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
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
const update = args.includes('--update');

const all = dedupe(collectMeta(BASELINES));
const done = all.filter((m) => m.status === 'done' && !m.protocol)
                 .sort((a, b) => (a.granular ?? 0) - (b.granular ?? 0));
const pending = all.filter((m) => m.status !== 'done' && !m.protocol);

function buildMarkdownTable(): string {
  const lines: string[] = [];
  lines.push('| Score | Model | Time |');
  lines.push('|---|---|---|');
  for (const m of done) {
    const score = (m.granular ?? 0).toFixed(4);
    const dur = m.durationMs != null ? `${(m.durationMs / 1000).toFixed(0)}s` : '-';
    lines.push(`| ${score} | \`${m.model}\` | ${dur} |`);
  }
  return lines.join('\n');
}

if (csv) {
  process.stdout.write('score,model,duration_s,run_at\n');
  for (const m of done) {
    const dur = m.durationMs != null ? (m.durationMs / 1000).toFixed(1) : '';
    process.stdout.write(`${(m.granular ?? 0).toFixed(4)},${m.model},${dur},${m.runAt ?? ''}\n`);
  }
} else if (update) {
  // ── Update baselines/README.md ──────────────────────────────────────────────
  const baselinesReadme = path.join(BASELINES, 'README.md');
  const SCORES_BEGIN = '<!-- SCORES:BEGIN -->';
  const SCORES_END   = '<!-- SCORES:END -->';
  const scoreBlock =
    `${SCORES_BEGIN}\n` +
    `_Last updated by \`npm run baseline:report -- --update\`_\n\n` +
    buildMarkdownTable() + '\n\n' +
    `${done.length} completed · ${pending.length} pending/blocked\n` +
    `${SCORES_END}`;

  let bContent = readFileSync(baselinesReadme, 'utf8');
  if (bContent.includes(SCORES_BEGIN)) {
    bContent = bContent.replace(
      new RegExp(`${SCORES_BEGIN}[\\s\\S]*?${SCORES_END}`),
      scoreBlock,
    );
  } else {
    bContent += `\n\n## Score distribution\n\n${scoreBlock}\n`;
  }
  writeFileSync(baselinesReadme, bContent, 'utf8');
  process.stdout.write(`Updated ${baselinesReadme}\n`);

  // ── Update README.md baseline table ────────────────────────────────────────
  const rootReadme = path.join(ROOT, 'README.md');
  const README_BEGIN = '<!-- BASELINE_TABLE:BEGIN -->';
  const README_END   = '<!-- BASELINE_TABLE:END -->';
  const readmeBlock =
    `${README_BEGIN}\n` +
    buildMarkdownTable() + '\n' +
    README_END;

  let rContent = readFileSync(rootReadme, 'utf8');
  if (rContent.includes(README_BEGIN)) {
    rContent = rContent.replace(
      new RegExp(`${README_BEGIN}[\\s\\S]*?${README_END}`),
      readmeBlock,
    );
    writeFileSync(rootReadme, rContent, 'utf8');
    process.stdout.write(`Updated ${rootReadme}\n`);
  } else {
    process.stdout.write(`Note: add ${README_BEGIN} / ${README_END} markers to README.md to enable auto-update.\n`);
  }

  process.stdout.write(`\n${done.length} completed, ${pending.length} pending/blocked.\n`);
} else {
  process.stdout.write('## Baseline score distribution\n\n');
  process.stdout.write(buildMarkdownTable() + '\n');
  process.stdout.write(`\n${done.length} completed, ${pending.length} pending/blocked.\n`);
  if (pending.length > 0) {
    process.stdout.write('\n**Pending/blocked:** ' +
      pending.map((m) => `\`${m.model}\``).join(', ') + '\n');
  }
}
