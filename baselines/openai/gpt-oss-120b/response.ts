// adapter.ts
import { toEventSelector } from 'viem';
import { AdapterValidationError, ErrorCode } from './errors';
import {
  AdapterInput,
  AdapterResult,
  EventLog,
  TokenMeta,
  RegistryEntry,
} from './types';

// ---------- helpers ----------
const LOWER = (s: string) => s.toLowerCase();
const HEX_PREFIX = '0x';
const isHex = (s: string) => /^0x[0-9a-fA-F]*$/.test(s);
const assert = (cond: boolean, code: ErrorCode, details?: any) => {
  if (!cond) throw new AdapterValidationError(code, details);
};
const WORD_SIZE = 64; // hex chars per 32‑byte word (without 0x)

// decode a 32‑byte word to bigint
const wordToBigInt = (hex: string): bigint => {
  assert(isHex(hex), 'MALFORMED_EVENT', {});
  return BigInt(hex);
};
// decode address from topic (right‑most 20 bytes)
const topicToAddress = (topic: string): string => {
  assert(isHex(topic) && topic.length === 66, 'MALFORMED_EVENT', {});
  // high 12 bytes must be zero
  const high = topic.slice(2, 2 + 24);
  assert(/^0+$/.test(high), 'MALFORMED_EVENT', {});
  return LOWER('0x' + topic.slice(2 + 24));
};
// decode bool (word must be 0 or 1)
const wordToBool = (hex: string): boolean => {
  const v = wordToBigInt(hex);
  assert(v === 0n || v === 1n, 'MALFORMED_EVENT', {});
  return v === 1n;
};

// ---------- event selectors ----------
const SELECTORS = {
  Swap: toEventSelector(
    'Swap(address,address,address,uint256,uint256,uint256,bytes32)'
  ),
  FlashLoan: toEventSelector(
    'FlashLoan(address,address,uint256,uint256,bytes32)'
  ),
  RebaseIndex: toEventSelector('RebaseIndex(address,uint256,bytes32)'),
  FrameResult: toEventSelector('FrameResult(bytes32,bytes32,bool)'),
};

// catalog entry
interface CatalogEntry {
  name: keyof typeof SELECTORS;
  indexed: number; // number of indexed topics (excluding selector)
  dataWords: number;
  allowedKind: string; // kind from registry
}
const CATALOG: Record<string, CatalogEntry> = {
  [SELECTORS.Swap]: {
    name: 'Swap',
    indexed: 3,
    dataWords: 4,
    allowedKind: 'dex-pool',
  },
  [SELECTORS.FlashLoan]: {
    name: 'FlashLoan',
    indexed: 2,
    dataWords: 3,
    allowedKind: 'lending-pool',
  },
  [SELECTORS.RebaseIndex]: {
    name: 'RebaseIndex',
    indexed: 1,
    dataWords: 2,
    allowedKind: '*', // any
  },
  [SELECTORS.FrameResult]: {
    name: 'FrameResult',
    indexed: 2,
    dataWords: 1,
    allowedKind: '*',
  },
};

// ---------- main ----------
export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // 1. validate input shape
  assert(
    input && typeof input === 'object',
    'INVALID_INPUT'
  );
  assert(Array.isArray(input.events), 'INVALID_INPUT');
  assert(input.prices && typeof input.prices === 'object', 'INVALID_INPUT');
  assert(input.tokens && typeof input.tokens === 'object', 'INVALID_INPUT');
  assert(input.registry && typeof input.registry === 'object', 'INVALID_INPUT');

  // validate prices
  for (const [k, v] of Object.entries(input.prices)) {
    assert(typeof v === 'bigint' && v >= 0n, 'INVALID_INPUT');
  }
  // validate token metas
  for (const [k, meta] of Object.entries(input.tokens)) {
    assert(
      typeof meta === 'object' && meta !== null,
      'INVALID_INPUT'
    );
    assert(
      Number.isInteger(meta.decimals) && meta.decimals >= 0 && meta.decimals <= 77,
      'INVALID_INPUT'
    );
  }

  // clone input structures to guarantee purity (not strictly needed)
  const eventsRaw: EventLog[] = input.events;

  // 2. drop removed events
  const eventsNoRemoved = eventsRaw.filter((e) => !e.removed);

  // 3. deduplicate (normalize first)
  type Normalized = {
    address: string; // lowercased emitter
    topics: string[]; // lowercased topics (including selector)
    data: string; // as‑is (hex)
    logIndex: number;
    txHash: string; // lowercased
    removed: boolean;
  };
  const normEvents: Normalized[] = [];

  const dedupMap = new Map<string, Normalized>();

  for (const ev of eventsNoRemoved) {
    // basic sanity
    assert(ev && typeof ev === 'object', 'INVALID_INPUT');
    const address = LOWER(ev.address);
    const topics = ev.topics.map(LOWER);
    const data = LOWER(ev.data);
    const txHash = LOWER(ev.transactionHash);
    const logIndex = ev.logIndex;
    const key = `${txHash}-${logIndex}`;

    const norm: Normalized = {
      address,
      topics,
      data,
      logIndex,
      txHash,
      removed: !!ev.removed,
    };

    if (dedupMap.has(key)) {
      const existing = dedupMap.get(key)!;
      // compare all fields
      const conflict =
        existing.address !== norm.address ||
        existing.data !== norm.data ||
        existing.topics.length !== norm.topics.length ||
        existing.topics.some((t, i) => t !== norm.topics[i]);
      if (conflict) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', {
          txHash,
          logIndex,
        });
      }
      // otherwise ignore duplicate
      continue;
    }
    dedupMap.set(key, norm);
    normEvents.push(norm);
  }

  // 4. filter by registry and topic0
  const filteredEvents: Normalized[] = [];
  for (const ev of normEvents) {
    const registryEntry = input.registry[ev.address];
    if (!registryEntry) continue; // unknown emitter
    const selector = ev.topics[0];
    const cat = CATALOG[selector];
    if (!cat) continue; // unknown event
    // check kind match (if catalog specifies '*', accept any)
    if (cat.allowedKind !== '*' && registryEntry.kind !== cat.allowedKind) {
      continue; // kind mismatch, silently ignore
    }
    filteredEvents.push(ev);
  }

  // 5. validate layout
  const validatedEvents: Normalized[] = [];
  for (const ev of filteredEvents) {
    const selector = ev.topics[0];
    const cat = CATALOG[selector]!;
    // topics count = 1 + indexed
    if (ev.topics.length !== 1 + cat.indexed) {
      throw new AdapterValidationError('MALFORMED_EVENT', {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    // data length
    const expectedLen = 2 + WORD_SIZE * cat.dataWords; // '0x' + words
    assert(
      ev.data.length === expectedLen,
      'MALFORMED_EVENT',
      { txHash: ev.txHash, logIndex: ev.logIndex }
    );
    // address topics padding check
    for (let i = 1; i <= cat.indexed; i++) {
      const topic = ev.topics[i];
      // already lowercased; ensure it's 66 chars
      assert(topic.length === 66, 'MALFORMED_EVENT', {});
      // high 12 bytes zero already checked in topicToAddress
      // (re‑run to be safe)
      const high = topic.slice(2, 2 + 24);
      assert(/^0+$/.test(high), 'MALFORMED_EVENT', {});
    }
    // bool words validation (only for FrameResult)
    if (cat.name === 'FrameResult') {
      const boolWord = ev.data.slice(2 + WORD_SIZE * 0, 2 + WORD_SIZE * 1);
      const v = wordToBigInt('0x' + boolWord);
      assert(v === 0n || v === 1n, 'MALFORMED_EVENT', {});
    }
    validatedEvents.push(ev);
  }

  // 6. group by txHash and order by logIndex
  const txMap = new Map<string, Normalized[]>();
  for (const ev of validatedEvents) {
    const arr = txMap.get(ev.txHash) ?? [];
    arr.push(ev);
    txMap.set(ev.txHash, arr);
  }
  for (const arr of txMap.values()) {
    arr.sort((a, b) => a.logIndex - b.logIndex);
  }

  // result accumulators
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // helper: usd conversion per leg
  const usdFrom = (
    amount: bigint,
    token: string
  ): bigint => {
    const price = input.prices[LOWER(token)];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', {
        token,
      });
    }
    const meta = input.tokens[LOWER(token)];
    if (meta === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', {
        token,
      });
    }
    const divisor = 10n ** BigInt(meta.decimals);
    return (amount * price) / divisor; // floor division
  };

  // Process each transaction independently
  for (const [txHash, evs] of txMap.entries()) {
    // ----- collect FrameResult events for this tx -----
    type FrameInfo = {
      parent: string;
      success: boolean;
    };
    const frameInfos = new Map<string, FrameInfo>();
    for (const ev of evs) {
      const cat = CATALOG[ev.topics[0]]!;
      if (cat.name === 'FrameResult') {
        const frameId = topicToAddress(ev.topics[1]); // actually bytes32, treat as hex
        const parentId = topicToAddress(ev.topics[2]);
        const successWord = ev.data.slice(2, 2 + WORD_SIZE);
        const success = wordToBool('0x' + successWord);
        // duplicate detection
        if (frameInfos.has(frameId)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', {
            txHash,
            frameId,
          });
        }
        if (frameId === parentId) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', {
            txHash,
            frameId,
          });
        }
        frameInfos.set(frameId, { parent: parentId, success });
      }
    }

    // detect cycles / compute effective success memo
    const effectiveSuccessMemo = new Map<string, boolean>();
    const ROOT = '0x' + '0'.repeat(64);
    const computeSuccess = (fid: string, visited: Set<string> = new Set()): boolean => {
      if (fid === ROOT) return true;
      if (effectiveSuccessMemo.has(fid)) return effectiveSuccessMemo.get(fid)!;
      if (visited.has(fid)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', {
          txHash,
          frameId: fid,
        });
      }
      visited.add(fid);
      const info = frameInfos.get(fid);
      if (!info) {
        // no FrameResult => treat as success and child of root
        effectiveSuccessMemo.set(fid, true);
        return true;
      }
      const parentOk = computeSuccess(info.parent, visited);
      const ok = info.success && parentOk;
      effectiveSuccessMemo.set(fid, ok);
      return ok;
    };
    // pre‑compute for all frames we will encounter
    for (const fid of frameInfos.keys()) {
      computeSuccess(fid);
    }

    // ----- collect RebaseIndex events (after frame filtering) -----
    type RebaseRec = {
      token: string;
      index: bigint;
      logIndex: number;
    };
    const rebaseByToken: Record<string, RebaseRec[]> = {};

    // Helper to get frameId from event (depends on type)
    const getFrameId = (ev: Normalized, cat: CatalogEntry): string => {
      // frameId always last word in data (bytes32)
      const wordPos = cat.dataWords - 1; // zero‑based
      const start = 2 + WORD_SIZE * wordPos;
      const hex = ev.data.slice(start, start + WORD_SIZE);
      return LOWER('0x' + hex);
    };

    // First pass: drop events whose frame is ineffective
    const effectiveEvents: Normalized[] = [];
    for (const ev of evs) {
      const cat = CATALOG[ev.topics[0]]!;
      const frameId = getFrameId(ev, cat);
      const ok = computeSuccess(frameId);
      if (!ok) continue; // drop
      effectiveEvents.push(ev);
      // store RebaseIndex for later lookup
      if (cat.name === 'RebaseIndex') {
        const token = topicToAddress(ev.topics[1]);
        const idxWord = ev.data.slice(2, 2 + WORD_SIZE);
        const index = wordToBigInt('0x' + idxWord);
        const rec: RebaseRec = { token, index, logIndex: ev.logIndex };
        const arr = rebaseByToken[LOWER(token)] ?? [];
        arr.push(rec);
        rebaseByToken[LOWER(token)] = arr;
      }
    }

    // sort rebase arrays by logIndex (they already are, but ensure)
    for (const arr of Object.values(rebaseByToken)) {
      arr.sort((a, b) => a.logIndex - b.logIndex);
    }

    // ----- process swaps and flashloans -----
    // map for continuation detection: key = `${recipient}-${tokenOut}`
    type PredInfo = {
      pool: string; // emitter address (lower)
      protocol: string;
      used: boolean;
    };
    const predecessorMap = new Map<string, PredInfo>();

    for (const ev of effectiveEvents) {
      const cat = CATALOG[ev.topics[0]]!;
      const frameId = getFrameId(ev, cat);
      // we already know frame succeeded

      // common data extraction helpers
      const emitter = ev.address; // pool or lending pool
      const registryEntry = input.registry[emitter];
      const protocol = LOWER(registryEntry.protocol);

      if (cat.name === 'Swap') {
        // decode fields
        const tokenIn = topicToAddress(ev.topics[1]);
        const tokenOut = topicToAddress(ev.topics[2]);
        const recipient = topicToAddress(ev.topics[3]);

        const amountInWord = ev.data.slice(2, 2 + WORD_SIZE);
        const amountOutWord = ev.data.slice(2 + WORD_SIZE, 2 + WORD_SIZE * 2);
        const feeWord = ev.data.slice(2 + WORD_SIZE * 2, 2 + WORD_SIZE * 3);
        const amountInRaw = wordToBigInt('0x' + amountInWord);
        const amountOutRaw = wordToBigInt('0x' + amountOutWord);
        const feeRaw = wordToBigInt('0x' + feeWord);

        // possibly rebasing conversion
        const convert = (
          amount: bigint,
          token: string,
          logIdx: number
        ): bigint => {
          const meta = input.tokens[LOWER(token)];
          if (!meta) {
            throw new AdapterValidationError('MISSING_TOKEN_META', {
              token,
            });
          }
          if (!meta.rebasing) return amount;
          // find latest RebaseIndex < logIdx
          const recs = rebaseByToken[LOWER(token)] ?? [];
          // binary search (simple linear because likely few)
          let chosen: RebaseRec | undefined;
          for (let i = recs.length - 1; i >= 0; i--) {
            if (recs[i].logIndex < logIdx) {
              chosen = recs[i];
              break;
            }
          }
          if (!chosen) {
            throw new AdapterValidationError('MISSING_REBASE_INDEX', {
              txHash,
              logIndex: ev.logIndex,
              token,
            });
          }
          // underlying = shares * index / 1e27
          return (amount * chosen.index) / 10n ** 27n;
        };

        const amountIn = convert(amountInRaw, tokenIn, ev.logIndex);
        const amountOut = convert(amountOutRaw, tokenOut, ev.logIndex);
        const feeAmount = convert(feeRaw, tokenIn, ev.logIndex);

        // compute USD values
        const usdIn = usdFrom(amountIn, tokenIn);
        const feeUSD = usdFrom(feeAmount, tokenIn);

        // poolVolumes always
        poolVolumes[emitter] = (poolVolumes[emitter] ?? 0n) + usdIn;

        // continuation detection
        const predKey = `${recipient}-${tokenIn}`; // look for predecessor that sent tokenIn to this pool
        const pred = predecessorMap.get(predKey);
        const isContinuation =
          pred &&
          !pred.used &&
          pred.protocol === protocol; // same protocol

        if (!isContinuation) {
          // entry leg: add to total volume
          totalVolumeUSD += usdIn;
        } else {
          // mark predecessor consumed
          pred!.used = true;
        }

        // fee handling
        totalFeesUSD += feeUSD;
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + feeUSD;

        // store this swap as possible predecessor for later hops
        const newKey = `${emitter}-${tokenOut}`; // future swap will need recipient == this pool, tokenIn == tokenOut
        predecessorMap.set(newKey, {
          pool: emitter,
          protocol,
          used: false,
        });
      } else if (cat.name === 'FlashLoan') {
        // decode
        const asset = topicToAddress(ev.topics[2]);
        const amountWord = ev.data.slice(2, 2 + WORD_SIZE);
        const premiumWord = ev.data.slice(2 + WORD_SIZE, 2 + WORD_SIZE * 2);
        const amountRaw = wordToBigInt('0x' + amountWord);
        const premiumRaw = wordToBigInt('0x' + premiumWord);

        // rebasing conversion for premium if needed
        const meta = input.tokens[LOWER(asset)];
        if (!meta) {
          throw new AdapterValidationError('MISSING_TOKEN_META', {
            token: asset,
          });
        }
        const premium = meta.rebasing
          ? (() => {
              // find latest RebaseIndex for asset before this logIndex
              const recs = rebaseByToken[LOWER(asset)] ?? [];
              let chosen: RebaseRec | undefined;
              for (let i = recs.length - 1; i >= 0; i--) {
                if (recs[i].logIndex < ev.logIndex) {
                  chosen = recs[i];
                  break;
                }
              }
              if (!chosen) {
                throw new AdapterValidationError('MISSING_REBASE_INDEX', {
                  txHash,
                  logIndex: ev.logIndex,
                  token: asset,
                });
              }
              return (premiumRaw * chosen.index) / 10n ** 27n;
            })()
          : premiumRaw;

        const feeUSD = usdFrom(premium, asset);
        totalFeesUSD += feeUSD;
        protocolFees[protocol] = (protocolFees[protocol] ?? 0n) + feeUSD;
        // amount (principal) ignored for volume
      } else {
        // RebaseIndex and FrameResult already handled; nothing to do here
      }
    }
  }

  // Ensure all protocols that appeared have an entry (even zero)
  for (const [addr, reg] of Object.entries(input.registry)) {
    const proto = LOWER(reg.protocol);
    if (!(proto in protocolFees)) {
      protocolFees[proto] = 0n;
    }
  }

  // Ensure invariant totalFeesUSD = sum protocolFees
  const sumProtoFees = Object.values(protocolFees).reduce(
    (a, b) => a + b,
    0n
  );
  assert(totalFeesUSD === sumProtoFees, 'INVALID_INPUT'); // should never happen

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
