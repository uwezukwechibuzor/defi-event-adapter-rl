// adapter.ts
import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors';
import type {
  AdapterInput,
  AdapterResult,
  TokenMeta,
  RegistryEntry,
  LogEvent,
} from './types';

// ---------- selectors ----------
const SELECTOR_SWAP = toEventSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)'
);
const SELECTOR_FLASHLOAN = toEventSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)'
);
const SELECTOR_REBASEINDEX = toEventSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)'
);
const SELECTOR_FRAMERESULT = toEventSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)'
);

type EventKind = 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult';
type CatalogEntry = {
  kind: EventKind;
  topicCount: number;
  dataWords: number;
  emitterKind: 'dex-pool' | 'lending-pool' | 'any';
};

const CATALOG: Record<string, CatalogEntry> = {
  [SELECTOR_SWAP]: {
    kind: 'Swap',
    topicCount: 4,
    dataWords: 4,
    emitterKind: 'dex-pool',
  },
  [SELECTOR_FLASHLOAN]: {
    kind: 'FlashLoan',
    topicCount: 3,
    dataWords: 3,
    emitterKind: 'lending-pool',
  },
  [SELECTOR_REBASEINDEX]: {
    kind: 'RebaseIndex',
    topicCount: 2,
    dataWords: 2,
    emitterKind: 'any',
  },
  [SELECTOR_FRAMERESULT]: {
    kind: 'FrameResult',
    topicCount: 3,
    dataWords: 1,
    emitterKind: 'any',
  },
};

// ---------- helpers ----------
function isHex(str: string): boolean {
  return /^0x[0-9a-fA-F]*$/.test(str);
}
function hexToBigInt(hex: string): bigint {
  return BigInt(hex);
}
function lower(x: string): string {
  return x.toLowerCase();
}
function padHex(hex: string, bytes: number): string {
  const without = hex.startsWith('0x') ? hex.slice(2) : hex;
  return '0x' + without.padStart(bytes * 2, '0');
}
function extractAddressFromTopic(topic: string): string {
  // last 20 bytes
  const clean = lower(topic);
  return '0x' + clean.slice(-40);
}
function splitDataWords(data: string): string[] {
  const clean = data.startsWith('0x') ? data.slice(2) : data;
  const words: string[] = [];
  for (let i = 0; i < clean.length; i += 64) {
    words.push('0x' + clean.slice(i, i + 64));
  }
  return words;
}
function validateAddressTopic(topic: string): void {
  // 32-byte left padded address: first 12 bytes zero
  const clean = topic.startsWith('0x') ? topic.slice(2) : topic;
  if (clean.length !== 64) throw new Error('invalid length');
  if (clean.slice(0, 24) !== '0'.repeat(24))
    throw new Error('high bytes not zero');
}

// ---------- main ----------
export function calculateFeesAndVolume(
  input: AdapterInput
): AdapterResult {
  // ---------- 1. input validation ----------
  if (
    typeof input !== 'object' ||
    input === null ||
    !Array.isArray((input as any).events) ||
    typeof (input as any).prices !== 'object' ||
    typeof (input as any).tokens !== 'object' ||
    typeof (input as any).registry !== 'object'
  ) {
    throw new AdapterValidationError('INVALID_INPUT');
  }

  const events: LogEvent[] = (input as any).events;
  const pricesRaw: Record<string, unknown> = (input as any).prices;
  const tokensRaw: Record<string, unknown> = (input as any).tokens;
  const registryRaw: Record<string, unknown> = (input as any).registry;

  // clone to avoid mutation
  const prices: Record<string, bigint> = {};
  for (const k in pricesRaw) {
    const v = (pricesRaw as any)[k];
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT');
    }
    prices[lower(k)] = v;
  }
  const tokens: Record<string, TokenMeta> = {};
  for (const k in tokensRaw) {
    const v = (tokensRaw as any)[k];
    if (
      typeof v !== 'object' ||
      v === null ||
      typeof (v as any).decimals !== 'number' ||
      !Number.isInteger((v as any).decimals) ||
      (v as any).decimals < 0 ||
      (v as any).decimals > 77
    ) {
      throw new AdapterValidationError('INVALID_INPUT');
    }
    tokens[lower(k)] = {
      decimals: (v as any).decimals,
      rebasing: !!(v as any).rebasing,
    };
  }
  const registry: Record<string, RegistryEntry> = {};
  for (const k in registryRaw) {
    const v = (registryRaw as any)[k];
    if (
      typeof v !== 'object' ||
      v === null ||
      typeof (v as any).protocol !== 'string' ||
      typeof (v as any).kind !== 'string'
    ) {
      throw new AdapterValidationError('INVALID_INPUT');
    }
    registry[lower(k)] = {
      protocol: (v as any).protocol.toLowerCase(),
      kind: (v as any).kind,
    };
  }

  // ---------- 2. drop removed ----------
  const nonRemoved = events.filter((e) => !e.removed);

  // ---------- 3. deduplicate ----------
  const deduped: LogEvent[] = [];
  const seen = new Map<string, LogEvent>();
  for (const ev of nonRemoved) {
    // normalize
    const norm = {
      address: lower(ev.address),
      txHash: lower(ev.txHash),
      logIndex: ev.logIndex,
      topics: ev.topics.map(lower),
      data: lower(ev.data ?? '0x'),
    };
    const key = `${norm.txHash}-${norm.logIndex}`;
    const existing = seen.get(key);
    if (!existing) {
      // keep a shallow copy with normalized fields
      const copy: LogEvent = {
        ...ev,
        address: norm.address,
        txHash: norm.txHash,
        topics: norm.topics,
        data: norm.data,
        removed: false,
      };
      seen.set(key, copy);
      deduped.push(copy);
    } else {
      // compare normalized fields
      if (
        existing.address !== norm.address ||
        existing.data !== norm.data ||
        existing.topics.length !== norm.topics.length ||
        existing.topics.some((t, i) => t !== norm.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT');
      }
    }
  }

  // ---------- 4. filter by registry and selector ----------
  const filtered: LogEvent[] = [];
  for (const ev of deduped) {
    const emitter = lower(ev.address);
    const reg = registry[emitter];
    if (!reg) continue;
    if (ev.topics.length === 0) continue;
    const selector = ev.topics[0];
    const cat = CATALOG[selector];
    if (!cat) continue;
    if (cat.emitterKind !== 'any' && cat.emitterKind !== reg.kind) continue;
    filtered.push(ev);
  }

  // ---------- 5. strict layout validation ----------
  const validated: LogEvent[] = [];
  for (const ev of filtered) {
    const selector = ev.topics[0];
    const cat = CATALOG[selector];
    if (!cat) continue; // should not happen
    if (ev.topics.length !== cat.topicCount) {
      throw new AdapterValidationError('MALFORMED_EVENT', {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    // address topic validation (skip selector)
    for (let i = 1; i < ev.topics.length; i++) {
      const topic = ev.topics[i];
      if (!isHex(topic) || topic.length !== 66) {
        throw new AdapterValidationError('MALFORMED_EVENT', {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
      // indexed address topics are those that are address type (per catalog)
      // In our catalog, all indexed params except frameId are addresses.
      // For FrameResult, both indexed are bytes32, not addresses, so skip address validation for those.
      const isAddressTopic =
        (cat.kind === 'Swap' && i <= 3) ||
        (cat.kind === 'FlashLoan' && i <= 2) ||
        (cat.kind === 'RebaseIndex' && i === 1);
      if (isAddressTopic) {
        try {
          validateAddressTopic(topic);
        } catch {
          throw new AdapterValidationError('MALFORMED_EVENT', {
            txHash: ev.txHash,
            logIndex: ev.logIndex,
          });
        }
      }
    }
    // data length
    if (!isHex(ev.data)) {
      throw new AdapterValidationError('MALFORMED_EVENT', {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    const expectedLen = 2 + cat.dataWords * 64;
    if (ev.data.length !== expectedLen) {
      throw new AdapterValidationError('MALFORMED_EVENT', {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    // bool validation for FrameResult
    if (cat.kind === 'FrameResult') {
      const words = splitDataWords(ev.data);
      const boolWord = words[0];
      if (
        boolWord !==
          '0x' + '0'.repeat(63) + '0' && // false
        boolWord !== '0x' + '0'.repeat(63) + '1' // true
      ) {
        throw new AdapterValidationError('MALFORMED_EVENT', {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
    }
    validated.push(ev);
  }

  // ---------- 6. group by tx ----------
  const txMap = new Map<string, LogEvent[]>();
  for (const ev of validated) {
    const tx = ev.txHash;
    const arr = txMap.get(tx) ?? [];
    arr.push(ev);
    txMap.set(tx, arr);
  }
  for (const arr of txMap.values()) {
    arr.sort((a, b) => a.logIndex - b.logIndex);
  }

  // ---------- aggregation containers ----------
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};
  const protocolsSeen = new Set<string>();

  // ---------- helpers for USD ----------
  const usd = (amount: bigint, token: string): bigint => {
    const tokenL = lower(token);
    const price = prices[tokenL];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', {
        token: tokenL,
      });
    }
    const meta = tokens[tokenL];
    if (meta === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', {
        token: tokenL,
      });
    }
    const divisor = 10n ** BigInt(meta.decimals);
    return (amount * price) / divisor;
  };

  // ---------- processing each transaction ----------
  for (const [txHash, evs] of txMap.entries()) {
    // ---- 7. resolve frames ----
    // collect FrameResult events
    const frameInfo = new Map<
      string,
      { parent: string; success: boolean; logIndex: number }
    >();
    for (const ev of evs) {
      const selector = ev.topics[0];
      if (selector !== SELECTOR_FRAMERESULT) continue;
      const frameId = lower(ev.topics[1]);
      const parentId = lower(ev.topics[2]);
      const successWord = splitDataWords(ev.data)[0];
      const success = successWord.endsWith('1');
      if (frameInfo.has(frameId)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH');
      }
      if (frameId === parentId) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH');
      }
      frameInfo.set(frameId, {
        parent: parentId,
        success,
        logIndex: ev.logIndex,
      });
    }

    // detect cycles / compute effective success
    const effectiveSuccess = new Map<string, boolean>();
    const visitState = new Map<string, 'visiting' | 'visited'>();

    const dfs = (fid: string): boolean => {
      if (fid === '0x' + '0'.repeat(64)) return true; // root
      if (effectiveSuccess.has(fid)) return effectiveSuccess.get(fid)!;
      const state = visitState.get(fid);
      if (state === 'visiting') {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH');
      }
      visitState.set(fid, 'visiting');
      const info = frameInfo.get(fid);
      if (!info) {
        // no explicit result => treat as success with root parent
        effectiveSuccess.set(fid, true);
        visitState.set(fid, 'visited');
        return true;
      }
      const parentSuccess = dfs(info.parent);
      const eff = info.success && parentSuccess;
      effectiveSuccess.set(fid, eff);
      visitState.set(fid, 'visited');
      return eff;
    };

    for (const fid of frameInfo.keys()) {
      dfs(fid);
    }

    // helper to check frame success for an event
    const isFrameSuccessful = (frameId: string): boolean => {
      if (frameId === '0x' + '0'.repeat(64)) return true;
      const eff = effectiveSuccess.get(frameId);
      return eff === undefined ? true : eff;
    };

    // ---- 8. rebase index collection ----
    const rebaseEvents: {
      token: string;
      index: bigint;
      logIndex: number;
    }[] = [];

    // ---- 9. process events in order ----
    // maintain continuation map
    const continuationMap = new Map<string, { pool: string; tokenOut: string }>();

    for (const ev of evs) {
      const selector = ev.topics[0];
      const cat = CATALOG[selector];
      if (!cat) continue; // safety

      // extract frameId according to event kind
      let frameId: string;
      const dataWords = splitDataWords(ev.data);
      switch (cat.kind) {
        case 'Swap':
          frameId = lower(dataWords[3]);
          break;
        case 'FlashLoan':
          frameId = lower(dataWords[2]);
          break;
        case 'RebaseIndex':
          frameId = lower(dataWords[1]);
          break;
        case 'FrameResult':
          // already handled
          continue;
        default:
          continue;
      }

      if (!isFrameSuccessful(frameId)) {
        // drop, also ignore for rebase indexing
        continue;
      }

      // ---- handle RebaseIndex events ----
      if (cat.kind === 'RebaseIndex') {
        const token = extractAddressFromTopic(ev.topics[1]);
        const index = hexToBigInt(dataWords[0]);
        rebaseEvents.push({ token, index, logIndex: ev.logIndex });
        continue;
      }

      // ---- handle Swap ----
      if (cat.kind === 'Swap') {
        const pool = lower(ev.address);
        const tokenIn = extractAddressFromTopic(ev.topics[1]);
        const tokenOut = extractAddressFromTopic(ev.topics[2]);
        const recipient = extractAddressFromTopic(ev.topics[3]);
        let amountIn = hexToBigInt(dataWords[0]);
        let amountOut = hexToBigInt(dataWords[1]);
        let feeAmount = hexToBigInt(dataWords[2]);

        // rebasing conversion
        const convertIfRebasing = (token: string, amount: bigint): bigint => {
          const meta = tokens[lower(token)];
          if (!meta) {
            throw new AdapterValidationError('MISSING_TOKEN_META', {
              token: lower(token),
            });
          }
          if (!meta.rebasing) return amount;
          // find latest rebase index before this logIndex
          const candidates = rebaseEvents
            .filter((r) => lower(r.token) === lower(token) && r.logIndex < ev.logIndex)
            .sort((a, b) => b.logIndex - a.logIndex);
          if (candidates.length === 0) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', {
              txHash,
              logIndex: ev.logIndex,
              token: lower(token),
            });
          }
          const idx = candidates[0].index;
          // underlying = shares * index / 1e27
          return (amount * idx) / 10n ** 27n;
        };

        amountIn = convertIfRebasing(tokenIn, amountIn);
        amountOut = convertIfRebasing(tokenOut, amountOut);
        feeAmount = convertIfRebasing(tokenIn, feeAmount);

        const protocol = registry[pool].protocol;
        protocolsSeen.add(protocol);
        // poolVolumes
        const vol = usd(amountIn, tokenIn);
        poolVolumes[pool] = (poolVolumes[pool] ?? 0n) + vol;

        // fees
        const feeUSD = usd(feeAmount, tokenIn);
        totalFeesUSD += feeUSD;
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + feeUSD;

        // continuation detection
        const continuationKey = `${pool}|${lower(tokenIn)}`; // pool address is current pool, tokenIn is incoming token
        let isContinuation = false;
        const prev = continuationMap.get(continuationKey);
        if (prev && prev.tokenOut === lower(tokenIn)) {
          // previous swap's recipient matches this pool and token flow matches
          // also same protocol already ensured by using same map per tx
          isContinuation = true;
          // consume
          continuationMap.delete(continuationKey);
        }

        if (!isContinuation) {
          totalVolumeUSD += vol;
        }

        // store this swap as potential predecessor
        const nextKey = `${recipient}|${lower(tokenOut)}`;
        continuationMap.set(nextKey, {
          pool,
          tokenOut: lower(tokenOut),
        });

        continue;
      }

      // ---- handle FlashLoan ----
      if (cat.kind === 'FlashLoan') {
        const pool = lower(ev.address);
        const asset = extractAddressFromTopic(ev.topics[2]);
        const amount = hexToBigInt(dataWords[0]); // ignored for volume
        let premium = hexToBigInt(dataWords[1]);

        // rebasing conversion for asset (premium)
        const meta = tokens[lower(asset)];
        if (!meta) {
          throw new AdapterValidationError('MISSING_TOKEN_META', {
            token: lower(asset),
          });
        }
        if (meta.rebasing) {
          // need latest RebaseIndex for asset
          const candidates = rebaseEvents
            .filter((r) => lower(r.token) === lower(asset) && r.logIndex < ev.logIndex)
            .sort((a, b) => b.logIndex - a.logIndex);
          if (candidates.length === 0) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', {
              txHash,
              logIndex: ev.logIndex,
              token: lower(asset),
            });
          }
          const idx = candidates[0].index;
          premium = (premium * idx) / 10n ** 27n;
        }

        const protocol = registry[pool].protocol;
        protocolsSeen.add(protocol);
        const feeUSD = usd(premium, asset);
        totalFeesUSD += feeUSD;
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + feeUSD;
        continue;
      }
    }
  }

  // ensure protocol entries for all seen protocols
  for (const p of protocolsSeen) {
    if (!(p in protocolFees)) protocolFees[p] = 0n;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
