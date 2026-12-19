import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

export { AdapterValidationError };
export type { AdapterInput, AdapterResult };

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

const ROOT_FRAME = '0x' + '0'.repeat(64);

enum EventType {
  Swap = 'Swap',
  FlashLoan = 'FlashLoan',
  RebaseIndex = 'RebaseIndex',
  FrameResult = 'FrameResult',
}

interface DecodedSwap {
  type: EventType.Swap;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  protocol: string;
  txHash: string;
  logIndex: bigint;
  isContinuation: boolean;
  consumed: boolean;
}

interface DecodedFlashLoan {
  type: EventType.FlashLoan;
  emitter: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
  protocol: string;
  txHash: string;
  logIndex: bigint;
}

interface DecodedRebaseIndex {
  type: EventType.RebaseIndex;
  token: string;
  index: bigint;
  frameId: string;
  txHash: string;
  logIndex: bigint;
}

interface DecodedFrameResult {
  type: EventType.FrameResult;
  frameId: string;
  parentFrameId: string;
  success: boolean;
  txHash: string;
  logIndex: bigint;
}

type DecodedEvent = DecodedSwap | DecodedFlashLoan | DecodedRebaseIndex | DecodedFrameResult;

function extractAddress(topic: string): string {
  return '0x' + topic.slice(26).toLowerCase();
}

function parseWordAsBigInt(data: string, wordIndex: number): bigint {
  const start = 2 + wordIndex * 64;
  const wordHex = data.slice(start, start + 64);
  return BigInt('0x' + wordHex);
}

function parseWordAsBytes32(data: string, wordIndex: number): string {
  const start = 2 + wordIndex * 64;
  return '0x' + data.slice(start, start + 64).toLowerCase();
}

function eventsEqualAfterNormalization(a: any, b: any): boolean {
  if (typeof a.address !== 'string' || typeof b.address !== 'string') return false;
  if (a.address.toLowerCase() !== b.address.toLowerCase()) return false;
  if (typeof a.data !== 'string' || typeof b.data !== 'string') return false;
  if (a.data.toLowerCase() !== b.data.toLowerCase()) return false;

  const topicsA = a.topics ?? [];
  const topicsB = b.topics ?? [];
  if (!Array.isArray(topicsA) || !Array.isArray(topicsB)) return false;
  if (topicsA.length !== topicsB.length) return false;

  for (let i = 0; i < topicsA.length; i++) {
    if (typeof topicsA[i] !== 'string' || typeof topicsB[i] !== 'string') return false;
    if (topicsA[i].toLowerCase() !== topicsB[i].toLowerCase()) return false;
  }

  return true;
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // -------------------------------------------------------------
  // Step 1: Validate input shape
  // -------------------------------------------------------------
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Input must be a non-null object');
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

  const prices = new Map<string, bigint>();
  for (const [key, value] of Object.entries(input.prices)) {
    if (typeof value !== 'bigint' || value < 0n) {
      throw new AdapterValidationError(
        'INVALID_INPUT',
        `Price for ${key} must be a non-negative bigint`
      );
    }
    prices.set(key.toLowerCase(), value);
  }

  const tokens = new Map<string, { decimals: number; rebasing?: boolean }>();
  for (const [key, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', `TokenMeta for ${key} must be an object`);
    }
    const { decimals } = meta;
    if (
      typeof decimals !== 'number' ||
      !Number.isInteger(decimals) ||
      decimals < 0 ||
      decimals > 77
    ) {
      throw new AdapterValidationError(
        'INVALID_INPUT',
        `Decimals for ${key} must be an integer in [0, 77]`
      );
    }
    tokens.set(key.toLowerCase(), meta);
  }

  const registry = new Map<string, { protocol: string; kind: string }>();
  for (const [key, reg] of Object.entries(input.registry)) {
    if (!reg || typeof reg !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', `Registry entry for ${key} must be an object`);
    }
    if (typeof reg.protocol !== 'string' || typeof reg.kind !== 'string') {
      throw new AdapterValidationError(
        'INVALID_INPUT',
        `Registry entry for ${key} must have string protocol and kind`
      );
    }
    registry.set(key.toLowerCase(), {
      protocol: reg.protocol.toLowerCase(),
      kind: reg.kind.toLowerCase(),
    });
  }

  // -------------------------------------------------------------
  // Step 2: Drop removed events
  // -------------------------------------------------------------
  const unremovedEvents: any[] = [];
  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event log must be an object');
    }
    if (ev.removed === true) {
      continue;
    }
    unremovedEvents.push(ev);
  }

  // -------------------------------------------------------------
  // Step 3: Deduplicate
  // -------------------------------------------------------------
  const dedupedByKey = new Map<string, any>();
  for (const ev of unremovedEvents) {
    if (typeof ev.txHash !== 'string' || ev.logIndex === undefined || ev.logIndex === null) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event must have txHash and logIndex');
    }
    let logIdxBig: bigint;
    try {
      logIdxBig = BigInt(ev.logIndex);
    } catch {
      throw new AdapterValidationError('INVALID_INPUT', 'Invalid logIndex in event');
    }

    const key = `${ev.txHash.toLowerCase()}:${logIdxBig.toString()}`;
    const existing = dedupedByKey.get(key);
    if (existing !== undefined) {
      if (!eventsEqualAfterNormalization(existing, ev)) {
        throw new AdapterValidationError(
          'DUPLICATE_EVENT_CONFLICT',
          `Duplicate event conflict at txHash ${ev.txHash}, logIndex ${ev.logIndex}`,
          { txHash: ev.txHash, logIndex: ev.logIndex }
        );
      }
    } else {
      dedupedByKey.set(key, ev);
    }
  }

  const dedupedEvents = Array.from(dedupedByKey.values());

  // -------------------------------------------------------------
  // Step 4 & 5: Filter by registry/topic0 and Validate layout
  // -------------------------------------------------------------
  const validEvents: DecodedEvent[] = [];

  for (const ev of dedupedEvents) {
    if (typeof ev.address !== 'string') continue;
    const emitterAddr = ev.address.toLowerCase();
    const regEntry = registry.get(emitterAddr);
    if (!regEntry) continue;

    if (!Array.isArray(ev.topics) || ev.topics.length === 0) continue;
    const topic0 = typeof ev.topics[0] === 'string' ? ev.topics[0].toLowerCase() : '';

    let matchedType: EventType | null = null;
    if (topic0 === SWAP_SELECTOR) {
      if (regEntry.kind === 'dex-pool') {
        matchedType = EventType.Swap;
      }
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (regEntry.kind === 'lending-pool') {
        matchedType = EventType.FlashLoan;
      }
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      matchedType = EventType.RebaseIndex;
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      matchedType = EventType.FrameResult;
    }

    if (!matchedType) continue;

    // Validate layout strictly
    const failLayout = (msg: string) => {
      throw new AdapterValidationError('MALFORMED_EVENT', msg, {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    };

    let expectedTopicCount = 0;
    let expectedWordCount = 0;
    let addressTopicIndices: number[] = [];

    switch (matchedType) {
      case EventType.Swap:
        expectedTopicCount = 4;
        expectedWordCount = 4;
        addressTopicIndices = [1, 2, 3];
        break;
      case EventType.FlashLoan:
        expectedTopicCount = 3;
        expectedWordCount = 3;
        addressTopicIndices = [1, 2];
        break;
      case EventType.RebaseIndex:
        expectedTopicCount = 2;
        expectedWordCount = 2;
        addressTopicIndices = [1];
        break;
      case EventType.FrameResult:
        expectedTopicCount = 3;
        expectedWordCount = 1;
        addressTopicIndices = [];
        break;
    }

    if (ev.topics.length !== expectedTopicCount) {
      failLayout(`Incorrect topic count for ${matchedType}: expected ${expectedTopicCount}, got ${ev.topics.length}`);
    }

    for (let i = 0; i < ev.topics.length; i++) {
      const top = ev.topics[i];
      if (typeof top !== 'string' || !/^0[xX][0-9a-fA-F]{64}$/.test(top)) {
        failLayout(`Malformed topic ${i}`);
      }
    }

    for (const idx of addressTopicIndices) {
      const top = ev.topics[idx];
      const highBytes = top.slice(2, 26);
      if (highBytes !== '000000000000000000000000') {
        failLayout(`Address topic ${idx} does not have zero-padded high 12 bytes`);
      }
    }

    if (typeof ev.data !== 'string') {
      failLayout('Missing or invalid data field');
    }
    if (!ev.data.startsWith('0x') && !ev.data.startsWith('0X')) {
      failLayout('Data does not start with 0x');
    }
    const dataHex = ev.data.slice(2);
    if (!/^[0-9a-fA-F]*$/.test(dataHex)) {
      failLayout('Data contains non-hex characters');
    }
    if (dataHex.length !== expectedWordCount * 64) {
      failLayout(`Data word count mismatch for ${matchedType}: expected ${expectedWordCount * 64} hex chars, got ${dataHex.length}`);
    }

    if (matchedType === EventType.FrameResult) {
      const boolWord = dataHex.slice(0, 64);
      const isZero = boolWord === '0'.repeat(64);
      const isOne = boolWord === '0'.repeat(63) + '1';
      if (!isZero && !isOne) {
        failLayout('Invalid bool value in FrameResult data');
      }
    }

    const logIndexBig = BigInt(ev.logIndex);

    switch (matchedType) {
      case EventType.Swap:
        validEvents.push({
          type: EventType.Swap,
          pool: emitterAddr,
          tokenIn: extractAddress(ev.topics[1]),
          tokenOut: extractAddress(ev.topics[2]),
          recipient: extractAddress(ev.topics[3]),
          amountIn: parseWordAsBigInt(ev.data, 0),
          amountOut: parseWordAsBigInt(ev.data, 1),
          feeAmount: parseWordAsBigInt(ev.data, 2),
          frameId: parseWordAsBytes32(ev.data, 3),
          protocol: regEntry.protocol,
          txHash: ev.txHash,
          logIndex: logIndexBig,
          isContinuation: false,
          consumed: false,
        });
        break;
      case EventType.FlashLoan:
        validEvents.push({
          type: EventType.FlashLoan,
          emitter: emitterAddr,
          receiver: extractAddress(ev.topics[1]),
          asset: extractAddress(ev.topics[2]),
          amount: parseWordAsBigInt(ev.data, 0),
          premium: parseWordAsBigInt(ev.data, 1),
          frameId: parseWordAsBytes32(ev.data, 2),
          protocol: regEntry.protocol,
          txHash: ev.txHash,
          logIndex: logIndexBig,
        });
        break;
      case EventType.RebaseIndex:
        validEvents.push({
          type: EventType.RebaseIndex,
          token: extractAddress(ev.topics[1]),
          index: parseWordAsBigInt(ev.data, 0),
          frameId: parseWordAsBytes32(ev.data, 1),
          txHash: ev.txHash,
          logIndex: logIndexBig,
        });
        break;
      case EventType.FrameResult:
        validEvents.push({
          type: EventType.FrameResult,
          frameId: ev.topics[1].toLowerCase(),
          parentFrameId: ev.topics[2].toLowerCase(),
          success: dataHex.slice(0, 64).endsWith('1'),
          txHash: ev.txHash,
          logIndex: logIndexBig,
        });
        break;
    }
  }

  // -------------------------------------------------------------
  // Step 6: Group and order by tx
  // -------------------------------------------------------------
  const eventsByTx = new Map<string, DecodedEvent[]>();
  for (const ev of validEvents) {
    const txKey = ev.txHash.toLowerCase();
    let group = eventsByTx.get(txKey);
    if (!group) {
      group = [];
      eventsByTx.set(txKey, group);
    }
    group.push(ev);
  }

  for (const group of eventsByTx.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  // -------------------------------------------------------------
  // Step 7: Resolve frames
  // -------------------------------------------------------------
  const eventsAfterFrames: DecodedEvent[] = [];

  for (const group of eventsByTx.values()) {
    const frameResults = new Map<string, { parentFrameId: string; success: boolean }>();

    for (const ev of group) {
      if (ev.type === EventType.FrameResult) {
        if (frameResults.has(ev.frameId)) {
          throw new AdapterValidationError(
            'INVALID_FRAME_GRAPH',
            `Duplicate FrameResult for frameId ${ev.frameId}`
          );
        }
        if (ev.frameId === ev.parentFrameId) {
          throw new AdapterValidationError(
            'INVALID_FRAME_GRAPH',
            `FrameResult has identical frameId and parentFrameId ${ev.frameId}`
          );
        }
        frameResults.set(ev.frameId, {
          parentFrameId: ev.parentFrameId,
          success: ev.success,
        });
      }
    }

    // Cycle detection in frame graph
    for (const [startId, node] of frameResults.entries()) {
      const visited = new Set<string>([startId]);
      let curr = node.parentFrameId;
      while (curr && curr !== ROOT_FRAME) {
        if (visited.has(curr)) {
          throw new AdapterValidationError(
            'INVALID_FRAME_GRAPH',
            `Cycle detected in frame graph involving frame ${curr}`
          );
        }
        visited.add(curr);
        const parentNode = frameResults.get(curr);
        if (!parentNode) {
          break;
        }
        curr = parentNode.parentFrameId;
      }
    }

    function isFrameSuccessful(frameId: string): boolean {
      if (frameId === ROOT_FRAME) return true;
      let curr: string | undefined = frameId;
      while (curr && curr !== ROOT_FRAME) {
        const node = frameResults.get(curr);
        if (!node) {
          return true;
        }
        if (!node.success) {
          return false;
        }
        curr = node.parentFrameId;
      }
      return true;
    }

    for (const ev of group) {
      if (ev.type === EventType.FrameResult) continue;

      if (!isFrameSuccessful(ev.frameId)) {
        continue;
      }
      eventsAfterFrames.push(ev);
    }
  }

  // Regroup filtered events by tx
  const filteredEventsByTx = new Map<string, DecodedEvent[]>();
  for (const ev of eventsAfterFrames) {
    const txKey = ev.txHash.toLowerCase();
    let group = filteredEventsByTx.get(txKey);
    if (!group) {
      group = [];
      filteredEventsByTx.set(txKey, group);
    }
    group.push(ev);
  }

  // -------------------------------------------------------------
  // Step 8: Convert rebasing amounts
  // -------------------------------------------------------------
  const countedSwaps: DecodedSwap[] = [];
  const countedFlashLoans: DecodedFlashLoan[] = [];

  for (const group of filteredEventsByTx.values()) {
    const latestRebaseIndex = new Map<string, bigint>();

    for (const ev of group) {
      if (ev.type === EventType.RebaseIndex) {
        latestRebaseIndex.set(ev.token, ev.index);
      } else if (ev.type === EventType.Swap) {
        const metaIn = tokens.get(ev.tokenIn);
        if (!metaIn) {
          throw new AdapterValidationError(
            'MISSING_TOKEN_META',
            `Missing TokenMeta for tokenIn ${ev.tokenIn}`
          );
        }
        const metaOut = tokens.get(ev.tokenOut);
        if (!metaOut) {
          throw new AdapterValidationError(
            'MISSING_TOKEN_META',
            `Missing TokenMeta for tokenOut ${ev.tokenOut}`
          );
        }

        if (metaIn.rebasing === true) {
          const idx = latestRebaseIndex.get(ev.tokenIn);
          if (idx === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for rebasing token ${ev.tokenIn}`,
              { txHash: ev.txHash, logIndex: ev.logIndex, token: ev.tokenIn }
            );
          }
          ev.amountIn = (ev.amountIn * idx) / 10n ** 27n;
          ev.feeAmount = (ev.feeAmount * idx) / 10n ** 27n;
        }

        if (metaOut.rebasing === true) {
          const idx = latestRebaseIndex.get(ev.tokenOut);
          if (idx === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for rebasing token ${ev.tokenOut}`,
              { txHash: ev.txHash, logIndex: ev.logIndex, token: ev.tokenOut }
            );
          }
          ev.amountOut = (ev.amountOut * idx) / 10n ** 27n;
        }

        countedSwaps.push(ev);
      } else if (ev.type === EventType.FlashLoan) {
        const metaAsset = tokens.get(ev.asset);
        if (!metaAsset) {
          throw new AdapterValidationError(
            'MISSING_TOKEN_META',
            `Missing TokenMeta for flash loan asset ${ev.asset}`
          );
        }

        if (metaAsset.rebasing === true) {
          const idx = latestRebaseIndex.get(ev.asset);
          if (idx === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for rebasing asset ${ev.asset}`,
              { txHash: ev.txHash, logIndex: ev.logIndex, token: ev.asset }
            );
          }
          ev.amount = (ev.amount * idx) / 10n ** 27n;
          ev.premium = (ev.premium * idx) / 10n ** 27n;
        }

        countedFlashLoans.push(ev);
      }
    }
  }

  // -------------------------------------------------------------
  // Step 9: Detect route continuations
  // -------------------------------------------------------------
  const swapsByTx = new Map<string, DecodedSwap[]>();
  for (const swap of countedSwaps) {
    const txKey = swap.txHash.toLowerCase();
    let list = swapsByTx.get(txKey);
    if (!list) {
      list = [];
      swapsByTx.set(txKey, list);
    }
    list.push(swap);
  }

  for (const txSwaps of swapsByTx.values()) {
    for (let i = 0; i < txSwaps.length; i++) {
      const current = txSwaps[i];
      for (let j = i - 1; j >= 0; j--) {
        const prev = txSwaps[j];
        if (
          !prev.consumed &&
          prev.recipient === current.pool &&
          prev.protocol === current.protocol &&
          prev.tokenOut === current.tokenIn
        ) {
          current.isContinuation = true;
          prev.consumed = true;
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------
  // Step 10: Price and aggregate
  // -------------------------------------------------------------
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFeesMap = new Map<string, bigint>();
  const poolVolumesMap = new Map<string, bigint>();

  function calculateLegUSD(amount: bigint, tokenAddress: string): bigint {
    const price = prices.get(tokenAddress);
    if (price === undefined) {
      throw new AdapterValidationError(
        'MISSING_PRICE',
        `Missing price for token ${tokenAddress}`
      );
    }
    const meta = tokens.get(tokenAddress);
    if (!meta) {
      throw new AdapterValidationError(
        'MISSING_TOKEN_META',
        `Missing TokenMeta for token ${tokenAddress}`
      );
    }
    return (amount * price) / 10n ** BigInt(meta.decimals);
  }

  for (const swap of countedSwaps) {
    const pool = swap.pool;
    const protocol = swap.protocol;

    if (!protocolFeesMap.has(protocol)) {
      protocolFeesMap.set(protocol, 0n);
    }
    if (!poolVolumesMap.has(pool)) {
      poolVolumesMap.set(pool, 0n);
    }

    const legVolumeUSD = calculateLegUSD(swap.amountIn, swap.tokenIn);
    const legFeeUSD = calculateLegUSD(swap.feeAmount, swap.tokenIn);

    poolVolumesMap.set(pool, poolVolumesMap.get(pool)! + legVolumeUSD);

    if (!swap.isContinuation) {
      totalVolumeUSD += legVolumeUSD;
    }

    totalFeesUSD += legFeeUSD;
    protocolFeesMap.set(protocol, protocolFeesMap.get(protocol)! + legFeeUSD);
  }

  for (const fl of countedFlashLoans) {
    const protocol = fl.protocol;

    if (!protocolFeesMap.has(protocol)) {
      protocolFeesMap.set(protocol, 0n);
    }

    const premiumFeeUSD = calculateLegUSD(fl.premium, fl.asset);
    totalFeesUSD += premiumFeeUSD;
    protocolFeesMap.set(protocol, protocolFeesMap.get(protocol)! + premiumFeeUSD);
  }

  const protocolFees: Record<string, bigint> = {};
  for (const k of Array.from(protocolFeesMap.keys()).sort()) {
    protocolFees[k] = protocolFeesMap.get(k)!;
  }

  const poolVolumes: Record<string, bigint> = {};
  for (const k of Array.from(poolVolumesMap.keys()).sort()) {
    poolVolumes[k] = poolVolumesMap.get(k)!;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
