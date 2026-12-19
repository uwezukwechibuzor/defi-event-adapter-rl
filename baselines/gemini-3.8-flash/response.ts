import { toEventSelector, keccak256, toBytes } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, ErrorCode } from './types.js';

function computeSelector(signatureWithIndexed: string, canonical: string): string {
  try {
    return toEventSelector(signatureWithIndexed as any).toLowerCase();
  } catch {}
  try {
    return toEventSelector(`event ${signatureWithIndexed}` as any).toLowerCase();
  } catch {}
  try {
    return toEventSelector(canonical as any).toLowerCase();
  } catch {}
  return keccak256(toBytes(canonical)).toLowerCase();
}

const SWAP_SELECTOR = computeSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)',
  'Swap(address,address,address,uint256,uint256,uint256,bytes32)',
);

const FLASH_LOAN_SELECTOR = computeSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)',
  'FlashLoan(address,address,uint256,uint256,bytes32)',
);

const REBASE_INDEX_SELECTOR = computeSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)',
  'RebaseIndex(address,uint256,bytes32)',
);

const FRAME_RESULT_SELECTOR = computeSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)',
  'FrameResult(bytes32,bytes32,bool)',
);

function makeError(code: ErrorCode, details?: unknown): AdapterValidationError {
  let err: any;
  try {
    err = new (AdapterValidationError as any)(code, details);
    if (err.details !== details && details !== undefined) {
      err = new (AdapterValidationError as any)(code, code, details);
    }
  } catch {
    err = new (AdapterValidationError as any)(code);
  }
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

const HEX_32_REGEX = /^0x[0-9a-fA-F]{64}$/;
const HEX_ALL_REGEX = /^0x[0-9a-fA-F]*$/;
const ZERO_PAD_24 = '000000000000000000000000';
const ROOT_FRAME = '0x' + '0'.repeat(64);

type CatalogEventKind = 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult';

interface NormalizedEvent {
  address: string;
  txHash: string;
  logIndex: bigint;
  topics: string[];
  data: string;
  originalTxHash: string;
  originalLogIndex: number | bigint;
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // §3 Step 1: Validate input shape
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw makeError('INVALID_INPUT');
  }
  if (!Array.isArray(input.events)) {
    throw makeError('INVALID_INPUT');
  }
  if (!input.prices || typeof input.prices !== 'object' || Array.isArray(input.prices)) {
    throw makeError('INVALID_INPUT');
  }
  if (!input.tokens || typeof input.tokens !== 'object' || Array.isArray(input.tokens)) {
    throw makeError('INVALID_INPUT');
  }
  if (!input.registry || typeof input.registry !== 'object' || Array.isArray(input.registry)) {
    throw makeError('INVALID_INPUT');
  }

  const lowerPrices: Record<string, bigint> = {};
  for (const [token, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw makeError('INVALID_INPUT');
    }
    lowerPrices[token.toLowerCase()] = price;
  }

  const lowerTokens: Record<string, { decimals: number; rebasing?: boolean }> = {};
  for (const [token, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw makeError('INVALID_INPUT');
    }
    const dec = meta.decimals;
    if (typeof dec !== 'number' || !Number.isInteger(dec) || dec < 0 || dec > 77) {
      throw makeError('INVALID_INPUT');
    }
    if (meta.rebasing !== undefined && typeof meta.rebasing !== 'boolean') {
      throw makeError('INVALID_INPUT');
    }
    lowerTokens[token.toLowerCase()] = {
      decimals: dec,
      rebasing: meta.rebasing,
    };
  }

  const lowerRegistry: Record<string, { protocol: string; kind: 'dex-pool' | 'lending-pool' }> = {};
  for (const [emitter, entry] of Object.entries(input.registry)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw makeError('INVALID_INPUT');
    }
    if (typeof entry.protocol !== 'string' || typeof entry.kind !== 'string') {
      throw makeError('INVALID_INPUT');
    }
    lowerRegistry[emitter.toLowerCase()] = {
      protocol: entry.protocol,
      kind: entry.kind as 'dex-pool' | 'lending-pool',
    };
  }

  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw makeError('INVALID_INPUT');
    }
  }

  // §3 Step 2: Drop removed events
  const nonRemoved = input.events.filter((ev) => ev.removed !== true);

  // §3 Step 3: Deduplicate
  const dedupMap = new Map<string, NormalizedEvent>();

  for (const ev of nonRemoved) {
    if (
      typeof ev.txHash !== 'string' ||
      (typeof ev.logIndex !== 'number' && typeof ev.logIndex !== 'bigint') ||
      typeof ev.address !== 'string' ||
      !Array.isArray(ev.topics) ||
      typeof ev.data !== 'string'
    ) {
      throw makeError('INVALID_INPUT');
    }

    const logIndexBig = BigInt(ev.logIndex);
    if (logIndexBig < 0n) {
      throw makeError('INVALID_INPUT');
    }

    const normTxHash = ev.txHash.toLowerCase();
    const key = `${normTxHash}:${logIndexBig.toString()}`;
    const normAddress = ev.address.toLowerCase();
    const normData = ev.data.toLowerCase();
    const normTopics = ev.topics.map((t) => (typeof t === 'string' ? t.toLowerCase() : ''));

    const normalized: NormalizedEvent = {
      address: normAddress,
      txHash: normTxHash,
      logIndex: logIndexBig,
      topics: normTopics,
      data: normData,
      originalTxHash: ev.txHash,
      originalLogIndex: ev.logIndex,
    };

    if (dedupMap.has(key)) {
      const existing = dedupMap.get(key)!;
      const match =
        existing.address === normAddress &&
        existing.data === normData &&
        existing.topics.length === normTopics.length &&
        existing.topics.every((t, i) => t === normTopics[i]);

      if (!match) {
        throw makeError('DUPLICATE_EVENT_CONFLICT', {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
    } else {
      dedupMap.set(key, normalized);
    }
  }

  // §3 Step 4: Filter by registry and topic0
  interface FilteredEvent {
    kind: CatalogEventKind;
    event: NormalizedEvent;
  }

  const filteredEvents: FilteredEvent[] = [];

  for (const ev of dedupMap.values()) {
    const reg = lowerRegistry[ev.address];
    if (!reg) continue;
    if (ev.topics.length === 0) continue;

    const topic0 = ev.topics[0];
    if (topic0 === SWAP_SELECTOR) {
      if (reg.kind !== 'dex-pool') continue;
      filteredEvents.push({ kind: 'Swap', event: ev });
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (reg.kind !== 'lending-pool') continue;
      filteredEvents.push({ kind: 'FlashLoan', event: ev });
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      filteredEvents.push({ kind: 'RebaseIndex', event: ev });
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      filteredEvents.push({ kind: 'FrameResult', event: ev });
    }
  }

  // §3 Step 5: Validate layout
  type DecodedEvent =
    | {
        type: 'Swap';
        tokenIn: string;
        tokenOut: string;
        recipient: string;
        amountIn: bigint;
        amountOut: bigint;
        feeAmount: bigint;
        frameId: string;
        pool: string;
        txHash: string;
        logIndex: bigint;
        originalTxHash: string;
        originalLogIndex: number | bigint;
      }
    | {
        type: 'FlashLoan';
        receiver: string;
        asset: string;
        amount: bigint;
        premium: bigint;
        frameId: string;
        emitter: string;
        txHash: string;
        logIndex: bigint;
        originalTxHash: string;
        originalLogIndex: number | bigint;
      }
    | {
        type: 'RebaseIndex';
        token: string;
        index: bigint;
        frameId: string;
        txHash: string;
        logIndex: bigint;
        originalTxHash: string;
        originalLogIndex: number | bigint;
      }
    | {
        type: 'FrameResult';
        frameId: string;
        parentFrameId: string;
        success: boolean;
        txHash: string;
        logIndex: bigint;
        originalTxHash: string;
        originalLogIndex: number | bigint;
      };

  const decodedEvents: DecodedEvent[] = [];

  for (const { kind, event: ev } of filteredEvents) {
    const throwMalformed = () => {
      throw makeError('MALFORMED_EVENT', {
        txHash: ev.originalTxHash,
        logIndex: ev.originalLogIndex,
      });
    };

    for (const topic of ev.topics) {
      if (!HEX_32_REGEX.test(topic)) {
        throwMalformed();
      }
    }

    if (!HEX_ALL_REGEX.test(ev.data)) {
      throwMalformed();
    }

    const checkZeroPadding = (topic: string) => {
      if (topic.slice(2, 26) !== ZERO_PAD_24) {
        throwMalformed();
      }
    };

    if (kind === 'Swap') {
      if (ev.topics.length !== 4) throwMalformed();
      if (ev.data.length !== 2 + 64 * 4) throwMalformed();
      checkZeroPadding(ev.topics[1]);
      checkZeroPadding(ev.topics[2]);
      checkZeroPadding(ev.topics[3]);

      decodedEvents.push({
        type: 'Swap',
        tokenIn: '0x' + ev.topics[1].slice(26),
        tokenOut: '0x' + ev.topics[2].slice(26),
        recipient: '0x' + ev.topics[3].slice(26),
        amountIn: BigInt('0x' + ev.data.slice(2, 66)),
        amountOut: BigInt('0x' + ev.data.slice(66, 130)),
        feeAmount: BigInt('0x' + ev.data.slice(130, 194)),
        frameId: '0x' + ev.data.slice(194, 258),
        pool: ev.address,
        txHash: ev.txHash,
        logIndex: ev.logIndex,
        originalTxHash: ev.originalTxHash,
        originalLogIndex: ev.originalLogIndex,
      });
    } else if (kind === 'FlashLoan') {
      if (ev.topics.length !== 3) throwMalformed();
      if (ev.data.length !== 2 + 64 * 3) throwMalformed();
      checkZeroPadding(ev.topics[1]);
      checkZeroPadding(ev.topics[2]);

      decodedEvents.push({
        type: 'FlashLoan',
        receiver: '0x' + ev.topics[1].slice(26),
        asset: '0x' + ev.topics[2].slice(26),
        amount: BigInt('0x' + ev.data.slice(2, 66)),
        premium: BigInt('0x' + ev.data.slice(66, 130)),
        frameId: '0x' + ev.data.slice(130, 194),
        emitter: ev.address,
        txHash: ev.txHash,
        logIndex: ev.logIndex,
        originalTxHash: ev.originalTxHash,
        originalLogIndex: ev.originalLogIndex,
      });
    } else if (kind === 'RebaseIndex') {
      if (ev.topics.length !== 2) throwMalformed();
      if (ev.data.length !== 2 + 64 * 2) throwMalformed();
      checkZeroPadding(ev.topics[1]);

      decodedEvents.push({
        type: 'RebaseIndex',
        token: '0x' + ev.topics[1].slice(26),
        index: BigInt('0x' + ev.data.slice(2, 66)),
        frameId: '0x' + ev.data.slice(66, 130),
        txHash: ev.txHash,
        logIndex: ev.logIndex,
        originalTxHash: ev.originalTxHash,
        originalLogIndex: ev.originalLogIndex,
      });
    } else if (kind === 'FrameResult') {
      if (ev.topics.length !== 3) throwMalformed();
      if (ev.data.length !== 2 + 64 * 1) throwMalformed();

      const word = ev.data.slice(2, 66);
      let success: boolean;
      if (word === '0'.repeat(64)) {
        success = false;
      } else if (word === '0'.repeat(63) + '1') {
        success = true;
      } else {
        throwMalformed();
        return;
      }

      decodedEvents.push({
        type: 'FrameResult',
        frameId: ev.topics[1],
        parentFrameId: ev.topics[2],
        success,
        txHash: ev.txHash,
        logIndex: ev.logIndex,
        originalTxHash: ev.originalTxHash,
        originalLogIndex: ev.originalLogIndex,
      });
    }
  }

  // §3 Step 6: Group and order by tx
  const txGroups = new Map<string, DecodedEvent[]>();
  for (const ev of decodedEvents) {
    if (!txGroups.has(ev.txHash)) {
      txGroups.set(ev.txHash, []);
    }
    txGroups.get(ev.txHash)!.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  // Outputs
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Process per transaction
  for (const [txHash, eventsInTx] of txGroups.entries()) {
    // §4 Resolve frames
    const frames = new Map<string, { parent: string; success: boolean }>();

    for (const ev of eventsInTx) {
      if (ev.type === 'FrameResult') {
        if (frames.has(ev.frameId)) {
          throw makeError('INVALID_FRAME_GRAPH', {
            txHash: ev.originalTxHash,
            frameId: ev.frameId,
          });
        }
        if (ev.frameId === ev.parentFrameId) {
          throw makeError('INVALID_FRAME_GRAPH', {
            txHash: ev.originalTxHash,
            frameId: ev.frameId,
          });
        }
        frames.set(ev.frameId, {
          parent: ev.parentFrameId,
          success: ev.success,
        });
      }
    }

    // Cycle detection
    for (const startFrame of frames.keys()) {
      const visited = new Set<string>();
      let curr = startFrame;
      while (frames.has(curr)) {
        if (visited.has(curr)) {
          throw makeError('INVALID_FRAME_GRAPH', {
            txHash,
            frameId: curr,
          });
        }
        visited.add(curr);
        curr = frames.get(curr)!.parent;
      }
    }

    // Effective success check
    const successCache = new Map<string, boolean>();
    successCache.set(ROOT_FRAME, true);

    const isFrameSuccessful = (fId: string): boolean => {
      if (fId === ROOT_FRAME) return true;
      if (!frames.has(fId)) return true;
      if (successCache.has(fId)) return successCache.get(fId)!;

      const node = frames.get(fId)!;
      if (!node.success) {
        successCache.set(fId, false);
        return false;
      }
      const parentOk = isFrameSuccessful(node.parent);
      successCache.set(fId, parentOk);
      return parentOk;
    };

    // Filter out failed-frame events
    const activeEvents = eventsInTx.filter((ev) => {
      if (ev.type === 'FrameResult') return false;
      return isFrameSuccessful(ev.frameId);
    });

    // §5 Rebasing, §6 Multi-hop, §7 & §8 Pricing & Aggregation
    const latestRebaseIndex = new Map<string, bigint>();
    const previousSwaps: Array<{
      pool: string;
      recipient: string;
      tokenOut: string;
      consumed: boolean;
    }> = [];

    for (const ev of activeEvents) {
      if (ev.type === 'RebaseIndex') {
        latestRebaseIndex.set(ev.token, ev.index);
      } else if (ev.type === 'Swap') {
        const metaIn = lowerTokens[ev.tokenIn];
        if (!metaIn) {
          throw makeError('MISSING_TOKEN_META', {
            txHash: ev.originalTxHash,
            logIndex: ev.originalLogIndex,
            token: ev.tokenIn,
          });
        }
        if (metaIn.rebasing === true) {
          if (!latestRebaseIndex.has(ev.tokenIn)) {
            throw makeError('MISSING_REBASE_INDEX', {
              txHash: ev.originalTxHash,
              logIndex: ev.originalLogIndex,
              token: ev.tokenIn,
            });
          }
          const indexIn = latestRebaseIndex.get(ev.tokenIn)!;
          ev.amountIn = (ev.amountIn * indexIn) / 10n ** 27n;
          ev.feeAmount = (ev.feeAmount * indexIn) / 10n ** 27n;
        }

        const metaOut = lowerTokens[ev.tokenOut];
        if (!metaOut) {
          throw makeError('MISSING_TOKEN_META', {
            txHash: ev.originalTxHash,
            logIndex: ev.originalLogIndex,
            token: ev.tokenOut,
          });
        }
        if (metaOut.rebasing === true) {
          if (!latestRebaseIndex.has(ev.tokenOut)) {
            throw makeError('MISSING_REBASE_INDEX', {
              txHash: ev.originalTxHash,
              logIndex: ev.originalLogIndex,
              token: ev.tokenOut,
            });
          }
          const indexOut = latestRebaseIndex.get(ev.tokenOut)!;
          ev.amountOut = (ev.amountOut * indexOut) / 10n ** 27n;
        }

        // Multi-hop continuation check
        let isContinuation = false;
        for (let i = previousSwaps.length - 1; i >= 0; i--) {
          const prev = previousSwaps[i];
          if (
            !prev.consumed &&
            prev.recipient === ev.pool &&
            lowerRegistry[prev.pool].protocol === lowerRegistry[ev.pool].protocol &&
            prev.tokenOut === ev.tokenIn
          ) {
            isContinuation = true;
            prev.consumed = true;
            break;
          }
        }
        previousSwaps.push({
          pool: ev.pool,
          recipient: ev.recipient,
          tokenOut: ev.tokenOut,
          consumed: false,
        });

        // Price tokenIn
        const priceIn = lowerPrices[ev.tokenIn];
        if (priceIn === undefined) {
          throw makeError('MISSING_PRICE', {
            txHash: ev.originalTxHash,
            logIndex: ev.originalLogIndex,
            token: ev.tokenIn,
          });
        }

        const swapVolumeUSD = (ev.amountIn * priceIn) / 10n ** BigInt(metaIn.decimals);
        const swapFeeUSD = (ev.feeAmount * priceIn) / 10n ** BigInt(metaIn.decimals);

        const poolAddr = ev.pool.toLowerCase();
        poolVolumes[poolAddr] = (poolVolumes[poolAddr] ?? 0n) + swapVolumeUSD;

        if (!isContinuation) {
          totalVolumeUSD += swapVolumeUSD;
        }

        const protocolName = lowerRegistry[poolAddr].protocol.toLowerCase();
        protocolFees[protocolName] = (protocolFees[protocolName] ?? 0n) + swapFeeUSD;
        totalFeesUSD += swapFeeUSD;
      } else if (ev.type === 'FlashLoan') {
        const meta = lowerTokens[ev.asset];
        if (!meta) {
          throw makeError('MISSING_TOKEN_META', {
            txHash: ev.originalTxHash,
            logIndex: ev.originalLogIndex,
            token: ev.asset,
          });
        }
        if (meta.rebasing === true) {
          if (!latestRebaseIndex.has(ev.asset)) {
            throw makeError('MISSING_REBASE_INDEX', {
              txHash: ev.originalTxHash,
              logIndex: ev.originalLogIndex,
              token: ev.asset,
            });
          }
          const indexAsset = latestRebaseIndex.get(ev.asset)!;
          ev.amount = (ev.amount * indexAsset) / 10n ** 27n;
          ev.premium = (ev.premium * indexAsset) / 10n ** 27n;
        }

        const priceAsset = lowerPrices[ev.asset];
        if (priceAsset === undefined) {
          throw makeError('MISSING_PRICE', {
            txHash: ev.originalTxHash,
            logIndex: ev.originalLogIndex,
            token: ev.asset,
          });
        }

        const loanFeeUSD = (ev.premium * priceAsset) / 10n ** BigInt(meta.decimals);

        const emitterAddr = ev.emitter.toLowerCase();
        const protocolName = lowerRegistry[emitterAddr].protocol.toLowerCase();
        protocolFees[protocolName] = (protocolFees[protocolName] ?? 0n) + loanFeeUSD;
        totalFeesUSD += loanFeeUSD;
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
