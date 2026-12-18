import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, EVMLog } from './types.js';

// Constants for Event Selectors
const SWAP_TOPIC0 = toEventSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
);
const FLASH_LOAN_TOPIC0 = toEventSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
);
const REBASE_INDEX_TOPIC0 = toEventSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
);
const FRAME_RESULT_TOPIC0 = toEventSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
);

const ZERO_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

// Helper: lowercase hex
function lower(str: string): string {
  return str.toLowerCase();
}

// Helper: validate hex string & 0x prefix
function isValidHex(str: string): boolean {
  return /^0x[0-9a-fA-F]*$/.test(str);
}

// Helper: check address padding (high 12 bytes must be zero -> starts with 0x000000000000000000000000)
function isZeroPaddedAddress(topic: string): boolean {
  if (!topic.startsWith('0x') || topic.length !== 66) return false;
  const padding = topic.slice(2, 26);
  return padding === '000000000000000000000000';
}

function hexToBigInt(hex: string): bigint {
  if (!isValidHex(hex)) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid hex format');
  }
  return BigInt(hex);
}

// Extract 32-byte word from data at word index (0-indexed)
function getDataWord(data: string, wordIndex: number): string {
  const start = 2 + wordIndex * 64;
  return '0x' + data.slice(start, start + 64);
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // 1. Validate input shape
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'registry must be an object');
  }

  // Validate prices
  const normalizedPrices: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(input.prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', 'Price must be a bigint >= 0n');
    }
    normalizedPrices[lower(k)] = v;
  }

  // Validate tokens
  const normalizedTokens: Record<string, { decimals: number; rebasing?: boolean }> = {};
  for (const [k, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta.decimals !== 'number' || !Number.isInteger(meta.decimals) || meta.decimals < 0 || meta.decimals > 77) {
      throw new AdapterValidationError('INVALID_INPUT', 'Invalid token decimals');
    }
    normalizedTokens[lower(k)] = { decimals: meta.decimals, rebasing: !!meta.rebasing };
  }

  // Validate registry
  const normalizedRegistry: Record<string, { protocol: string; kind: string }> = {};
  for (const [k, reg] of Object.entries(input.registry)) {
    if (!reg || typeof reg.protocol !== 'string' || typeof reg.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', 'Invalid registry entry');
    }
    normalizedRegistry[lower(k)] = { protocol: lower(reg.protocol), kind: reg.kind };
  }

  // 2. Drop removed events
  const nonRemovedEvents = input.events.filter(e => !e.removed);

  // 3. Deduplicate
  const seenEvents = new Map<string, EVMLog>();
  const deduplicatedEvents: EVMLog[] = [];

  for (const ev of nonRemovedEvents) {
    if (!ev.txHash || typeof ev.logIndex !== 'number' || !ev.address || !Array.isArray(ev.topics)) {
      throw new AdapterValidationError('INVALID_INPUT', 'Invalid event structure');
    }
    const txHashLower = lower(ev.txHash);
    const key = `${txHashLower}-${ev.logIndex}`;

    // Normalize event fields for deep comparison
    const normalizedEv: EVMLog = {
      ...ev,
      txHash: txHashLower,
      address: lower(ev.address),
      topics: ev.topics.map(t => lower(t)),
      data: lower(ev.data || '0x')
    };

    if (seenEvents.has(key)) {
      const existing = seenEvents.get(key)!;
      // Check if identical after normalization
      if (
        existing.address !== normalizedEv.address ||
        existing.data !== normalizedEv.data ||
        existing.topics.length !== normalizedEv.topics.length ||
        existing.topics.some((t, i) => t !== normalizedEv.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting events at same txHash and logIndex');
      }
    } else {
      seenEvents.set(key, normalizedEv);
      deduplicatedEvents.push(normalizedEv);
    }
  }

  // 4. Filter by registry and topic0
  const filteredEvents: { ev: EVMLog; kind: string; protocol: string }[] = [];

  for (const ev of deduplicatedEvents) {
    const emitter = lower(ev.address);
    const reg = normalizedRegistry[emitter];
    if (!reg) continue;

    const topic0 = ev.topics[0];
    if (!topic0) continue;

    let expectedKind = '';
    if (topic0 === SWAP_TOPIC0) expectedKind = 'dex-pool';
    else if (topic0 === FLASH_LOAN_TOPIC0) expectedKind = 'lending-pool';
    else if (topic0 === REBASE_INDEX_TOPIC0 || topic0 === FRAME_RESULT_TOPIC0) {
      // RebaseIndex and FrameResult can be emitted by any registered emitter
      expectedKind = reg.kind;
    } else {
      continue;
    }

    if (reg.kind !== expectedKind) continue;

    filteredEvents.push({ ev, kind: reg.kind, protocol: reg.protocol });
  }

  // 5. Validate layout for filtered events
  for (const { ev, kind } of filteredEvents) {
    const topic0 = ev.topics[0];
    const data = ev.data || '0x';

    // Validate hex format for data and topics
    if (!isValidHex(data) || data.length % 2 !== 0) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid data hex', { txHash: ev.txHash, logIndex: ev.logIndex });
    }
    for (const t of ev.topics) {
      if (!isValidHex(t) || t.length !== 66) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid topic hex', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
    }

    if (topic0 === SWAP_TOPIC0) {
      // Swap: 4 topics, 4 data words
      if (ev.topics.length !== 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap topic count mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      if (data.length !== 2 + 64 * 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap data length mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      // Check address topics (topics 1, 2, 3)
      for (let i = 1; i <= 3; i++) {
        if (!isZeroPaddedAddress(ev.topics[i])) {
          throw new AdapterValidationError('MALFORMED_EVENT', 'Address topic not zero padded', { txHash: ev.txHash, logIndex: ev.logIndex });
        }
      }
    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      // FlashLoan: 3 topics, 3 data words
      if (ev.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan topic count mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      if (data.length !== 2 + 64 * 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan data length mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      for (let i = 1; i <= 2; i++) {
        if (!isZeroPaddedAddress(ev.topics[i])) {
          throw new AdapterValidationError('MALFORMED_EVENT', 'Address topic not zero padded', { txHash: ev.txHash, logIndex: ev.logIndex });
        }
      }
    } else if (topic0 === REBASE_INDEX_TOPIC0) {
      // RebaseIndex: 2 topics, 2 data words
      if (ev.topics.length !== 2) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex topic count mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      if (data.length !== 2 + 64 * 2) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex data length mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      if (!isZeroPaddedAddress(ev.topics[1])) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Address topic not zero padded', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
    } else if (topic0 === FRAME_RESULT_TOPIC0) {
      // FrameResult: 3 topics, 1 data word (bool)
      if (ev.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult topic count mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      if (data.length !== 2 + 64 * 1) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult data length mismatch', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      // Check bool word: 0x00...0 or 0x00...1
      const boolWord = getDataWord(data, 0);
      if (boolWord !== '0x0000000000000000000000000000000000000000000000000000000000000000' &&
          boolWord !== '0x0000000000000000000000000000000000000000000000000000000000000001') {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid boolean data word', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
    }
  }

  // 6. Group and order by tx
  const txGroups = new Map<string, typeof filteredEvents>();
  for (const item of filteredEvents) {
    const txHash = item.ev.txHash;
    if (!txGroups.has(txHash)) {
      txGroups.set(txHash, []);
    }
    txGroups.get(txHash)!.push(item);
  }

  for (const [txHash, items] of txGroups.entries()) {
    items.sort((a, b) => a.ev.logIndex - b.ev.logIndex);
  }

  // Results accumulators
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  function addProtocolFee(proto: string, amount: bigint) {
    if (!protocolFees[proto]) protocolFees[proto] = 0n;
    protocolFees[proto] += amount;
  }

  function addPoolVolume(pool: string, amount: bigint) {
    if (!poolVolumes[pool]) poolVolumes[pool] = 0n;
    poolVolumes[pool] += amount;
  }

  // Process transaction by transaction
  for (const [txHash, items] of txGroups.entries()) {
    // 7. Resolve frames for this transaction
    // Collect FrameResults
    const frameResults = new Map<string, { success: boolean; parentFrameId: string; logIndex: number }>();
    for (const item of items) {
      if (item.ev.topics[0] === FRAME_RESULT_TOPIC0) {
        const frameId = lower(item.ev.topics[1]);
        const parentFrameId = lower(item.ev.topics[2]);
        const success = getDataWord(item.ev.data, 0).endsWith('1');

        if (frameId === parentFrameId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Frame cannot be its own parent', { txHash, logIndex: item.ev.logIndex });
        }
        if (frameResults.has(frameId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Duplicate FrameResult for frameId', { txHash, logIndex: item.ev.logIndex });
        }
        frameResults.set(frameId, { success, parentFrameId, logIndex: item.ev.logIndex });
      }
    }

    // Check cycles and compute effective success
    // Build ancestry and check cycles
    const frameEffectiveSuccess = new Map<string, boolean>();

    function resolveFrameSuccess(fId: string, visiting: Set<string>): boolean {
      if (fId === ZERO_FRAME) return true;
      if (frameEffectiveSuccess.has(fId)) return frameEffectiveSuccess.get(fId)!;

      if (visiting.has(fId)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'Cycle detected in frame graph', { txHash });
      }
      visiting.add(fId);

      const res = frameResults.get(fId);
      if (!res) {
        // No FrameResult = treated as successful and direct child of root
        visiting.delete(fId);
        frameEffectiveSuccess.set(fId, true);
        return true;
      }

      const parentSuccess = resolveFrameSuccess(res.parentFrameId, visiting);
      const effective = res.success && parentSuccess;

      visiting.delete(fId);
      frameEffectiveSuccess.set(fId, effective);
      return effective;
    }

    for (const fId of frameResults.keys()) {
      resolveFrameSuccess(fId, new Set());
    }

    // Helper to check if an event's frame is successful
    // Extract frameId from event
    // Swap: topic[3] is frameId
    // FlashLoan: topic[2] is frameId
    // RebaseIndex: topic[2] is frameId
    function getEventFrameId(ev: EVMLog): string {
      const t0 = ev.topics[0];
      if (t0 === SWAP_TOPIC0) return lower(ev.topics[3]);
      if (t0 === FLASH_LOAN_TOPIC0) return lower(ev.topics[2]);
      if (t0 === REBASE_INDEX_TOPIC0) return lower(ev.topics[2]);
      return ZERO_FRAME;
    }

    function isEventFrameSuccessful(ev: EVMLog): boolean {
      const fId = getEventFrameId(ev);
      if (fId === ZERO_FRAME) return true;
      const res = frameResults.get(fId);
      if (!res) return true; // no FrameResult -> success
      return resolveFrameSuccess(fId, new Set());
    }

    // Filter items to only those in effectively successful frames (except FrameResult itself which is meta)
    const validItems = items.filter(item => {
      if (item.ev.topics[0] === FRAME_RESULT_TOPIC0) return false; // meta event
      return isEventFrameSuccessful(item.ev);
    });

    // 8. Rebasing tokens & index resolution
    // Pre-collect rebase indexes in this tx that are in successful frames
    const rebaseIndexes: { token: string; index: bigint; logIndex: number }[] = [];
    for (const item of items) {
      if (item.ev.topics[0] === REBASE_INDEX_TOPIC0) {
        const token = lower(item.ev.topics[1]);
        const index = hexToBigInt(getDataWord(item.ev.data, 0));
        rebaseIndexes.push({ token, index, logIndex: item.ev.logIndex });
      }
    }

    function getLatestRebaseIndex(token: string, currentLogIndex: number, ev: EVMLog): bigint {
      // Find latest RebaseIndex for token with logIndex < currentLogIndex
      let latest: bigint | null = null;
      for (const ri of rebaseIndexes) {
        if (ri.token === token && ri.logIndex < currentLogIndex) {
          latest = ri.index;
        }
      }
      if (latest === null) {
        throw new AdapterValidationError('MISSING_REBASE_INDEX', 'Missing rebase index for rebasing token', {
          txHash,
          logIndex: ev.logIndex,
          token
        });
      }
      return latest;
    }

    function convertAmount(amount: bigint, token: string, currentLogIndex: number, ev: EVMLog): bigint {
      const meta = normalizedTokens[token];
      if (meta && meta.rebasing) {
        const index = getLatestRebaseIndex(token, currentLogIndex, ev);
        return (amount * index) / (10n ** 27n);
      }
      return amount;
    }

    // Helper to compute USD per leg
    function computeLegUSD(amount: bigint, token: string, ev: EVMLog): bigint {
      const tokenLower = lower(token);
      const price = normalizedPrices[tokenLower];
      const tokenMeta = normalizedTokens[tokenLower];

      if (price === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${token}`, { txHash, logIndex: ev.logIndex, token: tokenLower });
      }
      if (!tokenMeta) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for token ${token}`, { txHash, logIndex: ev.logIndex, token: tokenLower });
      }

      // usd = amount * prices[token] / 10n ** decimals
      return (amount * price) / (10n ** BigInt(tokenMeta.decimals));
    }

    // 9. Detect route continuations & 10. Price and aggregate
    // Track counted swap legs for multi-hop detection
    interface CountedSwap {
      pool: string;
      protocol: string;
      tokenIn: string;
      tokenOut: string;
      recipient: string;
      amountInUSD: bigint;
      logIndex: number;
    }

    const countedSwapsInTx: CountedSwap[] = [];

    for (const item of validItems) {
      const t0 = item.ev.topics[0];

      if (t0 === FLASH_LOAN_TOPIC0) {
        // FlashLoan
        const asset = lower(item.ev.topics[2]);
        const rawAmount = hexToBigInt(getDataWord(item.ev.data, 0));
        const rawPremium = hexToBigInt(getDataWord(item.ev.data, 1));

        const amount = convertAmount(rawAmount, asset, item.ev.logIndex, item.ev.data ? item.ev : item.ev);
        const premium = convertAmount(rawPremium, asset, item.ev.logIndex, item.ev.data ? item.ev : item.ev);

        // Principal contributes nothing to volume or fees
        // Premium added to fees
        const premiumUSD = computeLegUSD(premium, asset, item.ev.logIndex ? item.ev : item.ev);
        totalFeesUSD += premiumUSD;
        addProtocolFee(item.protocol, premiumUSD);

      } else if (t0 === SWAP_TOPIC0) {
        // Swap
        const pool = lower(item.ev.address);
        const tokenIn = lower(item.ev.topics[1]);
        const tokenOut = lower(item.ev.topics[2]);
        const recipient = lower(item.ev.topics[3]);

        const rawAmountIn = hexToBigInt(getDataWord(item.ev.data, 0));
        const rawFeeAmount = hexToBigInt(getDataWord(item.ev.data, 2));

        const amountIn = convertAmount(rawAmountIn, tokenIn, item.ev.logIndex, item.ev);
        const feeAmount = convertAmount(rawFeeAmount, tokenIn, item.ev.logIndex, item.ev);

        const amountInUSD = computeLegUSD(amountIn, tokenIn, item.ev);
        const feeUSD = computeLegUSD(feeAmount, tokenIn, item.ev);

        // Add pool volume for EVERY counted Swap leg
        addPoolVolume(pool, amountInUSD);

        // Add fees
        totalFeesUSD += feeUSD;
        addProtocolFee(item.protocol, feeUSD);

        // Check if continuation
        let isContinuation = false;
        // Find a previous counted swap P
        for (const P of countedSwapsInTx) {
          if (
            P.recipient === pool &&
            P.protocol === item.protocol &&
            P.tokenOut === tokenIn
          ) {
            isContinuation = true;
            break;
          }
        }

        if (!isContinuation) {
          totalVolumeUSD += amountInUSD;
        }

        countedSwapsInTx.push({
          pool,
          protocol: item.protocol,
          tokenIn,
          tokenOut,
          recipient,
          amountInUSD,
          logIndex: item.ev.logIndex
        });
      }
    }
  }

  // Ensure protocolFees has an entry for every protocol that has counted swap or flash loan fee
  // Also ensure protocolFees includes protocols even with 0n if they appeared? Spec Rule 8.2:
  // "protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium. A protocol with zero total fees still appears with value 0n."
  // Wait, all protocols that had at least one counted Swap leg or FlashLoan premium are already in protocolFees. What about protocols in registry with 0? Rule 8.2 says "every protocol that has at least one counted Swap leg or counted FlashLoan premium".
  // So any protocol appearing in our counted items should be present.

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes
  };
}
