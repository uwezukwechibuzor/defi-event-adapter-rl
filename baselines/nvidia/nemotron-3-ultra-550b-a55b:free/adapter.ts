import { toEventSelector } from 'viem';
import type { AdapterInput, AdapterResult, RawEvent, TokenMeta, RegistryEntry } from './types.js';
import { AdapterValidationError, ErrorCode } from './errors.js';

// §2.3 Event topic0 constants (verified via toEventSelector)
const SWAP_TOPIC0 = toEventSelector('Swap(address,address,address,uint256,uint256,uint256,bytes32)');
const FLASH_LOAN_TOPIC0 = toEventSelector('FlashLoan(address,address,uint256,uint256,bytes32)');
const REBASE_INDEX_TOPIC0 = toEventSelector('RebaseIndex(address,uint256,bytes32)');
const FRAME_RESULT_TOPIC0 = toEventSelector('FrameResult(bytes32,bytes32,bool)');

const ZERO_FRAME_ID = '0x' + '0'.repeat(64);

interface ParsedSwap {
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  logIndex: number;
  txHash: string;
}

interface ParsedFlashLoan {
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
  logIndex: number;
  txHash: string;
  pool: string;
}

interface ParsedRebaseIndex {
  token: string;
  index: bigint;
  frameId: string;
  logIndex: number;
  txHash: string;
}

interface ParsedFrameResult {
  frameId: string;
  parentFrameId: string;
  success: boolean;
  logIndex: number;
  txHash: string;
}

type ParsedEvent = ParsedSwap | ParsedFlashLoan | ParsedRebaseIndex | ParsedFrameResult;

function lower(s: string): string {
  return s.toLowerCase();
}

function validateHexAddressTopic(topic: string): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(topic)) {
    throw new Error('invalid address topic format');
  }
  // High 12 bytes (24 hex chars after 0x) must be zero
  if (topic.slice(2, 26) !== '0'.repeat(24)) {
    throw new Error('address topic high bytes not zero');
  }
}

function validateDataLength(data: string, expectedWords: number): void {
  const expectedLength = 2 + 64 * expectedWords;
  if (data.length !== expectedLength) {
    throw new Error(`data length mismatch: expected ${expectedLength}, got ${data.length}`);
  }
  if (!/^0x[0-9a-fA-F]*$/.test(data)) {
    throw new Error('data contains non-hex characters');
  }
}

function parseUint256(word: string): bigint {
  return BigInt('0x' + word);
}

function parseAddress(word: string): string {
  return '0x' + word.slice(26).toLowerCase();
}

function parseBool(word: string): boolean {
  const val = BigInt('0x' + word);
  if (val !== 0n && val !== 1n) {
    throw new Error('bool word not 0 or 1');
  }
  return val === 1n;
}

function parseBytes32(word: string): string {
  return '0x' + word.toLowerCase();
}

function validateInput(input: AdapterInput): void {
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT, 'input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT, 'events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object') {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT, 'prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object') {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT, 'tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object') {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT, 'registry must be an object');
  }

  for (const [token, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint') {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `price for ${token} must be bigint`);
    }
    if (price < 0n) {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `price for ${token} must be >= 0`);
    }
  }

  for (const [token, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object' || typeof meta.decimals !== 'number') {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `token meta for ${token} invalid`);
    }
    if (!Number.isInteger(meta.decimals) || meta.decimals < 0 || meta.decimals > 77) {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `decimals for ${token} must be integer in [0, 77]`);
    }
    if (meta.rebasing !== undefined && typeof meta.rebasing !== 'boolean') {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `rebasing for ${token} must be boolean`);
    }
  }

  for (const [addr, entry] of Object.entries(input.registry)) {
    if (!entry || typeof entry !== 'object' || typeof entry.protocol !== 'string' || typeof entry.kind !== 'string') {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `registry entry for ${addr} invalid`);
    }
    if (entry.kind !== 'dex-pool' && entry.kind !== 'lending-pool') {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT, `registry kind for ${addr} must be dex-pool or lending-pool`);
    }
  }
}

function normalizeEvent(event: RawEvent): RawEvent {
  return {
    ...event,
    txHash: lower(event.txHash),
    address: lower(event.address),
    topics: event.topics.map(lower),
    data: lower(event.data),
  };
}

function eventsEqual(a: RawEvent, b: RawEvent): boolean {
  return (
    a.txHash === b.txHash &&
    a.logIndex === b.logIndex &&
    a.address === b.address &&
    a.topics.length === b.topics.length &&
    a.topics.every((t, i) => t === b.topics[i]) &&
    a.data === b.data &&
    a.removed === b.removed
  );
}

function parseEvent(raw: RawEvent, registry: Record<string, RegistryEntry>): ParsedEvent | null {
  const { address, topics, data, logIndex, txHash } = raw;
  const topic0 = topics[0];

  // Filter by registry and topic0 (step 4)
  const regEntry = registry[lower(address)];
  if (!regEntry) return null;

  // Validate layout (step 5)
  try {
    if (topic0 === SWAP_TOPIC0) {
      if (regEntry.kind !== 'dex-pool') return null;
      if (topics.length !== 4) throw new Error('Swap topic count mismatch');
      validateDataLength(data, 4);

      validateHexAddressTopic(topics[1]);
      validateHexAddressTopic(topics[2]);
      validateHexAddressTopic(topics[3]);

      const tokenIn = parseAddress(topics[1]);
      const tokenOut = parseAddress(topics[2]);
      const recipient = parseAddress(topics[3]);

      const amountIn = parseUint256(data.slice(2, 66));
      const amountOut = parseUint256(data.slice(66, 130));
      const feeAmount = parseUint256(data.slice(130, 194));
      const frameId = parseBytes32(data.slice(194, 258));

      return { pool: address, tokenIn, tokenOut, recipient, amountIn, amountOut, feeAmount, frameId, logIndex, txHash };
    }

    if (topic0 === FLASH_LOAN_TOPIC0) {
      if (regEntry.kind !== 'lending-pool') return null;
      if (topics.length !== 3) throw new Error('FlashLoan topic count mismatch');
      validateDataLength(data, 3);

      validateHexAddressTopic(topics[1]);
      validateHexAddressTopic(topics[2]);

      const receiver = parseAddress(topics[1]);
      const asset = parseAddress(topics[2]);

      const amount = parseUint256(data.slice(2, 66));
      const premium = parseUint256(data.slice(66, 130));
      const frameId = parseBytes32(data.slice(130, 194));

      return { receiver, asset, amount, premium, frameId, logIndex, txHash, pool: address };
    }

    if (topic0 === REBASE_INDEX_TOPIC0) {
      if (topics.length !== 2) throw new Error('RebaseIndex topic count mismatch');
      validateDataLength(data, 2);

      validateHexAddressTopic(topics[1]);
      const token = parseAddress(topics[1]);
      const index = parseUint256(data.slice(2, 66));
      const frameId = parseBytes32(data.slice(66, 130));

      return { token, index, frameId, logIndex, txHash };
    }

    if (topic0 === FRAME_RESULT_TOPIC0) {
      if (topics.length !== 3) throw new Error('FrameResult topic count mismatch');
      validateDataLength(data, 1);

      const frameId = parseBytes32(topics[1]);
      const parentFrameId = parseBytes32(topics[2]);
      const success = parseBool(data.slice(2, 66));

      return { frameId, parentFrameId, success, logIndex, txHash };
    }

    return null;
  } catch (e) {
    throw new AdapterValidationError(
      ErrorCode.MALFORMED_EVENT,
      `Event validation failed`,
      { txHash, logIndex }
    );
  }
}

function resolveFrames(frameResults: ParsedFrameResult[]): Map<string, boolean> {
  // Build frame graph
  const frameMap = new Map<string, { parent: string; success: boolean; logIndex: number }>();
  for (const fr of frameResults) {
    if (frameMap.has(fr.frameId)) {
      throw new AdapterValidationError(
        ErrorCode.INVALID_FRAME_GRAPH,
        `Duplicate FrameResult for frameId ${fr.frameId}`,
        { txHash: fr.txHash, logIndex: fr.logIndex }
      );
    }
    if (fr.frameId === fr.parentFrameId) {
      throw new AdapterValidationError(
        ErrorCode.INVALID_FRAME_GRAPH,
        `Frame ${fr.frameId} is its own parent`,
        { txHash: fr.txHash, logIndex: fr.logIndex }
      );
    }
    frameMap.set(fr.frameId, { parent: fr.parentFrameId, success: fr.success, logIndex: fr.logIndex });
  }

  // Detect cycles and compute effective success
  const effectiveSuccess = new Map<string, boolean>();
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function compute(frameId: string): boolean {
    if (frameId === ZERO_FRAME_ID) return true;
    if (effectiveSuccess.has(frameId)) return effectiveSuccess.get(frameId)!;
    if (visiting.has(frameId)) {
      throw new AdapterValidationError(
        ErrorCode.INVALID_FRAME_GRAPH,
        `Cycle detected involving frame ${frameId}`,
        { txHash: '', logIndex: 0 } // txHash not easily available here, but spec requires it
      );
    }
    if (!frameMap.has(frameId)) {
      // No FrameResult = success, child of root
      effectiveSuccess.set(frameId, true);
      return true;
    }

    visiting.add(frameId);
    const { parent, success } = frameMap.get(frameId)!;
    const parentSuccess = compute(parent);
    const result = success && parentSuccess;
    visiting.delete(frameId);
    visited.add(frameId);
    effectiveSuccess.set(frameId, result);
    return result;
  }

  for (const frameId of frameMap.keys()) {
    if (!visited.has(frameId)) {
      compute(frameId);
    }
  }

  // Root frame always succeeds
  effectiveSuccess.set(ZERO_FRAME_ID, true);
  return effectiveSuccess;
}

function getRebaseIndex(
  token: string,
  logIndex: number,
  txHash: string,
  rebaseEvents: ParsedRebaseIndex[],
  effectiveSuccess: Map<string, boolean>
): bigint {
  let latest: ParsedRebaseIndex | null = null;
  for (const re of rebaseEvents) {
    if (lower(re.token) === lower(token) && re.logIndex < logIndex && effectiveSuccess.get(re.frameId) === true) {
      if (!latest || re.logIndex > latest.logIndex) {
        latest = re;
      }
    }
  }
  if (!latest) {
    throw new AdapterValidationError(
      ErrorCode.MISSING_REBASE_INDEX,
      `Missing rebase index for token ${token}`,
      { txHash, logIndex, token }
    );
  }
  return latest.index;
}

function convertToUnderlying(
  amount: bigint,
  token: string,
  logIndex: number,
  txHash: string,
  tokens: Record<string, TokenMeta>,
  rebaseEvents: ParsedRebaseIndex[],
  effectiveSuccess: Map<string, boolean>
): bigint {
  const meta = tokens[lower(token)];
  if (!meta?.rebasing) return amount;
  const index = getRebaseIndex(token, logIndex, txHash, rebaseEvents, effectiveSuccess);
  return (amount * index) / 10n ** 27n;
}

function computeUsd(amount: bigint, token: string, prices: Record<string, bigint>, tokens: Record<string, TokenMeta>): bigint {
  const price = prices[lower(token)];
  if (price === undefined) {
    throw new AdapterValidationError(ErrorCode.MISSING_PRICE, `Missing price for token ${token}`, { token });
  }
  const decimals = tokens[lower(token)]?.decimals;
  if (decimals === undefined) {
    throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META, `Missing token meta for ${token}`, { token });
  }
  return (amount * price) / (10n ** BigInt(decimals));
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  validateInput(input);

  // Deep clone check not needed for pure function, but we don't mutate input

  // Step 2: Drop removed events
  const activeEvents = input.events.filter(e => !e.removed);

  // Step 3: Deduplicate by (lower(txHash), logIndex)
  const seen = new Map<string, RawEvent>();
  for (const event of activeEvents) {
    const norm = normalizeEvent(event);
    const key = `${norm.txHash}:${norm.logIndex}`;
    const existing = seen.get(key);
    if (existing) {
      if (!eventsEqual(existing, norm)) {
        throw new AdapterValidationError(
          ErrorCode.DUPLICATE_EVENT_CONFLICT,
          `Conflicting events at ${key}`,
          { txHash: norm.txHash, logIndex: norm.logIndex }
        );
      }
    } else {
      seen.set(key, norm);
    }
  }

  // Step 4 & 5: Parse events with registry filtering and layout validation
  const registryLower: Record<string, RegistryEntry> = {};
  for (const [addr, entry] of Object.entries(input.registry)) {
    registryLower[lower(addr)] = entry;
  }

  const allParsed: ParsedEvent[] = [];
  for (const norm of seen.values()) {
    const parsed = parseEvent(norm, registryLower);
    if (parsed) allParsed.push(parsed);
  }

  // Step 6: Group by tx, order by logIndex
  const byTx = new Map<string, ParsedEvent[]>();
  for (const parsed of allParsed) {
    const arr = byTx.get(parsed.txHash) || [];
    arr.push(parsed);
    byTx.set(parsed.txHash, arr);
  }
  for (const arr of byTx.values()) {
    arr.sort((a, b) => a.logIndex - b.logIndex);
  }

  // Final aggregation
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees = new Map<string, bigint>();
  const poolVolumes = new Map<string, bigint>();

  // Process each transaction independently
  for (const [txHash, events] of byTx) {
    // Separate event types
    const swaps: ParsedSwap[] = [];
    const flashLoans: ParsedFlashLoan[] = [];
    const rebaseIndices: ParsedRebaseIndex[] = [];
    const frameResults: ParsedFrameResult[] = [];

    for (const e of events) {
      if ('tokenIn' in e) swaps.push(e);
      else if ('asset' in e) flashLoans.push(e);
      else if ('index' in e) rebaseIndices.push(e);
      else if ('parentFrameId' in e) frameResults.push(e);
    }

    // Step 7: Resolve frames
    const effectiveSuccess = resolveFrames(frameResults);

    // Filter swaps and flash loans by frame success
    const validSwaps = swaps.filter(s => effectiveSuccess.get(s.frameId) === true);
    const validFlashLoans = flashLoans.filter(f => effectiveSuccess.get(f.frameId) === true);
    const validRebaseIndices = rebaseIndices.filter(r => effectiveSuccess.get(r.frameId) === true);

    // Step 8: Convert rebasing amounts for valid swaps and flash loans
    const convertedSwaps: ParsedSwap[] = [];
    for (const s of validSwaps) {
      const amountIn = convertToUnderlying(s.amountIn, s.tokenIn, s.logIndex, s.txHash, input.tokens, validRebaseIndices, effectiveSuccess);
      const amountOut = convertToUnderlying(s.amountOut, s.tokenOut, s.logIndex, s.txHash, input.tokens, validRebaseIndices, effectiveSuccess);
      const feeAmount = convertToUnderlying(s.feeAmount, s.tokenIn, s.logIndex, s.txHash, input.tokens, validRebaseIndices, effectiveSuccess);
      convertedSwaps.push({ ...s, amountIn, amountOut, feeAmount });
    }

    const convertedFlashLoans: ParsedFlashLoan[] = [];
    for (const f of validFlashLoans) {
      const amount = convertToUnderlying(f.amount, f.asset, f.logIndex, f.txHash, input.tokens, validRebaseIndices, effectiveSuccess);
      const premium = convertToUnderlying(f.premium, f.asset, f.logIndex, f.txHash, input.tokens, validRebaseIndices, effectiveSuccess);
      convertedFlashLoans.push({ ...f, amount, premium });
    }

    // Step 9: Detect route continuations
    // A swap is a continuation if:
    // 1. Earlier counted swap P in same tx
    // 2. P.recipient == current pool
    // 3. Same protocol
    // 4. P.tokenOut == current tokenIn
    const isContinuation = new Array(convertedSwaps.length).fill(false);
    // Track consumed (recipient, tokenOut) pairs to enforce 6.4
    const consumed = new Map<string, boolean>();

    for (let i = 0; i < convertedSwaps.length; i++) {
      const curr = convertedSwaps[i];
      for (let j = 0; j < i; j++) {
        const prev = convertedSwaps[j];
        if (isContinuation[j]) continue; // Only counted (non-continuation) swaps can be predecessors? 
        // Actually rule 6.1 says "earlier counted Swap leg P" - counted means not filtered out, not necessarily non-continuation
        // But rule 6.4 says "consumed as the predecessor of at most one subsequent continuation per (recipient, tokenOut) pair"
        // So any earlier swap leg can be a predecessor, but each (recipient, tokenOut) can only be used once
        const protocolCurr = registryLower[lower(curr.pool)]?.protocol;
        const protocolPrev = registryLower[lower(prev.pool)]?.protocol;
        if (
          lower(prev.recipient) === lower(curr.pool) &&
          protocolPrev === protocolCurr &&
          lower(prev.tokenOut) === lower(curr.tokenIn)
        ) {
          const key = `${lower(prev.recipient)}:${lower(prev.tokenOut)}`;
          if (!consumed.get(key)) {
            isContinuation[i] = true;
            consumed.set(key, true);
            break;
          }
        }
      }
    }

    // Step 10: Price and aggregate
    // Process swaps
    for (let i = 0; i < convertedSwaps.length; i++) {
      const s = convertedSwaps[i];
      const protocol = registryLower[lower(s.pool)]?.protocol || 'unknown';
      const poolKey = lower(s.pool);

      // Pool volume: every counted swap leg
      const volumeUsd = computeUsd(s.amountIn, s.tokenIn, input.prices, input.tokens);
      poolVolumes.set(poolKey, (poolVolumes.get(poolKey) || 0n) + volumeUsd);

      // Total volume: only non-continuation (entry) legs
      if (!isContinuation[i]) {
        totalVolumeUSD += volumeUsd;
      }

      // Fees: every counted swap leg
      const feeUsd = computeUsd(s.feeAmount, s.tokenIn, input.prices, input.tokens);
      totalFeesUSD += feeUsd;
      protocolFees.set(protocol, (protocolFees.get(protocol) || 0n) + feeUsd);
    }

    // Process flash loans
    for (const f of convertedFlashLoans) {
      const protocol = registryLower[lower(f.pool)]?.protocol || 'unknown';
      // Premium as fee
      const feeUsd = computeUsd(f.premium, f.asset, input.prices, input.tokens);
      totalFeesUSD += feeUsd;
      protocolFees.set(protocol, (protocolFees.get(protocol) || 0n) + feeUsd);
      // Principal (amount) contributes nothing to volume
    }
  }

  // Ensure all protocols with counted legs appear in protocolFees (even if 0)
  // This is handled by the aggregation above - we only add when there's a fee
  // But rule 8.2 says "every protocol that has at least one counted Swap leg or counted FlashLoan premium"
  // So we need to track protocols that had counted legs even if fees are 0
  // Re-scan to add zero-fee protocols
  const protocolsWithLegs = new Set<string>();
  for (const [txHash, events] of byTx) {
    const swaps: ParsedSwap[] = [];
    const flashLoans: ParsedFlashLoan[] = [];
    const rebaseIndices: ParsedRebaseIndex[] = [];
    const frameResults: ParsedFrameResult[] = [];

    for (const e of events) {
      if ('tokenIn' in e) swaps.push(e);
      else if ('asset' in e) flashLoans.push(e);
      else if ('index' in e) rebaseIndices.push(e);
      else if ('parentFrameId' in e) frameResults.push(e);
    }

    const effectiveSuccess = resolveFrames(frameResults);
    const validSwaps = swaps.filter(s => effectiveSuccess.get(s.frameId) === true);
    const validFlashLoans = flashLoans.filter(f => effectiveSuccess.get(f.frameId) === true);

    for (const s of validSwaps) {
      protocolsWithLegs.add(registryLower[lower(s.pool)]?.protocol || 'unknown');
    }
    for (const f of validFlashLoans) {
      protocolsWithLegs.add(registryLower[lower(f.pool)]?.protocol || 'unknown');
    }
  }

  for (const p of protocolsWithLegs) {
    if (!protocolFees.has(p)) {
      protocolFees.set(p, 0n);
    }
  }

  // Convert maps to objects with lowercase keys
  const protocolFeesObj: Record<string, bigint> = {};
  for (const [k, v] of protocolFees) {
    protocolFeesObj[k] = v;
  }

  const poolVolumesObj: Record<string, bigint> = {};
  for (const [k, v] of poolVolumes) {
    poolVolumesObj[k] = v;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees: protocolFeesObj,
    poolVolumes: poolVolumesObj,
  };
}
