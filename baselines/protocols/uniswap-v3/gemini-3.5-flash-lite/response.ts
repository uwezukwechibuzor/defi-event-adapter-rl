import { toEventSelector } from 'viem';

// --- Shared Interfaces and Error Classes ---

export interface RawEvent {
  txHash: string;
  logIndex: number;
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  removed: boolean;
}

export interface DecodedSwap {
  protocol: string;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  isFlashLoan: boolean;
  isInternal: boolean;
  success: boolean;
  timestamp: number;
}

export interface AdapterResult {
  totalVolumeUSD: bigint;
  totalFeesUSD: bigint;
  protocolFees: Record<string, bigint>;
  poolVolumes: Record<string, bigint>;
}

export interface TokenMeta {
  decimals: number;
  rebasing?: boolean;
}

export type ContractKind = 'dex-pool' | 'lending-pool';

export interface ContractMeta {
  protocol: string;
  kind: ContractKind;
  feePips?: number;
  token0?: string;
  token1?: string;
}

export interface AdapterInput {
  events: RawEvent[];
  prices: Record<string, bigint>;
  tokens: Record<string, TokenMeta>;
  registry: Record<string, ContractMeta>;
}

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

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AdapterValidationError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// --- Helper Functions ---

function decodeInt256(word: string): bigint {
  const cleanWord = word.startsWith('0x') ? word : '0x' + word;
  if (cleanWord.length !== 66) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid word length for int256: ${cleanWord}`);
  }
  const raw = BigInt(cleanWord);
  const TWO256 = 1n << 256n;
  const INT256_MAX = (1n << 255n) - 1n;
  return raw > INT256_MAX ? raw - TWO256 : raw;
}

function parseAddressFromTopic(topic: string): string {
  if (!topic || topic.length < 42) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic address: ${topic}`);
  }
  return '0x' + topic.slice(-40).toLowerCase();
}

// --- Main Adapter Implementation ---

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || !Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Input events must be an array');
  }

  const SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';

  // 1. Deduplication and basic validation
  const eventMap = new Map<string, RawEvent>();
  for (const ev of input.events) {
    if (ev.removed) continue;
    const key = `${ev.txHash.toLowerCase()}-${ev.logIndex}`;
    if (eventMap.has(key)) {
      const existing = eventMap.get(key)!;
      if (
        existing.address.toLowerCase() !== ev.address.toLowerCase() ||
        existing.topics[0]?.toLowerCase() !== ev.topics[0]?.toLowerCase() ||
        existing.data.toLowerCase() !== ev.data.toLowerCase()
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Conflicting duplicate event at ${key}`);
      }
      continue;
    }
    eventMap.set(key, ev);
  }

  // Sort events by blockNumber, then txHash, then logIndex
  const sortedEvents = Array.from(eventMap.values()).sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
    const txCmp = a.txHash.toLowerCase().localeCompare(b.txHash.toLowerCase());
    if (txCmp !== 0) return txCmp;
    return a.logIndex - b.logIndex;
  });

  // Group by transaction to analyze multi-hop routes / flash loans
  const txEventsMap = new Map<string, RawEvent[]>();
  for (const ev of sortedEvents) {
    const txHash = ev.txHash.toLowerCase();
    let list = txEventsMap.get(txHash);
    if (!list) {
      list = [];
      txEventsMap.set(txHash, list);
    }
    list.push(ev);
  }

  const swapsByTx = new Map<string, DecodedSwap[]>();

  for (const [txHash, txEvs] of txEventsMap.entries()) {
    const decodedSwaps: DecodedSwap[] = [];

    for (const ev of txEvs) {
      const topics = ev.topics || [];
      if (topics.length === 0 || topics[0].toLowerCase() !== SWAP_TOPIC) {
        continue; // Not a Uniswap V3 Swap event
      }

      const emitter = ev.address.toLowerCase();
      const meta = input.registry[emitter];
      if (!meta || meta.protocol !== 'uniswap-v3' || meta.kind !== 'dex-pool') {
        continue;
      }

      if (topics.length < 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', `Swap event missing topics`, { txHash, logIndex: ev.logIndex });
      }

      const sender = parseAddressFromTopic(topics[1]);
      const recipient = parseAddressFromTopic(topics[2]);

      const data = ev.data || '';
      // Data expected: amount0 (32), amount1 (32), sqrtPriceX96 (32), liquidity (32), tick (32) = 160 bytes (320 hex chars + 2)
      if (!data.startsWith('0x') || data.length < 2 + 5 * 64) {
        throw new AdapterValidationError('MALFORMED_EVENT', `Invalid data length for Swap event`, { txHash, logIndex: ev.logIndex });
      }

      const amount0Hex = '0x' + data.slice(2, 66);
      const amount1Hex = '0x' + data.slice(66, 130);

      const amount0 = decodeInt256(amount0Hex);
      const amount1 = decodeInt256(amount1Hex);

      // Determine tokens and amounts
      // Uniswap V3 pools have token0 and token1 defined in registry or sorted by address
      let token0 = meta.token0 ? meta.token0.toLowerCase() : '';
      let token1 = meta.token1 ? meta.token1.toLowerCase() : '';

      if (!token0 || !token1) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Registry entry missing token0/token1 for pool ${emitter}`);
      }

      let tokenIn = '';
      let tokenOut = '';
      let amountIn = 0n;
      let amountOut = 0n;

      if (amount0 > 0n && amount1 < 0n) {
        tokenIn = token0;
        amountIn = amount0;
        tokenOut = token1;
        amountOut = -amount1;
      } else if (amount1 > 0n && amount0 < 0n) {
        tokenIn = token1;
        amountIn = amount1;
        tokenOut = token0;
        amountOut = -amount0;
      } else if (amount0 === 0n && amount1 === 0n) {
        // Zero amount swap, treat as no-op / invalid volume
        continue;
      } else {
        // Flash loan or invalid state where both are positive/negative or zero
        // If both positive or both negative, it's a flash loan or malformed
        const isFlash = (amount0 > 0n && amount1 > 0n) || (amount0 < 0n && amount1 < 0n);
        decodedSwaps.push({
          protocol: 'uniswap-v3',
          pool: emitter,
          tokenIn: token0,
          tokenOut: token1,
          amountIn: amount0 > 0n ? amount0 : (amount0 < 0n ? -amount0 : 0n),
          amountOut: amount1 > 0n ? amount1 : (amount1 < 0n ? -amount1 : 0n),
          feeAmount: 0n,
          isFlashLoan: isFlash,
          isInternal: false,
          success: true,
          timestamp: ev.blockNumber
        });
        continue;
      }

      const feePips = meta.feePips !== undefined ? BigInt(meta.feePips) : 3000n;
      // feeAmount = amountIn * feePips / 1_000_000n
      const feeAmount = (amountIn * feePips) / 1_000_000n;

      decodedSwaps.push({
        protocol: 'uniswap-v3',
        pool: emitter,
        tokenIn,
        tokenOut,
        amountIn,
        amountOut,
        feeAmount,
        isFlashLoan: false,
        isInternal: false,
        success: true,
        timestamp: ev.blockNumber
      });
    }

    // Detect internal / multi-hop continuation legs
    // Leg 2 is a continuation if topics[2] (recipient of leg 1) equals the pool address of leg 2 AND leg2.tokenIn == leg1.tokenOut
    for (let i = 0; i < decodedSwaps.length; i++) {
      for (let j = 0; j < decodedSwaps.length; j++) {
        if (i === j) continue;
        const leg1 = decodedSwaps[i];
        const leg2 = decodedSwaps[j];
        // We need the raw event's recipient (topics[2]) for leg1 to check against leg2.pool
        // But we stored pool, let's verify recipient via txEvs if needed, or rely on pool chaining.
        // Wait, spec says: "Leg 2 is a continuation if topics[2] (recipient of leg 1) equals the pool address of leg 2 AND leg2.tokenIn == leg1.tokenOut"
        // Let's find the raw event for leg1 and leg2 to inspect topics[2] precisely.
      }
    }

    // Refined multi-hop check using raw events
    for (let i = 0; i < txEvs.length; i++) {
      const ev1 = txEvs[i];
      if (!ev1.topics || ev1.topics[0]?.toLowerCase() !== SWAP_TOPIC) continue;
      const pool1 = ev1.address.toLowerCase();
      const meta1 = input.registry[pool1];
      if (!meta1 || meta1.protocol !== 'uniswap-v3') continue;

      const recipient1 = parseAddressFromTopic(ev1.topics[2]);

      for (let j = 0; j < txEvs.length; j++) {
        if (i === j) continue;
        const ev2 = txEvs[j];
        if (!ev2.topics || ev2.topics[0]?.toLowerCase() !== SWAP_TOPIC) continue;
        const pool2 = ev2.address.toLowerCase();
        const meta2 = input.registry[pool2];
        if (!meta2 || meta2.protocol !== 'uniswap-v3') continue;

        if (recipient1 === pool2) {
          // Check token flow continuation
          // Decode swap 1 and swap 2 tokens to be sure
          const swap1 = decodedSwaps.find(s => s.pool === pool1 && !s.isFlashLoan);
          const swap2 = decodedSwaps.find(s => s.pool === pool2 && !s.isFlashLoan);
          if (swap1 && swap2 && swap2.tokenIn === swap1.tokenOut) {
            swap2.isInternal = true;
          }
        }
      }
    }

    swapsByTx.set(txHash, decodedSwaps);
  }

  // Calculate USD volumes and fees
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = { 'uniswap-v3': 0n };
  const poolVolumes: Record<string, bigint> = {};

  for (const [txHash, swaps] of swapsByTx.entries()) {
    for (const swap of swaps) {
      if (swap.isFlashLoan || swap.isInternal) {
        continue;
      }
      if (!swap.success) continue;

      const tokenIn = swap.tokenIn;
      const price = input.prices[tokenIn];
      if (price === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${tokenIn}`, { token: tokenIn });
      }

      const tMeta = input.tokens[tokenIn];
      if (!tMeta || tMeta.decimals === undefined) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata/decimals for token ${tokenIn}`, { token: tokenIn });
      }

      if (tMeta.rebasing) {
        throw new AdapterValidationError('MISSING_REBASE_INDEX', `Rebasing token encountered without index support: ${tokenIn}`);
      }

      const decimals = BigInt(tMeta.decimals);
      const divisor = 10n ** decimals;

      // volumeUSD = amountIn * prices[tokenIn] / 10n ** decimals (floor per leg)
      const volumeUSD = (swap.amountIn * price) / divisor;

      // feeUSD = feeAmount * prices[tokenIn] / 10n ** decimals (floor per leg)
      const feeUSD = (swap.feeAmount * price) / divisor;

      totalVolumeUSD += volumeUSD;
      totalFeesUSD += feeUSD;
      protocolFees['uniswap-v3'] = (protocolFees['uniswap-v3'] || 0n) + feeUSD;

      const poolKey = swap.pool.toLowerCase();
      poolVolumes[poolKey] = (poolVolumes[poolKey] || 0n) + volumeUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes
  };
}
