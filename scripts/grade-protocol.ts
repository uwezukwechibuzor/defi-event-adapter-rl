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
import { pathToFileURL } from 'url';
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

// ── Bigint-aware JSON reviver ─────────────────────────────────────────────────

function reviveBigints(_: string, v: unknown): unknown {
  if (typeof v === 'string' && v.startsWith('bigint:')) return BigInt(v.slice(7));
  return v;
}

// ── Deep equality for AdapterResult ──────────────────────────────────────────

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

async function main(): Promise<void> {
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

  // Dynamically import the submission
  let calculateFeesAndVolume: (input: unknown) => unknown;
  try {
    const mod = await import(pathToFileURL(adapterPath).href);
    calculateFeesAndVolume = mod.calculateFeesAndVolume;
    if (typeof calculateFeesAndVolume !== 'function') {
      throw new Error('calculateFeesAndVolume is not exported as a function');
    }
  } catch (err) {
    process.stderr.write(`Failed to load adapter: ${String(err)}\n`);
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
    const raw = readFileSync(path.join(examplesDir, file), 'utf8');
    const ex = JSON.parse(raw, reviveBigints) as {
      input: unknown;
      expected: Record<string, unknown>;
    };

    try {
      const result = calculateFeesAndVolume(ex.input) as Record<string, unknown>;
      const diffs = diffResult(result, ex.expected);
      if (diffs.length === 0) {
        passed++;
        process.stdout.write(`  PASS  ${file}\n`);
      } else {
        failed.push({ example: file, message: diffs.join('\n') });
        process.stdout.write(`  FAIL  ${file}\n${diffs.join('\n')}\n`);
      }
    } catch (err) {
      failed.push({ example: file, message: String(err) });
      process.stdout.write(`  ERR   ${file}: ${String(err)}\n`);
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

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
