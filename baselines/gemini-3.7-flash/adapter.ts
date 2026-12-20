import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

type ErrorCode =
  | 'INVALID_INPUT'
  | 'MALFORMED_EVENT'
  | 'MISSING_PRICE'
  | 'MISSING_TOKEN_META'
  | 'MISSING_REBASE_INDEX'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'INVALID_FRAME_GRAPH';

function createError(code: ErrorCode, message: string, details?: Record<string, unknown>): AdapterValidationError {
  const err = new (AdapterValidationError as any)(code, message, details);
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

const SWAP_SELECTOR = toEventSelector('Swap(address,address,address,uint256,uint256,uint256,bytes32)').toLowerCase();
const FLASH_LOAN_SELECTOR = toEventSelector('FlashLoan(address,address,uint256,uint256,bytes32)').toLowerCase();
const REBASE_INDEX_SELECTOR = toEventSelector('RebaseIndex(address,uint256,bytes32)').toLowerCase();
const FRAME_RESULT_SELECTOR = toEventSelector('FrameResult(bytes32,bytes32,bool)').toLowerCase();

const ROOT_FRAME = '0x' + '0'.repeat(64);
const HEX_32_REGEX = /^0x[0-9a-fA-F]{64}$/;

interface ParsedSwap {
  kind: 'Swap';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
}

interface ParsedFlashLoan {
  kind: 'FlashLoan';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
}

interface ParsedRebaseIndex {
  kind: 'RebaseIndex';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  token: string;
  index: bigint;
  frameId: string;
}

interface ParsedFrameResult {
  kind: 'FrameResult';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  frameId: string;
  parentFrameId: string;
  success: boolean;
}

type ParsedEvent = ParsedSwap | ParsedFlashLoan | ParsedRebaseIndex | ParsedFrameResult;

function normalizeValueForComparison(v: unknown): unknown {
  if (typeof v === 'string') {
    return v.toLowerCase();
  }
  if (typeof v === 'bigint') {
    return v.toString();
  }
  if (typeof v === 'number') {
    return BigInt(v).toString();
  }
  if (Array.isArray(v)) {
    return v.map(normalizeValueForComparison);
  }
  if (v !== null && typeof v === 'object') {
    const sortedKeys = Object.keys(v).sort();
    const res: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      if (k === 'removed') continue;
      res[k] = normalizeValueForComparison((v as Record<string, unknown>)[k]);
    }
    return res;
  }
  return v;
}

function extractAddress(topic: string): string {
  return '0x' + topic.slice(26).toLowerCase();
}

function getDataWord(data: string, wordIndex: number): string {
  return data.slice(2 + wordIndex * 64, 2 + (wordIndex + 1) * 64);
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createError('INVALID_INPUT', 'Input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw createError('INVALID_INPUT', 'input.events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object' || Array.isArray(input.prices)) {
    throw createError('INVALID_INPUT', 'input.prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object' || Array.isArray(input.tokens)) {
    throw createError('INVALID_INPUT', 'input.tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object' || Array.isArray(input.registry)) {
    throw createError('INVALID_INPUT', 'input.registry must be an object');
  }

  const pricesLower = new Map<string, bigint>();
  for (const [key, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw createError('INVALID_INPUT', `Invalid price for ${key}`);
    }
    pricesLower.set(key.toLowerCase(), price);
  }

  const tokensLower = new Map<string, { decimals: bigint; rebasing?: boolean }>();
  for (const [key, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw createError('INVALID_INPUT', `Invalid token metadata for ${key}`);
    }
    const dec = (meta as any).decimals;
    const isNumInt = typeof dec === 'number' && Number.isInteger(dec) && dec >= 0 && dec <= 77;
    const isBigInt = typeof dec === 'bigint' && dec >= 0n && dec <= 77n;
    if (!isNumInt && !isBigInt) {
      throw createError('INVALID_INPUT', `Invalid decimals for ${key}`);
    }
    tokensLower.set(key.toLowerCase(), {
      decimals: BigInt(dec),
      rebasing: (meta as any).rebasing === true,
    });
  }

  const registryLower = new Map<string, { protocol: string; kind: string }>();
  for (const [key, reg] of Object.entries(input.registry)) {
    if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
      throw createError('INVALID_INPUT', `Invalid registry entry for ${key}`);
    }
    if (typeof (reg as any).protocol !== 'string' || typeof (reg as any).kind !== 'string') {
      throw createError('INVALID_INPUT', `Registry entry missing protocol or kind for ${key}`);
    }
    registryLower.set(key.toLowerCase(), {
      protocol: (reg as any).protocol.toLowerCase(),
      kind: (reg as any).kind,
    });
  }

  // Step 2: Drop removed events
  const nonRemovedEvents: any[] = [];
  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object') continue;
    if ((ev as any).removed === true) continue;
    nonRemovedEvents.push(ev);
  }

  // Step 3: Deduplicate
  const deduplicatedEvents: any[] = [];
  const eventSeenByKey = new Map<string, { original: any; normalizedStr: string }>();

  for (const ev of nonRemovedEvents) {
    if (typeof ev.txHash !== 'string' || ev.logIndex === undefined || ev.logIndex === null) {
      throw createError('INVALID_INPUT', 'Event missing valid txHash or logIndex');
    }

    let logIndexBigInt: bigint;
    try {
      logIndexBigInt = BigInt(ev.logIndex);
    } catch {
      throw createError('INVALID_INPUT', 'Event logIndex is not a valid integer');
    }

    const key = `${ev.txHash.toLowerCase()}:${logIndexBigInt.toString()}`;
    const normalizedStr = JSON.stringify(normalizeValueForComparison(ev));
    const existing = eventSeenByKey.get(key);

    if (existing) {
      if (existing.normalizedStr !== normalizedStr) {
        throw createError('DUPLICATE_EVENT_CONFLICT', 'Duplicate event conflict', {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
      // Identical duplicate collapses to one copy
      continue;
    }

    eventSeenByKey.set(key, { original: ev, normalizedStr });
    deduplicatedEvents.push(ev);
  }

  // Step 4: Filter by registry and topic0
  const step4Events: any[] = [];
  for (const ev of deduplicatedEvents) {
    if (typeof ev.address !== 'string') continue;
    const emitter = ev.address.toLowerCase();
    const regEntry = registryLower.get(emitter);
    if (!regEntry) continue;

    if (!Array.isArray(ev.topics) || ev.topics.length === 0 || typeof ev.topics[0] !== 'string') {
      continue;
    }
    const topic0 = ev.topics[0].toLowerCase();

    if (topic0 === SWAP_SELECTOR) {
      if (regEntry.kind !== 'dex-pool') continue;
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (regEntry.kind !== 'lending-pool') continue;
    } else if (topic0 === REBASE_INDEX_SELECTOR || topic0 === FRAME_RESULT_SELECTOR) {
      // Any registered kind is valid
    } else {
      continue;
    }

    step4Events.push(ev);
  }

  // Step 5: Validate layout for remaining events
  const parsedEvents: ParsedEvent[] = [];
  for (const ev of step4Events) {
    const txHash: string = ev.txHash;
    const logIndex: bigint = BigInt(ev.logIndex);
    const emitter = ev.address.toLowerCase();
    const topic0 = ev.topics[0].toLowerCase();

    const malformed = () =>
      createError('MALFORMED_EVENT', `Malformed event at tx ${txHash} logIndex ${ev.logIndex}`, {
        txHash,
        logIndex: ev.logIndex,
      });

    if (typeof ev.data !== 'string' || !ev.data.startsWith('0x')) {
      throw malformed();
    }
    if (!/^0x[0-9a-fA-F]*$/.test(ev.data)) {
      throw malformed();
    }

    const topics: string[] = ev.topics;
    for (const t of topics) {
      if (typeof t !== 'string' || !HEX_32_REGEX.test(t)) {
        throw malformed();
      }
    }

    const validateAddressTopic = (t: string) => {
      if (t.slice(2, 26) !== '000000000000000000000000') {
        throw malformed();
      }
    };

    if (topic0 === SWAP_SELECTOR) {
      if (topics.length !== 4) throw malformed();
      if (ev.data.length !== 2 + 64 * 4) throw malformed();
      validateAddressTopic(topics[1]);
      validateAddressTopic(topics[2]);
      validateAddressTopic(topics[3]);

      parsedEvents.push({
        kind: 'Swap',
        emitter,
        txHash,
        logIndex,
        tokenIn: extractAddress(topics[1]),
        tokenOut: extractAddress(topics[2]),
        recipient: extractAddress(topics[3]),
        amountIn: BigInt('0x' + getDataWord(ev.data, 0)),
        amountOut: BigInt('0x' + getDataWord(ev.data, 1)),
        feeAmount: BigInt('0x' + getDataWord(ev.data, 2)),
        frameId: '0x' + getDataWord(ev.data, 3).toLowerCase(),
      });
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (topics.length !== 3) throw malformed();
      if (ev.data.length !== 2 + 64 * 3) throw malformed();
      validateAddressTopic(topics[1]);
      validateAddressTopic(topics[2]);

      parsedEvents.push({
        kind: 'FlashLoan',
        emitter,
        txHash,
        logIndex,
        receiver: extractAddress(topics[1]),
        asset: extractAddress(topics[2]),
        amount: BigInt('0x' + getDataWord(ev.data, 0)),
        premium: BigInt('0x' + getDataWord(ev.data, 1)),
        frameId: '0x' + getDataWord(ev.data, 2).toLowerCase(),
      });
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      if (topics.length !== 2) throw malformed();
      if (ev.data.length !== 2 + 64 * 2) throw malformed();
      validateAddressTopic(topics[1]);

      parsedEvents.push({
        kind: 'RebaseIndex',
        emitter,
        txHash,
        logIndex,
        token: extractAddress(topics[1]),
        index: BigInt('0x' + getDataWord(ev.data, 0)),
        frameId: '0x' + getDataWord(ev.data, 1).toLowerCase(),
      });
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      if (topics.length !== 3) throw malformed();
      if (ev.data.length !== 2 + 64 * 1) throw malformed();

      const boolWord = getDataWord(ev.data, 0).toLowerCase();
      const isFalse = boolWord === '0'.repeat(64);
      const isTrue = boolWord === '0'.repeat(63) + '1';
      if (!isFalse && !isTrue) throw malformed();

      parsedEvents.push({
        kind: 'FrameResult',
        emitter,
        txHash,
        logIndex,
        frameId: topics[1].toLowerCase(),
        parentFrameId: topics[2].toLowerCase(),
        success: isTrue,
      });
    }
  }

  // Step 6: Group and order by tx
  const txGroups = new Map<string, ParsedEvent[]>();
  for (const pev of parsedEvents) {
    const key = pev.txHash.toLowerCase();
    let group = txGroups.get(key);
    if (!group) {
      group = [];
      txGroups.set(key, group);
    }
    group.push(pev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Process transaction by transaction
  for (const [txHashLower, eventsInTx] of txGroups.entries()) {
    // Step 7: Resolve frames
    const frameResults = new Map<string, { parentFrameId: string; success: boolean }>();
    for (const ev of eventsInTx) {
      if (ev.kind === 'FrameResult') {
        if (frameResults.has(ev.frameId)) {
          throw createError('INVALID_FRAME_GRAPH', 'Duplicate FrameResult for frameId', {
            txHash: ev.txHash,
            frameId: ev.frameId,
          });
        }
        if (ev.frameId === ev.parentFrameId) {
          throw createError('INVALID_FRAME_GRAPH', 'Self-referencing frameId', {
            txHash: ev.txHash,
            frameId: ev.frameId,
          });
        }
        frameResults.set(ev.frameId, {
          parentFrameId: ev.parentFrameId,
          success: ev.success,
        });
      }
    }

    // Detect cycles in frame graph
    const visited = new Set<string>();
    const visiting = new Set<string>();

    const checkCycle = (fId: string) => {
      if (fId === ROOT_FRAME) return;
      if (!frameResults.has(fId)) return;
      if (visiting.has(fId)) {
        throw createError('INVALID_FRAME_GRAPH', 'Cycle detected in frame graph', { txHash: txHashLower });
      }
      if (visited.has(fId)) return;

      visiting.add(fId);
      const parent = frameResults.get(fId)!.parentFrameId;
      checkCycle(parent);
      visiting.delete(fId);
      visited.add(fId);
    };

    for (const fId of frameResults.keys()) {
      if (!visited.has(fId)) {
        checkCycle(fId);
      }
    }

    // Effective success lookup
    const effectiveSuccessMemo = new Map<string, boolean>();
    effectiveSuccessMemo.set(ROOT_FRAME, true);

    const isFrameSuccessful = (fId: string): boolean => {
      if (fId === ROOT_FRAME) return true;
      if (effectiveSuccessMemo.has(fId)) return effectiveSuccessMemo.get(fId)!;

      const fr = frameResults.get(fId);
      if (!fr) {
        effectiveSuccessMemo.set(fId, true);
        return true;
      }

      const parentSuccess = isFrameSuccessful(fr.parentFrameId);
      const res = fr.success && parentSuccess;
      effectiveSuccessMemo.set(fId, res);
      return res;
    };

    // Filter out events in effectively failed frames
    const survivingEvents: (ParsedSwap | ParsedFlashLoan | ParsedRebaseIndex)[] = [];
    for (const ev of eventsInTx) {
      if (ev.kind === 'FrameResult') continue;
      if (isFrameSuccessful(ev.frameId)) {
        survivingEvents.push(ev);
      }
    }

    // Step 8: Convert rebasing amounts
    const latestRebaseIndex = new Map<string, bigint>();

    for (const ev of survivingEvents) {
      if (ev.kind === 'RebaseIndex') {
        latestRebaseIndex.set(ev.token, ev.index);
      } else if (ev.kind === 'Swap') {
        const metaIn = tokensLower.get(ev.tokenIn);
        if (!metaIn) {
          throw createError('MISSING_TOKEN_META', `Missing token meta for ${ev.tokenIn}`, {
            txHash: ev.txHash,
            logIndex: ev.logIndex,
            token: ev.tokenIn,
          });
        }
        const metaOut = tokensLower.get(ev.tokenOut);
        if (!metaOut) {
          throw createError('MISSING_TOKEN_META', `Missing token meta for ${ev.tokenOut}`, {
            txHash: ev.txHash,
            logIndex: ev.logIndex,
            token: ev.tokenOut,
          });
        }

        if (metaIn.rebasing) {
          const idx = latestRebaseIndex.get(ev.tokenIn);
          if (idx === undefined) {
            throw createError('MISSING_REBASE_INDEX', `Missing rebase index for ${ev.tokenIn}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: ev.tokenIn,
            });
          }
          ev.amountIn = (ev.amountIn * idx) / 10n ** 27n;
          ev.feeAmount = (ev.feeAmount * idx) / 10n ** 27n;
        }

        if (metaOut.rebasing) {
          const idx = latestRebaseIndex.get(ev.tokenOut);
          if (idx === undefined) {
            throw createError('MISSING_REBASE_INDEX', `Missing rebase index for ${ev.tokenOut}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: ev.tokenOut,
            });
          }
          ev.amountOut = (ev.amountOut * idx) / 10n ** 27n;
        }
      } else if (ev.kind === 'FlashLoan') {
        const metaAsset = tokensLower.get(ev.asset);
        if (!metaAsset) {
          throw createError('MISSING_TOKEN_META', `Missing token meta for ${ev.asset}`, {
            txHash: ev.txHash,
            logIndex: ev.logIndex,
            token: ev.asset,
          });
        }

        if (metaAsset.rebasing) {
          const idx = latestRebaseIndex.get(ev.asset);
          if (idx === undefined) {
            throw createError('MISSING_REBASE_INDEX', `Missing rebase index for ${ev.asset}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: ev.asset,
            });
          }
          ev.amount = (ev.amount * idx) / 10n ** 27n;
          ev.premium = (ev.premium * idx) / 10n ** 27n;
        }
      }
    }

    // Step 9: Multi-hop route detection
    interface InternalCountedSwap {
      poolAddress: string;
      tokenIn: string;
      tokenOut: string;
      recipient: string;
      amountIn: bigint;
      feeAmount: bigint;
      protocol: string;
      txHash: string;
      logIndex: bigint;
      isContinuation: boolean;
    }

    const countedSwapsInTx: InternalCountedSwap[] = [];
    const consumedSwaps = new Set<InternalCountedSwap>();

    for (const ev of survivingEvents) {
      if (ev.kind !== 'Swap') continue;

      const regEntry = registryLower.get(ev.emitter)!;
      const currentProtocol = regEntry.protocol;

      // Find earliest unconsumed predecessor in same tx
      let predecessor: InternalCountedSwap | undefined;
      for (const candidate of countedSwapsInTx) {
        if (consumedSwaps.has(candidate)) continue;
        if (
          candidate.recipient === ev.emitter &&
          candidate.protocol === currentProtocol &&
          candidate.tokenOut === ev.tokenIn
        ) {
          predecessor = candidate;
          break;
        }
      }

      const isContinuation = predecessor !== undefined;
      if (predecessor) {
        consumedSwaps.add(predecessor);
      }

      countedSwapsInTx.push({
        poolAddress: ev.emitter,
        tokenIn: ev.tokenIn,
        tokenOut: ev.tokenOut,
        recipient: ev.recipient,
        amountIn: ev.amountIn,
        feeAmount: ev.feeAmount,
        protocol: currentProtocol,
        txHash: ev.txHash,
        logIndex: ev.logIndex,
        isContinuation,
      });
    }

    // Step 10: Price and aggregate
    for (const swap of countedSwapsInTx) {
      const priceIn = pricesLower.get(swap.tokenIn);
      if (priceIn === undefined) {
        throw createError('MISSING_PRICE', `Missing price for ${swap.tokenIn}`, {
          txHash: swap.txHash,
          logIndex: swap.logIndex,
          token: swap.tokenIn,
        });
      }

      const metaIn = tokensLower.get(swap.tokenIn)!;
      const divisorIn = 10n ** metaIn.decimals;

      const legVolumeUSD = (swap.amountIn * priceIn) / divisorIn;
      const legFeeUSD = (swap.feeAmount * priceIn) / divisorIn;

      poolVolumes[swap.poolAddress] = (poolVolumes[swap.poolAddress] ?? 0n) + legVolumeUSD;

      if (!swap.isContinuation) {
        totalVolumeUSD += legVolumeUSD;
      }

      totalFeesUSD += legFeeUSD;
      protocolFees[swap.protocol] = (protocolFees[swap.protocol] ?? 0n) + legFeeUSD;
    }

    for (const ev of survivingEvents) {
      if (ev.kind !== 'FlashLoan') continue;

      const priceAsset = pricesLower.get(ev.asset);
      if (priceAsset === undefined) {
        throw createError('MISSING_PRICE', `Missing price for ${ev.asset}`, {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
          token: ev.asset,
        });
      }

      const metaAsset = tokensLower.get(ev.asset)!;
      const divisorAsset = 10n ** metaAsset.decimals;

      const premiumUSD = (ev.premium * priceAsset) / divisorAsset;
      const regEntry = registryLower.get(ev.emitter)!;

      totalFeesUSD += premiumUSD;
      protocolFees[regEntry.protocol] = (protocolFees[regEntry.protocol] ?? 0n) + premiumUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
