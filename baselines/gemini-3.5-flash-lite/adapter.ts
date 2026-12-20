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
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid hex string: ${hex}`);
  }
}

function parseHexAddress(hex: string): string {
  if (!hex.startsWith('0x') || hex.length !== 66) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid 32-byte topic length: ${hex}`);
  }
  // Check high 12 bytes (first 24 hex chars after 0x) are zero
  const high12 = hex.slice(2, 26);
  if (!/^0+$/.test(high12)) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Address topic has non-zero high bytes: ${hex}`);
  }
  return '0x' + hex.slice(26);
}

function parseBool(hex: string): boolean {
  if (hex === '0x0000000000000000000000000000000000000000000000000000000000000000') return false;
  if (hex === '0x0000000000000000000000000000000000000000000000000000000000000001') return true;
  throw new AdapterValidationError('MALFORMED_EVENT', `Invalid boolean data word: ${hex}`);
}

function splitDataWords(data: string, expectedWords: number, txHash: string, logIndex: number): string[] {
  if (!data.startsWith('0x')) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Data must start with 0x', { txHash, logIndex });
  }
  const clean = data.slice(2);
  if (clean.length !== expectedWords * 64) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Expected ${expectedWords * 64} hex chars in data, got ${clean.length}`, { txHash, logIndex });
  }
  const words: string[] = [];
  for (let i = 0; i < expectedWords; i++) {
    words.push('0x' + clean.slice(i * 64, (i + 1) * 64));
  }
  return words;
}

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

  // Validate prices & tokens metadata upfront
  const normalizedPrices: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(input.prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Price for ${k} must be a bigint >= 0n`);
    }
    normalizedPrices[lower(k)] = v;
  }

  const normalizedTokens: Record<string, { decimals: number; rebasing?: boolean }> = {};
  for (const [k, v] of Object.entries(input.tokens)) {
    if (!v || typeof v.decimals !== 'number' || !Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > 77) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid decimals for token ${k}`);
    }
    normalizedTokens[lower(k)] = { decimals: v.decimals, rebasing: v.rebasing };
  }

  const normalizedRegistry: Record<string, { protocol: string; kind: string }> = {};
  for (const [k, v] of Object.entries(input.registry)) {
    if (!v || typeof v.protocol !== 'string' || typeof v.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid registry entry for ${k}`);
    }
    normalizedRegistry[lower(k)] = { protocol: lower(v.protocol), kind: lower(v.kind) };
  }

  // Helper for USD calculation
  function usd(amount: bigint, token: string): bigint {
    const tLower = lower(token);
    const price = normalizedPrices[tLower];
    const meta = normalizedTokens[tLower];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${token}`);
    }
    if (meta === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for token ${token}`);
    }
    return (amount * price) / (10n ** BigInt(meta.decimals));
  }

  // 2. Drop removed events
  const activeEvents = input.events.filter(e => !e.removed);

  // 3. Deduplicate
  const seenEvents = new Map<string, any>();
  for (const ev of activeEvents) {
    if (!ev || typeof ev.txHash !== 'string' || typeof ev.logIndex !== 'number') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event missing txHash or logIndex');
    }
    const key = `${lower(ev.txHash)}_${ev.logIndex}`;
    
    // Normalize event representation for exact identity check
    const normEv = {
      address: lower(ev.address || ''),
      topics: (ev.topics || []).map(normalizeHex),
      data: normalizeHex(ev.data || '0x'),
      logIndex: ev.logIndex,
      txHash: lower(ev.txHash),
    };

    if (seenEvents.has(key)) {
      const existing = seenEvents.get(key);
      if (
        existing.address !== normEv.address ||
        existing.data !== normEv.data ||
        existing.topics.length !== normEv.topics.length ||
        existing.topics.some((t: string, i: number) => t !== normEv.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Conflicting events at tx ${ev.txHash} logIndex ${ev.logIndex}`);
      }
    } else {
      seenEvents.set(key, normEv);
    }
  }

  // Process unique events
  const uniqueEvents = Array.from(seenEvents.values());

  // 4. Filter by registry and topic0, and 5. Validate layout
  const validParsedEvents: any[] = [];

  for (const ev of uniqueEvents) {
    const emitter = lower(ev.address);
    const reg = normalizedRegistry[emitter];
    if (!reg) continue;

    const topics = ev.topics;
    if (!topics || topics.length === 0) continue;
    const topic0 = topics[0];

    let eventType: 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult' | null = null;
    let expectedTopics = 0;
    let expectedWords = 0;
    let requiredKind = '';

    if (topic0 === SELECTORS.Swap) {
      eventType = 'Swap';
      expectedTopics = 4;
      expectedWords = 4;
      requiredKind = 'dex-pool';
    } else if (topic0 === SELECTORS.FlashLoan) {
      eventType = 'FlashLoan';
      expectedTopics = 3;
      expectedWords = 3;
      requiredKind = 'lending-pool';
    } else if (topic0 === SELECTORS.RebaseIndex) {
      eventType = 'RebaseIndex';
      expectedTopics = 2;
      expectedWords = 2;
      requiredKind = ''; // any registered
    } else if (topic0 === SELECTORS.FrameResult) {
      eventType = 'FrameResult';
      expectedTopics = 3;
      expectedWords = 1;
      requiredKind = ''; // any registered
    } else {
      continue;
    }

    if (requiredKind && reg.kind !== requiredKind) {
      continue; // Emitter kind mismatch
    }

    if (topics.length !== expectedTopics) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic count for ${eventType}`, { txHash: ev.txHash, logIndex: ev.logIndex });
    }

    // Validate layout / topics / data
    const dataWords = splitDataWords(ev.data, expectedWords, ev.txHash, ev.logIndex);

    let parsed: any = {
      txHash: ev.txHash,
      logIndex: ev.logIndex,
      emitter,
      protocol: reg.protocol,
      eventType,
    };

    if (eventType === 'Swap') {
      parsed.tokenIn = parseHexAddress(topics[1]);
      parsed.tokenOut = parseHexAddress(topics[2]);
      parsed.recipient = parseHexAddress(topics[3]);
      parsed.amountIn = parseHexToBigInt(dataWords[0]);
      parsed.amountOut = parseHexToBigInt(dataWords[1]);
      parsed.feeAmount = parseHexToBigInt(dataWords[2]);
      parsed.frameId = normalizeHex(dataWords[3]);
    } else if (eventType === 'FlashLoan') {
      parsed.receiver = parseHexAddress(topics[1]);
      parsed.asset = parseHexAddress(topics[2]);
      parsed.amount = parseHexToBigInt(dataWords[0]);
      parsed.premium = parseHexToBigInt(dataWords[1]);
      parsed.frameId = normalizeHex(dataWords[2]);
    } else if (eventType === 'RebaseIndex') {
      parsed.token = parseHexAddress(topics[1]);
      parsed.index = parseHexToBigInt(dataWords[0]);
      parsed.frameId = normalizeHex(dataWords[1]);
    } else if (eventType === 'FrameResult') {
      parsed.frameId = normalizeHex(topics[1]);
      parsed.parentFrameId = normalizeHex(topics[2]);
      parsed.success = parseBool(dataWords[0]);
    }

    validParsedEvents.push(parsed);
  }

  // 6. Group and order by tx
  const txMap = new Map<string, any[]>();
  for (const ev of validParsedEvents) {
    let list = txMap.get(ev.txHash);
    if (!list) {
      list = [];
      txMap.set(ev.txHash, list);
    }
    list.push(ev);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  function addProtocolFee(proto: string, amount: bigint) {
    protocolFees[proto] = (protocolFees[proto] || 0n) + amount;
  }

  function addPoolVolume(pool: string, amount: bigint) {
    poolVolumes[pool] = (poolVolumes[pool] || 0n) + amount;
  }

  // Process transaction by transaction
  for (const [txHash, events] of txMap.entries()) {
    events.sort((a, b) => a.logIndex - b.logIndex);

    // 7. Resolve frames per tx
    // Build frame tree / status
    const frameResults = new Map<string, { parentFrameId: string; success: boolean; logIndex: number }>();
    
    // First pass: collect FrameResults and validate uniqueness / self-reference
    for (const ev of events) {
      if (ev.eventType === 'FrameResult') {
        const fId = ev.frameId;
        const pId = ev.parentFrameId;
        if (fId === pId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Self-referencing frame ${fId}`, { txHash, logIndex: ev.logIndex });
        }
        if (frameResults.has(fId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for frame ${fId}`, { txHash, logIndex: ev.logIndex });
        }
        frameResults.set(fId, { parentFrameId: pId, success: ev.success, logIndex: ev.logIndex });
      }
    }

    // Check cycles and compute effective success
    const effectiveSuccessCache = new Map<string, boolean>();

    function getFrameSuccess(fId: string, visiting = new Set<string>(): Set<string>): boolean {
      if (fId === ZERO_FRAME) return true;
      if (effectiveSuccessCache.has(fId)) return effectiveSuccessCache.get(fId)!;

      if (visiting.has(fId)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Cycle detected in frame graph at ${fId}`, { txHash });
      }
      visiting.add(fId);

      const res = frameResults.get(fId);
      if (!res) {
        // No FrameResult = treated as successful and direct child of root
        visiting.delete(fId);
        effectiveSuccessCache.set(fId, true);
        return true;
      }

      const parentSuccess = getFrameSuccess(res.parentFrameId, visiting);
      const effective = res.success && parentSuccess;
      visiting.delete(fId);
      effectiveSuccessCache.set(fId, effective);
      return effective;
    }

    for (const fId of frameResults.keys()) {
      getFrameSuccess(fId);
    }

    // Filter out events in failed frames
    const txActiveEvents = events.filter(ev => {
      if (ev.eventType === 'FrameResult') return false; // FrameResults don't count as actionable trade events
      const fId = ev.frameId || ZERO_FRAME;
      return getFrameSuccess(fId);
    });

    // 8. Rebasing token index lookup helper within tx
    // RebaseIndex must have logIndex < event.logIndex and be in an effectively successful frame
    function getRebaseIndex(token: string, eventLogIndex: number): bigint | null {
      let latestIndex: bigint | null = null;
      let latestLogIndex = -1;

      for (const ev of events) {
        if (ev.eventType === 'RebaseIndex' && ev.logIndex < eventLogIndex && ev.token === token) {
          const fId = ev.frameId || ZERO_FRAME;
          if (getFrameSuccess(fId)) {
            if (ev.logIndex > latestLogIndex) {
              latestIndex = ev.index;
              latestLogIndex = ev.logIndex;
            }
          }
        }
      }
      return latestIndex;
    }

    function convertRebase(token: string, amount: bigint, logIndex: number): bigint {
      const meta = normalizedTokens[token];
      if (meta && meta.rebasing) {
        const idx = getRebaseIndex(token, logIndex);
        if (idx === null) {
          throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for token ${token}`, { txHash, logIndex, token });
        }
        return (amount * idx) / (10n ** 27n);
      }
      return amount;
    }

    // 6. Detect route continuations & 7. Flash loans & 8. Fees and volume
    const countedSwaps: any[] = [];

    for (const ev of txActiveEvents) {
      if (ev.eventType === 'FlashLoan') {
        const asset = ev.asset;
        const premiumShares = ev.premium;
        const premiumUnderlying = convertRebase(asset, premiumShares, ev.logIndex);
        const premiumUSD = usd(premiumUnderlying, asset);

        totalFeesUSD += premiumUSD;
        addProtocolFee(ev.protocol, premiumUSD);
        // Principal (amount) contributes nothing to volume or fees.
      } else if (ev.eventType === 'Swap') {
        const tokenIn = ev.tokenIn;
        const tokenOut = ev.tokenOut;
        const recipient = ev.recipient;
        const protocol = ev.protocol;
        const pool = ev.emitter;

        const amountInShares = ev.amountIn;
        const amountInUnderlying = convertRebase(tokenIn, amountInShares, ev.logIndex);
        const feeShares = ev.feeAmount;
        const feeUnderlying = convertRebase(tokenIn, feeShares, ev.logIndex);

        const volumeUSD = usd(amountInUnderlying, tokenIn);
        const feeUSD = usd(feeUnderlying, tokenIn);

        // Check if continuation (internal leg)
        let isContinuation = false;
        for (const prev of countedSwaps) {
          if (
            prev.protocol === protocol &&
            prev.recipient === pool &&
            prev.tokenOut === tokenIn &&
            !prev._consumed
          ) {
            isContinuation = true;
            prev._consumed = true;
            break;
          }
        }

        // Update pool volumes
        addPoolVolume(pool, volumeUSD);

        // Update total volume only if not continuation
        if (!isContinuation) {
          totalVolumeUSD += volumeUSD;
        }

        // Fees always count
        totalFeesUSD += feeUSD;
        addProtocolFee(protocol, feeUSD);

        countedSwaps.push({
          protocol,
          recipient,
          tokenOut,
          _consumed: false,
        });
      }
    }
  }

  // Ensure all protocols that appear in registry or had fees have entries in protocolFees?
  // Spec 8.2: protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium.
  // A protocol with zero total fees still appears with value 0n if it's in the registry? Wait, "protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium."
  // Actually, let's make sure any protocol with fees has an entry. What about protocols with registered pools but zero fees? Spec 8.2 says: "has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium."
  // So protocols without activity don't necessarily need an entry unless specified, but let's ensure all protocols encountered are present.

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
