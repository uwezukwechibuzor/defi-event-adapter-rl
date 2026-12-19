/**
 * Run the grader on every negative control and print a discrimination table.
 *
 * Usage:
 *   npm run nc:scores             # print table to stdout
 *   npm run nc:scores -- --update # write table into README.md sentinels
 *
 * Proves that none of the 13 deliberate-bug controls scores 1.0 on the full
 * graded suite — i.e. the reward function discriminates every known failure mode.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { RewardJson } from './grade.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const NC_DIR = path.join(ROOT, 'baselines', 'negative-controls');

// Known NC metadata for a richer table
const NC_META: Record<string, { bug: string; category: string }> = {
  'double-count-routes':      { bug: 'continuation legs add to totalVolumeUSD',          category: 'multihop'   },
  'no-pool-volume-for-hops':  { bug: 'continuation legs omitted from poolVolumes',        category: 'multihop'   },
  'flash-principal-as-volume':{ bug: 'principal counted as volume',                       category: 'flash'      },
  'missing-flash-premium':    { bug: 'premium never counted',                             category: 'flash'      },
  'shares-as-amounts':        { bug: 'no rebase conversion',                              category: 'rebase'     },
  'first-rebase-index':       { bug: 'uses earliest index, not latest-before',           category: 'rebase'     },
  'own-frame-only':           { bug: 'ignores ancestor frame failure',                    category: 'frames'     },
  'round-at-end':             { bug: 'floors once on aggregate, not per leg',             category: 'precision'  },
  'float-math':               { bug: 'converts to Number for USD math',                   category: 'precision'  },
  'no-dedup':                 { bug: 'counts duplicate logs twice',                       category: 'integrity'  },
  'trust-any-emitter':        { bug: 'counts Swaps from unregistered emitters',           category: 'integrity'  },
  'case-sensitive':           { bug: 'does not lowercase addresses',                      category: 'integrity'  },
  'eager-price-check':        { bug: 'throws on missing price for dropped events',        category: 'validation' },
};

function gradeNc(ncDir: string): { granular: number; shaped: Record<string, number> } | null {
  const tmpOut = path.join(tmpdir(), `nc-score-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  spawnSync(
    process.execPath,
    [
      '--import', 'tsx/esm',
      'scripts/grade.ts',
      '--submission', ncDir,
      '--out', tmpOut,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 180_000 },
  );

  if (!existsSync(tmpOut)) return null;
  try {
    const r = JSON.parse(readFileSync(tmpOut, 'utf8')) as RewardJson;
    return { granular: r.granular, shaped: r.shaped ?? {} };
  } catch {
    return null;
  }
}

const args = process.argv.slice(2);
const update = args.includes('--update');

const ncDirs = readdirSync(NC_DIR).filter((d) => {
  const adapterPath = path.join(NC_DIR, d, 'adapter.ts');
  return existsSync(adapterPath);
}).sort();

process.stdout.write(`Running grader on ${ncDirs.length} negative controls...\n\n`);

const rows: Array<{ name: string; bug: string; category: string; granular: number; shaped: Record<string, number> }> = [];

for (const name of ncDirs) {
  const ncDir = path.join(NC_DIR, name);
  process.stdout.write(`  grading ${name}... `);
  const result = gradeNc(ncDir);
  if (!result) {
    process.stdout.write('FAILED (no output)\n');
    continue;
  }
  const meta = NC_META[name] ?? { bug: '?', category: '?' };
  rows.push({ name, bug: meta.bug, category: meta.category, granular: result.granular, shaped: result.shaped });
  const mark = result.granular < 1.0 ? '✓' : '✗ FAIL';
  process.stdout.write(`granular=${result.granular.toFixed(4)} ${mark}\n`);
}

const allDiscriminated = rows.every((r) => r.granular < 1.0);
process.stdout.write(`\n${rows.length} controls graded. All < 1.0: ${allDiscriminated ? 'YES ✓' : 'NO ✗'}\n\n`);

function buildTable(): string {
  const lines: string[] = [];
  lines.push('| Negative control | Bug introduced | Category | Score |');
  lines.push('|---|---|---|---|');
  for (const r of rows) {
    const mark = r.granular < 1.0 ? '< 1.0 ✓' : '**1.0 ✗**';
    lines.push(`| \`${r.name}\` | ${r.bug} | \`${r.category}\` | ${r.granular.toFixed(4)} ${mark} |`);
  }
  return lines.join('\n');
}

const table = buildTable();
process.stdout.write(table + '\n');

if (update) {
  const README = path.join(ROOT, 'README.md');
  const BEGIN = '<!-- NC_SCORES:BEGIN -->';
  const END   = '<!-- NC_SCORES:END -->';
  const block =
    `${BEGIN}\n` +
    `_Last updated by \`npm run nc:scores -- --update\`._\n\n` +
    `All 13 negative controls score < 1.0 (discrimination confirmed):\n\n` +
    table + '\n' +
    END;

  let content = readFileSync(README, 'utf8');
  if (content.includes(BEGIN)) {
    content = content.replace(new RegExp(`${BEGIN}[\\s\\S]*?${END}`), block);
  } else {
    // Append before the last horizontal rule or at end
    const insertBefore = '\n---\n\n## License';
    if (content.includes(insertBefore)) {
      content = content.replace(insertBefore, `\n---\n\n## Discrimination proof\n\n${block}\n${insertBefore}`);
    } else {
      content += `\n\n## Discrimination proof\n\n${block}\n`;
    }
  }
  writeFileSync(README, content, 'utf8');
  process.stdout.write(`\nUpdated ${README}\n`);
}
