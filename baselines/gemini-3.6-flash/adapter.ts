import { toEventSelector } from 'viem';
import { AdapterInput, AdapterResult } from './types.js';
import { AdapterValidationError } from './errors.js';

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

const ROOT_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

function isHex(str: string, expectedLen: number): boolean {
  if (typeof str !== 'string') return false;
  if (!str.startsWith('0x') && !str.startsWith('0X')) return false;
  if (str.length !== 2 + expectedLen) return false;
  for (let i = 2; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (
      !(c >= 48 && c <= 57) && // 0-9
      !(c >= 65 && c <= 70) && // A-F
      !(c >= 97 && c <= 102)   // a-f
    ) {
      return false;
    }
  }
  return true;
}

function isValidAddressTopic(topic: string): boolean {
  if (!isHex(topic, 64)) return false;
  return topic.slice(2, 26) === '000000000000000000000000';
}

function extractAddress(topic: string): string {
  return ('0x' + topic.slice(26)).toLowerCase();
}

interface NormalizedEvent {
  address: string;
  topics: string[];
  data: string;
  txHash: string;
  logIndex: bigint;
  raw: any;
}

type EventKind = 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult';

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
  raw: any;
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
  raw: any;
}

interface ParsedRebaseIndex {
  kind: 'RebaseIndex';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  token: string;
  index: bigint;
  frameId: string;
  raw: any;
}

interface ParsedFrameResult {
  kind: 'FrameResult';
  emitter: string;
  txHash: string;
  logIndex: bigint;
  frameId: string;
  parentFrameId: string;
  success: boolean;
  raw: any;
}

type ParsedEvent = ParsedSwap | ParsedFlashLoan | ParsedRebaseIndex | ParsedFrameResult;

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate input shape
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
  const lowerPrices = new Map<string, bigint>();
  for (const [k, v] of Object.entries(input.prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Price for ${k} must be a non-negative bigint`);
    }
    lowerPrices.set(k.toLowerCase(), v);
  }

  // Validate tokens
  const lowerTokens = new Map<string, { decimals: number; rebasing?: boolean }>();
  for (const [k, v] of Object.entries(input.tokens)) {
    if (!v || typeof v !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', `Token meta for ${k} must be an object`);
    }
    const dec = (v as any).decimals;
    if (typeof dec !== 'number' || !Number.isInteger(dec) || dec < 0 || dec > 77) {
      throw new AdapterValidationError('INVALID_INPUT', `Decimals for ${k} must be an integer in 0..77`);
    }
    lowerTokens.set(k.toLowerCase(), {
      decimals: dec,
      rebasing: (v as any).rebasing,
    });
  }

  // Validate registry
  const lowerRegistry = new Map<string, { protocol: string; kind: string }>();
  for (const [k, v] of Object.entries(input.registry)) {
    if (!v || typeof v !== 'object' || typeof (v as any).protocol !== 'string' || typeof (v as any).kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Registry entry for ${k} is invalid`);
    }
    lowerRegistry.set(k.toLowerCase(), {
      protocol: (v as any).protocol.toLowerCase(),
      kind: (v as any).kind,
    });
  }

  // Step 2: Drop removed events
  const activeEvents: any[] = [];
  for (const rawEv of input.events) {
    if (!rawEv || typeof rawEv !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event must be an object');
    }
    if (rawEv.removed === true) {
      continue;
    }
    if (
      rawEv.txHash === undefined ||
      rawEv.logIndex === undefined ||
      !rawEv.address ||
      !Array.isArray(rawEv.topics) ||
      typeof rawEv.data !== 'string'
    ) {
      throw new AdapterValidationError('INVALID_INPUT', 'Malformed raw event structure');
    }
    activeEvents.push(rawEv);
  }

  // Step 3: Deduplicate on (lower(txHash), logIndex)
  const dedupMap = new Map<string, NormalizedEvent>();
  for (const rawEv of activeEvents) {
    const txHash = String(rawEv.txHash).toLowerCase();
    let logIndex: bigint;
    try {
      logIndex = BigInt(rawEv.logIndex);
    } catch {
      throw new AdapterValidationError('INVALID_INPUT', 'logIndex must be convertable to bigint');
    }

    const norm: NormalizedEvent = {
      address: String(rawEv.address).toLowerCase(),
      topics: rawEv.topics.map((t: any) => String(t).toLowerCase()),
      data: String(rawEv.data).toLowerCase(),
      txHash,
      logIndex,
      raw: rawEv,
    };

    const key = `${txHash}:${logIndex.toString()}`;
    if (dedupMap.has(key)) {
      const existing = dedupMap.get(key)!;
      const isIdentical =
        existing.address === norm.address &&
        existing.data === norm.data &&
        existing.topics.length === norm.topics.length &&
        existing.topics.every((t, i) => t === norm.topics[i]);

      if (!isIdentical) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Conflicting duplicate event at ${key}`);
      }
    } else {
      dedupMap.set(key, norm);
    }
  }

  // Step 4 & 5: Filter by registry and topic0, then validate layout
  const validatedEvents: ParsedEvent[] = [];

  for (const norm of dedupMap.values()) {
    const reg = lowerRegistry.get(norm.address);
    if (!reg) {
      continue; // Emitter address not in registry
    }

    if (norm.topics.length === 0) {
      continue;
    }

    const topic0 = norm.topics[0];

    let eventKind: EventKind | null = null;
    if (topic0 === SWAP_TOPIC0) {
      if (reg.kind === 'dex-pool') eventKind = 'Swap';
    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      if (reg.kind === 'lending-pool') eventKind = 'FlashLoan';
    } else if (topic0 === REBASE_INDEX_TOPIC0) {
      eventKind = 'RebaseIndex';
    } else if (topic0 === FRAME_RESULT_TOPIC0) {
      eventKind = 'FrameResult';
    }

    if (!eventKind) {
      continue; // Mismatched emitter kind or unknown topic0
    }

    // Step 5 layout validation
    const details = { txHash: norm.raw.txHash, logIndex: norm.raw.logIndex };

    if (eventKind === 'Swap') {
      if (norm.topics.length !== 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap requires 4 topics', details);
      }
      if (!isHex(norm.data, 256)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap data length must be 258 hex chars', details);
      }
      if (!norm.topics.every((t) => isHex(t, 64))) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap topics must be 32-byte hex', details);
      }
      if (
        !isValidAddressTopic(norm.topics[1]) ||
        !isValidAddressTopic(norm.topics[2]) ||
        !isValidAddressTopic(norm.topics[3])
      ) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap address topics must have high 12 bytes zero', details);
      }

      validatedEvents.push({
        kind: 'Swap',
        emitter: norm.address,
        txHash: norm.txHash,
        logIndex: norm.logIndex,
        tokenIn: extractAddress(norm.topics[1]),
        tokenOut: extractAddress(norm.topics[2]),
        recipient: extractAddress(norm.topics[3]),
        amountIn: BigInt('0x' + norm.data.slice(2, 66)),
        amountOut: BigInt('0x' + norm.data.slice(66, 130)),
        feeAmount: BigInt('0x' + norm.data.slice(130, 194)),
        frameId: '0x' + norm.data.slice(194, 258),
        raw: norm.raw,
      });
    } else if (eventKind === 'FlashLoan') {
      if (norm.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan requires 3 topics', details);
      }
      if (!isHex(norm.data, 192)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan data length must be 194 hex chars', details);
      }
      if (!norm.topics.every((t) => isHex(t, 64))) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan topics must be 32-byte hex', details);
      }
      if (!isValidAddressTopic(norm.topics[1]) || !isValidAddressTopic(norm.topics[2])) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan address topics must have high 12 bytes zero', details);
      }

      validatedEvents.push({
        kind: 'FlashLoan',
        emitter: norm.address,
        txHash: norm.txHash,
        logIndex: norm.logIndex,
        receiver: extractAddress(norm.topics[1]),
        asset: extractAddress(norm.topics[2]),
        amount: BigInt('0x' + norm.data.slice(2, 66)),
        premium: BigInt('0x' + norm.data.slice(66, 130)),
        frameId: '0x' + norm.data.slice(130, 194),
        raw: norm.raw,
      });
    } else if (eventKind === 'RebaseIndex') {
      if (norm.topics.length !== 2) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex requires 2 topics', details);
      }
      if (!isHex(norm.data, 128)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex data length must be 130 hex chars', details);
      }
      if (!norm.topics.every((t) => isHex(t, 64))) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex topics must be 32-byte hex', details);
      }
      if (!isValidAddressTopic(norm.topics[1])) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex address topic must have high 12 bytes zero', details);
      }

      validatedEvents.push({
        kind: 'RebaseIndex',
        emitter: norm.address,
        txHash: norm.txHash,
        logIndex: norm.logIndex,
        token: extractAddress(norm.topics[1]),
        index: BigInt('0x' + norm.data.slice(2, 66)),
        frameId: '0x' + norm.data.slice(66, 130),
        raw: norm.raw,
      });
    } else if (eventKind === 'FrameResult') {
      if (norm.topics.length !== 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult requires 3 topics', details);
      }
      if (!isHex(norm.data, 64)) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult data length must be 66 hex chars', details);
      }
      if (!norm.topics.every((t) => isHex(t, 64))) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult topics must be 32-byte hex', details);
      }

      const boolWord = norm.data.slice(2);
      if (
        boolWord !== '0000000000000000000000000000000000000000000000000000000000000000' &&
        boolWord !== '0000000000000000000000000000000000000000000000000000000000000001'
      ) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult success bool word must be 0 or 1', details);
      }

      validatedEvents.push({
        kind: 'FrameResult',
        emitter: norm.address,
        txHash: norm.txHash,
        logIndex: norm.logIndex,
        frameId: norm.topics[1],
        parentFrameId: norm.topics[2],
        success: boolWord === '0000000000000000000000000000000000000000000000000000000000000001',
        raw: norm.raw,
      });
    }
  }

  // Step 6: Group and order by tx Hash
  const txGroups = new Map<string, ParsedEvent[]>();
  for (const ev of validatedEvents) {
    let group = txGroups.get(ev.txHash);
    if (!group) {
      group = [];
      txGroups.set(ev.txHash, group);
    }
    group.push(ev);
  }

  for (const group of txGroups.values()) {
    group.sort((a, b) => (a.logIndex < b.logIndex ? -1 : a.logIndex > b.logIndex ? 1 : 0));
  }

  // Step 7: Resolve frame graph per transaction
  const successfulEvents: ParsedEvent[] = [];

  for (const [txHash, eventsInTx] of txGroups.entries()) {
    const frameResultMap = new Map<string, { parentFrameId: string; success: boolean }>();

    for (const ev of eventsInTx) {
      if (ev.kind === 'FrameResult') {
        if (frameResultMap.has(ev.frameId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for frame ${ev.frameId} in tx ${txHash}`);
        }
        if (ev.frameId === ev.parentFrameId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Self-referencing frame ${ev.frameId} in tx ${txHash}`);
        }
        frameResultMap.set(ev.frameId, {
          parentFrameId: ev.parentFrameId,
          success: ev.success,
        });
      }
    }

    // Cycle check
    for (const fId of frameResultMap.keys()) {
      let curr = fId;
      const visited = new Set<string>();
      while (curr !== ROOT_FRAME) {
        if (visited.has(curr)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Cycle detected in frame graph for tx ${txHash}`);
        }
        visited.add(curr);
        const res = frameResultMap.get(curr);
        if (!res) break;
        curr = res.parentFrameId;
      }
    }

    const isFrameSuccessful = (fId: string): boolean => {
      if (fId === ROOT_FRAME) return true;
      let curr = fId;
      while (curr !== ROOT_FRAME) {
        const res = frameResultMap.get(curr);
        if (!res) return true;
        if (!res.success) return false;
        curr = res.parentFrameId;
      }
      return true;
    };

    for (const ev of eventsInTx) {
      if (ev.kind === 'FrameResult') continue;
      if (isFrameSuccessful(ev.frameId)) {
        successfulEvents.push(ev);
      }
    }
  }

  // Step 8: Convert rebasing amounts per transaction
  const successfulTxGroups = new Map<string, ParsedEvent[]>();
  for (const ev of successfulEvents) {
    let group = successfulTxGroups.get(ev.txHash);
    if (!group) {
      group = [];
      successfulTxGroups.set(ev.txHash, group);
    }
    group.push(ev);
  }

  const convertedEvents: (ParsedSwap | ParsedFlashLoan)[] = [];

  for (const eventsInTx of successfulTxGroups.values()) {
    const latestRebaseMap = new Map<string, bigint>();

    for (const ev of eventsInTx) {
      if (ev.kind === 'RebaseIndex') {
        latestRebaseMap.set(ev.token, ev.index);
      } else if (ev.kind === 'Swap') {
        const swap = { ...ev };
        const metaIn = lowerTokens.get(swap.tokenIn);
        if (metaIn?.rebasing === true) {
          const idx = latestRebaseMap.get(swap.tokenIn);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for ${swap.tokenIn}`, {
              txHash: swap.raw.txHash,
              logIndex: swap.raw.logIndex,
              token: swap.tokenIn,
            });
          }
          swap.amountIn = (swap.amountIn * idx) / 10n ** 27n;
          swap.feeAmount = (swap.feeAmount * idx) / 10n ** 27n;
        }

        const metaOut = lowerTokens.get(swap.tokenOut);
        if (metaOut?.rebasing === true) {
          const idx = latestRebaseMap.get(swap.tokenOut);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for ${swap.tokenOut}`, {
              txHash: swap.raw.txHash,
              logIndex: swap.raw.logIndex,
              token: swap.tokenOut,
            });
          }
          swap.amountOut = (swap.amountOut * idx) / 10n ** 27n;
        }

        convertedEvents.push(swap);
      } else if (ev.kind === 'FlashLoan') {
        const fl = { ...ev };
        const metaAsset = lowerTokens.get(fl.asset);
        if (metaAsset?.rebasing === true) {
          const idx = latestRebaseMap.get(fl.asset);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for ${fl.asset}`, {
              txHash: fl.raw.txHash,
              logIndex: fl.raw.logIndex,
              token: fl.asset,
            });
          }
          fl.amount = (fl.amount * idx) / 10n ** 27n;
          fl.premium = (fl.premium * idx) / 10n ** 27n;
        }

        convertedEvents.push(fl);
      }
    }
  }

  // Step 9 & 10: Multi-hop route detection, pricing & aggregation
  const finalTxGroups = new Map<string, (ParsedSwap | ParsedFlashLoan)[]>();
  for (const ev of convertedEvents) {
    let group = finalTxGroups.get(ev.txHash);
    if (!group) {
      group = [];
      finalTxGroups.set(ev.txHash, group);
    }
    group.push(ev);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  const computeUSD = (amount: bigint, token: string): bigint => {
    const meta = lowerTokens.get(token);
    if (!meta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for ${token}`, { token });
    }
    const price = lowerPrices.get(token);
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${token}`, { token });
    }
    return (amount * price) / 10n ** BigInt(meta.decimals);
  };

  for (const eventsInTx of finalTxGroups.values()) {
    interface SwapCandidate {
      emitter: string;
      recipient: string;
      protocol: string;
      tokenOut: string;
      consumed: boolean;
    }

    const availablePredecessors: SwapCandidate[] = [];

    for (const ev of eventsInTx) {
      if (ev.kind === 'Swap') {
        const emitter = ev.emitter;
        const protocol = lowerRegistry.get(emitter)!.protocol;
        const tokenIn = ev.tokenIn;
        const tokenOut = ev.tokenOut;

        let isContinuation = false;
        for (const pred of availablePredecessors) {
          if (!pred.consumed && pred.recipient === emitter && pred.protocol === protocol && pred.tokenOut === tokenIn) {
            pred.consumed = true;
            isContinuation = true;
            break;
          }
        }

        availablePredecessors.push({
          emitter,
          recipient: ev.recipient,
          protocol,
          tokenOut,
          consumed: false,
        });

        const volUSD = computeUSD(ev.amountIn, tokenIn);
        const feeUSD = computeUSD(ev.feeAmount, tokenIn);

        poolVolumes[emitter] = (poolVolumes[emitter] || 0n) + volUSD;

        if (!isContinuation) {
          totalVolumeUSD += volUSD;
        }

        protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;
        totalFeesUSD += feeUSD;
      } else if (ev.kind === 'FlashLoan') {
        const emitter = ev.emitter;
        const protocol = lowerRegistry.get(emitter)!.protocol;
        const asset = ev.asset;

        const feeUSD = computeUSD(ev.premium, asset);

        protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;
        totalFeesUSD += feeUSD;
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
