/**
 * Runs a model against the task package and stores the response + reward.
 *
 * Usage:
 *   npm run baseline -- --model <model-id> [--api-key <key>]
 *
 * API key is read from ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY
 * in the environment (never committed).
 *
 * On success writes:
 *   baselines/<model-id>/response.ts   — model's adapter implementation
 *   baselines/<model-id>/reward.json   — grader output
 *   baselines/<model-id>/meta.json     — run metadata
 *
 * If no API key is available, writes placeholder files marked status=pending.
 *
 * @see AGENTS.md §7
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── Argument parsing ──────────────────────────────────────────────────────────

function parseArgs(): { model: string; apiKey?: string } {
  const args = process.argv.slice(2);
  let model = '';
  let apiKey: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i]!;
    if (args[i] === '--api-key' && args[i + 1]) apiKey = args[++i]!;
  }

  if (!model) {
    process.stderr.write('Usage: npm run baseline -- --model <model-id> [--api-key <key>]\n');
    process.exit(1);
  }
  if (apiKey !== undefined) return { model, apiKey };
  return { model };
}

// ── Resolve API key from environment ─────────────────────────────────────────

function resolveApiKey(model: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (model.startsWith('claude')) return process.env['ANTHROPIC_API_KEY'];
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return process.env['OPENAI_API_KEY'];
  }
  if (model.startsWith('gemini')) {
    return process.env['GOOGLE_API_KEY'] ?? process.env['GEMINI_API_KEY'];
  }
  return process.env['ANTHROPIC_API_KEY'] ?? process.env['OPENAI_API_KEY'] ?? process.env['GOOGLE_API_KEY'];
}

// ── Write pending placeholder ─────────────────────────────────────────────────

function writePending(outDir: string, model: string): void {
  mkdirSync(outDir, { recursive: true });

  const responsePath = path.join(outDir, 'response.ts');
  if (!existsSync(responsePath)) {
    writeFileSync(
      responsePath,
      `// PENDING: run \`npm run baseline -- --model ${model}\`\n`,
      'utf8',
    );
  }

  writeFileSync(
    path.join(outDir, 'meta.json'),
    JSON.stringify({ model, status: 'pending', runAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );

  process.stdout.write(`[baseline] No API key available for ${model} — wrote pending placeholder.\n`);
}

// ── Load task prompt ──────────────────────────────────────────────────────────

function loadEvalPrompt(): string {
  const evalPromptPath = path.join(ROOT, 'baselines', 'EVAL_PROMPT.md');
  if (!existsSync(evalPromptPath)) {
    throw new Error('baselines/EVAL_PROMPT.md not found');
  }
  return readFileSync(evalPromptPath, 'utf8');
}

function loadSpec(): string {
  return readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8');
}

function loadTaskMd(): string {
  return readFileSync(path.join(ROOT, 'task', 'TASK.md'), 'utf8');
}

// ── Call model API ────────────────────────────────────────────────────────────

interface ApiResponse {
  responseTs: string;
  rawResponse: unknown;
}

async function callAnthropic(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  const url = 'https://api.anthropic.com/v1/messages';
  const body = {
    model,
    max_tokens: 8192,
    messages: [{ role: 'user', content: prompt }],
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Anthropic API error ${res.status}: ${text.slice(0, 500)}`);
  }

  const data = (await res.json()) as { content: Array<{ type: string; text?: string }> };
  const textBlock = data.content.find((c) => c.type === 'text');
  const rawText = textBlock?.text ?? '';

  // Extract TypeScript code block if present
  const tsMatch = /```typescript\n([\s\S]*?)```/.exec(rawText) ??
                  /```ts\n([\s\S]*?)```/.exec(rawText);
  const responseTs = tsMatch ? tsMatch[1]! : rawText;

  return { responseTs, rawResponse: data };
}

async function callOpenAI(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  const url = 'https://api.openai.com/v1/chat/completions';
  const body = {
    model,
    max_tokens: 8192,
    messages: [{ role: 'user', content: prompt }],
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenAI API error ${res.status}: ${text.slice(0, 500)}`);
  }

  const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  const rawText = data.choices[0]?.message.content ?? '';
  const tsMatch = /```typescript\n([\s\S]*?)```/.exec(rawText) ??
                  /```ts\n([\s\S]*?)```/.exec(rawText);
  const responseTs = tsMatch ? tsMatch[1]! : rawText;

  return { responseTs, rawResponse: data };
}

async function callGemini(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 8192 },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini API error ${res.status}: ${text.slice(0, 500)}`);
  }

  const data = (await res.json()) as {
    candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
  };
  const rawText = data.candidates[0]?.content.parts.map((p) => p.text ?? '').join('') ?? '';
  const tsMatch = /```typescript\n([\s\S]*?)```/.exec(rawText) ??
                  /```ts\n([\s\S]*?)```/.exec(rawText);
  const responseTs = tsMatch ? tsMatch[1]! : rawText;

  return { responseTs, rawResponse: data };
}

async function callModel(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  if (model.startsWith('claude')) return callAnthropic(model, apiKey, prompt);
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return callOpenAI(model, apiKey, prompt);
  }
  if (model.startsWith('gemini')) return callGemini(model, apiKey, prompt);
  throw new Error(`Unsupported model family: ${model}. Add a provider handler in scripts/run-baseline.ts`);
}

// ── Grade the response ────────────────────────────────────────────────────────

function gradeSubmission(adapterDir: string, rewardPath: string): number {
  const result = spawnSync(
    process.execPath,
    [
      '--import', 'tsx/esm',
      'scripts/grade.ts',
      '--submission', adapterDir,
      '--out', rewardPath,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 180_000 },
  );

  if (result.status !== 0) {
    process.stderr.write(`grade failed:\n${result.stderr ?? ''}\n`);
    return -1;
  }

  const reward = JSON.parse(readFileSync(rewardPath, 'utf8')) as { granular: number };
  return reward.granular;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { model, apiKey: explicitKey } = parseArgs();
  const apiKey = resolveApiKey(model, explicitKey);

  const outDir = path.join(ROOT, 'baselines', model);
  mkdirSync(outDir, { recursive: true });

  if (!apiKey) {
    writePending(outDir, model);
    return;
  }

  process.stdout.write(`[baseline] Running ${model}...\n`);

  const evalPrompt = loadEvalPrompt();
  const spec = loadSpec();
  const task = loadTaskMd();
  const fullPrompt = `${evalPrompt}\n\n---\n\n## TASK.md\n\n${task}\n\n## SPEC.md\n\n${spec}`;

  const start = Date.now();
  let response: ApiResponse;
  try {
    response = await callModel(model, apiKey, fullPrompt);
  } catch (err) {
    process.stderr.write(`[baseline] API call failed: ${String(err)}\n`);
    writePending(outDir, model);
    return;
  }

  const durationMs = Date.now() - start;

  // Write response.ts (full model output) and adapter.ts (extracted code for grader)
  const responsePath = path.join(outDir, 'response.ts');
  writeFileSync(responsePath, response.responseTs, 'utf8');
  process.stdout.write(`[baseline] Wrote ${responsePath}\n`);

  const adapterPath = path.join(outDir, 'adapter.ts');
  writeFileSync(adapterPath, response.responseTs, 'utf8');

  // Copy starter types/errors so the model's relative imports resolve
  for (const f of ['types.ts', 'errors.ts']) {
    const src = path.join(ROOT, 'task', 'starter', f);
    const dst = path.join(outDir, f);
    if (existsSync(src) && !existsSync(dst)) cpSync(src, dst);
  }

  // Grade
  const rewardPath = path.join(outDir, 'reward.json');
  const granular = gradeSubmission(outDir, rewardPath);

  // Write meta
  const meta = {
    model,
    status: 'done',
    granular,
    durationMs,
    runAt: new Date().toISOString(),
  };
  writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

  process.stdout.write(`[baseline] ${model} → granular=${granular}\n`);
}

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
