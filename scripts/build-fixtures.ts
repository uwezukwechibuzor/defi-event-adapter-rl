/**
 * Builds data/events/<name>.json from data/specs/*.fixture.ts.
 * --check: regenerate in memory and exit 1 on any diff.
 */
import { readFileSync, writeFileSync, readdirSync } from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';
import { encodeAbiParameters, padHex, keccak256, toHex } from 'viem';
import type { RawEvent } from '../src/types.js';
import type {
  FixtureCollection,
  HumanEvent,
  HumanSwap,
  HumanFlashLoan,
  HumanRebaseIndex,
  HumanFrameResult,
} from '../data/specs/types.js';
import { TOPIC0 } from '../src/abi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SPECS_DIR  = path.join(ROOT, 'data', 'specs');
const EVENTS_DIR = path.join(ROOT, 'data', 'events');

const CHECK_MODE = process.argv.includes('--check');

const DEFAULT_BLOCK = 21_400_000;
const ZERO_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

// Serialization: bigints as "bigint:<value>" strings
function replacer(_key: string, val: unknown): unknown {
  if (typeof val === 'bigint') return `bigint:${val.toString()}`;
  return val;
}

function toJson(obj: unknown): string {
  return JSON.stringify(obj, replacer, 2) + '\n';
}

function padAddress(addr: string): `0x${string}` {
  return padHex(addr.toLowerCase() as `0x${string}`, { dir: 'left', size: 32 });
}

function bytes32(hex: string): `0x${string}` {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  return `0x${h.padStart(64, '0')}` as `0x${string}`;
}

function buildTxHash(fixtureName: string, txLabel: string): string {
  return keccak256(toHex(`${fixtureName}:${txLabel}`));
}

function encodeSwap(ev: HumanSwap, fixtureName: string): RawEvent {
  const data = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
    [ev.amountIn, ev.amountOut, ev.feeAmount, bytes32(ev.frameId ?? ZERO_FRAME)],
  );
  return {
    txHash: buildTxHash(fixtureName, ev.tx),
    logIndex: ev.logIndex,
    address: ev.pool.toLowerCase(),
    topics: [
      TOPIC0.Swap,
      padAddress(ev.tokenIn),
      padAddress(ev.tokenOut),
      padAddress(ev.recipient),
    ],
    data,
    blockNumber: ev.blockNumber ?? DEFAULT_BLOCK,
    removed: ev.removed ?? false,
  };
}

function encodeFlashLoan(ev: HumanFlashLoan, fixtureName: string): RawEvent {
  const data = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
    [ev.amount, ev.premium, bytes32(ev.frameId ?? ZERO_FRAME)],
  );
  return {
    txHash: buildTxHash(fixtureName, ev.tx),
    logIndex: ev.logIndex,
    address: ev.pool.toLowerCase(),
    topics: [TOPIC0.FlashLoan, padAddress(ev.receiver), padAddress(ev.asset)],
    data,
    blockNumber: ev.blockNumber ?? DEFAULT_BLOCK,
    removed: ev.removed ?? false,
  };
}

function encodeRebaseIndex(ev: HumanRebaseIndex, fixtureName: string): RawEvent {
  const data = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'bytes32' }],
    [ev.index, bytes32(ev.frameId ?? ZERO_FRAME)],
  );
  return {
    txHash: buildTxHash(fixtureName, ev.tx),
    logIndex: ev.logIndex,
    address: ev.emitter.toLowerCase(),
    topics: [TOPIC0.RebaseIndex, padAddress(ev.token)],
    data,
    blockNumber: ev.blockNumber ?? DEFAULT_BLOCK,
    removed: ev.removed ?? false,
  };
}

function encodeFrameResult(ev: HumanFrameResult, fixtureName: string): RawEvent {
  const data = encodeAbiParameters(
    [{ type: 'bool' }],
    [ev.success],
  );
  return {
    txHash: buildTxHash(fixtureName, ev.tx),
    logIndex: ev.logIndex,
    address: ev.emitter.toLowerCase(),
    topics: [TOPIC0.FrameResult, bytes32(ev.frameId), bytes32(ev.parentFrameId)],
    data,
    blockNumber: ev.blockNumber ?? DEFAULT_BLOCK,
    removed: ev.removed ?? false,
  };
}

function encodeEvent(ev: HumanEvent, fixtureName: string): RawEvent {
  switch (ev.kind) {
    case 'Swap':        return encodeSwap(ev, fixtureName);
    case 'FlashLoan':   return encodeFlashLoan(ev, fixtureName);
    case 'RebaseIndex': return encodeRebaseIndex(ev, fixtureName);
    case 'FrameResult': return encodeFrameResult(ev, fixtureName);
    case 'noise':
      return {
        txHash: buildTxHash(fixtureName, ev.tx),
        logIndex: ev.logIndex,
        address: ev.address.toLowerCase(),
        topics: ev.topics.map((t) => t.toLowerCase()),
        data: (ev.data ?? '0x').toLowerCase(),
        blockNumber: ev.blockNumber ?? DEFAULT_BLOCK,
        removed: ev.removed ?? false,
      };
  }
}

interface OutputFixture {
  name: string;
  description: string;
  cases: Array<{
    name: string;
    description: string;
    category: string;
    tags: string[];
    input: {
      events: RawEvent[];
      prices: Record<string, bigint>;
      tokens: Record<string, unknown>;
      registry: Record<string, unknown>;
    };
    expected: unknown;
  }>;
}

async function loadAllCollections(): Promise<FixtureCollection[]> {
  const files = readdirSync(SPECS_DIR)
    .filter((f) => f.endsWith('.fixture.ts'))
    .sort();

  const collections: FixtureCollection[] = [];
  for (const file of files) {
    const url = pathToFileURL(path.join(SPECS_DIR, file)).href;
    const mod = await import(url) as { default: FixtureCollection };
    collections.push(mod.default);
  }
  return collections;
}

function buildOutput(collection: FixtureCollection): OutputFixture {
  return {
    name: collection.name,
    description: collection.description,
    cases: collection.cases.map((c) => ({
      name: c.name,
      description: c.description,
      category: c.category,
      tags: c.tags,
      input: {
        events: c.input.events.map((ev) => encodeEvent(ev, collection.name)),
        prices: Object.fromEntries(
          Object.entries(c.input.prices).map(([k, v]) => [k.toLowerCase(), v]),
        ),
        tokens: Object.fromEntries(
          Object.entries(c.input.tokens).map(([k, v]) => [k.toLowerCase(), v]),
        ),
        registry: Object.fromEntries(
          Object.entries(c.input.registry).map(([k, v]) => [k.toLowerCase(), v]),
        ),
      },
      expected: c.expected,
    })),
  };
}

async function main(): Promise<void> {
  const collections = await loadAllCollections();
  const generated = new Map<string, string>();
  const manifest: Record<string, string> = {};

  for (const col of collections) {
    const output = buildOutput(col);
    // Sort keys for determinism
    const json = toJson(output);
    const hash = createHash('sha256').update(json, 'utf8').digest('hex');
    generated.set(col.name, json);
    manifest[col.name] = hash;
  }

  // Sort manifest keys
  const sortedManifest = Object.fromEntries(
    Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)),
  );
  const manifestJson = JSON.stringify(sortedManifest, null, 2) + '\n';

  if (CHECK_MODE) {
    let diffs = 0;
    for (const [name, json] of generated) {
      const dest = path.join(EVENTS_DIR, `${name}.json`);
      let existing: string;
      try {
        existing = readFileSync(dest, 'utf8');
      } catch {
        console.error(`MISSING: ${dest}`);
        diffs++;
        continue;
      }
      if (existing !== json) {
        console.error(`DIFF: ${dest}`);
        diffs++;
      }
    }
    const manifestDest = path.join(EVENTS_DIR, 'MANIFEST.json');
    let existingManifest: string;
    try {
      existingManifest = readFileSync(manifestDest, 'utf8');
    } catch {
      console.error(`MISSING: ${manifestDest}`);
      diffs++;
      existingManifest = '';
    }
    if (existingManifest !== manifestJson) {
      console.error(`DIFF: ${manifestDest}`);
      diffs++;
    }
    if (diffs > 0) {
      console.error(`${diffs} fixture(s) differ. Run npm run fixtures:build to regenerate.`);
      process.exit(1);
    }
    console.log('fixtures:check OK');
    return;
  }

  for (const [name, json] of generated) {
    const dest = path.join(EVENTS_DIR, `${name}.json`);
    writeFileSync(dest, json, 'utf8');
    console.log(`wrote ${dest}`);
  }
  writeFileSync(path.join(EVENTS_DIR, 'MANIFEST.json'), manifestJson, 'utf8');
  console.log('wrote MANIFEST.json');
}

await main();
