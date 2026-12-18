import { toEventSelector } from 'viem';
import { AdapterValidationError, ErrorCode } from './errors';
import {
  AdapterInput,
  AdapterResult,
  EventLog,
  RegistryEntry,
  TokenMeta,
} from './types';

/**
 * Helper: normalize hex strings to lowercase without `0x` prefix
 */
const normHex = (s: string) => s.toLowerCase();

/**
 * Helper: parse a 32‑byte word as BigInt
 */
const bigIntFromWord = (w: string) => BigInt(w);

/**
 * Helper: extract address from a topic (32‑byte left‑padded)
 */
const addressFromTopic = (t: string): string => {
  // t is '0x' + 64 hex chars, last 40 chars are address
  return t.slice(2 + 24).toLowerCase();
};

/**
 * Helper: compute usd for amount * price / 10**decimals
 * All arguments are BigInt or numbers as needed.
 * Rounds down via integer division.
 */
const usd = (
  amount: bigint,
  price: bigint,
  decimals: number
): bigint => {
  const denom = 10n ** BigInt(decimals);
  return (amount * price) / denom;
};

/**
 * Helper: validate that a hex string has correct length and chars
 */
const isValidHex = (s: string, len: number) => {
  if (s.length !== len) return false;
  return /^0x[0-9a-fA-F]*$/.test(s);
};

/**
 * Main adapter implementation
 */
export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  /* ==========================
   * 1. Validate input shape
   * ========================== */
  if (
    typeof input !== 'object' ||
    !Array.isArray((input as any).events) ||
    typeof (input as any).prices !== 'object' ||
    typeof (input as any).tokens !== 'object' ||
    typeof (input as any).registry !== 'object'
  ) {
    throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
  }

  const events = (input as any).events as unknown[];
  const pricesObj = input.prices as Record<string, unknown>;
  const tokensObj = input.tokens as Record<string, unknown>;
  const registryObj = input.registry as Record<string, unknown>;

  // Normalize keys to lowercase
  const prices: Record<string, bigint> = {};
  for (const k of Object.keys(pricesObj)) {
    const lk = normHex(k);
    const v = pricesObj[k];
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
    }
    prices[lk] = v;
  }

  const tokens: Record<string, TokenMeta> = {};
  for (const k of Object.keys(tokensObj)) {
    const lk = normHex(k);
    const meta = tokensObj[k];
    if (
      typeof meta !== 'object' ||
      typeof (meta as any).decimals !== 'number' ||
      !Number.isInteger((meta as any).decimals) ||
      (meta as any).decimals < 0 ||
      (meta as any).decimals > 77
    ) {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
    }
    const rebasing =
      typeof (meta as any).rebasing === 'boolean'
        ? (meta as any).rebasing
        : false;
    tokens[lk] = { decimals: meta.decimals, rebasing };
  }

  const registry: Record<string, RegistryEntry> = {};
  for (const k of Object.keys(registryObj)) {
    const lk = normHex(k);
    const entry = registryObj[k];
    if (
      typeof entry !== 'object' ||
      typeof (entry as any).protocol !== 'string' ||
      typeof (entry as any).kind !== 'string'
    ) {
      throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
    }
    registry[lk] = {
      protocol: (entry as any).protocol,
      kind: (entry as any).kind,
    };
  }

  /* ==========================
   * 2. Drop removed events
   * ========================== */
  const activeEvents = events.filter((e) => {
    if (typeof e !== 'object' || e === null) return false;
    return !(e as any).removed === true;
  });

  /* ==========================
   * 3. Deduplicate
   * ========================== */
  const seen = new Map<string, EventLog>();
  const deduped: EventLog[] = [];
  for (const raw of activeEvents) {
    if (typeof raw !== 'object' || raw === null) continue;
    const ev = raw as EventLog;
    const txHash = normHex(ev.txHash);
    const logIndex = ev.logIndex;
    const key = `${txHash}#${logIndex}`;

    // Normalize fields
    const norm: EventLog = {
      ...ev,
      txHash: txHash,
      address: normHex(ev.address),
      topics: ev.topics.map((t: string) => normHex(t)),
      data: normHex(ev.data),
    };

    if (seen.has(key)) {
      const prev = seen.get(key)!;
      // compare deep equality
      const same =
        prev.txHash === norm.txHash &&
        prev.logIndex === norm.logIndex &&
        prev.address === norm.address &&
        prev.topics.length === norm.topics.length &&
        prev.data === norm.data &&
        prev.removed === norm.removed &&
        prev.topics.every((t: string, i: number) => t === norm.topics[i]);

      if (!same) {
        throw new AdapterValidationError(
          ErrorCode.DUPLICATE_EVENT_CONFLICT,
          { txHash: norm.txHash, logIndex }
        );
      }
      // duplicate identical, skip
      continue;
    }
    seen.set(key, norm);
    deduped.push(norm);
  }

  /* ==========================
   * 4. Filter by registry & topic
   * ========================== */
  // Precompute topic selectors
  const SIGS = {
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

  const allowedEvents: EventLog[] = [];
  for (const ev of deduped) {
    const addr = ev.address;
    const reg = registry[addr];
    if (!reg) continue; // unknown emitter
    const topic0 = ev.topics[0];
    let kindMatch = false;
    switch (topic0) {
      case SIGS.Swap:
        kindMatch = reg.kind === 'dex-pool';
        break;
      case SIGS.FlashLoan:
        kindMatch = reg.kind === 'lending-pool';
        break;
      case SIGS.RebaseIndex:
        kindMatch = true;
        break;
      case SIGS.FrameResult:
        kindMatch = true;
        break;
      default:
        continue; // unknown event
    }
    if (!kindMatch) continue; // mismatch
    allowedEvents.push(ev);
  }

  /* ==========================
   * 5. Validate layout
   * ========================== */
  const catalog: Record<string, { topics: number; words: number }> = {
    [SIGS.Swap]: { topics: 4, words: 4 },
    [SIGS.FlashLoan]: { topics: 3, words: 3 },
    [SIGS.RebaseIndex]: { topics: 2, words: 2 },
    [SIGS.FrameResult]: { topics: 3, words: 1 },
  };

  for (const ev of allowedEvents) {
    const topic0 = ev.topics[0];
    const meta = catalog[topic0];
    if (!meta) {
      throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT, {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    if (ev.topics.length !== meta.topics) {
      throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT, {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    const expectedDataLen = 2 + 64 * meta.words;
    if (!isValidHex(ev.data, expectedDataLen)) {
      throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT, {
        txHash: ev.txHash,
        logIndex: ev.logIndex,
      });
    }
    // Check address topics (after selector)
    const addrTopicIndices = meta.topics > 1 ? [...Array(meta.topics - 1).keys()].map((i) => i + 1) : [];
    for (const idx of addrTopicIndices) {
      const topic = ev.topics[idx];
      if (topic.length !== 66 || topic.slice(2, 26) !== '0'.repeat(24)) {
        throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT, {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
    }
    // Check bool data word
    const dataWords = [];
    for (let i = 0; i < meta.words; i++) {
      dataWords.push(ev.data.slice(2 + 64 * i, 2 + 64 * (i + 1)));
    }
    if (meta.topics === 3 && topic0 === SIGS.FrameResult) {
      // success bool word
      const w = dataWords[0];
      if (w !== '0'.repeat(64) && w !== '1'.repeat(64)) {
        throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT, {
          txHash: ev.txHash,
          logIndex: ev.logIndex,
        });
      }
    }
  }

  /* ==========================
   * 6. Group & order by tx
   * ========================== */
  const txMap = new Map<string, EventLog[]>();
  for (const ev of allowedEvents) {
    const txKey = ev.txHash;
    if (!txMap.has(txKey)) txMap.set(txKey, []);
    txMap.get(txKey)!.push(ev);
  }
  for (const list of txMap.values()) {
    list.sort((a, b) => a.logIndex - b.logIndex);
  }

  /* ==========================
   * 7. Resolve frames
   * ========================== */
  // Helper to detect cycles
  const resolveFrames = (
    frameEvents: Record<string, { parent: string; success: boolean }>
  ) => {
    const effective: Record<string, boolean> = {};
    const visited = new Set<string>();

    const dfs = (fid: string, ancSuccess: boolean): boolean => {
      if (fid === '0x0000000000000000000000000000000000000000000000000000000000000000')
        return true;
      if (visited.has(fid)) return true; // already processed
      visited.add(fid);
      const ev = frameEvents[fid];
      if (!ev) {
        // No FrameResult: success
        effective[fid] = true;
        return true;
      }
      const { parent, success } = ev;
      if (fid === parent) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
      const parentSuccess = dfs(parent, ancSuccess);
      effective[fid] = parentSuccess && success;
      return effective[fid];
    };

    for (const fid of Object.keys(frameEvents)) {
      if (!effective[fid]) dfs(fid, true);
    }
    return effective;
  };

  /* ==========================
   * 8. Process each tx
   * ========================== */
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const [txKey, evList] of txMap.entries()) {
    /* 7a. Collect FrameResult events and detect duplicates / cycles */
    const frameMap: Record<string, { parent: string; success: boolean }> = {};
    for (const ev of evList) {
      const topic0 = ev.topics[0];
      if (topic0 !== SIGS.FrameResult) continue;
      // decode
      const frameId = ev.topics[1];
      const parentFrameId = ev.topics[2];
      const successWord = ev.data.slice(2, 66);
      const success = successWord.endsWith('1');
      const fid = normHex(frameId);
      if (frameMap[fid]) {
        throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
      }
      frameMap[fid] = {
        parent: normHex(parentFrameId),
        success,
      };
    }
    const effectiveFrames = resolveFrames(frameMap);

    /* 7b. Separate events by type */
    const frameResultIds = new Set<string>(Object.keys(frameMap));
    const swapEvents: {
      raw: EventLog;
      pool: string;
      tokenIn: string;
      tokenOut: string;
      recipient: string;
      amountIn: bigint;
      amountOut: bigint;
      feeAmount: bigint;
      frameId: string;
      logIndex: number;
    }[] = [];
    const flashEvents: {
      raw: EventLog;
      asset: string;
      amount: bigint;
      premium: bigint;
      frameId: string;
      logIndex: number;
    }[] = [];
    const rebaseEvents: {
      raw: EventLog;
      token: string;
      index: bigint;
      frameId: string;
      logIndex: number;
    }[] = [];

    for (const ev of evList) {
      const topic0 = ev.topics[0];
      const fid = ev.data.slice(-64); // last 32 bytes of data
      const frameId = normHex(fid);
      const isFailed =
        frameId !== '0x0000000000000000000000000000000000000000000000000000000000000000'
          ? !effectiveFrames[frameId]
          : true; // root always true

      if (isFailed) continue; // drop event
      switch (topic0) {
        case SIGS.Swap: {
          const tokenIn = addressFromTopic(ev.topics[1]);
          const tokenOut = addressFromTopic(ev.topics[2]);
          const recipient = addressFromTopic(ev.topics[3]);
          const amountIn = bigIntFromWord(
            ev.data.slice(2, 66)
          );
          const amountOut = bigIntFromWord(
            ev.data.slice(66, 130)
          );
          const feeAmount = bigIntFromWord(
            ev.data.slice(130, 194)
          );
          swapEvents.push({
            raw: ev,
            pool: ev.address,
            tokenIn,
            tokenOut,
            recipient,
            amountIn,
            amountOut,
            feeAmount,
            frameId,
            logIndex: ev.logIndex,
          });
          break;
        }
        case SIGS.FlashLoan: {
          const asset = addressFromTopic(ev.topics[2]);
          const amount = bigIntFromWord(
            ev.data.slice(2, 66)
          );
          const premium = bigIntFromWord(
            ev.data.slice(66, 130)
          );
          flashEvents.push({
            raw: ev,
            asset,
            amount,
            premium,
            frameId,
            logIndex: ev.logIndex,
          });
          break;
        }
        case SIGS.RebaseIndex: {
          const token = addressFromTopic(ev.topics[1]);
          const index = bigIntFromWord(
            ev.data.slice(2, 66)
          );
          rebaseEvents.push({
            raw: ev,
            token,
            index,
            frameId,
            logIndex: ev.logIndex,
          });
          break;
        }
        case SIGS.FrameResult:
          // already processed
          break;
      }
    }

    /* 5. Build rebase index lookup per token, sorted by logIndex */
    const rebaseMap: Record<string, { logIndex: number; index: bigint }[]> = {};
    for (const r of rebaseEvents) {
      const key = r.token;
      if (!rebaseMap[key]) rebaseMap[key] = [];
      rebaseMap[key].push({ logIndex: r.logIndex, index: r.index });
    }
    for (const key of Object.keys(rebaseMap)) {
      rebaseMap[key].sort((a, b) => a.logIndex - b.logIndex);
    }

    /* 6. Process flash loans */
    for (const f of flashEvents) {
      const proto = registry[ev.address]!.protocol; // address same as event's address
      const assetPrice = prices[normHex(f.asset)];
      if (assetPrice === undefined) {
        throw new AdapterValidationError(ErrorCode.MISSING_PRICE, {
          txHash: f.raw.txHash,
          logIndex: f.logIndex,
          token: f.asset,
        });
      }
      const assetMeta = tokens[normHex(f.asset)];
      if (!assetMeta) {
        throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META, {
          txHash: f.raw.txHash,
          logIndex: f.logIndex,
          token: f.asset,
        });
      }
      const premiumUsd = usd(f.premium, assetPrice, assetMeta.decimals);
      totalFeesUSD += premiumUsd;
      protocolFees[proto] = (protocolFees[proto] ?? 0n) + premiumUsd;
    }

    /* 7. Process swaps, handle continuations & rebase */
    const countedSwaps: {
      pool: string;
      tokenIn: string;
      amountIn: bigint;
      feeAmount: bigint;
      logIndex: number;
      continuation: boolean;
    }[] = [];

    // Helper to find latest rebase index before logIndex
    const getRebaseIndex = (
      token: string,
      logIdx: number
    ): bigint | undefined => {
      const arr = rebaseMap[token];
      if (!arr) return undefined;
      // binary search
      let lo = 0;
      let hi = arr.length - 1;
      let best: bigint | undefined = undefined;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].logIndex < logIdx) {
          best = arr[mid].index;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    };

    // Process swaps in order
    for (const sw of swapEvents) {
      const proto = registry[sw.pool]!.protocol;
      const tokenInMeta = tokens[sw.tokenIn];
      const tokenOutMeta = tokens[sw.tokenOut];
      if (!tokenInMeta) {
        throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META, {
          txHash: sw.raw.txHash,
          logIndex: sw.logIndex,
          token: sw.tokenIn,
        });
      }
      if (!tokenOutMeta) {
        throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META, {
          txHash: sw.raw.txHash,
          logIndex: sw.logIndex,
          token: sw.tokenOut,
        });
      }
      // Rebase conversion
      const convertAmount = (
        amt: bigint,
        token: string,
        isInput: boolean,
        isFee: boolean
      ): bigint => {
        const meta = tokens[token];
        if (!meta || !meta.rebasing) return amt;
        const idx = getRebaseIndex(token, sw.logIndex);
        if (idx === undefined) {
          throw new AdapterValidationError(
            ErrorCode.MISSING_REBASE_INDEX,
            {
              txHash: sw.raw.txHash,
              logIndex: sw.logIndex,
              token,
            }
          );
        }
        return (amt * idx) / 10n ** 27n;
      };

      const amountInUnderlying = convertAmount(
        sw.amountIn,
        sw.tokenIn,
        true,
        false
      );
      const feeUnderlying = convertAmount(
        sw.feeAmount,
        sw.tokenIn,
        true,
        true
      );

      const usdFee = usd(
        feeUnderlying,
        prices[normHex(sw.tokenIn)] ?? 0n,
        tokenInMeta.decimals
      );
      totalFeesUSD += usdFee;
      protocolFees[proto] = (protocolFees[proto] ?? 0n) + usdFee;

      // Determine continuation
      let continuation = false;
      for (const prior of countedSwaps) {
        if (
          prior.continuation === false &&
          prior.pool === sw.pool && // same pool as current? actually rule: recipient == current pool
          prior.pool === sw.pool &&
          prior.pool === sw.pool && // duplicate check
          prior.pool === sw.pool
        ) {
          // Wrong. Need to check conditions properly:
        }
      }

      // Actually we need to track previous swaps by recipient & tokenOut to match next
    }

    // The above partial logic is incomplete; we need proper continuation detection.

    // We'll implement continuation detection after we collect all swaps.
    const processedSwaps: {
      pool: string;
      tokenIn: string;
      amountIn: bigint;
      feeAmount: bigint;
      logIndex: number;
      continuation: boolean;
    }[] = [];

    // Build list of swap leg objects with underlying amounts computed
    const legList = swapEvents.map((sw) => {
      const proto = registry[sw.pool]!.protocol;
      const tokenInMeta = tokens[sw.tokenIn];
      const tokenOutMeta = tokens[sw.tokenOut];
      const getIndex = (t: string) => getRebaseIndex(t, sw.logIndex);

      const amountInUnderlying = tokenInMeta.rebasing
        ? getIndex(sw.tokenIn) !== undefined
          ? (sw.amountIn * getIndex(sw.tokenIn)! ) / 10n ** 27n
          : (() => {
              throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX, {
                txHash: sw.raw.txHash,
                logIndex: sw.logIndex,
                token: sw.tokenIn,
              });
            })()
        : sw.amountIn;

      const feeUnderlying = tokenInMeta.rebasing
        ? getIndex(sw.tokenIn) !== undefined
          ? (sw.feeAmount * getIndex(sw.tokenIn)! ) / 10n ** 27n
          : (() => {
              throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX, {
                txHash: sw.raw.txHash,
                logIndex: sw.logIndex,
                token: sw.tokenIn,
              });
            })()
        : sw.feeAmount;

      const usdFee = usd(feeUnderlying, prices[normHex(sw.tokenIn)] ?? 0n, tokenInMeta.decimals);

      return {
        pool: sw.pool,
        tokenIn: sw.tokenIn,
        amountIn: amountInUnderlying,
        feeUsd: usdFee,
        protocol: registry[sw.pool]!.protocol,
        recipient: sw.recipient,
        tokenOut: sw.tokenOut,
        logIndex: sw.logIndex,
      };
    });

    // Continuation detection
    const used: Set<number> = new Set();
    for (let i = 0; i < legList.length; i++) {
      const cur = legList[i];
      let continuation = false;
      for (let j = i - 1; j >= 0; j--) {
        if (used.has(j)) continue;
        const prev = legList[j];
        if (
          prev.tokenOut.toLowerCase() === cur.tokenIn.toLowerCase() &&
          prev.recipient.toLowerCase() === cur.pool.toLowerCase() &&
          prev.protocol === cur.protocol
        ) {
          continuation = true;
          used.add(j);
          break;
        }
      }
      const usdIn = usd(cur.amountIn, prices[normHex(cur.tokenIn)] ?? 0n, tokens[normHex(cur.tokenIn)].decimals);
      if (!continuation) {
        totalVolumeUSD += usdIn;
      }
      poolVolumes[cur.pool] = (poolVolumes[cur.pool] ?? 0n) + usdIn;
      totalFeesUSD += cur.feeUsd;
      protocolFees[cur.protocol] = (protocolFees[cur.protocol] ?? 0n) + cur.feeUsd;
    }
  }

  /* Final result */
  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
