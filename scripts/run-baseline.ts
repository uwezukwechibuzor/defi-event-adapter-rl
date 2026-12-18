/**
 * Runs a model against the task package and stores the response + reward.
 *
 * Usage:
 *   npm run baseline -- --model <model-id> [--api-key <key>]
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

function parseArgs(): { model: string; protocol?: string; apiKey?: string } {
  const args = process.argv.slice(2);
  let model = '';
  let protocol: string | undefined;
  let apiKey: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i]!;
    if (args[i] === '--protocol' && args[i + 1]) protocol = args[++i]!;
    if (args[i] === '--api-key' && args[i + 1]) apiKey = args[++i]!;
  }

  if (!model) {
    process.stderr.write(
      'Usage: npm run baseline -- --model <model-id> [--protocol <name>] [--api-key <key>]\n' +
      '  --protocol  one of: uniswap-v2, uniswap-v3, aave-v3, curve, gmx\n' +
      '              omit for the main task (default)\n',
    );
    process.exit(1);
  }
  if (apiKey !== undefined && protocol !== undefined) return { model, protocol, apiKey };
  if (apiKey !== undefined) return { model, apiKey };
  if (protocol !== undefined) return { model, protocol };
  return { model };
}

// ── Resolve API key from environment ─────────────────────────────────────────

function resolveApiKey(model: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (model.startsWith('claude')) return process.env['ANTHROPIC_API_KEY'];
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return process.env['OPENAI_API_KEY'];
  }
  if (model.startsWith('gemini') || model.startsWith('nano-banana')) {
    return process.env['GOOGLE_API_KEY'] ?? process.env['GEMINI_API_KEY'];
  }
  if (model.startsWith('mistral') || model.startsWith('open-mistral') ||
      model.startsWith('open-mixtral') || model.startsWith('codestral')) {
    return process.env['MISTRAL_API_KEY'];
  }
  if (model.includes('/')) return process.env['OPENROUTER_API_KEY'];
  // Groq: llama, mixtral, gemma, qwen, deepseek, moonshotai, etc.
  if (model.startsWith('llama') || model.startsWith('mixtral') || model.startsWith('gemma') ||
      model.startsWith('qwen') || model.startsWith('deepseek') || model.startsWith('whisper') ||
      model.startsWith('compound') || model.startsWith('moonshotai') || model.startsWith('allam')) {
    return process.env['GROQ_API_KEY'];
  }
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

function loadProtocolTask(protocol: string): string {
  const p = path.join(ROOT, 'task', 'protocols', protocol, 'TASK.md');
  if (!existsSync(p)) throw new Error(`Protocol task not found: ${p}`);
  return readFileSync(p, 'utf8');
}

function loadStarterFile(name: string): string {
  return readFileSync(path.join(ROOT, 'task', 'starter', name), 'utf8');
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
    generationConfig: { maxOutputTokens: 65536 },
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

// Shared helper for OpenAI-compatible APIs (Groq, OpenRouter, Mistral)
async function callOpenAICompat(
  url: string,
  apiKey: string,
  model: string,
  prompt: string,
  extraHeaders: Record<string, string> = {},
  maxTokens = 16384,
): Promise<ApiResponse> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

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

async function callModel(model: string, apiKey: string, prompt: string): Promise<ApiResponse> {
  if (model.startsWith('claude')) return callAnthropic(model, apiKey, prompt);
  if (model.startsWith('gpt') || model.startsWith('o1') || model.startsWith('o3')) {
    return callOpenAI(model, apiKey, prompt);
  }
  if (model.startsWith('gemini') || model.startsWith('nano-banana')) return callGemini(model, apiKey, prompt);
  if (model.startsWith('mistral') || model.startsWith('open-mistral') ||
      model.startsWith('open-mixtral') || model.startsWith('codestral')) {
    return callMistral(model, apiKey, prompt);
  }
  if (model.includes('/')) return callOpenRouter(model, apiKey, prompt);
  // Groq models (llama, mixtral, gemma, qwen, deepseek, etc.)
  if (model.startsWith('llama') || model.startsWith('mixtral') || model.startsWith('gemma') ||
      model.startsWith('qwen') || model.startsWith('deepseek') || model.startsWith('whisper') ||
      model.startsWith('compound') || model.startsWith('moonshotai') || model.startsWith('allam')) {
    return callGroq(model, apiKey, prompt);
  }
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

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { model, protocol, apiKey: explicitKey } = parseArgs();
  const apiKey = resolveApiKey(model, explicitKey);

  // Output dir differs for protocol runs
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

  // Build prompt: protocol task or main task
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

  // Write response.ts (full model output) and adapter.ts (extracted code for grader)
  const responsePath = path.join(outDir, 'response.ts');
  writeFileSync(responsePath, response.responseTs, 'utf8');
  process.stdout.write(`[baseline] Wrote ${responsePath}\n`);

  const adapterPath = path.join(outDir, 'adapter.ts');
  writeFileSync(adapterPath, response.responseTs, 'utf8');

  // Copy starter files so the model's relative imports resolve.
  // Use types-shim.ts (not types.ts) as the runtime types.ts — interfaces
  // don't produce runtime exports, so models that write
  //   import { AdapterInput } from './types'  (not import type)
  // would otherwise throw at runtime.
  const shimSrc = path.join(ROOT, 'task', 'starter', 'types-shim.ts');
  const typesSrc = path.join(ROOT, 'task', 'starter', 'types.ts');
  const typesDst = path.join(outDir, 'types.ts');
  // Always overwrite — shim may have been added after a prior run wrote the real types.ts
  cpSync(existsSync(shimSrc) ? shimSrc : typesSrc, typesDst);

  const errorsSrc = path.join(ROOT, 'task', 'starter', 'errors.ts');
  const errorsDst = path.join(outDir, 'errors.ts');
  if (existsSync(errorsSrc) && !existsSync(errorsDst)) cpSync(errorsSrc, errorsDst);

  // Grade
  let granular: number;
  const rewardPath = path.join(outDir, 'reward.json');
  if (protocol) {
    granular = gradeProtocol(protocol, outDir, rewardPath);
  } else {
    granular = gradeSubmission(outDir, rewardPath);
  }

  // Write meta
  const meta: Record<string, unknown> = {
    model,
    status: 'done',
    granular,
    durationMs,
    runAt: new Date().toISOString(),
  };
  if (protocol) meta['protocol'] = protocol;
  writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

  process.stdout.write(`[baseline] ${model} → granular=${granular}\n`);
}

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
