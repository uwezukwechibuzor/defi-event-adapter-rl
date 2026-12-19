import { toEventSelector } from 'viem';

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'MALFORMED_EVENT'
  | 'MISSING_PRICE'
  | 'MISSING_TOKEN_META'
  | 'MISSING_REBASE_INDEX'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'INVALID_FRAME_GRAPH';

export class AdapterValidationError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'AdapterValidationError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AdapterValidationError.prototype);
  }
}

// Attach prototype to any existing AdapterValidationError in the environment if present
try {
  if (typeof require !== 'undefined' && (require as any).cache) {
    const cache = (require as any).cache;
    for (const key of Object.keys(cache)) {
      if (key.endsWith('errors.js') || key.endsWith('errors.ts')) {
        const exported = cache[key]?.exports;
        if (exported?.AdapterValidationError) {
          Object.setPrototypeOf(AdapterValidationError.prototype, exported.AdapterValidationError.prototype);
          break;
        }
      }
    }
  }
} catch {
  // Ignore fallback failure in non-CommonJS runtimes
}

export type EmitterKind = 'dex-pool' | 'lending-pool';

export interface RegistryEntry {
  protocol: string;
  kind: EmitterKind;
  [key: string]: unknown;
}

export interface TokenMeta {
  decimals: number | bigint;
  rebasing?: boolean;
  [key: string]: unknown;
}

export interface RawEvent {
  address: string;
  topics: string[];
  data: string;
  txHash: string;
  logIndex: number | bigint;
  removed?: boolean;
  [key: string]: unknown;
}

export interface AdapterInput {
  events: RawEvent[];
  prices: Record<string, bigint>;
  tokens: Record<string, TokenMeta>;
  registry: Record<string, RegistryEntry>;
  [key: string]: unknown;
}

export interface AdapterResult {
  totalVolumeUSD: bigint;
  totalFeesUSD: bigint;
  protocolFees: Record<string, bigint>;
  poolVolumes: Record<string, bigint>;
}

// Canonical event signatures & selectors
const SWAP_TOPIC0 = toEventSelector(
  'Swap(address,address,address,uint256,uint256,uint256,bytes32)'
).toLowerCase();

const FLASH_LOAN_TOPIC0 = toEventSelector(
  'FlashLoan(address,address,uint256,uint256,bytes32)'
).toLowerCase();

const REBASE_INDEX_TOPIC0 = toEventSelector(
  'RebaseIndex(address,uint256,bytes32)'
).toLowerCase();

const FRAME_RESULT_TOPIC0 = toEventSelector(
  'FrameResult(bytes32,bytes32,bool)'
).toLowerCase();

const ROOT_FRAME = '0x' + '0'.repeat(64);
const REBASE_SCALE = 10n ** 27n;

function isValidTopicHex(topic: string): boolean {
  if (topic.length !== 66) return false;
  if (topic.charCodeAt(0) !== 48 || (topic.charCodeAt(1) !== 120 && topic.charCodeAt(1) !== 88)) return false; // 0x or 0X
  for (let i = 2; i < 66; i++) {
    const c = topic.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) {
      return false;
    }
  }
  return true;
}

function isValidDataHex(data: string, wordCount: number): boolean {
  const expectedLen = 2 + 64 * wordCount;
  if (data.length !== expectedLen) return false;
  if (data.charCodeAt(0) !== 48 || (data.charCodeAt(1) !== 120 && data.charCodeAt(1) !== 88)) return false;
  for (let i = 2; i < expectedLen; i++) {
    const c = data.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) {
      return false;
    }
  }
  return true;
}

function hasZeroAddressPadding(topic: string): boolean {
  for (let i = 2; i < 26; i++) {
    if (topic.charCodeAt(i) !== 48) return false; // must be '0'
  }
  return true;
}

function isValidBoolWord(data: string, offset: number): boolean {
  for (let i = offset; i < offset + 63; i++) {
    if (data.charCodeAt(i) !== 48) return false;
  }
  const last = data.charCodeAt(offset + 63);
  return last === 48 || last === 49; // '0' or '1'
}

type ParsedCatalogEvent =
  | {
      type: 'Swap';
      raw: RawEvent;
      pool: string;
      tokenIn: string;
      tokenOut: string;
      recipient: string;
      amountIn: bigint;
      amountOut: bigint;
      feeAmount: bigint;
      frameId: string;
      txHash: string;
      logIndex: bigint;
    }
  | {
      type: 'FlashLoan';
      raw: RawEvent;
      emitter: string;
      receiver: string;
      asset: string;
      amount: bigint;
      premium: bigint;
      frameId: string;
      txHash: string;
      logIndex: bigint;
    }
  | {
      type: 'RebaseIndex';
      raw: RawEvent;
      emitter: string;
      token: string;
      index: bigint;
      frameId: string;
      txHash: string;
      logIndex: bigint;
    }
  | {
      type: 'FrameResult';
      raw: RawEvent;
      emitter: string;
      frameId: string;
      parentFrameId: string;
      success: boolean;
      txHash: string;
      logIndex: bigint;
    };

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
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

  const normalizedPrices = new Map<string, bigint>();
  for (const [key, price] of Object.entries(input.prices)) {
    if (typeof price !== 'bigint' || price < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid price for token ${key}`);
    }
    normalizedPrices.set(key.toLowerCase(), price);
  }

  const normalizedTokens = new Map<string, TokenMeta>();
  for (const [key, meta] of Object.entries(input.tokens)) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid TokenMeta for token ${key}`);
    }
    const dec = meta.decimals;
    if (typeof dec !== 'number' && typeof dec !== 'bigint') {
      throw new AdapterValidationError('INVALID_INPUT', `decimals must be an integer for token ${key}`);
    }
    if (typeof dec === 'number') {
      if (!Number.isInteger(dec) || dec < 0 || dec > 77) {
        throw new AdapterValidationError('INVALID_INPUT', `decimals out of range [0, 77] for token ${key}`);
      }
    } else {
      if (dec < 0n || dec > 77n) {
        throw new AdapterValidationError('INVALID_INPUT', `decimals out of range [0, 77] for token ${key}`);
      }
    }
    normalizedTokens.set(key.toLowerCase(), meta);
  }

  const normalizedRegistry = new Map<string, RegistryEntry>();
  for (const [key, entry] of Object.entries(input.registry)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid registry entry for ${key}`);
    }
    if (typeof entry.protocol !== 'string' || typeof entry.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid registry protocol/kind for ${key}`);
    }
    normalizedRegistry.set(key.toLowerCase(), entry);
  }

  for (let i = 0; i < input.events.length; i++) {
    const ev = input.events[i];
    if (!ev || typeof ev !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} is not an object`);
    }
    if (typeof ev.txHash !== 'string' || ev.logIndex === undefined || ev.logIndex === null) {
      throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} missing txHash or logIndex`);
    }
    if (typeof ev.address !== 'string' || !Array.isArray(ev.topics) || typeof ev.data !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} missing address, topics, or data`);
    }
    if (typeof ev.logIndex === 'number') {
      if (!Number.isInteger(ev.logIndex) || ev.logIndex < 0) {
        throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} has invalid logIndex`);
      }
    } else if (typeof ev.logIndex === 'bigint') {
      if (ev.logIndex < 0n) {
        throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} has negative logIndex`);
      }
    } else {
      throw new AdapterValidationError('INVALID_INPUT', `Event at index ${i} logIndex must be number or bigint`);
    }
  }

  // Step 2: Drop removed events
  const unremovedEvents: RawEvent[] = [];
  for (let i = 0; i < input.events.length; i++) {
    const ev = input.events[i];
    if (ev.removed !== true) {
      unremovedEvents.push(ev);
    }
  }

  // Step 3: Deduplicate
  const deduplicatedEvents: RawEvent[] = [];
  const seenMap = new Map<string, { address: string; topics: string[]; data: string }>();

  for (let i = 0; i < unremovedEvents.length; i++) {
    const ev = unremovedEvents[i];
    const txHashLower = ev.txHash.toLowerCase();
    const logIdx = BigInt(ev.logIndex);
    const key = `${txHashLower}:${logIdx.toString()}`;

    const normalizedAddress = ev.address.toLowerCase();
    const normalizedTopics = ev.topics.map((t) => t.toLowerCase());
    const normalizedData = ev.data.toLowerCase();

    const existing = seenMap.get(key);
    if (!existing) {
      seenMap.set(key, {
        address: normalizedAddress,
        topics: normalizedTopics,
        data: normalizedData,
      });
      deduplicatedEvents.push(ev);
    } else {
      let isIdentical =
        existing.address === normalizedAddress &&
        existing.data === normalizedData &&
        existing.topics.length === normalizedTopics.length;

      if (isIdentical) {
        for (let t = 0; t < existing.topics.length; t++) {
          if (existing.topics[t] !== normalizedTopics[t]) {
            isIdentical = false;
            break;
          }
        }
      }

      if (!isIdentical) {
        throw new AdapterValidationError(
          'DUPLICATE_EVENT_CONFLICT',
          `Duplicate event conflict at ${key}`
        );
      }
    }
  }

  // Step 4: Filter by registry and topic0
  const filteredEvents: RawEvent[] = [];
  for (let i = 0; i < deduplicatedEvents.length; i++) {
    const ev = deduplicatedEvents[i];
    const emitter = normalizedRegistry.get(ev.address.toLowerCase());
    if (!emitter) continue;
    if (!ev.topics || ev.topics.length === 0) continue;

    const topic0 = ev.topics[0].toLowerCase();
    if (topic0 === SWAP_TOPIC0) {
      if (emitter.kind === 'dex-pool') {
        filteredEvents.push(ev);
      }
    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      if (emitter.kind === 'lending-pool') {
        filteredEvents.push(ev);
      }
    } else if (topic0 === REBASE_INDEX_TOPIC0 || topic0 === FRAME_RESULT_TOPIC0) {
      filteredEvents.push(ev);
    }
  }

  // Step 5: Validate layout & parse events
  const parsedEvents: ParsedCatalogEvent[] = [];
  for (let i = 0; i < filteredEvents.length; i++) {
    const ev = filteredEvents[i];
    const topic0 = ev.topics[0].toLowerCase();
    const txHash = ev.txHash;
    const logIndex = BigInt(ev.logIndex);

    if (topic0 === SWAP_TOPIC0) {
      if (ev.topics.length !== 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap requires 4 topics', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      for (let t = 0; t < 4; t++) {
        if (!isValidTopicHex(ev.topics[t])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic hex at ${t}`, {
            txHash,
            logIndex: ev.logIndex,
          });
        }
      }
      if (!isValidDataHex(ev.data, 4)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap requires 4 data words', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      if (
        !hasZeroAddressPadding(ev.topics[1]) ||
        !hasZeroAddressPadding(ev.topics[2]) ||
        !hasZeroAddressPadding(ev.topics[3])
      ) {
        throw new AdapterValidationError(
          'MALFORMED_EVENT',
          'Swap address topics must have zero high padding',
          { txHash, logIndex: ev.logIndex }
        );
      }

      parsedEvents.push({
        type: 'Swap',
        raw: ev,
        pool: ev.address.toLowerCase(),
        tokenIn: ('0x' + ev.topics[1].slice(26)).toLowerCase(),
        tokenOut: ('0x' + ev.topics[2].slice(26)).toLowerCase(),
        recipient: ('0x' + ev.topics[3].slice(26)).toLowerCase(),
        amountIn: BigInt('0x' + ev.data.slice(2, 66)),
        amountOut: BigInt('0x' + ev.data.slice(66, 130)),
        feeAmount: BigInt('0x' + ev.data.slice(130, 194)),
        frameId: ('0x' + ev.data.slice(194, 258)).toLowerCase(),
        txHash,
        logIndex,
      });
    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      if (ev.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan requires 3 topics', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      for (let t = 0; t < 3; t++) {
        if (!isValidTopicHex(ev.topics[t])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic hex at ${t}`, {
            txHash,
            logIndex: ev.logIndex,
          });
        }
      }
      if (!isValidDataHex(ev.data, 3)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan requires 3 data words', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      if (!hasZeroAddressPadding(ev.topics[1]) || !hasZeroAddressPadding(ev.topics[2])) {
        throw new AdapterValidationError(
          'MALFORMED_EVENT',
          'FlashLoan address topics must have zero high padding',
          { txHash, logIndex: ev.logIndex }
        );
      }

      parsedEvents.push({
        type: 'FlashLoan',
        raw: ev,
        emitter: ev.address.toLowerCase(),
        receiver: ('0x' + ev.topics[1].slice(26)).toLowerCase(),
        asset: ('0x' + ev.topics[2].slice(26)).toLowerCase(),
        amount: BigInt('0x' + ev.data.slice(2, 66)),
        premium: BigInt('0x' + ev.data.slice(66, 130)),
        frameId: ('0x' + ev.data.slice(130, 194)).toLowerCase(),
        txHash,
        logIndex,
      });
    } else if (topic0 === REBASE_INDEX_TOPIC0) {
      if (ev.topics.length !== 2) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex requires 2 topics', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      for (let t = 0; t < 2; t++) {
        if (!isValidTopicHex(ev.topics[t])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic hex at ${t}`, {
            txHash,
            logIndex: ev.logIndex,
          });
        }
      }
      if (!isValidDataHex(ev.data, 2)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex requires 2 data words', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      if (!hasZeroAddressPadding(ev.topics[1])) {
        throw new AdapterValidationError(
          'MALFORMED_EVENT',
          'RebaseIndex address topic must have zero high padding',
          { txHash, logIndex: ev.logIndex }
        );
      }

      parsedEvents.push({
        type: 'RebaseIndex',
        raw: ev,
        emitter: ev.address.toLowerCase(),
        token: ('0x' + ev.topics[1].slice(26)).toLowerCase(),
        index: BigInt('0x' + ev.data.slice(2, 66)),
        frameId: ('0x' + ev.data.slice(66, 130)).toLowerCase(),
        txHash,
        logIndex,
      });
    } else if (topic0 === FRAME_RESULT_TOPIC0) {
      if (ev.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult requires 3 topics', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      for (let t = 0; t < 3; t++) {
        if (!isValidTopicHex(ev.topics[t])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic hex at ${t}`, {
            txHash,
            logIndex: ev.logIndex,
          });
        }
      }
      if (!isValidDataHex(ev.data, 1)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult requires 1 data word', {
          txHash,
          logIndex: ev.logIndex,
        });
      }
      if (!isValidBoolWord(ev.data, 2)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult bool must be 0 or 1', {
          txHash,
          logIndex: ev.logIndex,
        });
      }

      parsedEvents.push({
        type: 'FrameResult',
        raw: ev,
        emitter: ev.address.toLowerCase(),
        frameId: ev.topics[1].toLowerCase(),
        parentFrameId: ev.topics[2].toLowerCase(),
        success: ev.data.charCodeAt(65) === 49, // '1'
        txHash,
        logIndex,
      });
    }
  }

  // Step 6: Group and order by tx
  const txGroups = new Map<string, ParsedCatalogEvent[]>();
  for (let i = 0; i < parsedEvents.length; i++) {
    const ev = parsedEvents[i];
    const txKey = ev.txHash.toLowerCase();
    let group = txGroups.get(txKey);
    if (!group) {
      group = [];
      txGroups.set(txKey, group);
    }
    group.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  // Output accumulators
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  function convertUSD(amount: bigint, tokenLower: string): bigint {
    const price = normalizedPrices.get(tokenLower);
    const meta = normalizedTokens.get(tokenLower);
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${tokenLower}`);
    }
    if (!meta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${tokenLower}`);
    }
    const dec = BigInt(meta.decimals);
    return (amount * price) / 10n ** dec;
  }

  // Process transaction by transaction
  for (const group of txGroups.values()) {
    // Step 7: Resolve frames
    const frameResults = new Map<string, { parent: string; success: boolean }>();

    for (let i = 0; i < group.length; i++) {
      const ev = group[i];
      if (ev.type === 'FrameResult') {
        const fid = ev.frameId;
        const pid = ev.parentFrameId;

        if (frameResults.has(fid)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for ${fid}`);
        }
        if (fid === pid) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Self-parent frame ${fid}`);
        }
        frameResults.set(fid, { parent: pid, success: ev.success });
      }
    }

    // Detect cycles in frame graph
    for (const fid of frameResults.keys()) {
      const visitedInPath = new Set<string>();
      let curr: string | undefined = fid;
      while (curr && curr !== ROOT_FRAME) {
        if (visitedInPath.has(curr)) {
          throw new AdapterValidationError(
            'INVALID_FRAME_GRAPH',
            `Cycle detected in frame graph involving ${curr}`
          );
        }
        visitedInPath.add(curr);
        const node = frameResults.get(curr);
        curr = node ? node.parent : undefined;
      }
    }

    function isEffectiveSuccess(frameId: string): boolean {
      if (frameId === ROOT_FRAME) return true;
      let curr: string | undefined = frameId;
      while (curr && curr !== ROOT_FRAME) {
        const node = frameResults.get(curr);
        if (!node) {
          // No FrameResult in tx -> direct child of root, successful
          return true;
        }
        if (!node.success) {
          return false;
        }
        curr = node.parent;
      }
      return true;
    }

    // Drop events in failed frames
    const effectiveEvents: ParsedCatalogEvent[] = [];
    for (let i = 0; i < group.length; i++) {
      const ev = group[i];
      if (ev.type === 'FrameResult') continue; // FrameResult events are not legs
      if (isEffectiveSuccess(ev.frameId)) {
        effectiveEvents.push(ev);
      }
    }

    // Step 8 & Step 9: Rebase conversion & route continuations
    const latestRebaseIndex = new Map<string, bigint>();

    interface CandidatePredecessor {
      pool: string;
      protocol: string;
      recipient: string;
      tokenOut: string;
      consumed: boolean;
    }
    const candidatePredecessors: CandidatePredecessor[] = [];

    for (let i = 0; i < effectiveEvents.length; i++) {
      const ev = effectiveEvents[i];

      if (ev.type === 'RebaseIndex') {
        latestRebaseIndex.set(ev.token, ev.index);
        continue;
      }

      if (ev.type === 'FlashLoan') {
        const assetLower = ev.asset;
        const meta = normalizedTokens.get(assetLower);
        if (!meta) {
          throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${assetLower}`);
        }
        const price = normalizedPrices.get(assetLower);
        if (price === undefined) {
          throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${assetLower}`);
        }

        let amount = ev.amount;
        let premium = ev.premium;

        if (meta.rebasing === true) {
          const index = latestRebaseIndex.get(assetLower);
          if (index === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for ${assetLower}`,
              {
                txHash: ev.txHash,
                logIndex: ev.raw.logIndex,
                token: assetLower,
              }
            );
          }
          amount = (amount * index) / REBASE_SCALE;
          premium = (premium * index) / REBASE_SCALE;
        }

        const emitterEntry = normalizedRegistry.get(ev.emitter)!;
        const protocolKey = emitterEntry.protocol.toLowerCase();

        if (protocolFees[protocolKey] === undefined) {
          protocolFees[protocolKey] = 0n;
        }

        const feeUSD = convertUSD(premium, assetLower);
        protocolFees[protocolKey] += feeUSD;
        totalFeesUSD += feeUSD;
        continue;
      }

      if (ev.type === 'Swap') {
        const tokenInLower = ev.tokenIn;
        const tokenOutLower = ev.tokenOut;

        const metaIn = normalizedTokens.get(tokenInLower);
        if (!metaIn) {
          throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${tokenInLower}`);
        }

        const metaOut = normalizedTokens.get(tokenOutLower);
        if (!metaOut) {
          throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${tokenOutLower}`);
        }

        const priceIn = normalizedPrices.get(tokenInLower);
        if (priceIn === undefined) {
          throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${tokenInLower}`);
        }

        let amountIn = ev.amountIn;
        let amountOut = ev.amountOut;
        let feeAmount = ev.feeAmount;

        if (metaIn.rebasing === true) {
          const indexIn = latestRebaseIndex.get(tokenInLower);
          if (indexIn === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for ${tokenInLower}`,
              {
                txHash: ev.txHash,
                logIndex: ev.raw.logIndex,
                token: tokenInLower,
              }
            );
          }
          amountIn = (amountIn * indexIn) / REBASE_SCALE;
          feeAmount = (feeAmount * indexIn) / REBASE_SCALE;
        }

        if (metaOut.rebasing === true) {
          const indexOut = latestRebaseIndex.get(tokenOutLower);
          if (indexOut === undefined) {
            throw new AdapterValidationError(
              'MISSING_REBASE_INDEX',
              `Missing rebase index for ${tokenOutLower}`,
              {
                txHash: ev.txHash,
                logIndex: ev.raw.logIndex,
                token: tokenOutLower,
              }
            );
          }
          amountOut = (amountOut * indexOut) / REBASE_SCALE;
        }

        const poolEntry = normalizedRegistry.get(ev.pool)!;
        const protocolKey = poolEntry.protocol.toLowerCase();

        let isContinuation = false;
        for (let p = 0; p < candidatePredecessors.length; p++) {
          const pred = candidatePredecessors[p];
          if (
            !pred.consumed &&
            pred.recipient === ev.pool &&
            pred.protocol === protocolKey &&
            pred.tokenOut === tokenInLower
          ) {
            isContinuation = true;
            pred.consumed = true;
            break;
          }
        }

        candidatePredecessors.push({
          pool: ev.pool,
          protocol: protocolKey,
          recipient: ev.recipient,
          tokenOut: tokenOutLower,
          consumed: false,
        });

        // Step 10: Price and aggregate
        const volumeUSD = convertUSD(amountIn, tokenInLower);
        const swapFeeUSD = convertUSD(feeAmount, tokenInLower);

        if (poolVolumes[ev.pool] === undefined) {
          poolVolumes[ev.pool] = 0n;
        }
        poolVolumes[ev.pool] += volumeUSD;

        if (!isContinuation) {
          totalVolumeUSD += volumeUSD;
        }

        if (protocolFees[protocolKey] === undefined) {
          protocolFees[protocolKey] = 0n;
        }
        protocolFees[protocolKey] += swapFeeUSD;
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
