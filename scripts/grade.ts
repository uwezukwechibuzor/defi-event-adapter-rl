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
  status: 'ok' | 'error';
  categories: Record<string, CategoryResult>;
  failed: Array<{ category: string; test: string; message: string }>;
  durationMs: number;
  fixturesSha256: string;
  error?: string;
}

/** Computes the weighted granular reward from per-category pass rates. */
export function computeGranular(categories: Record<string, CategoryResult>): number {
  let g = 0;
  for (const [, r] of Object.entries(categories)) {
    if (r.total > 0) g += r.weight * (r.passed / r.total);
  }
  return Math.round(g * 10_000) / 10_000;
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

function runTests(submissionDir: string): {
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

  const result = spawnSync(
    process.execPath,
    [
      '--import', 'tsx/esm',
      'node_modules/.bin/vitest',
      'run',
      '--reporter=json',
      `--outputFile=${jsonOut}`,
      'tests/task',
    ],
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

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--submission' && args[i + 1]) {
      submissionArg = args[++i]!;
    } else if (args[i] === '--out' && args[i + 1]) {
      outFile = args[++i]!;
    } else if (args[i] === '--expect-reward' && args[i + 1]) {
      expectReward = parseFloat(args[++i]!);
    }
  }

  if (!submissionArg) {
    process.stderr.write(
      'Usage: npm run grade -- --submission <dir> [--out <file>] [--expect-reward <x>]\n',
    );
    process.exit(1);
  }

  const submissionDir = path.resolve(submissionArg);
  const fsha = manifestHash();

  let reward: RewardJson;

  try {
    verifyFixtures();
    const { categories, failed, durationMs } = runTests(submissionDir);

    const binary: 0 | 1 = failed.length === 0 ? 1 : 0;
    const granular = computeGranular(categories);

    reward = {
      schema: 'defi-event-adapter-rl/reward@1',
      binary,
      granular,
      status: 'ok',
      categories,
      failed,
      durationMs,
      fixturesSha256: fsha,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    reward = {
      schema: 'defi-event-adapter-rl/reward@1',
      binary: 0,
      granular: 0,
      status: 'error',
      categories: Object.fromEntries(
        Object.entries(CATEGORY_WEIGHTS).map(([k, w]) => [k, { passed: 0, total: 0, weight: w }]),
      ),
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
