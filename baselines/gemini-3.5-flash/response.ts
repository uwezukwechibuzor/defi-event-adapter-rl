import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, EventLog } from './types.js';

const ROOT_FRAME_ID = '0x0000000000000000000000000000000000000000000000000000000000000000';

const SWAP_TOPIC0 = toEventSelector(
  'Swap(address,address,address,uint256,uint256,uint256,bytes32)'
).toLowerCase();

const FLASHLOAN_TOPIC0 = toEventSelector(
  'FlashLoan(address,address,uint256,uint256,bytes32)'
).toLowerCase();

const REBASEINDEX_TOPIC0 = toEventSelector(
  'RebaseIndex(address,uint256,bytes32)'
).toLowerCase();

const FRAMERESULT_TOPIC0 = toEventSelector(
  'FrameResult(bytes32,bytes32,bool)'
).toLowerCase();

interface DecodedSwap {
  type: 'swap';
  ev: EventLog;
  logIndex: bigint;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  isContinuation?: boolean;
}

interface DecodedFlashLoan {
  type: 'flashloan';
  ev: EventLog;
  logIndex: bigint;
  pool: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
}

function areEventsEqual(e1: EventLog, e2: EventLog): boolean {
  if (e1.address.toLowerCase() !== e2.address.toLowerCase()) return false;
  if (e1.data.toLowerCase() !== e2.data.toLowerCase()) return false;
  if (e1.topics.length !== e2.topics.length) return false;
  for (let i = 0; i < e1.topics.length; i++) {
    if (e1.topics[i].toLowerCase() !== e2.topics[i].toLowerCase()) return false;
  }
  return true;
}

function validateEventLayout(
  ev: EventLog,
  expectedTopics: number,
  expectedWords: number,
  addressTopicIndices: number[],
  isFrameResult: boolean
): void {
  const details = { txHash: ev.txHash, logIndex: ev.logIndex };

  if (ev.topics.length !== expectedTopics) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Topic count mismatch', details);
  }

  for (const t of ev.topics) {
    if (typeof t !== 'string' || t.length !== 66 || !(t.startsWith('0x') || t.startsWith('0X'))) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid topic length or prefix', details);
    }
    if (!/^[0-9a-fA-F]{64}$/.test(t.slice(2))) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid hex characters in topic', details);
    }
  }

  for (const idx of addressTopicIndices) {
    const topicHex = ev.topics[idx].slice(2);
    if (topicHex.slice(0, 24) !== '000000000000000000000000') {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Address topic high 12 bytes not zero-padded', details);
    }
  }

  if (typeof ev.data !== 'string' || !(ev.data.startsWith('0x') || ev.data.startsWith('0X'))) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid data prefix', details);
  }

  const expectedDataLength = 2 + expectedWords * 64;
  if (ev.data.length !== expectedDataLength) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Data length mismatch', details);
  }

  const dataHex = ev.data.slice(2);
  if (!/^[0-9a-fA-F]*$/.test(dataHex)) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid hex characters in data', details);
  }

  if (isFrameResult) {
    if (
      dataHex !== '0000000000000000000000000000000000000000000000000000000000000000' &&
      dataHex !== '0000000000000000000000000000000000000000000000000000000000000001'
    ) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid bool data word in FrameResult', details);
    }
  }
}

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
  for (const [key, val] of Object.entries(input.prices)) {
    if (typeof val !== 'bigint' || val < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid price for token ${key}`);
    }
    normalizedPrices.set(key.toLowerCase(), val);
  }

  const normalizedTokens = new Map<string, { decimals: number; rebasing?: boolean }>();
  for (const [key, val] of Object.entries(input.tokens)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid token meta for token ${key}`);
    }
    if (
      typeof val.decimals !== 'number' ||
      !Number.isInteger(val.decimals) ||
      val.decimals < 0 ||
      val.decimals > 77
    ) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid decimals for token ${key}`);
    }
    if (val.rebasing !== undefined && typeof val.rebasing !== 'boolean') {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid rebasing flag for token ${key}`);
    }
    normalizedTokens.set(key.toLowerCase(), {
      decimals: val.decimals,
      rebasing: val.rebasing,
    });
  }

  const normalizedRegistry = new Map<string, { protocol: string; kind: string }>();
  for (const [key, val] of Object.entries(input.registry)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid registry entry for ${key}`);
    }
    if (typeof val.protocol !== 'string' || typeof val.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid protocol or kind for ${key}`);
    }
    normalizedRegistry.set(key.toLowerCase(), {
      protocol: val.protocol,
      kind: val.kind,
    });
  }

  for (const ev of input.events) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event must be an object');
    }
    if (
      typeof ev.txHash !== 'string' ||
      typeof ev.address !== 'string' ||
      !Array.isArray(ev.topics) ||
      typeof ev.data !== 'string'
    ) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event fields have invalid types');
    }
    if (typeof ev.logIndex !== 'number' && typeof ev.logIndex !== 'bigint') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event logIndex must be a number or bigint');
    }
    if (typeof ev.logIndex === 'number' && (!Number.isInteger(ev.logIndex) || ev.logIndex < 0)) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event logIndex must be a non-negative integer');
    }
    if (typeof ev.logIndex === 'bigint' && ev.logIndex < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', 'Event logIndex must be a non-negative bigint');
    }
    for (const t of ev.topics) {
      if (typeof t !== 'string') {
        throw new AdapterValidationError('INVALID_INPUT', 'Topic must be a string');
      }
    }
    if (ev.removed !== undefined && typeof ev.removed !== 'boolean') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event removed field must be a boolean');
    }
  }

  // Step 2: Drop removed events
  const activeEvents = input.events.filter((ev) => ev.removed !== true);

  // Step 3: Deduplicate (txHash, logIndex)
  const dedupedMap = new Map<string, EventLog>();
  for (const ev of activeEvents) {
    const txHashLower = ev.txHash.toLowerCase();
    const logIdxStr = BigInt(ev.logIndex).toString();
    const key = `${txHashLower}:${logIdxStr}`;

    const existing = dedupedMap.get(key);
    if (existing) {
      if (!areEventsEqual(existing, ev)) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event conflict`, {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
    } else {
      dedupedMap.set(key, ev);
    }
  }
  const dedupedEvents = Array.from(dedupedMap.values());

  // Step 4: Filter by registry and topic0
  const filteredEvents: EventLog[] = [];
  for (const ev of dedupedEvents) {
    const emitter = ev.address.toLowerCase();
    const regEntry = normalizedRegistry.get(emitter);
    if (!regEntry) continue;

    if (ev.topics.length === 0) continue;
    const topic0 = ev.topics[0].toLowerCase();

    if (topic0 === SWAP_TOPIC0) {
      if (regEntry.kind !== 'dex-pool') continue;
    } else if (topic0 === FLASHLOAN_TOPIC0) {
      if (regEntry.kind !== 'lending-pool') continue;
    } else if (topic0 === REBASEINDEX_TOPIC0) {
      // Allowed for any registered emitter
    } else if (topic0 === FRAMERESULT_TOPIC0) {
      // Allowed for any registered emitter
    } else {
      continue;
    }

    filteredEvents.push(ev);
  }

  // Step 5: Validate layout for remaining events
  for (const ev of filteredEvents) {
    const topic0 = ev.topics[0].toLowerCase();
    if (topic0 === SWAP_TOPIC0) {
      validateEventLayout(ev, 4, 4, [1, 2, 3], false);
    } else if (topic0 === FLASHLOAN_TOPIC0) {
      validateEventLayout(ev, 3, 3, [1, 2], false);
    } else if (topic0 === REBASEINDEX_TOPIC0) {
      validateEventLayout(ev, 2, 2, [1], false);
    } else if (topic0 === FRAMERESULT_TOPIC0) {
      validateEventLayout(ev, 3, 1, [], true);
    }
  }

  // Step 6: Group and order by tx
  const eventsByTx = new Map<string, EventLog[]>();
  for (const ev of filteredEvents) {
    const txHashLower = ev.txHash.toLowerCase();
    const list = eventsByTx.get(txHashLower) ?? [];
    list.push(ev);
    eventsByTx.set(txHashLower, list);
  }

  const allCountedEvents: (DecodedSwap | DecodedFlashLoan)[] = [];

  // Process per transaction
  for (const [txHashLower, txEvents] of eventsByTx.entries()) {
    txEvents.sort((a, b) => {
      const ia = BigInt(a.logIndex);
      const ib = BigInt(b.logIndex);
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    });

    // Step 7: Resolve frames
    const frameResults = new Map<string, { parentFrameId: string; success: boolean }>();
    const referencedFrames = new Set<string>();

    for (const ev of txEvents) {
      const topic0 = ev.topics[0].toLowerCase();
      const dataHex = ev.data.slice(2);

      if (topic0 === FRAMERESULT_TOPIC0) {
        const frameId = ev.topics[1].toLowerCase();
        const parentFrameId = ev.topics[2].toLowerCase();
        const success = dataHex === '0000000000000000000000000000000000000000000000000000000000000001';

        if (frameResults.has(frameId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for frame ${frameId}`);
        }
        if (frameId === parentFrameId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Self-referencing frame ${frameId}`);
        }

        frameResults.set(frameId, { parentFrameId, success });
        referencedFrames.add(frameId);
        referencedFrames.add(parentFrameId);
      } else if (topic0 === SWAP_TOPIC0) {
        const frameId = ('0x' + dataHex.slice(194, 258)).toLowerCase();
        referencedFrames.add(frameId);
      } else if (topic0 === FLASHLOAN_TOPIC0) {
        const frameId = ('0x' + dataHex.slice(130, 194)).toLowerCase();
        referencedFrames.add(frameId);
      } else if (topic0 === REBASEINDEX_TOPIC0) {
        const frameId = ('0x' + dataHex.slice(66, 130)).toLowerCase();
        referencedFrames.add(frameId);
      }
    }

    // Cycle check on frame graph
    for (const startFrame of referencedFrames) {
      let curr = startFrame;
      const visited = new Set<string>();
      while (curr !== ROOT_FRAME_ID) {
        if (visited.has(curr)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Cycle detected involving frame ${curr}`);
        }
        visited.add(curr);
        const res = frameResults.get(curr);
        if (!res) break;
        curr = res.parentFrameId;
      }
    }

    const isFrameSuccessful = (frameId: string): boolean => {
      let curr = frameId;
      const visited = new Set<string>();
      while (curr !== ROOT_FRAME_ID) {
        if (visited.has(curr)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Cycle detected involving frame ${curr}`);
        }
        visited.add(curr);
        const res = frameResults.get(curr);
        if (!res) return true;
        if (!res.success) return false;
        curr = res.parentFrameId;
      }
      return true;
    };

    const validTxEvents = txEvents.filter((ev) => {
      const topic0 = ev.topics[0].toLowerCase();
      const dataHex = ev.data.slice(2);
      let frameId = ROOT_FRAME_ID;
      if (topic0 === SWAP_TOPIC0) {
        frameId = ('0x' + dataHex.slice(194, 258)).toLowerCase();
      } else if (topic0 === FLASHLOAN_TOPIC0) {
        frameId = ('0x' + dataHex.slice(130, 194)).toLowerCase();
      } else if (topic0 === REBASEINDEX_TOPIC0) {
        frameId = ('0x' + dataHex.slice(66, 130)).toLowerCase();
      } else {
        return false;
      }
      return isFrameSuccessful(frameId);
    });

    // Step 8: Convert rebasing amounts
    const latestRebaseIndex = new Map<string, bigint>();
    const decodedTxEvents: (DecodedSwap | DecodedFlashLoan)[] = [];

    for (const ev of validTxEvents) {
      const topic0 = ev.topics[0].toLowerCase();
      const dataHex = ev.data.slice(2);
      const logIndex = BigInt(ev.logIndex);

      if (topic0 === REBASEINDEX_TOPIC0) {
        const token = ('0x' + ev.topics[1].slice(26)).toLowerCase();
        const index = BigInt('0x' + dataHex.slice(0, 64));
        latestRebaseIndex.set(token, index);
      } else if (topic0 === SWAP_TOPIC0) {
        const pool = ev.address.toLowerCase();
        const tokenIn = ('0x' + ev.topics[1].slice(26)).toLowerCase();
        const tokenOut = ('0x' + ev.topics[2].slice(26)).toLowerCase();
        const recipient = ('0x' + ev.topics[3].slice(26)).toLowerCase();

        let amountIn = BigInt('0x' + dataHex.slice(0, 64));
        let amountOut = BigInt('0x' + dataHex.slice(64, 128));
        let feeAmount = BigInt('0x' + dataHex.slice(128, 192));

        if (normalizedTokens.get(tokenIn)?.rebasing === true) {
          const idx = latestRebaseIndex.get(tokenIn);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for token ${tokenIn}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: tokenIn,
            });
          }
          amountIn = (amountIn * idx) / 10n ** 27n;
          feeAmount = (feeAmount * idx) / 10n ** 27n;
        }

        if (normalizedTokens.get(tokenOut)?.rebasing === true) {
          const idx = latestRebaseIndex.get(tokenOut);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for token ${tokenOut}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: tokenOut,
            });
          }
          amountOut = (amountOut * idx) / 10n ** 27n;
        }

        decodedTxEvents.push({
          type: 'swap',
          ev,
          logIndex,
          pool,
          tokenIn,
          tokenOut,
          recipient,
          amountIn,
          amountOut,
          feeAmount,
        });
      } else if (topic0 === FLASHLOAN_TOPIC0) {
        const pool = ev.address.toLowerCase();
        const receiver = ('0x' + ev.topics[1].slice(26)).toLowerCase();
        const asset = ('0x' + ev.topics[2].slice(26)).toLowerCase();

        let amount = BigInt('0x' + dataHex.slice(0, 64));
        let premium = BigInt('0x' + dataHex.slice(64, 128));

        if (normalizedTokens.get(asset)?.rebasing === true) {
          const idx = latestRebaseIndex.get(asset);
          if (idx === undefined) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for token ${asset}`, {
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              token: asset,
            });
          }
          amount = (amount * idx) / 10n ** 27n;
          premium = (premium * idx) / 10n ** 27n;
        }

        decodedTxEvents.push({
          type: 'flashloan',
          ev,
          logIndex,
          pool,
          receiver,
          asset,
          amount,
          premium,
        });
      }
    }

    // Step 9: Route continuation detection
    const swaps = decodedTxEvents.filter((item): item is DecodedSwap => item.type === 'swap');
    const consumedPredecessors = new Set<DecodedSwap>();

    for (let i = 0; i < swaps.length; i++) {
      const currentSwap = swaps[i];
      let foundPredecessor: DecodedSwap | null = null;

      for (let j = i - 1; j >= 0; j--) {
        const prevSwap = swaps[j];
        if (consumedPredecessors.has(prevSwap)) continue;

        const prevProto = normalizedRegistry.get(prevSwap.pool)?.protocol;
        const currProto = normalizedRegistry.get(currentSwap.pool)?.protocol;

        if (
          prevSwap.recipient === currentSwap.pool &&
          prevSwap.tokenOut === currentSwap.tokenIn &&
          prevProto !== undefined &&
          prevProto === currProto
        ) {
          foundPredecessor = prevSwap;
          break;
        }
      }

      if (foundPredecessor) {
        consumedPredecessors.add(foundPredecessor);
        currentSwap.isContinuation = true;
      } else {
        currentSwap.isContinuation = false;
      }
    }

    allCountedEvents.push(...decodedTxEvents);
  }

  // Step 10: Price and aggregate
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFeesMap = new Map<string, bigint>();
  const poolVolumesMap = new Map<string, bigint>();

  const computeUSD = (amount: bigint, token: string): bigint => {
    const price = normalizedPrices.get(token);
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${token}`, { token });
    }
    const meta = normalizedTokens.get(token);
    if (meta === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for token ${token}`, { token });
    }
    return (amount * price) / 10n ** BigInt(meta.decimals);
  };

  for (const item of allCountedEvents) {
    if (item.type === 'swap') {
      const pool = item.pool;
      const reg = normalizedRegistry.get(pool)!;
      const protocol = reg.protocol.toLowerCase();

      const volUSD = computeUSD(item.amountIn, item.tokenIn);
      const feeUSD = computeUSD(item.feeAmount, item.tokenIn);

      const currPoolVol = poolVolumesMap.get(pool) ?? 0n;
      poolVolumesMap.set(pool, currPoolVol + volUSD);

      if (!item.isContinuation) {
        totalVolumeUSD += volUSD;
      }

      const currProtoFee = protocolFeesMap.get(protocol) ?? 0n;
      protocolFeesMap.set(protocol, currProtoFee + feeUSD);

      totalFeesUSD += feeUSD;
    } else if (item.type === 'flashloan') {
      const pool = item.pool;
      const reg = normalizedRegistry.get(pool)!;
      const protocol = reg.protocol.toLowerCase();

      const flashFeeUSD = computeUSD(item.premium, item.asset);

      const currProtoFee = protocolFeesMap.get(protocol) ?? 0n;
      protocolFeesMap.set(protocol, currProtoFee + flashFeeUSD);

      totalFeesUSD += flashFeeUSD;
    }
  }

  const protocolFees: Record<string, bigint> = {};
  for (const [proto, fee] of protocolFeesMap.entries()) {
    protocolFees[proto] = fee;
  }

  const poolVolumes: Record<string, bigint> = {};
  for (const [pool, vol] of poolVolumesMap.entries()) {
    poolVolumes[pool] = vol;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
