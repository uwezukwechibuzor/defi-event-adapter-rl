/**
 * Multi-rollout: sample N completions from one model, grade each, return statistics.
 *
 * Usage:
 *   npm run rollout -- --model <model-id> --n 8 [--concurrency 4] [--level 1-4] [--api-key <key>]
 *
 * Writes baselines/<model>/rollouts/<timestamp>.json with:
 *   { model, n, level?, scores, mean, std, min, max, batchDurationMs }
 *
 * RL use:
 *   scores[i]        → reward for rollout i  (pass to GRPO/REINFORCE)
 *   mean             → REINFORCE baseline    (advantage = score - mean)
 *   std              → normalization factor  (normalize advantage by std)
 *   shaped[i]        → per-category vectors  (multi-task reward for curriculum)
 */
import { spawnSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  callModel,
  loadEvalPrompt,
  loadSpec,
  loadTaskMd,
  pLimit,
  resolveApiKey,
} from './run-baseline.js';
import type { RewardJson } from './grade.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

interface RolloutResult {
  model: string;
  n: number;
  level?: number;
  scores: number[];
  shaped: Array<Record<string, number>>;
  mean: number;
  std: number;
  min: number;
  max: number;
  batchDurationMs: number;
}

function stdDev(scores: number[], mean: number): number {
  if (scores.length < 2) return 0;
  const variance = scores.reduce((s, x) => s + (x - mean) ** 2, 0) / scores.length;
  return Math.sqrt(variance);
}

function parseArgs() {
  const args = process.argv.slice(2);
  let model: string | undefined;
  let n = 4;
  let concurrency = 4;
  let level: number | undefined;
  let apiKey: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i]!;
    if (args[i] === '--n' && args[i + 1]) n = parseInt(args[++i]!, 10);
    if (args[i] === '--concurrency' && args[i + 1]) concurrency = parseInt(args[++i]!, 10);
    if (args[i] === '--level' && args[i + 1]) level = parseInt(args[++i]!, 10);
    if (args[i] === '--api-key' && args[i + 1]) apiKey = args[++i]!;
  }

  if (!model) {
    process.stderr.write(
      'Usage: npm run rollout -- --model <model-id> [--n 8] [--level 1-4] [--concurrency 4]\n',
    );
    process.exit(1);
  }

  return { model, n, concurrency, level, apiKey };
}

async function main(): Promise<void> {
  const { model, n, concurrency, level, apiKey: explicitKey } = parseArgs();

  const key = resolveApiKey(model, explicitKey);
  if (!key) {
    process.stderr.write(`[rollout] No API key for ${model}.\n`);
    process.exit(1);
  }

  const evalPrompt = loadEvalPrompt();
  const spec = loadSpec();
  const taskMd = loadTaskMd();
  const fullPrompt = `${evalPrompt}\n\n---\n\n## TASK.md\n\n${taskMd}\n\n## SPEC.md\n\n${spec}`;

  process.stdout.write(`[rollout] ${model} × ${n} rollouts (level=${level ?? 'full'}, concurrency=${concurrency})\n`);

  const limit = pLimit(concurrency);
  const batchStart = Date.now();

  const rolls = await Promise.all(
    Array.from({ length: n }, (_, i) =>
      limit(async () => {
        process.stdout.write(`[rollout] Starting rollout ${i + 1}/${n}...\n`);
        const response = await callModel(model, key, fullPrompt);

        const tmpDir = path.join(tmpdir(), `rollout-${model.replace(/\//g, '_')}-${Date.now()}-${i}`);
        mkdirSync(tmpDir, { recursive: true });
        writeFileSync(path.join(tmpDir, 'adapter.ts'), response.responseTs, 'utf8');

        const rewardPath = path.join(tmpDir, 'reward.json');
        const result = spawnSync(
          process.execPath,
          [
            '--import', 'tsx/esm',
            'scripts/grade.ts',
            '--submission', tmpDir,
            '--out', rewardPath,
            ...(level !== undefined ? ['--level', String(level)] : []),
          ],
          { cwd: ROOT, encoding: 'utf8', timeout: 180_000 },
        );

        let granular = 0;
        let shaped: Record<string, number> = {};
        if (result.status === 0) {
          try {
            const r = JSON.parse(readFileSync(rewardPath, 'utf8')) as RewardJson;
            granular = r.granular;
            shaped = r.shaped;
          } catch { /* keep 0 */ }
        } else {
          process.stderr.write(`[rollout] Grade failed for rollout ${i + 1}: ${result.stderr?.slice(0, 200)}\n`);
        }

        process.stdout.write(`[rollout] Rollout ${i + 1}/${n}: granular=${granular}\n`);
        return { granular, shaped };
      }),
    ),
  );

  const batchDurationMs = Date.now() - batchStart;
  const scores = rolls.map((r) => r.granular);
  const mean = scores.reduce((s, x) => s + x, 0) / scores.length;
  const std = stdDev(scores, mean);
  const min = Math.min(...scores);
  const max = Math.max(...scores);

  const result: RolloutResult = {
    model,
    n,
    ...(level !== undefined && { level }),
    scores,
    shaped: rolls.map((r) => r.shaped),
    mean: Math.round(mean * 10_000) / 10_000,
    std: Math.round(std * 10_000) / 10_000,
    min,
    max,
    batchDurationMs,
  };

  const outDir = path.join(ROOT, 'baselines', model, 'rollouts');
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${Date.now()}.json`);
  writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');

  process.stdout.write('\n[rollout] Summary:\n');
  process.stdout.write(`  scores: [${scores.map((s) => s.toFixed(4)).join(', ')}]\n`);
  process.stdout.write(`  mean=${result.mean}  std=${result.std}  min=${result.min}  max=${result.max}\n`);
  process.stdout.write(`  wrote ${outFile}\n`);

  // Print advantages (score - mean) for GRPO consumption
  const advantages = scores.map((s) => Math.round((s - mean) * 10_000) / 10_000);
  process.stdout.write(`  advantages (score - mean): [${advantages.join(', ')}]\n`);
  if (result.std > 0) {
    const normed = advantages.map((a) => Math.round((a / result.std) * 10_000) / 10_000);
    process.stdout.write(`  normalized advantages / std: [${normed.join(', ')}]\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`[rollout] Fatal: ${String(err)}\n`);
  process.exit(1);
});
