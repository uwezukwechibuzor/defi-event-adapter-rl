/* eslint-disable @typescript-eslint/no-explicit-any */
import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, Event } from './types.js';

/* ----------  Helpers  ---------- */

const HEX_REGEX = /^[0-9a-fA-F]+$/;

function assertHex(str: string, name: string) {
  if (!str.startsWith('0x') || !HEX_REGEX.test(str.slice(2))) {
    throw new AdapterValidationError(`MALFORMED_EVENT`, { details: name });
  }
}

function lowerHex(s?: string): string | undefined {
  return s ? s.toLowerCase() : undefined;
}

function deepEqual(a: any, b: any) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function parseWord(data: string, idx: number): bigint {
  const start = 2 + idx * 64;
  const end = start + 64;
  return BigInt('0x' + data.slice(start, end));
}

function parseBoolWord(data: string, idx: number): boolean {
  const val = parseWord(data, idx);
  if (val === 0n) return false;
  if (val === 1n) return true;
  throw new AdapterValidationError(`MALFORMED_EVENT`, { details: `Invalid bool at word ${idx}` });
}

/* ----------  Constants  ---------- */

const SWAP_SELECTOR = toEventSelector('Swap(address,address,address,uint256,uint256,uint256,bytes32)');
const FLASHLOAN_SELECTOR = toEventSelector(
  'FlashLoan(address,address,uint256,uint256,bytes32)'
);
const REBASEINDEX_SELECTOR = toEventSelector('RebaseIndex(address,uint256,bytes32)');
const FRAMERESULT_SELECTOR = toEventSelector('FrameResult(bytes32,bytes32,bool)');

const EVENT_DEFINITIONS = {
  [SWAP_SELECTOR]: {
    name: 'Swap',
    kind: 'dex-pool',
    topics: 4,
    words: 4,
  },
  [FLASHLOAN_SELECTOR]: {
    name: 'FlashLoan',
    kind: 'lending-pool',
    topics: 3,
    words: 3,
  },
  [REBASEINDEX_SELECTOR]: {
    name: 'RebaseIndex',
    kind: 'any',
    topics: 2,
    words: 2,
  },
  [FRAMERESULT_SELECTOR]: {
    name: 'FrameResult',
    kind: 'any',
    topics: 3,
    words: 1,
  },
};

const ZERO_FRAME_ID = '0x' + '0'.repeat(64);

/* ----------  Main  ---------- */

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  /* 1. Validate shape */
  const { events, prices, tokens, registry } = input;

  if (!Array.isArray(events) || typeof prices !== 'object' || typeof tokens !== 'object' || typeof registry !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT');
  }

  // Validate prices
  for (const [k, v] of Object.entries(prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT');
    }
  }

  // Validate tokens
  for (const [k, v] of Object.entries(tokens)) {
    if (typeof v !== 'object' || typeof v.decimals !== 'number' || !Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > 77) {
      throw new AdapterValidationError('INVALID_INPUT');
    }
  }

  // Normalise registry keys to lowercase
  const registryMap: Record<string, { protocol: string; kind: string }> = {};
  for (const [k, v] of Object.entries(registry)) {
    registryMap[lowerHex(k)!] = v;
  }

  /* 2. Drop removed events */
  const activeEvents = events.filter((e) => !(e.removed ?? false));

  /* 3. Deduplicate */
  const seen: Record<string, Event> = {};
  const deduped: Event[] = [];
  for (const ev of activeEvents) {
    const key = `${lowerHex(ev.transactionHash)}:${ev.logIndex}`;
    const norm = { ...ev };
    if (norm.address) norm.address = lowerHex(norm.address)!;
    if (norm.data) norm.data = lowerHex(norm.data)!;
    if (norm.topics) norm.topics = norm.topics.map((t) => lowerHex(t)!);
    if (norm.transactionHash) norm.transactionHash = lowerHex(norm.transactionHash)!;

    if (seen[key]) {
      if (!deepEqual(seen[key], norm)) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', { details: { txHash: ev.transactionHash, logIndex: ev.logIndex } });
      }
    } else {
      seen[key] = norm;
      deduped.push(ev);
    }
  }

  /* 4. Filter by registry & selector & kind */
  const filtered: Event[] = [];
  for (const ev of deduped) {
    const emitter = lowerHex(ev.address)!;
    const def = EVENT_DEFINITIONS[ev.topics?.[0]?.toLowerCase() ?? ''];
    if (!def) continue;
    if (!registryMap[emitter]) continue;
    const kind = registryMap[emitter].kind;
    if (def.kind !== 'any' && def.kind !== kind) continue;
    filtered.push(ev);
  }

  /* 5. Strict layout validation */
  const validated: any[] = [];
  for (const ev of filtered) {
    const def = EVENT_DEFINITIONS[ev.topics?.[0]?.toLowerCase() ?? ''];
    if (!def) continue; // should not happen

    if (ev.topics?.length !== def.topics) {
      throw new AdapterValidationError('MALFORMED_EVENT', { details: { txHash: ev.transactionHash, logIndex: ev.logIndex } });
    }

    const data = ev.data;
    if (typeof data !== 'string' || !data.startsWith('0x') || data.length !== 2 + 64 * def.words) {
      throw new AdapterValidationError('MALFORMED_EVENT', { details: { txHash: ev.transactionHash, logIndex: ev.logIndex } });
    }

    assertHex(data, `${ev.transactionHash}:${ev.logIndex}`);

    // address topics check
    for (let i = 1; i < def.topics; i++) {
      const topic = ev.topics![i]!;
      if (topic.slice(2, 26) !== '000000000000000000000000') {
        throw new AdapterValidationError('MALFORMED_EVENT', { details: { txHash: ev.transactionHash, logIndex: ev.logIndex } });
      }
    }

    // bool word check
    if (def.name === 'FrameResult') {
      const boolVal = parseWord(data, 0);
      if (boolVal !== 0n && boolVal !== 1n) {
        throw new AdapterValidationError('MALFORMED_EVENT', { details: { txHash: ev.transactionHash, logIndex: ev.logIndex } });
      }
    }

    validated.push(ev);
  }

  /* 6. Group by tx, order by logIndex */
  const txGroups: Record<string, Event[]> = {};
  for (const ev of validated) {
    const key = lowerHex(ev.transactionHash)!;
    if (!txGroups[key]) txGroups[key] = [];
    txGroups[key].push(ev);
  }
  for (const key in txGroups) {
    txGroups[key].sort((a, b) => a.logIndex - b.logIndex);
  }

  /* 7. Resolve frames */
  interface FrameInfo {
    success: boolean;
    parent: string;
  }

  // Result containers
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;

  // Utility for USD
  function usd(amount: bigint, token: string): bigint {
    const t = lowerHex(token)!;
    const price = prices[t];
    const meta = tokens[t];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', { details: { token: token } });
    }
    if (meta === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', { details: { token: token } });
    }
    const dec = BigInt(meta.decimals);
    return (amount * price) / 10n ** dec;
  }

  // Utility for converting shares to underlying
  function convertIfRebasing(amount: bigint, token: string, latestIndex: bigint | undefined): bigint {
    const t = lowerHex(token)!;
    const meta = tokens[t];
    if (!meta?.rebasing) return amount;
    if (!latestIndex) {
      throw new AdapterValidationError('MISSING_REBASE_INDEX', { details: { token: token } });
    }
    return (amount * latestIndex) / 10n ** 27n;
  }

  for (const [txHash, evs] of Object.entries(txGroups)) {
    /* Build frame graph */
    const frameMap: Record<string, FrameInfo> = {};
    const frameSuccessCache: Record<string, boolean> = {};

    // first pass: collect FrameResult events
    for (const ev of evs) {
      if (ev.topics?.[0]?.toLowerCase() !== FRAMERESULT_SELECTOR) continue;
      const data = ev.data;
      const frameId = lowerHex(ev.topics[1]!)!;
      const parent = lowerHex(ev.topics[2]!)!;
      const success = parseBoolWord(data, 0);

      if (frameMap[frameId]) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', { details: { txHash } });
      }
      if (frameId === parent) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', { details: { txHash } });
      }
      frameMap[frameId] = { success, parent };
    }

    // cycle detection
    const visited: Set<string> = new Set();
    const stack: Set<string> = new Set();

    const dfs = (fid: string): void => {
      if (stack.has(fid)) throw new AdapterValidationError('INVALID_FRAME_GRAPH', { details: { txHash } });
      if (visited.has(fid)) return;
      stack.add(fid);
      const fi = frameMap[fid];
      if (fi) {
        dfs(fi.parent);
      }
      stack.delete(fid);
      visited.add(fid);
    };

    for (const fid of Object.keys(frameMap)) dfs(fid);

    const effectiveSuccess = (fid: string): boolean => {
      if (frameSuccessCache[fid] !== undefined) return frameSuccessCache[fid];
      const fi = frameMap[fid];
      const succ = fi ? fi.success && effectiveSuccess(fi.parent) : true;
      frameSuccessCache[fid] = succ;
      return succ;
    };

    /* Process events in order */
    const latestIndexPerToken: Record<string, bigint> = {};

    // For multi-hop detection
    const predecessorMap: Record<string, Array<{ protocol: string; consumed: boolean }>> = {};

    for (const ev of evs) {
      const emitter = lowerHex(ev.address)!;
      const def = EVENT_DEFINITIONS[ev.topics![0]!.toLowerCase()!];

      const frameId = lowerHex(ev.topics![def.topics - 1]!)!;
      if (!effectiveSuccess(frameId)) continue; // dropped by failed frame

      // Handle RebaseIndex
      if (def.name === 'RebaseIndex') {
        const data = ev.data;
        const token = lowerHex(ev.topics![1]!)!;
        const index = parseWord(data, 0);
        // Only store if in a successful frame
        latestIndexPerToken[token] = index;
        continue;
      }

      // Handle FlashLoan
      if (def.name === 'FlashLoan') {
        const data = ev.data;
        const asset = lowerHex(ev.topics![2]!)!;
        const amount = parseWord(data, 0); // ignored
        const premium = parseWord(data, 1);
        const frameId = lowerHex(ev.topics![def.topics - 1]!)!;

        const premiumUnder = convertIfRebasing(premium, asset, latestIndexPerToken[asset]);
        const premiumUSD = usd(premiumUnder, asset);
        const protocol = registryMap[emitter].protocol;
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + premiumUSD;
        totalFeesUSD += premiumUSD;
        // FlashLoan itself has no volume
        continue;
      }

      // Handle Swap
      if (def.name === 'Swap') {
        const data = ev.data;
        const tokenIn = lowerHex(ev.topics![1]!)!;
        const tokenOut = lowerHex(ev.topics![2]!)!;
        const recipient = lowerHex(ev.topics![3]!)!;
        const amountInRaw = parseWord(data, 0);
        const amountOutRaw = parseWord(data, 1);
        const feeRaw = parseWord(data, 2);
        const frameId = lowerHex(ev.topics![def.topics - 1]!)!;

        const amountIn = convertIfRebasing(amountInRaw, tokenIn, latestIndexPerToken[tokenIn]);
        const feeAmount = convertIfRebasing(feeRaw, tokenIn, latestIndexPerToken[tokenIn]);

        const amountInUSD = usd(amountIn, tokenIn);
        const feeUSD = usd(feeAmount, tokenIn);

        const poolAddr = emitter;
        const protocol = registryMap[poolAddr].protocol;

        // Pool volume
        poolVolumes[poolAddr] = (poolVolumes[poolAddr] ?? 0n) + amountInUSD;

        // Protocol fee
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + feeUSD;
        totalFeesUSD += feeUSD;

        // Multi‑hop detection
        const key = `${poolAddr}:${tokenIn}`;
        let isContinuation = false;
        const list = predecessorMap[key];
        if (list) {
          for (const entry of list) {
            if (!entry.consumed && entry.protocol === protocol) {
              entry.consumed = true;
              isContinuation = true;
              break;
            }
          }
        }

        if (!isContinuation) {
          totalVolumeUSD += amountInUSD;
        }

        // Register this swap as possible predecessor for future swaps
        const predKey = `${recipient}:${tokenOut}`;
        if (!predecessorMap[predKey]) predecessorMap[predKey] = [];
        predecessorMap[predKey].push({ protocol, consumed: false });
      }
    }
  }

  /* Final output */
  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
