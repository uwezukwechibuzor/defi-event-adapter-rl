/**
 * Grades a submission against the hidden test suite.
 *
 * Usage:
 *   npm run grade -- --submission <dir> [--out <file>] [--expect-reward <x>]
 *
 * @see AGENTS.md §3
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── Category weights (must sum to 1.0) ────────────────────────────────────────

export const CATEGORY_WEIGHTS: Record<string, number> = {
  happy:      0.10,
  multihop:   0.15,
  flash:      0.15,
  rebase:     0.15,
  frames:     0.15,
  precision:  0.10,
  integrity:  0.05,
  validation: 0.10,
  properties: 0.05,
};

export function weightSum(): number {
  return Object.values(CATEGORY_WEIGHTS).reduce((a, b) => a + b, 0);
}

// ── Curriculum levels ──────────────────────────────────────────────────────────
// Progressively harder category subsets for staged RL training.
// Level 4 == full task (all categories, same as omitting --level).

export const CURRICULUM_LEVELS: Readonly<Record<number, string[]>> = {
  1: ['happy'],
  2: ['happy', 'multihop'],
  3: ['happy', 'multihop', 'flash', 'rebase', 'frames'],
  4: ['happy', 'multihop', 'flash', 'rebase', 'frames', 'precision', 'integrity', 'validation', 'properties'],
};

// ── Reward math ────────────────────────────────────────────────────────────────

export interface CategoryResult {
  passed: number;
  total: number;
  weight: number;
}

export interface RewardJson {
  schema: string;
  binary: 0 | 1;
  granular: number;
  shaped: Record<string, number>;
  level?: number;
  status: 'ok' | 'error';
  categories: Record<string, CategoryResult>;
  failed: Array<{ category: string; test: string; message: string }>;
  durationMs: number;
  fixturesSha256: string;
  error?: string;
}

/**
 * Per-category pass rates (0–1), independent of weights.
 * Use as a multi-dimensional reward vector for curriculum learning or GRPO.
 */
export function computeShaped(categories: Record<string, CategoryResult>): Record<string, number> {
  const shaped: Record<string, number> = {};
  for (const [cat, r] of Object.entries(categories)) {
    shaped[cat] = r.total > 0 ? Math.round((r.passed / r.total) * 10_000) / 10_000 : 0;
  }
  return shaped;
}

/**
 * Weighted granular reward.
 *
 * When `activeCategories` is provided (curriculum mode), only those categories
 * contribute and the result is normalized to [0, 1] by their weight sum.
 * Without `activeCategories`, the full weight sum (1.0) is the denominator —
 * identical to the previous one-argument behavior.
 */
export function computeGranular(
  categories: Record<string, CategoryResult>,
  activeCategories?: string[],
): number {
  let g = 0;
  let activeWeight = 0;
  for (const [cat, r] of Object.entries(categories)) {
    if (activeCategories && !activeCategories.includes(cat)) continue;
    if (r.total > 0) {
      g += r.weight * (r.passed / r.total);
      activeWeight += r.weight;
    }
  }
  const denom = activeCategories !== undefined ? (activeWeight > 0 ? activeWeight : 1) : 1;
  return Math.round((g / denom) * 10_000) / 10_000;
}

// ── Fixture manifest hash ──────────────────────────────────────────────────────

function manifestHash(): string {
  const manifestPath = path.join(ROOT, 'data', 'events', 'MANIFEST.json');
  const raw = readFileSync(manifestPath, 'utf8');
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

// ── Verify fixture hashes (anti-tamper) ───────────────────────────────────────

function verifyFixtures(): void {
  const eventsDir = path.join(ROOT, 'data', 'events');
  const manifestPath = path.join(eventsDir, 'MANIFEST.json');
  if (!existsSync(manifestPath)) {
    throw new Error('MANIFEST.json not found — run npm run fixtures:build');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
  for (const [name, expectedHash] of Object.entries(manifest)) {
    const filePath = path.join(eventsDir, `${name}.json`);
    if (!existsSync(filePath)) {
      throw new Error(`Fixture file ${name}.json missing — run npm run fixtures:build`);
    }
    const actual = createHash('sha256').update(readFileSync(filePath, 'utf8'), 'utf8').digest('hex');
    if (actual !== expectedHash) {
      throw new Error(
        `Fixture ${name}.json failed integrity check — run npm run fixtures:build`,
      );
    }
  }
}

// ── Extract category tag from describe name ───────────────────────────────────

export function categoryFromDescribe(suiteName: string): string {
  const m = /^\[([a-z]+)\]/.exec(suiteName);
  return m?.[1] ?? 'unknown';
}

// ── Run the graded suite via subprocess ───────────────────────────────────────

function runTests(submissionDir: string, testNamePattern?: string): {
  categories: Record<string, CategoryResult>;
  failed: Array<{ category: string; test: string; message: string }>;
  durationMs: number;
} {
  const adapterPath = path.join(submissionDir, 'adapter.ts');
  if (!existsSync(adapterPath)) {
    throw new Error(`No adapter.ts found in submission dir: ${submissionDir}`);
  }

  const categories: Record<string, CategoryResult> = {};
  for (const [cat, weight] of Object.entries(CATEGORY_WEIGHTS)) {
    categories[cat] = { passed: 0, total: 0, weight };
  }

  const failed: Array<{ category: string; test: string; message: string }> = [];

  const jsonOut = path.join(tmpdir(), `grade-${Date.now()}-${process.pid}.json`);

  const start = Date.now();

  const vitestArgs = [
    '--import', 'tsx/esm',
    'node_modules/.bin/vitest',
    'run',
    '--reporter=json',
    `--outputFile=${jsonOut}`,
    'tests/task',
  ];
  if (testNamePattern) vitestArgs.push('-t', testNamePattern);

  const result = spawnSync(
    process.execPath,
    vitestArgs,
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ADAPTER_PATH: adapterPath,
        VITEST_CACHE_DIR: path.join(tmpdir(), `vite-grade-${process.pid}`),
        CI: 'true',
      },
      timeout: 120_000,
      encoding: 'utf8',
    },
  );

  const durationMs = Date.now() - start;

  // spawnSync status can be null on signal — treat as error
  if (result.status === null) {
    throw new Error(`Vitest timed out or was killed by signal: ${result.signal ?? 'unknown'}`);
  }

  if (!existsSync(jsonOut)) {
    const stderr = result.stderr?.slice(0, 500) ?? '';
    throw new Error(`Vitest did not produce JSON output. stderr: ${stderr}`);
  }

  interface AssertionResult {
    ancestorTitles: string[];
    title: string;
    status: 'passed' | 'failed' | 'skipped' | 'todo';
    failureMessages?: string[];
  }
  interface VitestJsonFile {
    assertionResults: AssertionResult[];
  }
  interface VitestJson {
    testResults: VitestJsonFile[];
  }

  const json = JSON.parse(readFileSync(jsonOut, 'utf8')) as VitestJson;

  for (const file of json.testResults) {
    for (const test of file.assertionResults) {
      if (test.status === 'todo' || test.status === 'skipped') continue;

      const topSuite = test.ancestorTitles[0] ?? '';
      const category = categoryFromDescribe(topSuite);

      if (!(category in categories)) {
        categories[category] = { passed: 0, total: 0, weight: 0 };
      }

      (categories[category] as CategoryResult).total++;
      if (test.status === 'passed') {
        (categories[category] as CategoryResult).passed++;
      } else {
        const msg = (test.failureMessages?.[0] ?? 'unknown failure').slice(0, 300);
        failed.push({
          category,
          test: [...test.ancestorTitles, test.title].join(' > '),
          message: msg,
        });
      }
    }
  }

  return { categories, failed, durationMs };
}

// ── Main ───────────────────────────────────────────────────────────────────────

function main(): void {
  const args = process.argv.slice(2);
  let submissionArg = '';
  let outFile = 'reward.json';
  let expectReward: number | undefined;
  let level: number | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--submission' && args[i + 1]) {
      submissionArg = args[++i]!;
    } else if (args[i] === '--out' && args[i + 1]) {
      outFile = args[++i]!;
    } else if (args[i] === '--expect-reward' && args[i + 1]) {
      expectReward = parseFloat(args[++i]!);
    } else if (args[i] === '--level' && args[i + 1]) {
      level = parseInt(args[++i]!, 10);
    }
  }

  if (!submissionArg) {
    process.stderr.write(
      'Usage: npm run grade -- --submission <dir> [--out <file>] [--expect-reward <x>] [--level 1-4]\n',
    );
    process.exit(1);
  }

  const activeCategories = level !== undefined ? CURRICULUM_LEVELS[level] : undefined;
  if (level !== undefined && !activeCategories) {
    process.stderr.write(`--level must be 1–4 (got ${level})\n`);
    process.exit(1);
  }

  // Build vitest testNamePattern for curriculum filtering
  const testNamePattern = activeCategories
    ? `\\[(${activeCategories.join('|')})\\]`
    : undefined;

  const submissionDir = path.resolve(submissionArg);
  const fsha = manifestHash();

  let reward: RewardJson;

  try {
    verifyFixtures();
    const { categories, failed, durationMs } = runTests(submissionDir, testNamePattern);

    const binary: 0 | 1 = failed.length === 0 ? 1 : 0;
    const granular = computeGranular(categories, activeCategories);
    const shaped = computeShaped(categories);

    reward = {
      schema: 'defi-event-adapter-rl/reward@1',
      binary,
      granular,
      shaped,
      ...(level !== undefined && { level }),
      status: 'ok',
      categories,
      failed,
      durationMs,
      fixturesSha256: fsha,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const emptyCats = Object.fromEntries(
      Object.entries(CATEGORY_WEIGHTS).map(([k, w]) => [k, { passed: 0, total: 0, weight: w }]),
    );
    reward = {
      schema: 'defi-event-adapter-rl/reward@1',
      binary: 0,
      granular: 0,
      shaped: Object.fromEntries(Object.keys(CATEGORY_WEIGHTS).map((k) => [k, 0])),
      ...(level !== undefined && { level }),
      status: 'error',
      categories: emptyCats,
      failed: [],
      durationMs: 0,
      fixturesSha256: fsha,
      error: msg,
    };
  }

  const outDir = path.dirname(path.resolve(outFile));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(outFile, JSON.stringify(reward, null, 2) + '\n', 'utf8');

  process.stdout.write(`binary=${reward.binary} granular=${reward.granular} status=${reward.status}\n`);
  if (reward.error) process.stderr.write(`error: ${reward.error}\n`);

  if (expectReward !== undefined && reward.granular !== expectReward) {
    process.stderr.write(
      `expect-reward mismatch: got ${reward.granular}, expected ${expectReward}\n`,
    );
    process.exit(1);
  }

  process.exit(reward.status === 'error' ? 1 : 0);
}

// Only run when executed directly, not when imported (e.g. by tests)
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
