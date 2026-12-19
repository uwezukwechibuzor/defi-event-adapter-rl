import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

const SWAP_TOPIC0 = toEventSelector(
  'event Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
);
const FLASH_LOAN_TOPIC0 = toEventSelector(
  'event FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
);
const REBASE_INDEX_TOPIC0 = toEventSelector(
  'event RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
);
const FRAME_RESULT_TOPIC0 = toEventSelector(
  'event FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
);

const ROOT_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

type DecodedSwap = {
  kind: 'Swap';
  txHash: string;
  logIndex: bigint;
  rawLogIndex: unknown;
  poolAddress: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  isContinuation?: boolean;
  consumed?: boolean;
};

type DecodedFlashLoan = {
  kind: 'FlashLoan';
  txHash: string;
  logIndex: bigint;
  rawLogIndex: unknown;
  poolAddress: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
};

type DecodedRebaseIndex = {
  kind: 'RebaseIndex';
  txHash: string;
  logIndex: bigint;
  rawLogIndex: unknown;
  poolAddress: string;
  token: string;
  index: bigint;
  frameId: string;
};

type DecodedFrameResult = {
  kind: 'FrameResult';
  txHash: string;
  logIndex: bigint;
  rawLogIndex: unknown;
  poolAddress: string;
  frameId: string;
  parentFrameId: string;
  success: boolean;
};

type DecodedEvent = DecodedSwap | DecodedFlashLoan | DecodedRebaseIndex | DecodedFrameResult;

function isValidHex(str: unknown): str is string {
  return typeof str === 'string' && /^0x[0-9a-fA-F]*$/.test(str);
}

function isValidBytes32(str: unknown): str is string {
  return typeof str === 'string' && /^0x[0-9a-fA-F]{64}$/.test(str);
}

function isZeroPaddedAddressTopic(topic: string): boolean {
  return isValidBytes32(topic) && topic.slice(2, 26) === '000000000000000000000000';
}

function extractAddressFromTopic(topic: string): string {
  return ('0x' + topic.slice(26)).toLowerCase();
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Input must be an object');
  }

  if (!Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'input.events must be an array');
  }

  if (!input.prices || typeof input.prices !== 'object' || Array.isArray(input.prices)) {
    throw new AdapterValidationError('INVALID_INPUT', 'input.prices must be an object');
  }

  if (!input.tokens || typeof input.tokens !== 'object' || Array.isArray(input.tokens)) {
    throw new AdapterValidationError('INVALID_INPUT', 'input.tokens must be an object');
  }

  if (!input.registry || typeof input.registry !== 'object' || Array.isArray(input.registry)) {
    throw new AdapterValidationError('INVALID_INPUT', 'input.registry must be an object');
  }

  const normPrices: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(input.prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid price for token ${k}`);
    }
    normPrices[k.toLowerCase()] = v;
  }

  const normTokens: Record<string, { decimals: number; rebasing?: boolean }> = {};
  for (const [k, v] of Object.entries(input.tokens)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid token metadata for ${k}`);
    }
    if (typeof v.decimals !== 'number' || !Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > 77) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid decimals for token ${k}`);
    }
    normTokens[k.toLowerCase()] = {
      decimals: v.decimals,
      rebasing: Boolean(v.rebasing),
    };
  }

  const normRegistry: Record<string, { protocol: string; kind: string }> = {};
  for (const [k, v] of Object.entries(input.registry)) {
    if (v && typeof v === 'object' && typeof v.protocol === 'string' && typeof v.kind === 'string') {
      normRegistry[k.toLowerCase()] = {
        protocol: v.protocol.toLowerCase(),
        kind: v.kind,
      };
    }
  }

  // Step 2: Drop removed events
  const activeEvents = input.events.filter((e) => !e || (e as { removed?: boolean }).removed !== true);

  // Step 3: Deduplicate
  type RawEvent = (typeof activeEvents)[number];
  const deduplicatedEvents: RawEvent[] = [];
  const seenEventKeys = new Map<string, { address: string; topics: string[]; data: string }>();

  for (const e of activeEvents) {
    if (!e || typeof e !== 'object' || e.txHash === undefined || e.logIndex === undefined) {
      continue;
    }

    const txHashLower = String(e.txHash).toLowerCase();
    const logIdxBig = BigInt(e.logIndex as string | number | bigint);
    const dedupKey = `${txHashLower}:${logIdxBig.toString()}`;

    const normAddress = typeof e.address === 'string' ? e.address.toLowerCase() : '';
    const normTopics = Array.isArray(e.topics)
      ? e.topics.map((t) => (typeof t === 'string' ? t.toLowerCase() : ''))
      : [];
    const normData = typeof e.data === 'string' ? e.data.toLowerCase() : '';

    const existing = seenEventKeys.get(dedupKey);
    if (existing) {
      const match =
        existing.address === normAddress &&
        existing.data === normData &&
        existing.topics.length === normTopics.length &&
        existing.topics.every((t, i) => t === normTopics[i]);

      if (!match) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting duplicate event detected', {
          txHash: e.txHash,
          logIndex: e.logIndex,
        });
      }
      // Identical duplicate, collapse to first copy
      continue;
    }

    seenEventKeys.set(dedupKey, { address: normAddress, topics: normTopics, data: normData });
    deduplicatedEvents.push(e);
  }

  // Step 4 & Step 5: Filter by registry & topic0, validate layout, decode
  const decodedEvents: DecodedEvent[] = [];

  for (const e of deduplicatedEvents) {
    if (!e.address || typeof e.address !== 'string') continue;
    const emitter = e.address.toLowerCase();
    const regEntry = normRegistry[emitter];
    if (!regEntry) continue;

    if (!Array.isArray(e.topics) || e.topics.length === 0) continue;
    const t0 = typeof e.topics[0] === 'string' ? e.topics[0].toLowerCase() : '';

    let eventKind: 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult' | null = null;
    if (t0 === SWAP_TOPIC0) {
      if (regEntry.kind !== 'dex-pool') continue;
      eventKind = 'Swap';
    } else if (t0 === FLASH_LOAN_TOPIC0) {
      if (regEntry.kind !== 'lending-pool') continue;
      eventKind = 'FlashLoan';
    } else if (t0 === REBASE_INDEX_TOPIC0) {
      eventKind = 'RebaseIndex';
    } else if (t0 === FRAME_RESULT_TOPIC0) {
      eventKind = 'FrameResult';
    } else {
      continue;
    }

    // Step 5: Strict layout validation for matched events
    const txHashStr = String(e.txHash);
    const rawLogIdx = e.logIndex;
    const malformedError = () =>
      new AdapterValidationError('MALFORMED_EVENT', 'Event layout is invalid', {
        txHash: txHashStr,
        logIndex: rawLogIdx,
      });

    if (!isValidHex(e.data)) throw malformedError();
    for (const top of e.topics) {
      if (!isValidBytes32(top)) throw malformedError();
    }

    const dataHex = e.data.toLowerCase();

    if (eventKind === 'Swap') {
      if (e.topics.length !== 4) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[1])) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[2])) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[3])) throw malformedError();
      if (dataHex.length !== 258) throw malformedError();

      decodedEvents.push({
        kind: 'Swap',
        txHash: txHashStr.toLowerCase(),
        logIndex: BigInt(rawLogIdx as string | number | bigint),
        rawLogIndex: rawLogIdx,
        poolAddress: emitter,
        tokenIn: extractAddressFromTopic(e.topics[1]),
        tokenOut: extractAddressFromTopic(e.topics[2]),
        recipient: extractAddressFromTopic(e.topics[3]),
        amountIn: BigInt('0x' + dataHex.slice(2, 66)),
        amountOut: BigInt('0x' + dataHex.slice(66, 130)),
        feeAmount: BigInt('0x' + dataHex.slice(130, 194)),
        frameId: ('0x' + dataHex.slice(194, 258)).toLowerCase(),
      });
    } else if (eventKind === 'FlashLoan') {
      if (e.topics.length !== 3) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[1])) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[2])) throw malformedError();
      if (dataHex.length !== 194) throw malformedError();

      decodedEvents.push({
        kind: 'FlashLoan',
        txHash: txHashStr.toLowerCase(),
        logIndex: BigInt(rawLogIdx as string | number | bigint),
        rawLogIndex: rawLogIdx,
        poolAddress: emitter,
        receiver: extractAddressFromTopic(e.topics[1]),
        asset: extractAddressFromTopic(e.topics[2]),
        amount: BigInt('0x' + dataHex.slice(2, 66)),
        premium: BigInt('0x' + dataHex.slice(66, 130)),
        frameId: ('0x' + dataHex.slice(130, 194)).toLowerCase(),
      });
    } else if (eventKind === 'RebaseIndex') {
      if (e.topics.length !== 2) throw malformedError();
      if (!isZeroPaddedAddressTopic(e.topics[1])) throw malformedError();
      if (dataHex.length !== 130) throw malformedError();

      decodedEvents.push({
        kind: 'RebaseIndex',
        txHash: txHashStr.toLowerCase(),
        logIndex: BigInt(rawLogIdx as string | number | bigint),
        rawLogIndex: rawLogIdx,
        poolAddress: emitter,
        token: extractAddressFromTopic(e.topics[1]),
        index: BigInt('0x' + dataHex.slice(2, 66)),
        frameId: ('0x' + dataHex.slice(66, 130)).toLowerCase(),
      });
    } else if (eventKind === 'FrameResult') {
      if (e.topics.length !== 3) throw malformedError();
      if (dataHex.length !== 66) throw malformedError();

      const boolWord = dataHex.slice(2, 66);
      const isFalse = boolWord === '0'.repeat(64);
      const isTrue = boolWord === '0'.repeat(63) + '1';
      if (!isFalse && !isTrue) throw malformedError();

      decodedEvents.push({
        kind: 'FrameResult',
        txHash: txHashStr.toLowerCase(),
        logIndex: BigInt(rawLogIdx as string | number | bigint),
        rawLogIndex: rawLogIdx,
        poolAddress: emitter,
        frameId: e.topics[1].toLowerCase(),
        parentFrameId: e.topics[2].toLowerCase(),
        success: isTrue,
      });
    }
  }

  // Step 6: Group and order by transaction
  const txGroups = new Map<string, DecodedEvent[]>();
  for (const dev of decodedEvents) {
    let group = txGroups.get(dev.txHash);
    if (!group) {
      group = [];
      txGroups.set(dev.txHash, group);
    }
    group.push(dev);
  }

  const allCountedEvents: DecodedEvent[] = [];

  for (const [txHash, eventsInTx] of txGroups.entries()) {
    eventsInTx.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));

    // Step 7: Resolve frames
    const frameGraph = new Map<string, { parentFrameId: string; success: boolean }>();

    for (const dev of eventsInTx) {
      if (dev.kind === 'FrameResult') {
        const fId = dev.frameId;
        const pId = dev.parentFrameId;

        if (fId === pId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Self-referencing parent frameId');
        }
        if (frameGraph.has(fId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Duplicate FrameResult for frameId');
        }

        frameGraph.set(fId, { parentFrameId: pId, success: dev.success });
      }
    }

    // Cycle detection across all frames in tx
    for (const startFrameId of frameGraph.keys()) {
      let curr = startFrameId;
      const visited = new Set<string>([curr]);

      while (curr !== ROOT_FRAME) {
        const node = frameGraph.get(curr);
        if (!node) break;
        curr = node.parentFrameId;
        if (visited.has(curr)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Cycle detected in frame graph');
        }
        visited.add(curr);
      }
    }

    const isFrameSuccessful = (frameId: string): boolean => {
      let curr = frameId;
      while (curr !== ROOT_FRAME) {
        const node = frameGraph.get(curr);
        if (!node) {
          return true;
        }
        if (!node.success) {
          return false;
        }
        curr = node.parentFrameId;
      }
      return true;
    };

    // Filter out events in effectively failed frames
    const validTxEvents = eventsInTx.filter((dev) => isFrameSuccessful(dev.frameId));

    // Step 8: Convert rebasing amounts
    const validRebaseIndices: DecodedRebaseIndex[] = [];

    for (const dev of validTxEvents) {
      if (dev.kind === 'RebaseIndex') {
        validRebaseIndices.push(dev);
      } else if (dev.kind === 'Swap') {
        const metaIn = normTokens[dev.tokenIn];
        if (metaIn?.rebasing) {
          let latestRebase: DecodedRebaseIndex | null = null;
          for (const reb of validRebaseIndices) {
            if (reb.token === dev.tokenIn && reb.logIndex < dev.logIndex) {
              latestRebase = reb;
            }
          }
          if (!latestRebase) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', 'Missing rebase index for tokenIn', {
              txHash,
              logIndex: dev.rawLogIndex,
              token: dev.tokenIn,
            });
          }
          dev.amountIn = (dev.amountIn * latestRebase.index) / 10n ** 27n;
          dev.feeAmount = (dev.feeAmount * latestRebase.index) / 10n ** 27n;
        }

        const metaOut = normTokens[dev.tokenOut];
        if (metaOut?.rebasing) {
          let latestRebase: DecodedRebaseIndex | null = null;
          for (const reb of validRebaseIndices) {
            if (reb.token === dev.tokenOut && reb.logIndex < dev.logIndex) {
              latestRebase = reb;
            }
          }
          if (!latestRebase) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', 'Missing rebase index for tokenOut', {
              txHash,
              logIndex: dev.rawLogIndex,
              token: dev.tokenOut,
            });
          }
          dev.amountOut = (dev.amountOut * latestRebase.index) / 10n ** 27n;
        }
      } else if (dev.kind === 'FlashLoan') {
        const metaAsset = normTokens[dev.asset];
        if (metaAsset?.rebasing) {
          let latestRebase: DecodedRebaseIndex | null = null;
          for (const reb of validRebaseIndices) {
            if (reb.token === dev.asset && reb.logIndex < dev.logIndex) {
              latestRebase = reb;
            }
          }
          if (!latestRebase) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', 'Missing rebase index for asset', {
              txHash,
              logIndex: dev.rawLogIndex,
              token: dev.asset,
            });
          }
          dev.amount = (dev.amount * latestRebase.index) / 10n ** 27n;
          dev.premium = (dev.premium * latestRebase.index) / 10n ** 27n;
        }
      }
    }

    // Step 9: Detect route continuations
    const countedSwapsInTx: DecodedSwap[] = [];

    for (const dev of validTxEvents) {
      if (dev.kind === 'Swap') {
        let matchedPred: DecodedSwap | null = null;

        for (let i = countedSwapsInTx.length - 1; i >= 0; i--) {
          const pred = countedSwapsInTx[i];
          if (
            !pred.consumed &&
            pred.recipient === dev.poolAddress &&
            normRegistry[pred.poolAddress].protocol === normRegistry[dev.poolAddress].protocol &&
            pred.tokenOut === dev.tokenIn
          ) {
            matchedPred = pred;
            break;
          }
        }

        if (matchedPred) {
          dev.isContinuation = true;
          matchedPred.consumed = true;
        } else {
          dev.isContinuation = false;
        }

        countedSwapsInTx.push(dev);
        allCountedEvents.push(dev);
      } else if (dev.kind === 'FlashLoan') {
        allCountedEvents.push(dev);
      }
    }
  }

  // Step 10: Pricing and Aggregation
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const dev of allCountedEvents) {
    if (dev.kind === 'Swap') {
      const protocol = normRegistry[dev.poolAddress].protocol;
      if (protocolFees[protocol] === undefined) protocolFees[protocol] = 0n;
      if (poolVolumes[dev.poolAddress] === undefined) poolVolumes[dev.poolAddress] = 0n;

      const priceIn = normPrices[dev.tokenIn];
      if (priceIn === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${dev.tokenIn}`);
      }

      const metaIn = normTokens[dev.tokenIn];
      if (metaIn === undefined) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for token ${dev.tokenIn}`);
      }

      const legVolUSD = (dev.amountIn * priceIn) / 10n ** BigInt(metaIn.decimals);
      const legFeeUSD = (dev.feeAmount * priceIn) / 10n ** BigInt(metaIn.decimals);

      poolVolumes[dev.poolAddress] += legVolUSD;
      if (!dev.isContinuation) {
        totalVolumeUSD += legVolUSD;
      }

      protocolFees[protocol] += legFeeUSD;
      totalFeesUSD += legFeeUSD;
    } else if (dev.kind === 'FlashLoan') {
      const protocol = normRegistry[dev.poolAddress].protocol;
      if (protocolFees[protocol] === undefined) protocolFees[protocol] = 0n;

      const priceAsset = normPrices[dev.asset];
      if (priceAsset === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for asset ${dev.asset}`);
      }

      const metaAsset = normTokens[dev.asset];
      if (metaAsset === undefined) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for asset ${dev.asset}`);
      }

      const premiumUSD = (dev.premium * priceAsset) / 10n ** BigInt(metaAsset.decimals);

      protocolFees[protocol] += premiumUSD;
      totalFeesUSD += premiumUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
