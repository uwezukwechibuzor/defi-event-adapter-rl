import {
  AdapterInput,
  AdapterResult,
  RawEvent,
  DecodedSwap,
  ContractMeta,
  TokenMeta
} from './types';
import { AdapterValidationError } from './errors';

const SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const TWO256 = 1n << 256n;
const INT256_MAX = (1n << 255n) - 1n;

function decodeInt256(word: string): bigint {
  const cleanWord = word.startsWith('0x') ? word : '0x' + word;
  const raw = BigInt(cleanWord);
  return raw > INT256_MAX ? raw - TWO256 : raw;
}

function parseAddressFromTopic(topic: string): string {
  if (!topic || topic.length < 42) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid topic address padding');
  }
  return '0x' + topic.slice(-40).toLowerCase();
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  if (!events || !Array.isArray(events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Events must be an array');
  }

  // 1. Deduplicate events based on (txHash, logIndex)
  const seenEvents = new Map<string, RawEvent>();
  for (const event of events) {
    if (event.removed) continue;
    
    const key = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(key)) {
      const existing = seenEvents.get(key)!;
      // Check for conflict: if same (txHash, logIndex) but different emitter/topics/data, throw DUPLICATE_EVENT_CONFLICT
      if (
        existing.address.toLowerCase() !== event.address.toLowerCase() ||
        existing.data !== event.data ||
        existing.topics.length !== event.topics.length ||
        existing.topics.some((t, i) => t !== event.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting duplicate event detected', { txHash: event.txHash, logIndex: event.logIndex });
      }
      continue;
    }
    seenEvents.set(key, event);
  }

  // Group valid events by transaction to track multi-hop continuations and flash loans per transaction
  const txEventsMap = new Map<string, RawEvent[]>();
  for (const event of seenEvents.values()) {
    const txHash = event.txHash.toLowerCase();
    let txList = txEventsMap.get(txHash);
    if (!txList) {
      txList = [];
      txEventsMap.set(txHash, txList);
    }
    txList.push(event);
  }

  const allSwaps: DecodedSwap[] = [];

  for (const [txHash, txList] of txEventsMap.entries()) {
    // Sort events by logIndex ascending within the tx
    txList.sort((a, b) => a.logIndex - b.logIndex);

    const txSwaps: DecodedSwap[] = [];

    for (const event of txList) {
      const emitter = event.address.toLowerCase();
      const meta = registry[emitter] || registry[event.address];
      
      // Ignore unknown emitters or non-dex-pool contracts
      if (!meta || meta.kind !== 'dex-pool') {
        continue;
      }

      if (!event.topics || event.topics.length === 0 || event.topics[0].toLowerCase() !== SWAP_TOPIC) {
        continue;
      }

      if (!event.data || event.data.length < 130) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap event data too short', { txHash, logIndex: event.logIndex });
      }

      const dataHex = event.data.startsWith('0x') ? event.data.slice(2) : event.data;
      if (dataHex.length < 128) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap event data hex payload invalid', { txHash, logIndex: event.logIndex });
      }

      const amount0Hex = '0x' + dataHex.slice(0, 64);
      const amount1Hex = '0x' + dataHex.slice(64, 128);

      let amount0: bigint;
      let amount1: bigint;
      try {
        amount0 = decodeInt256(amount0Hex);
        amount1 = decodeInt256(amount1Hex);
      } catch (e) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to decode int256 amounts', { txHash, logIndex: event.logIndex, error: String(e) });
      }

      // Identify token0 and token1 from registry
      // Registry might not have token0/token1 explicitly if it's standard uniswap-v3, but let's check registry record or fallback to known standard token sorting:
      // In the prompt description, registry contains `token0` and `token1`. If not present, we can look up from tokens or assume standard address sorting if needed.
      // Actually, spec says registry provides feePips, token0, and token1 for V3 pools.
      const poolMeta = meta as any;
      let token0 = poolMeta.token0 ? poolMeta.token0.toLowerCase() : '';
      let token1 = poolMeta.token1 ? poolMeta.token1.toLowerCase() : '';

      if (!token0 || !token1) {
        // Fallback or error if token0/token1 missing from registry
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token0/token1 in registry for pool ${emitter}`, { pool: emitter });
      }

      let tokenIn = '';
      let tokenOut = '';
      let amountIn = 0n;
      let amountOut = 0n;
      let isFlashLoan = false;

      if (amount0 > 0n && amount1 < 0n) {
        tokenIn = token0;
        tokenOut = token1;
        amountIn = amount0;
        amountOut = -amount1;
      } else if (amount1 > 0n && amount0 < 0n) {
        tokenIn = token1;
        tokenOut = token0;
        amountIn = amount1;
        amountOut = -amount0;
      } else if (amount0 === 0n && amount1 === 0n) {
        // Zero amounts - treat as flash loan or zero-volume swap
        isFlashLoan = true;
        tokenIn = token0;
        tokenOut = token1;
        amountIn = 0n;
        amountOut = 0n;
      } else {
        // Both positive or both negative -> flash loan or malformed
        isFlashLoan = true;
        tokenIn = token0;
        tokenOut = token1;
        amountIn = amount0 > 0n ? amount0 : (amount1 > 0n ? amount1 : 0n);
        amountOut = 0n;
      }

      const feePips = poolMeta.feePips !== undefined ? BigInt(poolMeta.feePips) : 3000n;
      const feeAmount = isFlashLoan ? 0n : (amountIn * feePips) / 1_000_000n;

      const recipient = event.topics.length > 2 ? parseAddressFromTopic(event.topics[2]) : '';

      const decodedSwap: DecodedSwap = {
        protocol: meta.protocol,
        pool: emitter,
        tokenIn,
        tokenOut,
        amountIn,
        amountOut,
        feeAmount,
        isFlashLoan,
        isInternal: false,
        success: true,
        timestamp: event.blockNumber
      };

      // Check multi-hop continuation
      // Leg 2 is a continuation if topics[2] (recipient of leg 1) equals the pool address of leg 2 AND leg2.tokenIn == leg1.tokenOut.
      if (txSwaps.length > 0) {
        const prevSwap = txSwaps[txSwaps.length - 1];
        if (prevSwap.protocol === decodedSwap.protocol) {
          // Check recipient of previous leg vs current pool
          // In Uniswap V3, topics[1] is sender, topics[2] is recipient.
          // Let's verify recipient from previous event's topics[2]
          const prevEvent = txList[txSwaps.length - 1];
          const prevRecipient = prevEvent.topics.length > 2 ? parseAddressFromTopic(prevEvent.topics[2]) : '';
          
          if (prevRecipient === emitter && decodedSwap.tokenIn === prevSwap.tokenOut) {
            decodedSwap.isInternal = true;
          }
        }
      }

      txSwaps.push(decodedSwap);
    }

    allSwaps.push(...txSwaps);
  }

  // 3. Calculate volume and fees with strict validation and floor rounding
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const swap of allSwaps) {
    if (!swap.success || swap.isFlashLoan || swap.isInternal) {
      continue;
    }

    const tokenIn = swap.tokenIn;
    const price = prices[tokenIn] ?? prices[tokenIn.toLowerCase()];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${tokenIn}`, { token: tokenIn });
    }

    const meta = tokens[tokenIn] ?? tokens[tokenIn.toLowerCase()];
    if (!meta || meta.decimals === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for token ${tokenIn}`, { token: tokenIn });
    }

    const decimals = BigInt(meta.decimals);
    const divisor = 10n ** decimals;

    // Apply per-leg floor rounding
    const volumeUSD = (swap.amountIn * price) / divisor;
    const feeUSD = (swap.feeAmount * price) / divisor;

    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    const proto = swap.protocol;
    protocolFees[proto] = (protocolFees[proto] || 0n) + feeUSD;

    const pool = swap.pool.toLowerCase();
    poolVolumes[pool] = (poolVolumes[pool] || 0n) + volumeUSD;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes
  };
}
