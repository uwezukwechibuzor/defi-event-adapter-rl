/**
 * Grades a submission against a specific protocol challenge.
 *
 * Usage:
 *   node --import tsx/esm scripts/grade-protocol.ts \
 *     --protocol uniswap-v2 \
 *     --submission <dir>  \
 *     [--out reward.json]
 *
 * Loads every examples/*.json from task/protocols/<protocol>/examples/,
 * runs the submission's calculateFeesAndVolume against each, and checks
 * that every field of AdapterResult matches expected exactly.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── Argument parsing ──────────────────────────────────────────────────────────

function parseArgs(): { protocol: string; submissionDir: string; outPath?: string } {
  const args = process.argv.slice(2);
  let protocol = '';
  let submissionDir = '';
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--protocol' && args[i + 1]) protocol = args[++i]!;
    if (args[i] === '--submission' && args[i + 1]) submissionDir = args[++i]!;
    if (args[i] === '--out' && args[i + 1]) outPath = args[++i]!;
  }

  if (!protocol || !submissionDir) {
    process.stderr.write(
      'Usage: grade-protocol --protocol <name> --submission <dir> [--out <file>]\n',
    );
    process.exit(1);
  }
  if (outPath !== undefined) return { protocol, submissionDir: path.resolve(submissionDir), outPath };
  return { protocol, submissionDir: path.resolve(submissionDir) };
}

// ── Bigint-aware JSON handling ────────────────────────────────────────────────

function reviveBigints(_: string, v: unknown): unknown {
  if (typeof v === 'string' && v.startsWith('bigint:')) return BigInt(v.slice(7));
  return v;
}

function bigintEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object' || a === null || b === null) return a === b;
  const ka = Object.keys(a as object).sort();
  const kb = Object.keys(b as object).sort();
  if (ka.join(',') !== kb.join(',')) return false;
  for (const k of ka) {
    if (!bigintEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) {
      return false;
    }
  }
  return true;
}

function diffResult(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): string[] {
  const diffs: string[] = [];
  for (const key of Object.keys(expected)) {
    const a = actual[key];
    const e = expected[key];
    if (!bigintEqual(a, e)) {
      const fmt = (v: unknown): string =>
        JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
      diffs.push(`  ${key}: got ${fmt(a)}, expected ${fmt(e)}`);
    }
  }
  return diffs;
}

// ── Run one example in a child tsx process ────────────────────────────────────

function runExample(
  adapterPath: string,
  examplePath: string,
): { ok: true; result: Record<string, unknown> } | { ok: false; error: string } {
  const helperPath = path.join(ROOT, 'scripts', 'run-example.ts');
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx/esm', helperPath, adapterPath, examplePath],
    { encoding: 'utf8', timeout: 15_000 },
  );

  const stdout = (child.stdout ?? '').trim();
  const firstLine = stdout.split('\n')[0] ?? '';
  const rest = stdout.split('\n').slice(1).join('\n');

  if (firstLine === 'OK') {
    try {
      const result = JSON.parse(rest, reviveBigints) as Record<string, unknown>;
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: `JSON parse error: ${String(e)}\nraw: ${rest}` };
    }
  }
  return { ok: false, error: rest || child.stderr || `exit ${child.status ?? 'null'}` };
}

// ── Reward schema ─────────────────────────────────────────────────────────────

interface ProtocolReward {
  schema: string;
  protocol: string;
  model: string;
  binary: 0 | 1;
  granular: number;
  passed: number;
  total: number;
  failed: Array<{ example: string; message: string }>;
  durationMs: number;
}

// ── Main ─────────────────────────────────────────────────────────────────────

function main(): void {
  const { protocol, submissionDir, outPath } = parseArgs();

  const examplesDir = path.join(ROOT, 'task', 'protocols', protocol, 'examples');
  if (!existsSync(examplesDir)) {
    process.stderr.write(`No examples dir found: ${examplesDir}\n`);
    process.exit(1);
  }

  const adapterPath = path.join(submissionDir, 'adapter.ts');
  if (!existsSync(adapterPath)) {
    process.stderr.write(`No adapter.ts found in: ${submissionDir}\n`);
    process.exit(1);
  }

  // Load example files
  const exampleFiles = readdirSync(examplesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const failed: Array<{ example: string; message: string }> = [];
  let passed = 0;
  const start = Date.now();

  for (const file of exampleFiles) {
    const examplePath = path.join(examplesDir, file);
    const ex = JSON.parse(readFileSync(examplePath, 'utf8'), reviveBigints) as {
      expected: Record<string, unknown>;
    };

    const run = runExample(adapterPath, examplePath);
    if (!run.ok) {
      failed.push({ example: file, message: run.error });
      process.stdout.write(`  ERR   ${file}: ${run.error.split('\n')[0]}\n`);
      continue;
    }

    const diffs = diffResult(run.result, ex.expected);
    if (diffs.length === 0) {
      passed++;
      process.stdout.write(`  PASS  ${file}\n`);
    } else {
      failed.push({ example: file, message: diffs.join('\n') });
      process.stdout.write(`  FAIL  ${file}\n${diffs.join('\n')}\n`);
    }
  }

  const durationMs = Date.now() - start;
  const total = exampleFiles.length;
  const granular = total === 0 ? 0 : Math.round((passed / total) * 10000) / 10000;

  // Derive model name from submission dir name
  const model = path.basename(submissionDir);

  const reward: ProtocolReward = {
    schema: 'defi-adapter-rl/protocol@1',
    protocol,
    model,
    binary: passed === total && total > 0 ? 1 : 0,
    granular,
    passed,
    total,
    failed,
    durationMs,
  };

  process.stdout.write(
    `\nbinary=${reward.binary} granular=${granular} (${passed}/${total}) protocol=${protocol}\n`,
  );

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(reward, null, 2) + '\n', 'utf8');
  }
}

main();
