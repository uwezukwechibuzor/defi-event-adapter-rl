import { toEventSelector } from 'viem';
import { AdapterValidationError, type ErrorCode } from './errors.js';
import type { AdapterInput, AdapterResult } from './types.js';

const ROOT_FRAME = '0x' + '0'.repeat(64);

const SWAP_SIG = 'Swap(address,address,address,uint256,uint256,uint256,bytes32)';
const FLASH_LOAN_SIG = 'FlashLoan(address,address,uint256,uint256,bytes32)';
const REBASE_INDEX_SIG = 'RebaseIndex(address,uint256,bytes32)';
const FRAME_RESULT_SIG = 'FrameResult(bytes32,bytes32,bool)';

const SWAP_SELECTOR = toEventSelector(SWAP_SIG).toLowerCase();
const FLASH_LOAN_SELECTOR = toEventSelector(FLASH_LOAN_SIG).toLowerCase();
const REBASE_INDEX_SELECTOR = toEventSelector(REBASE_INDEX_SIG).toLowerCase();
const FRAME_RESULT_SELECTOR = toEventSelector(FRAME_RESULT_SIG).toLowerCase();

function throwError(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>
): never {
  let err: AdapterValidationError;
  try {
    err = new AdapterValidationError(code, message, details);
  } catch {
    err = new (AdapterValidationError as any)(code, details);
  }
  (err as any).code = code;
  if (details !== undefined) {
    (err as any).details = details;
  }
  throw err;
}

function isValidHex(hexStr: string, expectedChars: number): boolean {
  if (hexStr.length !== expectedChars) return false;
  if (!hexStr.startsWith('0x') && !hexStr.startsWith('0X')) return false;
  for (let i = 2; i < hexStr.length; i++) {
    const c = hexStr.charCodeAt(i);
    const isHex =
      (c >= 48 && c <= 57) || // 0-9
      (c >= 65 && c <= 70) || // A-F
      (c >= 97 && c <= 102);  // a-f
    if (!isHex) return false;
  }
  return true;
}

function isZeroPaddedAddressTopic(topic: string): boolean {
  for (let i = 2; i < 26; i++) {
    if (topic[i] !== '0') return false;
  }
  return true;
}

function extractAddressFromTopic(topic: string): string {
  return ('0x' + topic.slice(26)).toLowerCase();
}

function extractBytes32(hexWord: string): string {
  return ('0x' + hexWord).toLowerCase();
}

function parseUint256(hexWord: string): bigint {
  return BigInt('0x' + hexWord);
}

interface DecodedSwap {
  kind: 'swap';
  pool: string;
  protocol: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
  logIndexBig: bigint;
  txHash: string;
  logIndexRaw: number | bigint;
  decimalsIn?: bigint;
  consumed: boolean;
  isContinuation: boolean;
}

interface DecodedFlashLoan {
  kind: 'flash';
  emitter: string;
  protocol: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
  logIndexBig: bigint;
  txHash: string;
  logIndexRaw: number | bigint;
  decimalsAsset?: bigint;
}

interface DecodedRebaseIndex {
  kind: 'rebase';
  token: string;
  index: bigint;
  frameId: string;
  logIndexBig: bigint;
  txHash: string;
  logIndexRaw: number | bigint;
}

interface DecodedFrameResult {
  kind: 'frame';
  frameId: string;
  parentFrameId: string;
  success: boolean;
  logIndexBig: bigint;
  txHash: string;
  logIndexRaw: number | bigint;
}

type DecodedEvent = DecodedSwap | DecodedFlashLoan | DecodedRebaseIndex | DecodedFrameResult;

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // §3 Step 1: Validate input shape
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throwError('INVALID_INPUT', 'Input must be a non-null object');
  }
  if (!Array.isArray(input.events)) {
    throwError('INVALID_INPUT', 'input.events must be an array');
  }
  if (!input.prices || typeof input.prices !== 'object' || Array.isArray(input.prices)) {
    throwError('INVALID_INPUT', 'input.prices must be an object');
  }
  if (!input.tokens || typeof input.tokens !== 'object' || Array.isArray(input.tokens)) {
    throwError('INVALID_INPUT', 'input.tokens must be an object');
  }
  if (!input.registry || typeof input.registry !== 'object' || Array.isArray(input.registry)) {
    throwError('INVALID_INPUT', 'input.registry must be an object');
  }

  // Prices: must be bigint >= 0n
  const normalizedPrices = new Map<string, bigint>();
  for (const [key, val] of Object.entries(input.prices)) {
    if (typeof val !== 'bigint' || val < 0n) {
      throwError('INVALID_INPUT', `Price for ${key} must be a bigint >= 0n`);
    }
    normalizedPrices.set(key.toLowerCase(), val);
  }

  // Tokens: decimals must be integer in 0..77
  const normalizedTokens = new Map<string, { decimals: bigint; rebasing: boolean }>();
  for (const [key, val] of Object.entries(input.tokens)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throwError('INVALID_INPUT', `Token meta for ${key} must be an object`);
    }
    let decBig: bigint;
    if (typeof val.decimals === 'number') {
      if (!Number.isInteger(val.decimals) || val.decimals < 0 || val.decimals > 77) {
        throwError('INVALID_INPUT', `Token decimals for ${key} must be an integer in 0..77`);
      }
      decBig = BigInt(val.decimals);
    } else if (typeof (val as any).decimals === 'bigint') {
      const d = (val as any).decimals;
      if (d < 0n || d > 77n) {
        throwError('INVALID_INPUT', `Token decimals for ${key} must be an integer in 0..77`);
      }
      decBig = d;
    } else {
      throwError('INVALID_INPUT', `Token decimals for ${key} must be an integer in 0..77`);
    }
    normalizedTokens.set(key.toLowerCase(), {
      decimals: decBig,
      rebasing: val.rebasing === true,
    });
  }

  // Registry validation
  const normalizedRegistry = new Map<string, { protocol: string; kind: string }>();
  for (const [key, val] of Object.entries(input.registry)) {
    if (
      !val ||
      typeof val !== 'object' ||
      Array.isArray(val) ||
      typeof val.protocol !== 'string' ||
      typeof val.kind !== 'string'
    ) {
      throwError('INVALID_INPUT', `Registry entry for ${key} is invalid`);
    }
    normalizedRegistry.set(key.toLowerCase(), {
      protocol: val.protocol.toLowerCase(),
      kind: val.kind,
    });
  }

  // Validate raw event shapes
  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object') {
      throwError('INVALID_INPUT', 'Event must be a non-null object');
    }
    if (typeof ev.txHash !== 'string') {
      throwError('INVALID_INPUT', 'Event txHash must be a string');
    }
    if (typeof ev.logIndex !== 'number' && typeof ev.logIndex !== 'bigint') {
      throwError('INVALID_INPUT', 'Event logIndex must be a number or bigint');
    }
    if (typeof ev.logIndex === 'number' && (!Number.isInteger(ev.logIndex) || ev.logIndex < 0)) {
      throwError('INVALID_INPUT', 'Event logIndex must be a non-negative integer');
    }
    if (typeof ev.logIndex === 'bigint' && ev.logIndex < 0n) {
      throwError('INVALID_INPUT', 'Event logIndex must be non-negative');
    }
    if (typeof ev.address !== 'string') {
      throwError('INVALID_INPUT', 'Event address must be a string');
    }
    if (!Array.isArray(ev.topics)) {
      throwError('INVALID_INPUT', 'Event topics must be an array');
    }
    if (typeof ev.data !== 'string') {
      throwError('INVALID_INPUT', 'Event data must be a string');
    }
  }

  // §3 Step 2: Drop removed events
  const unremoved = input.events.filter(e => e.removed !== true);

  // §3 Step 3: Deduplicate
  interface DedupEntry {
    ev: typeof input.events[0];
    txHashLower: string;
    logIndexBig: bigint;
    addressLower: string;
    topicsLower: string[];
    dataLower: string;
  }
  const dedupMap = new Map<string, DedupEntry>();

  for (const ev of unremoved) {
    const txHashLower = ev.txHash.toLowerCase();
    const logIndexBig = BigInt(ev.logIndex);
    const key = `${txHashLower}:${logIndexBig.toString()}`;

    const addressLower = ev.address.toLowerCase();
    const topicsLower = ev.topics.map(t => (typeof t === 'string' ? t.toLowerCase() : ''));
    const dataLower = ev.data.toLowerCase();

    const existing = dedupMap.get(key);
    if (existing) {
      const sameAddress = existing.addressLower === addressLower;
      const sameData = existing.dataLower === dataLower;
      const sameTopics =
        existing.topicsLower.length === topicsLower.length &&
        existing.topicsLower.every((t, i) => t === topicsLower[i]);

      if (!sameAddress || !sameData || !sameTopics) {
        throwError(
          'DUPLICATE_EVENT_CONFLICT',
          `Duplicate event conflict at ${ev.txHash}:${ev.logIndex}`,
          { txHash: ev.txHash, logIndex: ev.logIndex }
        );
      }
    } else {
      dedupMap.set(key, {
        ev,
        txHashLower,
        logIndexBig,
        addressLower,
        topicsLower,
        dataLower,
      });
    }
  }

  // §3 Step 4: Filter by registry and topic0
  interface FilteredEvent {
    entry: DedupEntry;
    catalogKind: 'swap' | 'flash' | 'rebase' | 'frame';
    reg: { protocol: string; kind: string };
  }
  const filteredEvents: FilteredEvent[] = [];

  for (const item of dedupMap.values()) {
    const reg = normalizedRegistry.get(item.addressLower);
    if (!reg) continue; // unregistered emitter -> ignore
    if (item.topicsLower.length === 0) continue; // no topic0 -> ignore

    const topic0 = item.topicsLower[0];
    if (topic0 === SWAP_SELECTOR) {
      if (reg.kind !== 'dex-pool') continue;
      filteredEvents.push({ entry: item, catalogKind: 'swap', reg });
    } else if (topic0 === FLASH_LOAN_SELECTOR) {
      if (reg.kind !== 'lending-pool') continue;
      filteredEvents.push({ entry: item, catalogKind: 'flash', reg });
    } else if (topic0 === REBASE_INDEX_SELECTOR) {
      filteredEvents.push({ entry: item, catalogKind: 'rebase', reg });
    } else if (topic0 === FRAME_RESULT_SELECTOR) {
      filteredEvents.push({ entry: item, catalogKind: 'frame', reg });
    }
  }

  // §3 Step 5: Validate layout & Decode
  const decodedEvents: DecodedEvent[] = [];

  for (const { entry, catalogKind, reg } of filteredEvents) {
    const { ev, txHashLower, logIndexBig } = entry;
    const details = { txHash: ev.txHash, logIndex: ev.logIndex };

    let expectedTopicCount = 0;
    let expectedWordCount = 0;

    if (catalogKind === 'swap') {
      expectedTopicCount = 4;
      expectedWordCount = 4;
    } else if (catalogKind === 'flash') {
      expectedTopicCount = 3;
      expectedWordCount = 3;
    } else if (catalogKind === 'rebase') {
      expectedTopicCount = 2;
      expectedWordCount = 2;
    } else if (catalogKind === 'frame') {
      expectedTopicCount = 3;
      expectedWordCount = 1;
    }

    if (ev.topics.length !== expectedTopicCount) {
      throwError('MALFORMED_EVENT', 'Incorrect topic count', details);
    }

    for (let i = 0; i < ev.topics.length; i++) {
      const top = ev.topics[i];
      if (typeof top !== 'string' || !isValidHex(top, 66)) {
        throwError('MALFORMED_EVENT', 'Invalid topic hex', details);
      }
    }

    const expectedDataLen = 2 + 64 * expectedWordCount;
    if (typeof ev.data !== 'string' || !isValidHex(ev.data, expectedDataLen)) {
      throwError('MALFORMED_EVENT', 'Invalid data length or hex', details);
    }

    // Address topic left-padding validation
    if (catalogKind === 'swap') {
      if (
        !isZeroPaddedAddressTopic(ev.topics[1]) ||
        !isZeroPaddedAddressTopic(ev.topics[2]) ||
        !isZeroPaddedAddressTopic(ev.topics[3])
      ) {
        throwError('MALFORMED_EVENT', 'Address topic not zero padded', details);
      }
    } else if (catalogKind === 'flash') {
      if (
        !isZeroPaddedAddressTopic(ev.topics[1]) ||
        !isZeroPaddedAddressTopic(ev.topics[2])
      ) {
        throwError('MALFORMED_EVENT', 'Address topic not zero padded', details);
      }
    } else if (catalogKind === 'rebase') {
      if (!isZeroPaddedAddressTopic(ev.topics[1])) {
        throwError('MALFORMED_EVENT', 'Address topic not zero padded', details);
      }
    }

    // Bool data word validation for FrameResult
    if (catalogKind === 'frame') {
      const boolWord = ev.data.slice(2, 66);
      const isZero = boolWord === '0'.repeat(64);
      const isOne = boolWord === '0'.repeat(63) + '1';
      if (!isZero && !isOne) {
        throwError('MALFORMED_EVENT', 'Bool data word must be 0 or 1', details);
      }
    }

    // Decode event fields
    const dataHex = ev.data.slice(2);
    if (catalogKind === 'swap') {
      decodedEvents.push({
        kind: 'swap',
        pool: entry.addressLower,
        protocol: reg.protocol,
        tokenIn: extractAddressFromTopic(ev.topics[1]),
        tokenOut: extractAddressFromTopic(ev.topics[2]),
        recipient: extractAddressFromTopic(ev.topics[3]),
        amountIn: parseUint256(dataHex.slice(0, 64)),
        amountOut: parseUint256(dataHex.slice(64, 128)),
        feeAmount: parseUint256(dataHex.slice(128, 192)),
        frameId: extractBytes32(dataHex.slice(192, 258)),
        logIndexBig,
        txHash: txHashLower,
        logIndexRaw: ev.logIndex,
        consumed: false,
        isContinuation: false,
      });
    } else if (catalogKind === 'flash') {
      decodedEvents.push({
        kind: 'flash',
        emitter: entry.addressLower,
        protocol: reg.protocol,
        receiver: extractAddressFromTopic(ev.topics[1]),
        asset: extractAddressFromTopic(ev.topics[2]),
        amount: parseUint256(dataHex.slice(0, 64)),
        premium: parseUint256(dataHex.slice(64, 128)),
        frameId: extractBytes32(dataHex.slice(128, 192)),
        logIndexBig,
        txHash: txHashLower,
        logIndexRaw: ev.logIndex,
      });
    } else if (catalogKind === 'rebase') {
      decodedEvents.push({
        kind: 'rebase',
        token: extractAddressFromTopic(ev.topics[1]),
        index: parseUint256(dataHex.slice(0, 64)),
        frameId: extractBytes32(dataHex.slice(64, 128)),
        logIndexBig,
        txHash: txHashLower,
        logIndexRaw: ev.logIndex,
      });
    } else if (catalogKind === 'frame') {
      decodedEvents.push({
        kind: 'frame',
        frameId: ev.topics[1].toLowerCase(),
        parentFrameId: ev.topics[2].toLowerCase(),
        success: dataHex.slice(0, 64) === '0'.repeat(63) + '1',
        logIndexBig,
        txHash: txHashLower,
        logIndexRaw: ev.logIndex,
      });
    }
  }

  // §3 Step 6: Group and order by tx
  const txGroups = new Map<string, DecodedEvent[]>();
  for (const ev of decodedEvents) {
    let group = txGroups.get(ev.txHash);
    if (!group) {
      group = [];
      txGroups.set(ev.txHash, group);
    }
    group.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) =>
      a.logIndexBig < b.logIndexBig ? -1 : a.logIndexBig > b.logIndexBig ? 1 : 0
    );
  }

  // Result accumulators
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Process transaction groups
  for (const [txHash, group] of txGroups.entries()) {
    // §3 Step 7: Resolve frames
    const parentMap = new Map<string, string>();
    const successMap = new Map<string, boolean>();

    for (const ev of group) {
      if (ev.kind === 'frame') {
        const { frameId, parentFrameId, success } = ev;
        if (frameId === parentFrameId) {
          throwError('INVALID_FRAME_GRAPH', 'Self-referencing parent frame', {
            txHash,
            frameId,
          });
        }
        if (parentMap.has(frameId)) {
          throwError('INVALID_FRAME_GRAPH', 'Duplicate FrameResult for frameId', {
            txHash,
            frameId,
          });
        }
        parentMap.set(frameId, parentFrameId);
        successMap.set(frameId, success);
      }
    }

    // Cycle detection on frame graph
    const visitState = new Map<string, number>(); // 1: visiting, 2: visited
    function detectCycle(node: string) {
      if (node === ROOT_FRAME) return;
      const s = visitState.get(node) ?? 0;
      if (s === 1) {
        throwError('INVALID_FRAME_GRAPH', 'Cycle detected in frame graph', { txHash });
      }
      if (s === 2) return;

      visitState.set(node, 1);
      const parent = parentMap.get(node);
      if (parent !== undefined) {
        detectCycle(parent);
      }
      visitState.set(node, 2);
    }

    for (const fId of parentMap.keys()) {
      detectCycle(fId);
    }

    function isEffectiveSuccess(frameId: string): boolean {
      let curr = frameId.toLowerCase();
      while (curr !== ROOT_FRAME) {
        if (!parentMap.has(curr)) {
          return true; // No FrameResult in tx -> direct child of root, succeeds
        }
        if (!successMap.get(curr)) {
          return false;
        }
        curr = parentMap.get(curr)!;
      }
      return true;
    }

    // Drop failed-frame events
    const successfulEvents = group.filter(ev => {
      if (ev.kind === 'frame') return false; // FrameResult done
      return isEffectiveSuccess(ev.frameId);
    });

    // §3 Step 8: Convert rebasing amounts
    const validRebaseIndexes = successfulEvents.filter(
      (ev): ev is DecodedRebaseIndex => ev.kind === 'rebase'
    );

    function getRebaseIndex(token: string, logIndexBig: bigint, logIndexRaw: number | bigint): bigint {
      let latestIndex: bigint | null = null;
      let latestLogIndex: bigint | null = null;

      for (const r of validRebaseIndexes) {
        if (r.token === token && r.logIndexBig < logIndexBig) {
          if (latestLogIndex === null || r.logIndexBig > latestLogIndex) {
            latestLogIndex = r.logIndexBig;
            latestIndex = r.index;
          }
        }
      }

      if (latestIndex === null) {
        throwError('MISSING_REBASE_INDEX', `Missing rebase index for ${token}`, {
          txHash,
          logIndex: logIndexRaw,
          token,
        });
      }
      return latestIndex;
    }

    for (const ev of successfulEvents) {
      if (ev.kind === 'swap') {
        const metaIn = normalizedTokens.get(ev.tokenIn);
        if (!metaIn) {
          throwError('MISSING_TOKEN_META', `Missing token meta for ${ev.tokenIn}`, {
            token: ev.tokenIn,
            txHash,
            logIndex: ev.logIndexRaw,
          });
        }
        const metaOut = normalizedTokens.get(ev.tokenOut);
        if (!metaOut) {
          throwError('MISSING_TOKEN_META', `Missing token meta for ${ev.tokenOut}`, {
            token: ev.tokenOut,
            txHash,
            logIndex: ev.logIndexRaw,
          });
        }
        ev.decimalsIn = metaIn.decimals;

        if (metaIn.rebasing) {
          const indexIn = getRebaseIndex(ev.tokenIn, ev.logIndexBig, ev.logIndexRaw);
          ev.amountIn = (ev.amountIn * indexIn) / 10n ** 27n;
          ev.feeAmount = (ev.feeAmount * indexIn) / 10n ** 27n;
        }

        if (metaOut.rebasing) {
          const indexOut = getRebaseIndex(ev.tokenOut, ev.logIndexBig, ev.logIndexRaw);
          ev.amountOut = (ev.amountOut * indexOut) / 10n ** 27n;
        }
      } else if (ev.kind === 'flash') {
        const metaAsset = normalizedTokens.get(ev.asset);
        if (!metaAsset) {
          throwError('MISSING_TOKEN_META', `Missing token meta for ${ev.asset}`, {
            token: ev.asset,
            txHash,
            logIndex: ev.logIndexRaw,
          });
        }
        ev.decimalsAsset = metaAsset.decimals;

        if (metaAsset.rebasing) {
          const indexAsset = getRebaseIndex(ev.asset, ev.logIndexBig, ev.logIndexRaw);
          ev.amount = (ev.amount * indexAsset) / 10n ** 27n;
          ev.premium = (ev.premium * indexAsset) / 10n ** 27n;
        }
      }
    }

    // §3 Step 9: Detect route continuations
    const swaps = successfulEvents.filter((ev): ev is DecodedSwap => ev.kind === 'swap');
    for (let i = 0; i < swaps.length; i++) {
      const current = swaps[i];
      for (let j = i - 1; j >= 0; j--) {
        const prev = swaps[j];
        if (
          !prev.consumed &&
          prev.recipient === current.pool &&
          prev.tokenOut === current.tokenIn &&
          prev.protocol === current.protocol
        ) {
          prev.consumed = true;
          current.isContinuation = true;
          break;
        }
      }
    }

    // §3 Step 10: Price and aggregate
    for (const ev of successfulEvents) {
      if (ev.kind === 'swap') {
        if (protocolFees[ev.protocol] === undefined) {
          protocolFees[ev.protocol] = 0n;
        }
        if (poolVolumes[ev.pool] === undefined) {
          poolVolumes[ev.pool] = 0n;
        }

        const priceIn = normalizedPrices.get(ev.tokenIn);
        if (priceIn === undefined) {
          throwError('MISSING_PRICE', `Missing price for ${ev.tokenIn}`, {
            token: ev.tokenIn,
            txHash,
            logIndex: ev.logIndexRaw,
          });
        }

        const divisorIn = 10n ** ev.decimalsIn!;
        const swapVolumeUSD = (ev.amountIn * priceIn) / divisorIn;
        const swapFeeUSD = (ev.feeAmount * priceIn) / divisorIn;

        poolVolumes[ev.pool] += swapVolumeUSD;
        if (!ev.isContinuation) {
          totalVolumeUSD += swapVolumeUSD;
        }
        totalFeesUSD += swapFeeUSD;
        protocolFees[ev.protocol] += swapFeeUSD;
      } else if (ev.kind === 'flash') {
        if (protocolFees[ev.protocol] === undefined) {
          protocolFees[ev.protocol] = 0n;
        }

        const priceAsset = normalizedPrices.get(ev.asset);
        if (priceAsset === undefined) {
          throwError('MISSING_PRICE', `Missing price for ${ev.asset}`, {
            token: ev.asset,
            txHash,
            logIndex: ev.logIndexRaw,
          });
        }

        const divisorAsset = 10n ** ev.decimalsAsset!;
        const flashFeeUSD = (ev.premium * priceAsset) / divisorAsset;

        totalFeesUSD += flashFeeUSD;
        protocolFees[ev.protocol] += flashFeeUSD;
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
