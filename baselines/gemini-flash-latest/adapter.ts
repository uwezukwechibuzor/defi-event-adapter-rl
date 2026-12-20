import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

// Compute topic0 selectors using viem's toEventSelector
function getSelector(signature: string): string {
  try {
    return toEventSelector(signature as any).toLowerCase();
  } catch {
    return toEventSelector(`event ${signature}` as any).toLowerCase();
  }
}

const SWAP_SELECTOR = getSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
);
const FLASH_LOAN_SELECTOR = getSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
);
const REBASE_INDEX_SELECTOR = getSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
);
const FRAME_RESULT_SELECTOR = getSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
);

const ROOT_FRAME = '0x' + '0'.repeat(64);

type ErrorCode =
  | 'INVALID_INPUT'
  | 'MALFORMED_EVENT'
  | 'MISSING_PRICE'
  | 'MISSING_TOKEN_META'
  | 'MISSING_REBASE_INDEX'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'INVALID_FRAME_GRAPH';

function createError(
  code: ErrorCode,
  details?: Record<string, unknown>,
  message?: string
): AdapterValidationError {
  const msg = message || code;
  let err: any;
  try {
    err = new (AdapterValidationError as any)(code, msg, details);
    if (details !== undefined && err.details !== details) {
      const err2 = new (AdapterValidationError as any)(code, details, msg);
      if (err2.details === details) {
        err = err2;
      }
    }
  } catch {
    try {
      err = new (AdapterValidationError as any)(code, details);
    } catch {
      err = new (AdapterValidationError as any)(code);
    }
  }
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function isValidHex(str: unknown): str is string {
  if (typeof str !== 'string') return false;
  if (!str.startsWith('0x') && !str.startsWith('0X')) return false;
  return /^[0-9a-fA-F]*$/.test(str.slice(2));
}

function normalizeVal(val: unknown): unknown {
  if (typeof val === 'string' && (val.startsWith('0x') || val.startsWith('0X'))) {
    return val.toLowerCase();
  }
  if (typeof val === 'number') {
    return BigInt(val);
  }
  return val;
}

function eventsAreEqual(a: any, b: any): boolean {
  if (String(a.address).toLowerCase() !== String(b.address).toLowerCase()) return false;
  if (String(a.data).toLowerCase() !== String(b.data).toLowerCase()) return false;
  if (String(a.txHash).toLowerCase() !== String(b.txHash).toLowerCase()) return false;
  try {
    if (BigInt(a.logIndex) !== BigInt(b.logIndex)) return false;
  } catch {
    if (a.logIndex !== b.logIndex) return false;
  }

  const aTopics = Array.isArray(a.topics) ? a.topics : [];
  const bTopics = Array.isArray(b.topics) ? b.topics : [];
  if (aTopics.length !== bTopics.length) return false;
  for (let i = 0; i < aTopics.length; i++) {
    if (String(aTopics[i]).toLowerCase() !== String(bTopics[i]).toLowerCase()) return false;
  }

  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (k === 'address' || k === 'data' || k === 'txHash' || k === 'logIndex' || k === 'topics' || k === 'removed') {
      continue;
    }
    const valA = normalizeVal(a[k]);
    const valB = normalizeVal(b[k]);
    if (valA !== valB) return false;
  }
  return true;
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createError('INVALID_INPUT', undefined, 'Input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw createError('INVALID_INPUT', undefined, 'events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object' || Array.isArray(input.prices)) {
    throw createError('INVALID_INPUT', undefined, 'prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object' || Array.isArray(input.tokens)) {
    throw createError('INVALID_INPUT', undefined, 'tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object' || Array.isArray(input.registry)) {
    throw createError('INVALID_INPUT', undefined, 'registry must be an object');
  }

  for (const [key, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw createError('INVALID_INPUT', undefined, `Price for ${key} must be bigint >= 0n`);
    }
  }

  for (const [key, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw createError('INVALID_INPUT', undefined, `TokenMeta for ${key} must be an object`);
    }
    const d = meta.decimals;
    if (typeof d === 'number') {
      if (!Number.isInteger(d) || d < 0 || d > 77) {
        throw createError('INVALID_INPUT', undefined, `Decimals for ${key} must be an integer in 0..77`);
      }
    } else if (typeof d === 'bigint') {
      if (d < 0n || d > 77n) {
        throw createError('INVALID_INPUT', undefined, `Decimals for ${key} must be an integer in 0..77`);
      }
    } else {
      throw createError('INVALID_INPUT', undefined, `Decimals for ${key} must be an integer in 0..77`);
    }
    if (meta.rebasing !== undefined && typeof meta.rebasing !== 'boolean') {
      throw createError('INVALID_INPUT', undefined, `rebasing for ${key} must be boolean`);
    }
  }

  for (const [key, reg] of Object.entries(input.registry)) {
    if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
      throw createError('INVALID_INPUT', undefined, `RegistryEntry for ${key} must be an object`);
    }
    if (typeof reg.protocol !== 'string' || typeof reg.kind !== 'string') {
      throw createError('INVALID_INPUT', undefined, `RegistryEntry for ${key} must have protocol and kind string`);
    }
  }

  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw createError('INVALID_INPUT', undefined, 'Event must be an object');
    }
  }

  // Build case-insensitive lookup maps
  const prices = new Map<string, bigint>();
  for (const [k, v] of Object.entries(input.prices)) {
    prices.set(k.toLowerCase(), v);
  }

  const tokens = new Map<string, { decimals: bigint; rebasing?: boolean }>();
  for (const [k, v] of Object.entries(input.tokens)) {
    tokens.set(k.toLowerCase(), {
      decimals: BigInt(v.decimals),
      rebasing: v.rebasing,
    });
  }

  const registry = new Map<string, { protocol: string; kind: string }>();
  for (const [k, v] of Object.entries(input.registry)) {
    registry.set(k.toLowerCase(), {
      protocol: v.protocol,
      kind: v.kind,
    });
  }

  // Step 2: Drop removed events
  const nonRemovedEvents = input.events.filter((e) => e.removed !== true);

  // Step 3: Deduplicate
  const dedupMap = new Map<string, any>();
  for (const ev of nonRemovedEvents) {
    if (ev.txHash === undefined || ev.logIndex === undefined) {
      throw createError('INVALID_INPUT', undefined, 'Event missing txHash or logIndex');
    }
    let logIdx: bigint;
    try {
      logIdx = BigInt(ev.logIndex);
    } catch {
      throw createError('INVALID_INPUT', undefined, 'Invalid logIndex');
    }

    const key = `${String(ev.txHash).toLowerCase()}:${logIdx.toString()}`;
    if (dedupMap.has(key)) {
      const existing = dedupMap.get(key)!;
      if (!eventsAreEqual(existing, ev)) {
        throw createError(
          'DUPLICATE_EVENT_CONFLICT',
          { txHash: ev.txHash, logIndex: ev.logIndex },
          'Conflicting duplicate event'
        );
      }
    } else {
      dedupMap.set(key, ev);
    }
  }
  const dedupedEvents = Array.from(dedupMap.values());

  // Step 4: Filter by registry and topic0
  const filteredEvents: any[] = [];
  for (const ev of dedupedEvents) {
    if (typeof ev.address !== 'string') continue;
    const emitter = ev.address.toLowerCase();
    const regEntry = registry.get(emitter);
    if (!regEntry) continue;

    if (!Array.isArray(ev.topics) || ev.topics.length === 0) continue;
    const topic0 = String(ev.topics[0]).toLowerCase();

    if (topic0 === SWAP_SELECTOR) {
      if (regEntry.kind !== 'dex-pool') continue;
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (regEntry.kind !== 'lending-pool') continue;
    } else if (topic0 === REBASE_INDEX_SELECTOR || topic0 === FRAME_RESULT_SELECTOR) {
      // Any registered kind is valid
    } else {
      continue;
    }

    filteredEvents.push(ev);
  }

  // Step 5: Validate layout
  const validatedEvents: any[] = [];
  for (const ev of filteredEvents) {
    const details = { txHash: ev.txHash, logIndex: ev.logIndex };
    const topic0 = String(ev.topics[0]).toLowerCase();

    for (const t of ev.topics) {
      if (!isValidHex(t) || t.length !== 66) {
        throw createError('MALFORMED_EVENT', details, 'Invalid topic format');
      }
    }

    if (!isValidHex(ev.data)) {
      throw createError('MALFORMED_EVENT', details, 'Invalid data hex string');
    }

    if (topic0 === SWAP_SELECTOR) {
      if (ev.topics.length !== 4) {
        throw createError('MALFORMED_EVENT', details, 'Swap must have 4 topics');
      }
      if (ev.data.length !== 2 + 64 * 4) {
        throw createError('MALFORMED_EVENT', details, 'Swap data word count mismatch');
      }
      for (let i = 1; i <= 3; i++) {
        if (ev.topics[i].slice(2, 26) !== '0'.repeat(24)) {
          throw createError('MALFORMED_EVENT', details, 'Address topic padding must be zeros');
        }
      }
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (ev.topics.length !== 3) {
        throw createError('MALFORMED_EVENT', details, 'FlashLoan must have 3 topics');
      }
      if (ev.data.length !== 2 + 64 * 3) {
        throw createError('MALFORMED_EVENT', details, 'FlashLoan data word count mismatch');
      }
      for (let i = 1; i <= 2; i++) {
        if (ev.topics[i].slice(2, 26) !== '0'.repeat(24)) {
          throw createError('MALFORMED_EVENT', details, 'Address topic padding must be zeros');
        }
      }
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      if (ev.topics.length !== 2) {
        throw createError('MALFORMED_EVENT', details, 'RebaseIndex must have 2 topics');
      }
      if (ev.data.length !== 2 + 64 * 2) {
        throw createError('MALFORMED_EVENT', details, 'RebaseIndex data word count mismatch');
      }
      if (ev.topics[1].slice(2, 26) !== '0'.repeat(24)) {
        throw createError('MALFORMED_EVENT', details, 'Address topic padding must be zeros');
      }
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      if (ev.topics.length !== 3) {
        throw createError('MALFORMED_EVENT', details, 'FrameResult must have 3 topics');
      }
      if (ev.data.length !== 2 + 64 * 1) {
        throw createError('MALFORMED_EVENT', details, 'FrameResult data word count mismatch');
      }
      const boolWord = ev.data.slice(2).toLowerCase();
      if (boolWord !== '0'.repeat(64) && boolWord !== '0'.repeat(63) + '1') {
        throw createError('MALFORMED_EVENT', details, 'Invalid boolean word in FrameResult');
      }
    }

    validatedEvents.push(ev);
  }

  // Step 6: Group and order by tx
  const txGroups = new Map<string, any[]>();
  for (const ev of validatedEvents) {
    const tx = String(ev.txHash).toLowerCase();
    let group = txGroups.get(tx);
    if (!group) {
      group = [];
      txGroups.set(tx, group);
    }
    group.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => {
      const diff = BigInt(a.logIndex) - BigInt(b.logIndex);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    });
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Process transactions
  for (const group of txGroups.values()) {
    const txHash = group[0].txHash;

    // Step 7: Resolve frames
    interface FrameNode {
      parentFrameId: string;
      success: boolean;
    }
    const frameMap = new Map<string, FrameNode>();

    for (const ev of group) {
      if (ev.topics[0].toLowerCase() === FRAME_RESULT_SELECTOR) {
        const frameId = ev.topics[1].toLowerCase();
        const parentFrameId = ev.topics[2].toLowerCase();
        const success = ev.data.slice(2).toLowerCase() === '0'.repeat(63) + '1';

        if (frameMap.has(frameId)) {
          throw createError(
            'INVALID_FRAME_GRAPH',
            { txHash, frameId },
            'Duplicate FrameResult for frameId'
          );
        }
        if (frameId === parentFrameId) {
          throw createError(
            'INVALID_FRAME_GRAPH',
            { txHash, frameId },
            'Self-referencing frameId'
          );
        }

        frameMap.set(frameId, { parentFrameId, success });
      }
    }

    // Detect cycles in frame graph
    for (const startFrame of frameMap.keys()) {
      let curr = startFrame;
      const path = new Set<string>();
      while (curr !== ROOT_FRAME && frameMap.has(curr)) {
        if (path.has(curr)) {
          throw createError(
            'INVALID_FRAME_GRAPH',
            { txHash, frameId: curr },
            'Cycle detected in frame graph'
          );
        }
        path.add(curr);
        curr = frameMap.get(curr)!.parentFrameId;
      }
    }

    // Effective frame success check
    const effectiveSuccessCache = new Map<string, boolean>();
    function isFrameSuccessful(f: string): boolean {
      if (f === ROOT_FRAME) return true;
      if (effectiveSuccessCache.has(f)) {
        return effectiveSuccessCache.get(f)!;
      }
      let curr = f;
      let ok = true;
      while (curr !== ROOT_FRAME) {
        const node = frameMap.get(curr);
        if (!node) {
          break; // Unreported frame succeeds as child of root
        }
        if (!node.success) {
          ok = false;
          break;
        }
        curr = node.parentFrameId;
      }
      effectiveSuccessCache.set(f, ok);
      return ok;
    }

    // Filter surviving events in effectively successful frames
    const survivingEvents: any[] = [];
    for (const ev of group) {
      const topic0 = ev.topics[0].toLowerCase();
      if (topic0 === FRAME_RESULT_SELECTOR) continue;

      let frameId: string;
      if (topic0 === SWAP_SELECTOR) {
        frameId = ('0x' + ev.data.slice(194, 258)).toLowerCase();
      } else if (topic0 === FLASH_LOAN_SELECTOR) {
        frameId = ('0x' + ev.data.slice(130, 194)).toLowerCase();
      } else if (topic0 === REBASE_INDEX_SELECTOR) {
        frameId = ('0x' + ev.data.slice(66, 130)).toLowerCase();
      } else {
        continue;
      }

      if (isFrameSuccessful(frameId)) {
        survivingEvents.push(ev);
      }
    }

    // Steps 8, 9, 10: Rebasing amounts, Route continuations, Price & Aggregate
    const latestRebaseIndex = new Map<string, bigint>();
    const previousSwaps: {
      pool: string;
      recipient: string;
      tokenOut: string;
      consumed: boolean;
    }[] = [];

    for (const ev of survivingEvents) {
      const topic0 = ev.topics[0].toLowerCase();

      if (topic0 === REBASE_INDEX_SELECTOR) {
        const token = ('0x' + ev.topics[1].slice(26)).toLowerCase();
        const index = BigInt('0x' + ev.data.slice(2, 66));
        latestRebaseIndex.set(token, index);
        continue;
      }

      if (topic0 === FLASH_LOAN_SELECTOR) {
        const asset = ('0x' + ev.topics[2].slice(26)).toLowerCase();
        let amount = BigInt('0x' + ev.data.slice(2, 66));
        let premium = BigInt('0x' + ev.data.slice(66, 130));

        const assetMeta = tokens.get(asset);
        if (!assetMeta) {
          throw createError(
            'MISSING_TOKEN_META',
            { token: asset, txHash: ev.txHash, logIndex: ev.logIndex },
            `Missing token meta for ${asset}`
          );
        }

        if (assetMeta.rebasing === true) {
          const idx = latestRebaseIndex.get(asset);
          if (idx === undefined) {
            throw createError(
              'MISSING_REBASE_INDEX',
              { txHash: ev.txHash, logIndex: ev.logIndex, token: asset },
              `Missing rebase index for ${asset}`
            );
          }
          amount = (amount * idx) / 10n ** 27n;
          premium = (premium * idx) / 10n ** 27n;
        }

        const assetPrice = prices.get(asset);
        if (assetPrice === undefined) {
          throw createError(
            'MISSING_PRICE',
            { token: asset, txHash: ev.txHash, logIndex: ev.logIndex },
            `Missing price for ${asset}`
          );
        }

        const premiumUSD = (premium * assetPrice) / 10n ** assetMeta.decimals;
        const emitter = ev.address.toLowerCase();
        const protocol = registry.get(emitter)!.protocol.toLowerCase();

        if (protocolFees[protocol] === undefined) {
          protocolFees[protocol] = 0n;
        }
        protocolFees[protocol] += premiumUSD;
        totalFeesUSD += premiumUSD;
        continue;
      }

      if (topic0 === SWAP_SELECTOR) {
        const pool = ev.address.toLowerCase();
        const tokenIn = ('0x' + ev.topics[1].slice(26)).toLowerCase();
        const tokenOut = ('0x' + ev.topics[2].slice(26)).toLowerCase();
        const recipient = ('0x' + ev.topics[3].slice(26)).toLowerCase();
        let amountIn = BigInt('0x' + ev.data.slice(2, 66));
        let amountOut = BigInt('0x' + ev.data.slice(66, 130));
        let feeAmount = BigInt('0x' + ev.data.slice(130, 194));

        const tokenInMeta = tokens.get(tokenIn);
        if (!tokenInMeta) {
          throw createError(
            'MISSING_TOKEN_META',
            { token: tokenIn, txHash: ev.txHash, logIndex: ev.logIndex },
            `Missing token meta for tokenIn ${tokenIn}`
          );
        }
        const tokenOutMeta = tokens.get(tokenOut);
        if (!tokenOutMeta) {
          throw createError(
            'MISSING_TOKEN_META',
            { token: tokenOut, txHash: ev.txHash, logIndex: ev.logIndex },
            `Missing token meta for tokenOut ${tokenOut}`
          );
        }

        if (tokenInMeta.rebasing === true) {
          const idx = latestRebaseIndex.get(tokenIn);
          if (idx === undefined) {
            throw createError(
              'MISSING_REBASE_INDEX',
              { txHash: ev.txHash, logIndex: ev.logIndex, token: tokenIn },
              `Missing rebase index for tokenIn ${tokenIn}`
            );
          }
          amountIn = (amountIn * idx) / 10n ** 27n;
          feeAmount = (feeAmount * idx) / 10n ** 27n;
        }

        if (tokenOutMeta.rebasing === true) {
          const idx = latestRebaseIndex.get(tokenOut);
          if (idx === undefined) {
            throw createError(
              'MISSING_REBASE_INDEX',
              { txHash: ev.txHash, logIndex: ev.logIndex, token: tokenOut },
              `Missing rebase index for tokenOut ${tokenOut}`
            );
          }
          amountOut = (amountOut * idx) / 10n ** 27n;
        }

        const currentProtocol = registry.get(pool)!.protocol.toLowerCase();
        let isContinuation = false;

        for (const prev of previousSwaps) {
          if (
            !prev.consumed &&
            prev.recipient === pool &&
            registry.get(prev.pool)!.protocol.toLowerCase() === currentProtocol &&
            prev.tokenOut === tokenIn
          ) {
            prev.consumed = true;
            isContinuation = true;
            break;
          }
        }

        previousSwaps.push({
          pool,
          recipient,
          tokenOut,
          consumed: false,
        });

        const tokenInPrice = prices.get(tokenIn);
        if (tokenInPrice === undefined) {
          throw createError(
            'MISSING_PRICE',
            { token: tokenIn, txHash: ev.txHash, logIndex: ev.logIndex },
            `Missing price for tokenIn ${tokenIn}`
          );
        }

        const volumeUSD = (amountIn * tokenInPrice) / 10n ** tokenInMeta.decimals;
        const swapFeeUSD = (feeAmount * tokenInPrice) / 10n ** tokenInMeta.decimals;

        if (poolVolumes[pool] === undefined) {
          poolVolumes[pool] = 0n;
        }
        poolVolumes[pool] += volumeUSD;

        if (!isContinuation) {
          totalVolumeUSD += volumeUSD;
        }

        if (protocolFees[currentProtocol] === undefined) {
          protocolFees[currentProtocol] = 0n;
        }
        protocolFees[currentProtocol] += swapFeeUSD;
        totalFeesUSD += swapFeeUSD;
      }
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
