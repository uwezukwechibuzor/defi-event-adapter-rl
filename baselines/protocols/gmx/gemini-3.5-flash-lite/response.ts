import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

// GMX V1 Swap event selector
const SWAP_TOPIC0 = '0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || !Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Input events must be an array');
  }

  const { events, prices, tokens, registry } = input;

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Deduplication map: txHash-logIndex -> event
  const seenEvents = new Map<string, RawEvent>();

  for (const event of events) {
    if (!event || typeof event.txHash !== 'string' || typeof event.logIndex !== 'number') {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Event missing txHash or logIndex');
    }

    if (event.removed) {
      continue;
    }

    const key = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(key)) {
      throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event detected: ${key}`);
    }
    seenEvents.set(key, event);

    // Check if topics[0] matches GMX Swap
    if (!event.topics || event.topics.length === 0 || event.topics[0].toLowerCase() !== SWAP_TOPIC0) {
      continue;
    }

    // Check registry for emitter address
    const emitter = event.address ? event.address.toLowerCase() : '';
    const contractMeta = registry[emitter];
    if (!contractMeta) {
      continue;
    }

    const protocol = contractMeta.protocol;

    // Validate data length: 7 words * 32 bytes = 224 bytes = 448 hex chars + '0x' (450 chars)
    if (!event.data || typeof event.data !== 'string' || !event.data.startsWith('0x')) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Event data must start with 0x');
    }

    const hex = event.data.slice(2);
    if (hex.length < 448) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Event data too short for GMX Swap');
    }

    // Extract fields
    const tokenIn = '0x' + hex.slice(88, 128).toLowerCase();
    const tokenOut = '0x' + hex.slice(152, 192).toLowerCase();

    let amountIn: bigint;
    let amountOut: bigint;
    let amountOutAfterFees: bigint;

    try {
      amountIn = BigInt('0x' + hex.slice(192, 256));
      amountOut = BigInt('0x' + hex.slice(256, 320));
      amountOutAfterFees = BigInt('0x' + hex.slice(320, 384));
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse BigInt from event data');
    }

    // Validate token metadata and prices for tokenIn
    const metaIn = tokens[tokenIn];
    if (!metaIn || typeof metaIn.decimals !== 'number') {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for tokenIn: ${tokenIn}`, { token: tokenIn });
    }

    const priceIn = prices[tokenIn];
    if (priceIn === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for tokenIn: ${tokenIn}`, { token: tokenIn });
    }

    // Validate token metadata and prices for tokenOut
    const metaOut = tokens[tokenOut];
    if (!metaOut || typeof metaOut.decimals !== 'number') {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for tokenOut: ${tokenOut}`, { token: tokenOut });
    }

    const priceOut = prices[tokenOut];
    if (priceOut === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for tokenOut: ${tokenOut}`, { token: tokenOut });
    }

    // Volume USD calculation: amountIn * prices[tokenIn] / 10n ** decimals[tokenIn]
    const decimalsInBig = BigInt(metaIn.decimals);
    const volumeUSD = (amountIn * priceIn) / (10n ** decimalsInBig);

    // Fee calculation: feeTokenOut = amountOut - amountOutAfterFees
    const feeTokenOut = amountOut >= amountOutAfterFees ? amountOut - amountOutAfterFees : 0n;
    const decimalsOutBig = BigInt(metaOut.decimals);
    const feeUSD = (feeTokenOut * priceOut) / (10n ** decimalsOutBig);

    // Accumulate totals
    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    // Accumulate protocol fees
    protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;

    // Accumulate pool volumes
    poolVolumes[emitter] = (poolVolumes[emitter] || 0n) + volumeUSD;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
