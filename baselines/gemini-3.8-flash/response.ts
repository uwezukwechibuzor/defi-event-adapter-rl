import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, ErrorCode } from './types.js';

// --- Event Selectors ---

const SWAP_SELECTOR = toEventSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
).toLowerCase();

const FLASH_LOAN_SELECTOR = toEventSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
).toLowerCase();

const REBASE_INDEX_SELECTOR = toEventSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
).toLowerCase();

const FRAME_RESULT_SELECTOR = toEventSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
).toLowerCase();

const ROOT_FRAME_ID = '0x' + '0'.repeat(64);
const HEX_REGEX = /^[0-9a-fA-F]+$/;

// --- Helper Functions ---

function createError(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>
): AdapterValidationError {
  let err: any;
  try {
    err = new (AdapterValidationError as any)(code, message, details);
  } catch {
    err = new Error(message);
  }
  err.name = 'AdapterValidationError';
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  } else {
    delete err.details;
  }
  return err;
}

function isValidHex(str: unknown, expectedHexLength?: number): str is string {
  if (typeof str !== 'string') return false;
  if (!str.startsWith('0x') && !str.startsWith('0X')) return false;
  const hexPart = str.slice(2);
  if (expectedHexLength !== undefined && hexPart.length !== expectedHexLength) {
    return false;
  }
  if (hexPart.length % 2 !== 0) return false;
  if (hexPart.length === 0) return true;
  return HEX_REGEX.test(hexPart);
}

function normalizeLogForDeduplication(log: Record<string, any>): Record<string, any> {
  const normalized: Record<string, any> = {};
  for (const [key, val] of Object.entries(log)) {
    if (key === 'removed') continue;
    if (typeof val === 'string') {
      normalized[key] = val.toLowerCase();
    } else if (typeof val === 'number' || typeof val === 'bigint') {
      normalized[key] = BigInt(val);
    } else if (Array.isArray(val)) {
      normalized[key] = val.map(item =>
        typeof item === 'string' ? item.toLowerCase() : item
      );
    } else {
      normalized[key] = val;
    }
  }
  return normalized;
}

function areNormalizedLogsEqual(a: Record<string, any>, b: Record<string, any>): boolean {
  const normA = normalizeLogForDeduplication(a);
  const normB = normalizeLogForDeduplication(b);
  const keysA = Object.keys(normA).sort();
  const keysB = Object.keys(normB).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k !== keysB[i]) return false;
    const valA = normA[k];
    const valB = normB[k];
    if (Array.isArray(valA) && Array.isArray(valB)) {
      if (valA.length !== valB.length) return false;
      for (let j = 0; j < valA.length; j++) {
        if (valA[j] !== valB[j]) return false;
      }
    } else if (valA !== valB) {
      return false;
    }
  }
  return true;
}

// --- Decoded Event Interfaces ---

interface DecodedSwap {
  type: 'swap';
  txHash: string;
  logIndex: bigint;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  protocol: string;
  isContinuation?: boolean;
}

interface DecodedFlashLoan {
  type: 'flashLoan';
  txHash: string;
  logIndex: bigint;
  emitter: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
  protocol: string;
}

interface DecodedRebaseIndex {
  type: 'rebaseIndex';
  txHash: string;
  logIndex: bigint;
  token: string;
  index: bigint;
  frameId: string;
}

interface DecodedFrameResult {
  type: 'frameResult';
  txHash: string;
  logIndex: bigint;
  frameId: string;
  parentFrameId: string;
  success: boolean;
}

type DecodedEvent = DecodedSwap | DecodedFlashLoan | DecodedRebaseIndex | DecodedFrameResult;

// --- Main Adapter Function ---

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  if (typeof input !== 'object' || input === null) {
    throw createError('INVALID_INPUT', 'Input must be an object');
  }

  if (!Array.isArray(input.events)) {
    throw createError('INVALID_INPUT', 'input.events must be an array');
  }

  if (typeof input.prices !== 'object' || input.prices === null || Array.isArray(input.prices)) {
    throw createError('INVALID_INPUT', 'input.prices must be an object');
  }

  if (typeof input.tokens !== 'object' || input.tokens === null || Array.isArray(input.tokens)) {
    throw createError('INVALID_INPUT', 'input.tokens must be an object');
  }

  if (typeof input.registry !== 'object' || input.registry === null || Array.isArray(input.registry)) {
    throw createError('INVALID_INPUT', 'input.registry must be an object');
  }

  // Validate prices: must be bigint >= 0n
  const normalizedPrices = new Map<string, bigint>();
  for (const [key, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw createError('INVALID_INPUT', `Invalid price for token ${key}: must be bigint >= 0n`);
    }
    normalizedPrices.set(key.toLowerCase(), price);
  }

  // Validate tokens: decimals must be integer in [0, 77]
  const normalizedTokens = new Map<string, { decimals: number; rebasing?: boolean }>();
  for (const [key, meta] of Object.entries(input.tokens)) {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
      throw createError('INVALID_INPUT', `Invalid TokenMeta for token ${key}`);
    }
    if (
      typeof meta.decimals !== 'number' ||
      !Number.isInteger(meta.decimals) ||
      meta.decimals < 0 ||
      meta.decimals > 77
    ) {
      throw createError('INVALID_INPUT', `Invalid decimals for token ${key}: must be integer in 0..77`);
    }
    if (meta.rebasing !== undefined && typeof meta.rebasing !== 'boolean') {
      throw createError('INVALID_INPUT', `Invalid rebasing flag for token ${key}`);
    }
    normalizedTokens.set(key.toLowerCase(), meta);
  }

  // Validate registry
  const normalizedRegistry = new Map<string, { protocol: string; kind: string }>();
  for (const [key, entry] of Object.entries(input.registry)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw createError('INVALID_INPUT', `Invalid registry entry for address ${key}`);
    }
    if (typeof entry.protocol !== 'string' || typeof entry.kind !== 'string') {
      throw createError('INVALID_INPUT', `Registry entry for address ${key} must have protocol and kind`);
    }
    normalizedRegistry.set(key.toLowerCase(), entry);
  }

  // Step 2: Drop removed events
  const activeEvents: any[] = [];
  for (const ev of input.events) {
    if (typeof ev !== 'object' || ev === null) {
      throw createError('INVALID_INPUT', 'Event element must be an object');
    }
    if (ev.txHash === undefined || ev.txHash === null || ev.logIndex === undefined || ev.logIndex === null) {
      throw createError('INVALID_INPUT', 'Event must have txHash and logIndex');
    }
    if (!ev.removed) {
      activeEvents.push(ev);
    }
  }

  // Step 3: Deduplicate
  const deduplicatedEvents: any[] = [];
  const seenKeyMap = new Map<string, any>();

  for (const ev of activeEvents) {
    const txHashLower = String(ev.txHash).toLowerCase();
    const logIdx = BigInt(ev.logIndex).toString();
    const key = `${txHashLower}:${logIdx}`;

    if (!seenKeyMap.has(key)) {
      seenKeyMap.set(key, ev);
      deduplicatedEvents.push(ev);
    } else {
      const existing = seenKeyMap.get(key);
      if (!areNormalizedLogsEqual(existing, ev)) {
        throw createError(
          'DUPLICATE_EVENT_CONFLICT',
          `Conflicting duplicate events at tx ${ev.txHash}, logIndex ${ev.logIndex}`,
          { txHash: ev.txHash, logIndex: ev.logIndex }
        );
      }
    }
  }

  // Step 4 & 5: Filter by registry and topic0, then validate layout and decode
  const validatedEvents: DecodedEvent[] = [];

  for (const ev of deduplicatedEvents) {
    if (typeof ev.address !== 'string') continue;
    const emitter = ev.address.toLowerCase();

    const regEntry = normalizedRegistry.get(emitter);
    if (!regEntry) continue; // Not in registry -> silently ignored

    if (!Array.isArray(ev.topics) || ev.topics.length === 0) continue;
    const topic0 = String(ev.topics[0]).toLowerCase();

    // Check kind match and catalog
    let expectedTopicCount: number;
    let expectedWordCount: number;
    let addressTopicIndices: number[];
    let eventType: 'swap' | 'flashLoan' | 'rebaseIndex' | 'frameResult';

    if (topic0 === SWAP_SELECTOR) {
      if (regEntry.kind !== 'dex-pool') continue; // Emitter kind mismatch -> silently ignored
      eventType = 'swap';
      expectedTopicCount = 4;
      expectedWordCount = 4;
      addressTopicIndices = [1, 2, 3];
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (regEntry.kind !== 'lending-pool') continue; // Emitter kind mismatch -> silently ignored
      eventType = 'flashLoan';
      expectedTopicCount = 3;
      expectedWordCount = 3;
      addressTopicIndices = [1, 2];
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      eventType = 'rebaseIndex';
      expectedTopicCount = 2;
      expectedWordCount = 2;
      addressTopicIndices = [1];
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      eventType = 'frameResult';
      expectedTopicCount = 3;
      expectedWordCount = 1;
      addressTopicIndices = [];
    } else {
      continue; // topic0 not in catalog -> silently ignored
    }

    // Step 5: Validate layout strictly
    const txHash = ev.txHash;
    const logIndex = ev.logIndex;

    if (ev.topics.length !== expectedTopicCount) {
      throw createError('MALFORMED_EVENT', 'Topic count mismatch', { txHash, logIndex });
    }

    for (let i = 0; i < ev.topics.length; i++) {
      if (!isValidHex(ev.topics[i], 64)) {
        throw createError('MALFORMED_EVENT', `Invalid topic hex at index ${i}`, { txHash, logIndex });
      }
    }

    for (const idx of addressTopicIndices) {
      const topicHex = ev.topics[idx];
      if (topicHex.slice(2, 26) !== '000000000000000000000000') {
        throw createError('MALFORMED_EVENT', `Address topic high 12 bytes not zero at index ${idx}`, {
          txHash,
          logIndex,
        });
      }
    }

    if (!isValidHex(ev.data, 64 * expectedWordCount)) {
      throw createError('MALFORMED_EVENT', 'Data length or hex format mismatch', { txHash, logIndex });
    }

    const logIndexBig = BigInt(logIndex);
    const txHashStr = String(txHash);

    if (eventType === 'swap') {
      const tokenIn = '0x' + ev.topics[1].slice(26).toLowerCase();
      const tokenOut = '0x' + ev.topics[2].slice(26).toLowerCase();
      const recipient = '0x' + ev.topics[3].slice(26).toLowerCase();
      const amountIn = BigInt('0x' + ev.data.slice(2, 66));
      const amountOut = BigInt('0x' + ev.data.slice(66, 130));
      const feeAmount = BigInt('0x' + ev.data.slice(130, 194));
      const frameId = '0x' + ev.data.slice(194, 258).toLowerCase();

      validatedEvents.push({
        type: 'swap',
        txHash: txHashStr,
        logIndex: logIndexBig,
        pool: emitter,
        tokenIn,
        tokenOut,
        recipient,
        amountIn,
        amountOut,
        feeAmount,
        frameId,
        protocol: regEntry.protocol.toLowerCase(),
      });
    } else if (eventType === 'flashLoan') {
      const receiver = '0x' + ev.topics[1].slice(26).toLowerCase();
      const asset = '0x' + ev.topics[2].slice(26).toLowerCase();
      const amount = BigInt('0x' + ev.data.slice(2, 66));
      const premium = BigInt('0x' + ev.data.slice(66, 130));
      const frameId = '0x' + ev.data.slice(130, 194).toLowerCase();

      validatedEvents.push({
        type: 'flashLoan',
        txHash: txHashStr,
        logIndex: logIndexBig,
        emitter,
        receiver,
        asset,
        amount,
        premium,
        frameId,
        protocol: regEntry.protocol.toLowerCase(),
      });
    } else if (eventType === 'rebaseIndex') {
      const token = '0x' + ev.topics[1].slice(26).toLowerCase();
      const index = BigInt('0x' + ev.data.slice(2, 66));
      const frameId = '0x' + ev.data.slice(66, 130).toLowerCase();

      validatedEvents.push({
        type: 'rebaseIndex',
        txHash: txHashStr,
        logIndex: logIndexBig,
        token,
        index,
        frameId,
      });
    } else if (eventType === 'frameResult') {
      const word0 = ev.data.slice(2, 66);
      if (word0 !== '0'.repeat(64) && word0 !== '0'.repeat(63) + '1') {
        throw createError('MALFORMED_EVENT', 'Invalid boolean data word in FrameResult', { txHash, logIndex });
      }
      const success = word0 === '0'.repeat(63) + '1';
      const frameId = ev.topics[1].toLowerCase();
      const parentFrameId = ev.topics[2].toLowerCase();

      validatedEvents.push({
        type: 'frameResult',
        txHash: txHashStr,
        logIndex: logIndexBig,
        frameId,
        parentFrameId,
        success,
      });
    }
  }

  // Step 6: Group and order by tx
  const txGroups = new Map<string, DecodedEvent[]>();
  for (const ev of validatedEvents) {
    const tx = ev.txHash.toLowerCase();
    let group = txGroups.get(tx);
    if (!group) {
      group = [];
      txGroups.set(tx, group);
    }
    group.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  // Aggregate results containers
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees = new Map<string, bigint>();
  const poolVolumes = new Map<string, bigint>();

  // Process transaction groups
  for (const [txHashLower, events] of txGroups.entries()) {
    // Step 7: Resolve frames
    const frameResults = new Map<string, { parent: string; success: boolean }>();

    for (const ev of events) {
      if (ev.type === 'frameResult') {
        if (frameResults.has(ev.frameId)) {
          throw createError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for frameId ${ev.frameId}`);
        }
        if (ev.frameId === ev.parentFrameId) {
          throw createError('INVALID_FRAME_GRAPH', `FrameResult self-referencing frameId ${ev.frameId}`);
        }
        frameResults.set(ev.frameId, { parent: ev.parentFrameId, success: ev.success });
      }
    }

    // Cycle check
    for (const startFrameId of frameResults.keys()) {
      const visited = new Set<string>();
      let curr = startFrameId;
      while (curr !== ROOT_FRAME_ID) {
        if (visited.has(curr)) {
          throw createError('INVALID_FRAME_GRAPH', `Cycle detected involving frameId ${curr}`);
        }
        visited.add(curr);
        const node = frameResults.get(curr);
        if (!node) {
          break; // Unknown frame treated as direct child of root
        }
        curr = node.parent;
      }
    }

    function isFrameSuccessful(frameId: string): boolean {
      let curr = frameId;
      while (curr !== ROOT_FRAME_ID) {
        const node = frameResults.get(curr);
        if (!node) {
          return true; // No FrameResult -> treated as successful direct child of root
        }
        if (!node.success) {
          return false;
        }
        curr = node.parent;
      }
      return true;
    }

    // Drop events in effectively failed frames
    const frameFilteredEvents: DecodedEvent[] = [];
    for (const ev of events) {
      if (ev.type === 'frameResult') continue;
      if (isFrameSuccessful(ev.frameId)) {
        frameFilteredEvents.push(ev);
      }
    }

    // Separate RebaseIndex, Swap, FlashLoan events
    const qualifyingRebases: DecodedRebaseIndex[] = [];
    const txSwaps: DecodedSwap[] = [];
    const txFlashLoans: DecodedFlashLoan[] = [];

    for (const ev of frameFilteredEvents) {
      if (ev.type === 'rebaseIndex') {
        qualifyingRebases.push(ev);
      } else if (ev.type === 'swap') {
        txSwaps.push(ev);
      } else if (ev.type === 'flashLoan') {
        txFlashLoans.push(ev);
      }
    }

    // Step 8: Convert rebasing amounts
    function getRebaseIndex(tokenLower: string, eventLogIndex: bigint, originalTxHash: string): bigint {
      let latestIndex: bigint | null = null;
      for (const r of qualifyingRebases) {
        if (r.token === tokenLower && r.logIndex < eventLogIndex) {
          latestIndex = r.index;
        }
      }
      if (latestIndex === null) {
        throw createError(
          'MISSING_REBASE_INDEX',
          `Missing qualifying RebaseIndex for token ${tokenLower}`,
          { txHash: originalTxHash, logIndex: eventLogIndex, token: tokenLower }
        );
      }
      return latestIndex;
    }

    for (const swap of txSwaps) {
      const metaIn = normalizedTokens.get(swap.tokenIn);
      if (!metaIn) {
        throw createError('MISSING_TOKEN_META', `Missing token meta for ${swap.tokenIn}`, { token: swap.tokenIn });
      }
      const metaOut = normalizedTokens.get(swap.tokenOut);
      if (!metaOut) {
        throw createError('MISSING_TOKEN_META', `Missing token meta for ${swap.tokenOut}`, { token: swap.tokenOut });
      }

      if (metaIn.rebasing === true) {
        const indexIn = getRebaseIndex(swap.tokenIn, swap.logIndex, swap.txHash);
        swap.amountIn = (swap.amountIn * indexIn) / 10n ** 27n;
        swap.feeAmount = (swap.feeAmount * indexIn) / 10n ** 27n;
      }

      if (metaOut.rebasing === true) {
        const indexOut = getRebaseIndex(swap.tokenOut, swap.logIndex, swap.txHash);
        swap.amountOut = (swap.amountOut * indexOut) / 10n ** 27n;
      }
    }

    for (const flash of txFlashLoans) {
      const metaAsset = normalizedTokens.get(flash.asset);
      if (!metaAsset) {
        throw createError('MISSING_TOKEN_META', `Missing token meta for ${flash.asset}`, { token: flash.asset });
      }

      if (metaAsset.rebasing === true) {
        const indexAsset = getRebaseIndex(flash.asset, flash.logIndex, flash.txHash);
        flash.amount = (flash.amount * indexAsset) / 10n ** 27n;
        flash.premium = (flash.premium * indexAsset) / 10n ** 27n;
      }
    }

    // Step 9: Detect route continuations
    const consumedLegs = new Set<DecodedSwap>();

    for (const currentSwap of txSwaps) {
      let matchedPredecessor: DecodedSwap | null = null;
      for (const candidate of txSwaps) {
        if (candidate.logIndex >= currentSwap.logIndex) break;
        if (consumedLegs.has(candidate)) continue;

        if (
          candidate.recipient === currentSwap.pool &&
          candidate.protocol === currentSwap.protocol &&
          candidate.tokenOut === currentSwap.tokenIn
        ) {
          matchedPredecessor = candidate;
          break;
        }
      }

      if (matchedPredecessor) {
        currentSwap.isContinuation = true;
        consumedLegs.add(matchedPredecessor);
      } else {
        currentSwap.isContinuation = false;
      }
    }

    // Step 10: Price and aggregate for this transaction
    for (const swap of txSwaps) {
      const price = normalizedPrices.get(swap.tokenIn);
      if (price === undefined) {
        throw createError('MISSING_PRICE', `Missing price for token ${swap.tokenIn}`, { token: swap.tokenIn });
      }
      const decimals = normalizedTokens.get(swap.tokenIn)!.decimals;
      const divisor = 10n ** BigInt(decimals);

      const legVolumeUSD = (swap.amountIn * price) / divisor;
      const legFeeUSD = (swap.feeAmount * price) / divisor;

      // Pool volumes
      poolVolumes.set(swap.pool, (poolVolumes.get(swap.pool) ?? 0n) + legVolumeUSD);

      // Total volume (entry legs only)
      if (!swap.isContinuation) {
        totalVolumeUSD += legVolumeUSD;
      }

      // Protocol fees
      protocolFees.set(swap.protocol, (protocolFees.get(swap.protocol) ?? 0n) + legFeeUSD);
      totalFeesUSD += legFeeUSD;
    }

    for (const flash of txFlashLoans) {
      const price = normalizedPrices.get(flash.asset);
      if (price === undefined) {
        throw createError('MISSING_PRICE', `Missing price for asset ${flash.asset}`, { token: flash.asset });
      }
      const decimals = normalizedTokens.get(flash.asset)!.decimals;
      const divisor = 10n ** BigInt(decimals);

      const premiumUSD = (flash.premium * price) / divisor;

      protocolFees.set(flash.protocol, (protocolFees.get(flash.protocol) ?? 0n) + premiumUSD);
      totalFeesUSD += premiumUSD;
    }
  }

  // Format outputs
  const sortedProtocolFees: Record<string, bigint> = {};
  for (const p of Array.from(protocolFees.keys()).sort()) {
    sortedProtocolFees[p] = protocolFees.get(p)!;
  }

  const sortedPoolVolumes: Record<string, bigint> = {};
  for (const pool of Array.from(poolVolumes.keys()).sort()) {
    sortedPoolVolumes[pool] = poolVolumes.get(pool)!;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees: sortedProtocolFees,
    poolVolumes: sortedPoolVolumes,
  };
}
