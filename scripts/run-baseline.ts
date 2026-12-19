/**
 * Runs a model against the task package and stores the response + reward.
 *
 * Usage:
 *   npm run baseline -- --model <model-id> [--api-key <key>]
 *   npm run baseline -- --all                 # run all known-working models
 *   npm run baseline -- --all --concurrency 4 # limit parallel runs
 *
 * API key is read from ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY /
 * GROQ_API_KEY / OPENROUTER_API_KEY / MISTRAL_API_KEY in the environment
 * (never committed).
 *
 * On success writes:
 *   baselines/<model-id>/response.ts   — model's adapter implementation
 *   baselines/<model-id>/reward.json   — grader output
 *   baselines/<model-id>/meta.json     — run metadata
 *
 * If no API key is available, writes placeholder files marked status=pending.
 * 429 responses are retried up to 3 times with exponential backoff.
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

// ── Known-working model catalog ───────────────────────────────────────────────
// Models confirmed to have free-tier access. Add new entries after a successful
// run so `--all` picks them up automatically.
export const KNOWN_MODELS: ReadonlyArray<string> = [
  // Google AI Studio (GEMINI_API_KEY) — model names as of 2026-12
  // Gemini 3.x family (current stable)
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  // Gemini 4 family (latest — 4-argon/4-hydrogen deprecated; use 4-carbon)
  'gemini-4-carbon',  // free-tier limit=0; works with paid key
  // Aliases (gemini-pro-latest = gemini-3.1-pro, free-tier limit=0 — skip)
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  // Groq (GROQ_API_KEY — free tier)
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  // OpenRouter (OPENROUTER_API_KEY — :free suffix = no cost)
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'liquid/lfm-3-1.7b:free',
  'recursive/flint-v1.1:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'z-ai/glm-5.3:free',
  'prime-intellect/intellect-4:free',
  // Paid (require OPENAI_API_KEY / ANTHROPIC_API_KEY)
  'gpt-4o-mini',
  'gpt-4o',
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4-5',
];

// Per-model max_tokens overrides. Models not listed use the provider default.
const MODEL_MAX_TOKENS: Record<string, number> = {
  'allam-2-7b': 2048,  // 4096 context window; leave room for prompt
};

interface ParsedArgs {
  model?: string | undefined;
  all?: boolean | undefined;
  skipDone?: boolean | undefined;
  concurrency?: number | undefined;
  protocol?: string | undefined;
  apiKey?: string | undefined;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  let model: string | undefined;
  let all = false;
  let skipDone = false;
  let concurrency = 8;
  let protocol: string | undefined;
  let apiKey: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i]!;
    if (args[i] === '--all') all = true;
    if (args[i] === '--skip-done') skipDone = true;
    if (args[i] === '--concurrency' && args[i + 1]) concurrency = Number(args[++i]);
    if (args[i] === '--protocol' && args[i + 1]) protocol = args[++i]!;
    if (args[i] === '--api-key' && args[i + 1]) apiKey = args[++i]!;
  }

  if (!model && !all) {
    process.stderr.write(
      'Usage:\n' +
      '  npm run baseline -- --model <model-id> [--protocol <name>] [--api-key <key>]\n' +
      '  npm run baseline -- --all [--skip-done] [--concurrency N]\n' +
      '\n' +
      '  --protocol   one of: uniswap-v2, uniswap-v3, aave-v3, curve, gmx\n' +
      '               omit for the main task (default)\n' +
      '  --all        run all models in KNOWN_MODELS catalog concurrently\n' +
      '  --skip-done  skip models that already have a completed run (saves quota)\n',
    );
    process.exit(1);
  }
  return { model, all, skipDone, concurrency, protocol, apiKey };
}

// ── Provider helpers ──────────────────────────────────────────────────────────

function isGroqModel(model: string): boolean {
  return model.startsWith('llama') || model.startsWith('gemma') || model.startsWith('qwen') ||
    model.startsWith('deepseek') || model.startsWith('whisper') || model.startsWith('compound') ||
    model.startsWith('moonshotai') || model.startsWith('allam') ||
    // Groq hosts provider/model slugs that look like OpenRouter format
    model.startsWith('openai/gpt-oss') || model.startsWith('canopylabs/') ||
    model.startsWith('meta-llama/llama-prompt');
}

function isMistralModel(model: string): boolean {
  return model.startsWith('open-mistral') || model.startsWith('open-mixtral') ||
    model.startsWith('codestral') || model.startsWith('magistral') ||
    model.startsWith('ministral') || model.startsWith('mistral-');
}

// ── Resolve API key from environment ─────────────────────────────────────────

export function resolveApiKey(model: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (model.startsWith('claude')) return process.env['ANTHROPIC_API_KEY'];
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return process.env['OPENAI_API_KEY'];
  }
  if (model.startsWith('gemini') || model.startsWith('nano-banana')) {
    return process.env['GOOGLE_API_KEY'] ?? process.env['GEMINI_API_KEY'];
  }
  // Groq BEFORE '/' — Groq uses provider/model slugs too (e.g. openai/gpt-oss-120b)
  if (isGroqModel(model)) return process.env['GROQ_API_KEY'];
  // '/' BEFORE Mistral prefix — mistralai/... on OpenRouter must not go to Mistral API
  if (model.includes('/')) return process.env['OPENROUTER_API_KEY'];
  if (isMistralModel(model)) return process.env['MISTRAL_API_KEY'];
  return process.env['ANTHROPIC_API_KEY'] ?? process.env['OPENAI_API_KEY'] ??
         process.env['GOOGLE_API_KEY'] ?? process.env['GROQ_API_KEY'] ??
         process.env['OPENROUTER_API_KEY'] ?? process.env['MISTRAL_API_KEY'];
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

export function loadEvalPrompt(): string {
  const evalPromptPath = path.join(ROOT, 'baselines', 'EVAL_PROMPT.md');
  if (!existsSync(evalPromptPath)) {
    throw new Error('baselines/EVAL_PROMPT.md not found');
  }
  return readFileSync(evalPromptPath, 'utf8');
}

export function loadSpec(): string {
  return readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8');
}

function loadProtocolTask(protocol: string): string {
  const p = path.join(ROOT, 'task', 'protocols', protocol, 'TASK.md');
  if (!existsSync(p)) throw new Error(`Protocol task not found: ${p}`);
  return readFileSync(p, 'utf8');
}

export function loadStarterFile(name: string): string {
  return readFileSync(path.join(ROOT, 'task', 'starter', name), 'utf8');
}

export function loadTaskMd(): string {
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
    generationConfig: { maxOutputTokens: 65536 },
  };

  const MAX_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    // Retry on 429 (quota) and 503 (high demand) with backoff
    if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get('retry-after') ?? 0);
      const delay = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt) * 5000;
      process.stderr.write(
        `[baseline] ${res.status} from ${model}, retrying in ${delay / 1000}s ` +
        `(attempt ${attempt + 1}/${MAX_RETRIES})...\n`,
      );
      await new Promise<void>((r) => setTimeout(r, delay));
      continue;
    }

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
    return { responseTs: tsMatch ? tsMatch[1]! : rawText, rawResponse: data };
  }

  throw new Error(`Gemini API: max retries exceeded for ${model}`);
}

// Shared helper for OpenAI-compatible APIs (Groq, OpenRouter, Mistral).
// Retries up to 3 times on 429 with exponential backoff + Retry-After support.
async function callOpenAICompat(
  url: string,
  apiKey: string,
  model: string,
  prompt: string,
  extraHeaders: Record<string, string> = {},
  maxTokens = 16384,
): Promise<ApiResponse> {
  const MAX_RETRIES = 3;
  const resolvedMax = MODEL_MAX_TOKENS[model] ?? maxTokens;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify({
        model,
        max_tokens: resolvedMax,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    if (res.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get('retry-after') ?? 0);
      const delay = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt) * 3000;
      process.stderr.write(
        `[baseline] 429 rate limit for ${model}, retrying in ${delay / 1000}s ` +
        `(attempt ${attempt + 1}/${MAX_RETRIES})...\n`,
      );
      await new Promise<void>((r) => setTimeout(r, delay));
      continue;
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`API error ${res.status} (${url}): ${text.slice(0, 500)}`);
    }

    const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    const rawText = data.choices[0]?.message.content ?? '';
    const tsMatch = /```typescript\n([\s\S]*?)```/.exec(rawText) ??
                    /```ts\n([\s\S]*?)```/.exec(rawText);
    return { responseTs: tsMatch ? tsMatch[1]! : rawText, rawResponse: data };
  }

  throw new Error(`API error 429: max retries exceeded for ${model}`);
}

async function callGroq(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  return callOpenAICompat(
    'https://api.groq.com/openai/v1/chat/completions',
    apiKey, model, prompt, {}, 16384,
  );
}

async function callOpenRouter(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  return callOpenAICompat(
    'https://openrouter.ai/api/v1/chat/completions',
    apiKey, model, prompt,
    { 'HTTP-Referer': 'https://github.com/uwezukwechibuzor/defi-event-adapter-rl' },
    16384,
  );
}

async function callMistral(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  return callOpenAICompat(
    'https://api.mistral.ai/v1/chat/completions',
    apiKey, model, prompt, {}, 16384,
  );
}

export async function callModel(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  if (model.startsWith('claude')) return callAnthropic(model, apiKey, prompt);
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return callOpenAI(model, apiKey, prompt);
  }
  if (model.startsWith('gemini') || model.startsWith('nano-banana')) return callGemini(model, apiKey, prompt);
  // Groq BEFORE '/' — some Groq models use provider/model slug format
  if (isGroqModel(model)) return callGroq(model, apiKey, prompt);
  // '/' BEFORE Mistral — mistralai/... belongs on OpenRouter, not Mistral API
  if (model.includes('/')) return callOpenRouter(model, apiKey, prompt);
  if (isMistralModel(model)) return callMistral(model, apiKey, prompt);
  throw new Error(`Unsupported model family: ${model}. Add a provider handler in scripts/run-baseline.ts`);
}

// ── Grade the response ────────────────────────────────────────────────────────

export function gradeSubmission(adapterDir: string, rewardPath: string): number {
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

function gradeProtocol(protocol: string, adapterDir: string, rewardPath: string): number {
  const result = spawnSync(
    process.execPath,
    [
      '--import', 'tsx/esm',
      'scripts/grade-protocol.ts',
      '--protocol', protocol,
      '--submission', adapterDir,
      '--out', rewardPath,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );

  if (result.status !== 0) {
    process.stderr.write(`grade-protocol failed:\n${result.stderr ?? ''}\n`);
    return -1;
  }

  const reward = JSON.parse(readFileSync(rewardPath, 'utf8')) as { granular: number };
  return reward.granular;
}

// ── Concurrency limiter ───────────────────────────────────────────────────────

export function pLimit(concurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const run = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          if (queue.length > 0) queue.shift()!();
        });
      };
      if (active < concurrency) start(); else queue.push(start);
    });
  return run;
}

// ── Single model run ──────────────────────────────────────────────────────────

async function runModel(model: string, protocol: string | undefined, apiKey: string | undefined): Promise<void> {
  const outDir = protocol
    ? path.join(ROOT, 'baselines', 'protocols', protocol, model)
    : path.join(ROOT, 'baselines', model);
  mkdirSync(outDir, { recursive: true });

  if (!apiKey) {
    writePending(outDir, model);
    return;
  }

  const label = protocol ? `${model} / protocol:${protocol}` : model;
  process.stdout.write(`[baseline] Running ${label}...\n`);

  let fullPrompt: string;
  if (protocol) {
    const evalPrompt = loadEvalPrompt();
    const taskMd = loadProtocolTask(protocol);
    const typesTs = loadStarterFile('types.ts');
    const errorsTs = loadStarterFile('errors.ts');
    fullPrompt =
      `${evalPrompt}\n\n---\n\n` +
      `## TASK.md (protocol: ${protocol})\n\n${taskMd}\n\n` +
      `## types.ts (shared interface)\n\n\`\`\`typescript\n${typesTs}\`\`\`\n\n` +
      `## errors.ts (AdapterValidationError)\n\n\`\`\`typescript\n${errorsTs}\`\`\``;
  } else {
    const evalPrompt = loadEvalPrompt();
    const spec = loadSpec();
    const taskMd = loadTaskMd();
    fullPrompt = `${evalPrompt}\n\n---\n\n## TASK.md\n\n${taskMd}\n\n## SPEC.md\n\n${spec}`;
  }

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

  const responsePath = path.join(outDir, 'response.ts');
  writeFileSync(responsePath, response.responseTs, 'utf8');
  process.stdout.write(`[baseline] Wrote ${responsePath}\n`);

  const adapterPath = path.join(outDir, 'adapter.ts');
  writeFileSync(adapterPath, response.responseTs, 'utf8');

  const shimSrc = path.join(ROOT, 'task', 'starter', 'types-shim.ts');
  const typesSrc = path.join(ROOT, 'task', 'starter', 'types.ts');
  const typesDst = path.join(outDir, 'types.ts');
  cpSync(existsSync(shimSrc) ? shimSrc : typesSrc, typesDst);

  const errorsSrc = path.join(ROOT, 'task', 'starter', 'errors.ts');
  const errorsDst = path.join(outDir, 'errors.ts');
  if (existsSync(errorsSrc) && !existsSync(errorsDst)) cpSync(errorsSrc, errorsDst);

  let granular: number;
  const rewardPath = path.join(outDir, 'reward.json');
  if (protocol) {
    granular = gradeProtocol(protocol, outDir, rewardPath);
  } else {
    granular = gradeSubmission(outDir, rewardPath);
  }

  const meta: Record<string, unknown> = {
    model, status: 'done', granular, durationMs, runAt: new Date().toISOString(),
  };
  if (protocol) meta['protocol'] = protocol;
  writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

  process.stdout.write(`[baseline] ${label} → granular=${granular}\n`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { model, all, skipDone = false, concurrency = 8, protocol, apiKey: explicitKey } = parseArgs();

  // --all mode: run every model in the catalog concurrently
  if (all) {
    const limit = pLimit(concurrency);
    let models = [...KNOWN_MODELS];
    if (skipDone) {
      models = models.filter((m) => {
        const metaPath = path.join(ROOT, 'baselines', m, 'meta.json');
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { status: string };
          return meta.status !== 'done';
        } catch { return true; }
      });
      process.stdout.write(`[baseline] --skip-done: ${KNOWN_MODELS.length - models.length} already done, running ${models.length} remaining...\n`);
    } else {
      process.stdout.write(`[baseline] Running all ${models.length} known models (concurrency=${concurrency})...\n`);
    }
    await Promise.all(
      models.map((m) =>
        limit(() => runModel(m, protocol, resolveApiKey(m, explicitKey))),
      ),
    );
    process.stdout.write('[baseline] All done.\n');
    return;
  }

  await runModel(model!, protocol, resolveApiKey(model!, explicitKey));
}

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
