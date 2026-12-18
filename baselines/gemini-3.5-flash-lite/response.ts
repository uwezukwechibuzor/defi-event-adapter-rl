import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

const SELECTORS = {
  Swap: toEventSelector(
    'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
  ),
  FlashLoan: toEventSelector(
    'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
  ),
  RebaseIndex: toEventSelector(
    'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
  ),
  FrameResult: toEventSelector(
    'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
  ),
};

const ZERO_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

function lower(str: string): string {
  return str.toLowerCase();
}

function normalizeHex(hex: string): string {
  if (!hex.startsWith('0x')) return lower(hex);
  return '0x' + lower(hex.slice(2));
}

function parseHexToBigInt(hex: string): bigint {
  if (!hex.startsWith('0x')) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Hex string must start with 0x');
  }
  try {
    return BigInt(hex);
  } catch {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid hex string');
  }
}

function validateAddressTopic(topic: string): void {
  if (!topic || !topic.startsWith('0x') || topic.length !== 66) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid address topic length');
  }
  // Check high 12 bytes are zero: 0x + 24 hex chars (12 bytes)
  const high12Bytes = topic.slice(2, 26);
  if (high12Bytes !== '000000000000000000000000') {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Address topic high 12 bytes must be zero');
  }
}

function extractAddressFromTopic(topic: string): string {
  validateAddressTopic(topic);
  return '0x' + topic.slice(26);
}

function validateDataWord(word: string): void {
  if (!word || word.length !== 64) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid data word length');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(word)) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid hex in data word');
  }
}

function decodeDataWords(data: string, count: number): string[] {
  if (!data.startsWith('0x')) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Data must start with 0x');
  }
  const hex = data.slice(2);
  if (hex.length !== count * 64) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Data length does not match word count');
  }
  const words: string[] = [];
  for (let i = 0; i < count; i++) {
    const word = hex.slice(i * 64, (i + 1) * 64);
    validateDataWord(word);
    words.push('0x' + word);
  }
  return words;
}

interface ParsedSwap {
  type: 'Swap';
  txHash: string;
  logIndex: number;
  emitter: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  protocol: string;
}

interface ParsedFlashLoan {
  type: 'FlashLoan';
  txHash: string;
  logIndex: number;
  emitter: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
  protocol: string;
}

interface ParsedRebaseIndex {
  type: 'RebaseIndex';
  txHash: string;
  logIndex: number;
  token: string;
  index: bigint;
  frameId: string;
}

interface ParsedFrameResult {
  type: 'FrameResult';
  txHash: string;
  logIndex: number;
  frameId: string;
  parentFrameId: string;
  success: boolean;
}

type ParsedEvent = ParsedSwap | ParsedFlashLoan | ParsedRebaseIndex | ParsedFrameResult;

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // 1. Validate input shape
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'input.events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'input.prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'input.tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'input.registry must be an object');
  }

  // Validate prices
  for (const [token, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', 'Price must be a bigint >= 0n');
    }
  }

  // Validate tokens
  for (const [token, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta.decimals !== 'number' || !Number.isInteger(meta.decimals) || meta.decimals < 0 || meta.decimals > 77) {
      throw new AdapterValidationError('INVALID_INPUT', 'Token decimals must be an integer between 0 and 77');
    }
  }

  // Build normalized registry and prices/tokens maps (lowercase keys)
  const registryMap = new Map<string, { protocol: string; kind: string }>();
  for (const [addr, info] of Object.entries(input.registry)) {
    if (!info || typeof info.protocol !== 'string' || typeof info.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', 'Invalid registry entry');
    }
    registryMap.set(lower(addr), { protocol: lower(info.protocol), kind: lower(info.kind) });
  }

  const pricesMap = new Map<string, bigint>();
  for (const [addr, price] of Object.entries(input.prices)) {
    pricesMap.set(lower(addr), price);
  }

  const tokensMap = new Map<string, { decimals: number; rebasing?: boolean }>();
  for (const [addr, meta] of Object.entries(input.tokens)) {
    tokensMap.set(lower(addr), meta);
  }

  // 2. Drop removed events & 3. Deduplicate
  const dedupMap = new Map<string, { raw: any; normalizedKey: string }>();

  for (const ev of input.events) {
    if (!ev || ev.removed === true) {
      continue;
    }
    if (typeof ev.txHash !== 'string' || typeof ev.logIndex !== 'number' || typeof ev.address !== 'string' || !Array.isArray(ev.topics)) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event missing required base fields');
    }

    const txHashNorm = lower(ev.txHash);
    const logIndex = ev.logIndex;
    const dedupKey = `${txHashNorm}-${logIndex}`;

    // Normalize all hex fields for conflict checking
    const normalizedEv = {
      txHash: txHashNorm,
      logIndex,
      address: lower(ev.address),
      topics: ev.topics.map((t: string) => normalizeHex(t)),
      data: normalizeHex(ev.data || '0x'),
    };

    const existing = dedupMap.get(dedupKey);
    if (existing) {
      // Check if identical after normalization
      const exNorm = existing.raw;
      const isIdentical =
        exNorm.address === normalizedEv.address &&
        exNorm.topics.length === normalizedEv.topics.length &&
        exNorm.topics.every((t: string, i: number) => t === normalizedEv.topics[i]) &&
        exNorm.data === normalizedEv.data;

      if (!isIdentical) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting events at same txHash and logIndex');
      }
    } else {
      dedupMap.set(dedupKey, { raw: normalizedEv, original: ev });
    }
  }

  const filteredEvents: ParsedEvent[] = [];

  // 4. Filter by registry and topic0, 5. Validate layout
  for (const { original: ev } of dedupMap.values()) {
    const emitter = lower(ev.address);
    const regInfo = registryMap.get(emitter);
    if (!regInfo) {
      continue; // Not in registry, ignore
    }

    const topics = ev.topics;
    if (topics.length === 0) continue;
    const topic0 = topics[0];

    const txHash = lower(ev.txHash);
    const logIndex = ev.logIndex;

    if (topic0 === SELECTORS.Swap) {
      if (regInfo.kind !== 'dex-pool') {
        continue; // Emitter kind mismatch
      }
      if (topics.length !== 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap must have 4 topics', { txHash, logIndex });
      }
      const tokenIn = extractAddressFromTopic(topics[1]);
      const tokenOut = extractAddressFromTopic(topics[2]);
      const recipient = extractAddressFromTopic(topics[3]);

      const dataWords = decodeDataWords(ev.data, 4);
      const amountIn = parseHexToBigInt(dataWords[0]);
      const amountOut = parseHexToBigInt(dataWords[1]);
      const feeAmount = parseHexToBigInt(dataWords[2]);
      const frameId = normalizeHex(dataWords[3]);

      filteredEvents.push({
        type: 'Swap',
        txHash,
        logIndex,
        emitter,
        tokenIn,
        tokenOut,
        recipient,
        amountIn,
        amountOut,
        feeAmount,
        frameId,
        protocol: regInfo.protocol,
      });
    } else if (topic0 === SELECTORS.FlashLoan) {
      if (regInfo.kind !== 'lending-pool') {
        continue; // Emitter kind mismatch
      }
      if (topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan must have 3 topics', { txHash, logIndex });
      }
      const receiver = extractAddressFromTopic(topics[1]);
      const asset = extractAddressFromTopic(topics[2]);

      const dataWords = decodeDataWords(ev.data, 3);
      const amount = parseHexToBigInt(dataWords[0]);
      const premium = parseHexToBigInt(dataWords[1]);
      const frameId = normalizeHex(dataWords[2]);

      filteredEvents.push({
        type: 'FlashLoan',
        txHash,
        logIndex,
        emitter,
        receiver,
        asset,
        amount,
        premium,
        frameId,
        protocol: regInfo.protocol,
      });
    } else if (topic0 === SELECTORS.RebaseIndex) {
      if (topics.length !== 2) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex must have 2 topics', { txHash, logIndex });
      }
      const token = extractAddressFromTopic(topics[1]);

      const dataWords = decodeDataWords(ev.data, 2);
      const index = parseHexToBigInt(dataWords[0]);
      const frameId = normalizeHex(dataWords[1]);

      filteredEvents.push({
        type: 'RebaseIndex',
        txHash,
        logIndex,
        token,
        index,
        frameId,
      });
    } else if (topic0 === SELECTORS.FrameResult) {
      if (topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult must have 3 topics', { txHash, logIndex });
      }
      const frameId = normalizeHex(topics[1]);
      const parentFrameId = normalizeHex(topics[2]);

      const dataWords = decodeDataWords(ev.data, 1);
      const successWord = parseHexToBigInt(dataWords[0]);
      if (successWord !== 0n && successWord !== 1n) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult success must be boolean 0 or 1', { txHash, logIndex });
      }
      const success = successWord === 1n;

      filteredEvents.push({
        type: 'FrameResult',
        txHash,
        logIndex,
        frameId,
        parentFrameId,
        success,
      });
    } else {
      // Unknown topic0, ignore
      continue;
    }
  }

  // 6. Group and order by tx
  const txMap = new Map<string, ParsedEvent[]>();
  for (const ev of filteredEvents) {
    let list = txMap.get(ev.txHash);
    if (!list) {
      list = [];
      txMap.set(ev.txHash, list);
    }
    list.push(ev);
  }

  const allProcessedEvents: ParsedEvent[] = [];

  for (const [txHash, eventsInTx] of txMap.entries()) {
    eventsInTx.sort((a, b) => a.logIndex - b.logIndex);

    // 7. Resolve frames per transaction
    // Build FrameResult map & parent graph for this tx
    const frameResults = new Map<string, { success: boolean; parentFrameId: string; logIndex: number }>();
    
    for (const ev of eventsInTx) {
      if (ev.type === 'FrameResult') {
        if (ev.frameId === ev.parentFrameId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Self-referencing frame parent', { txHash, logIndex: ev.logIndex });
        }
        if (frameResults.has(ev.frameId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Duplicate FrameResult for frameId', { txHash, logIndex: ev.logIndex });
        }
        frameResults.set(ev.frameId, {
          success: ev.success,
          parentFrameId: ev.parentFrameId,
          logIndex: ev.logIndex,
        });
      }
    }

    // Check cycles and compute effective success for all frames in this tx
    const effectiveSuccessCache = new Map<string, boolean>();

    const getFrameEffectiveSuccess = (frameId: string, visiting = new Set<string>(): Set<string>): boolean => {
      if (frameId === ZERO_FRAME) return true;
      if (effectiveSuccessCache.has(frameId)) return effectiveSuccessCache.get(frameId)!;

      if (visiting.has(frameId)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Cycle detected in frame graph', { txHash });
      }
      visiting.add(frameId);

      const res = frameResults.get(frameId);
      let success = true;
      let parent = ZERO_FRAME;

      if (res) {
        success = res.success;
        parent = res.parentFrameId;
      }

      const parentSuccess = getFrameEffectiveSuccess(parent, visiting);
      const effective = success && parentSuccess;

      visiting.delete(frameId);
      effectiveSuccessCache.set(frameId, effective);
      return effective;
    };

    // Evaluate effective success for all declared frames to check cycles proactively
    for (const frameId of frameResults.keys()) {
      getFrameEffectiveSuccess(frameId);
    }

    // Filter events by effective frame success
    const validInTx: ParsedEvent[] = [];
    for (const ev of eventsInTx) {
      if (ev.type === 'FrameResult') continue; // FrameResults are meta-events, don't output to trade pipeline
      const isEffectiveSuccess = getFrameEffectiveSuccess(ev.frameId);
      if (isEffectiveSuccess) {
        validInTx.push(ev);
      }
    }

    // 8. Convert rebasing tokens & 9. Detect route continuations & 10. Price and aggregate
    // Track latest rebase index per token in this tx
    const latestRebaseIndex = new Map<string, bigint>();

    for (const ev of validInTx) {
      if (ev.type === 'RebaseIndex') {
        latestRebaseIndex.set(ev.token, ev.index);
        continue;
      }

      // Helper to convert rebasing amount
      const convertRebasing = (token: string, amount: bigint, logIndex: number): bigint => {
        const meta = tokensMap.get(token);
        if (meta && meta.rebasing) {
          const index = latestRebaseIndex.get(token);
          if (index === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', 'Missing rebase index for rebasing token', { txHash, logIndex, token });
          }
          // underlying = shares * index / 10n**27n
          return (amount * index) / (10n ** 27n);
        }
        return amount;
      };

      if (ev.type === 'Swap') {
        const amountInUnderlying = convertRebasing(ev.tokenIn, ev.amountIn, ev.logIndex);
        const amountOutUnderlying = convertRebasing(ev.tokenOut, ev.amountOut, ev.logIndex);
        const feeAmountUnderlying = convertRebasing(ev.tokenIn, ev.feeAmount, ev.logIndex);

        // Store converted values back into the event for processing
        (ev as any)._amountInUnderlying = amountInUnderlying;
        (ev as any)._amountOutUnderlying = amountOutUnderlying;
        (ev as any)._feeAmountUnderlying = feeAmountUnderlying;
      } else if (ev.type === 'FlashLoan') {
        const amountUnderlying = convertRebasing(ev.asset, ev.amount, ev.logIndex);
        const premiumUnderlying = convertRebasing(ev.asset, ev.premium, ev.logIndex);

        (ev as any)._amountUnderlying = amountUnderlying;
        (ev as any)._premiumUnderlying = premiumUnderlying;
      }

      allProcessedEvents.push(ev);
    }
  }

  // Now sort all processed events globally by txHash, then logIndex (for route continuation matching)
  // Wait, route continuation is within the same transaction. Let's group by txHash again.
  const finalTxMap = new Map<string, ParsedEvent[]>();
  for (const ev of allProcessedEvents) {
    let list = finalTxMap.get(ev.txHash);
    if (!list) {
      list = [];
      finalTxMap.set(ev.txHash, list);
    }
    list.push(ev);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees = new Map<string, bigint>();
  const poolVolumes = new Map<string, bigint>();

  // Ensure protocols from registry that have counted events appear in protocolFees.
  // Actually Rule 8.2: "protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium. A protocol with zero total fees still appears with value 0n."
  // Let's collect all protocols that appear in registry or counted events.
  const activeProtocols = new Set<string>();
  for (const reg of registryMap.values()) {
    activeProtocols.add(reg.protocol);
  }

  const helperGetUsd = (amount: bigint, token: string, logIndex: number, txHash: string): bigint => {
    const price = pricesMap.get(token);
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', 'Missing price for token', { token, txHash, logIndex });
    }
    const meta = tokensMap.get(token);
    if (!meta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', 'Missing token meta for token', { token, txHash, logIndex });
    }
    // usd = amount * prices[token] / 10n ** BigInt(decimals)
    return (amount * price) / (10n ** BigInt(meta.decimals));
  };

  for (const [txHash, eventsInTx] of finalTxMap.entries()) {
    eventsInTx.sort((a, b) => a.logIndex - b.logIndex);

    // Track counted Swap legs in this tx for route continuation matching
    // Rule 6.1: A Swap leg L (emitted by pool p_L) is a continuation if:
    // 1. Earlier counted Swap leg P in same tx
    // 2. lower(P.recipient) == lower(p_L)
    // 3. protocol(P) == protocol(L)
    // 4. lower(P.tokenOut) == lower(L.tokenIn)
    // Rule 6.4: A continuation leg can be consumed as predecessor of at most one subsequent continuation per (recipient, tokenOut) pair.
    
    const countedSwaps: { swap: ParsedSwap; consumed: boolean }[] = [];

    for (const ev of eventsInTx) {
      if (ev.type === 'FlashLoan') {
        const premiumUSD = helperGetUsd((ev as any)._premiumUnderlying, ev.asset, ev.logIndex, txHash);
        totalFeesUSD += premiumUSD;

        const proto = ev.protocol;
        activeProtocols.add(proto);
        protocolFees.set(proto, (protocolFees.get(proto) || 0n) + premiumUSD);
      } else if (ev.type === 'Swap') {
        const amountInUSD = helperGetUsd((ev as any)._amountInUnderlying, ev.tokenIn, ev.logIndex, txHash);
        const feeUSD = helperGetUsd((ev as any)._feeAmountUnderlying, ev.tokenIn, ev.logIndex, txHash);

        // Check if continuation
        let isContinuation = false;
        for (const prev of countedSwaps) {
          if (prev.consumed) continue;
          if (
            prev.swap.protocol === ev.protocol &&
            lower(prev.swap.recipient) === lower(ev.emitter) &&
            lower(prev.swap.tokenOut) === lower(ev.tokenIn)
          ) {
            isContinuation = true;
            prev.consumed = true;
            break;
          }
        }

        // Pool volume tracks all real per-pool flow (every counted swap leg)
        const currentPoolVol = poolVolumes.get(ev.emitter) || 0n;
        poolVolumes.set(ev.emitter, currentPoolVol + amountInUSD);

        // Total volume counts only non-continuation (entry) legs
        if (!isContinuation) {
          totalVolumeUSD += amountInUSD;
        }

        // Fees count on every counted Swap leg
        totalFeesUSD += feeUSD;
        activeProtocols.add(ev.protocol);
        protocolFees.set(ev.protocol, (protocolFees.get(ev.protocol) || 0n) + feeUSD);

        countedSwaps.push({ swap: ev, consumed: false });
      }
    }
  }

  // Ensure all active protocols appear in protocolFees
  const protocolFeesObj: Record<string, bigint> = {};
  for (const proto of activeProtocols) {
    // Only include protocols that actually had at least one counted swap leg or flashloan premium,
    // OR rule 8.2: "protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium."
    const fee = protocolFees.get(proto);
    if (fee !== undefined) {
      protocolFeesObj[proto] = fee;
    }
  }

  const poolVolumesObj: Record<string, bigint> = {};
  for (const [pool, vol] of poolVolumes.entries()) {
    poolVolumesObj[pool] = vol;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees: protocolFeesObj,
    poolVolumes: poolVolumesObj,
  };
}
