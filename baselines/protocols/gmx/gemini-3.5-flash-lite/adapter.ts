import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const GMX_VAULT = '0x489ee077994b6658eafa855c308275ead8097c4a'.toLowerCase();
const SWAP_TOPIC = '0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Track processed events per txHash + logIndex for deduplication
  const seenEvents = new Set<string>();

  for (const event of events) {
    if (event.removed) {
      continue;
    }

    const emitter = event.address.toLowerCase();
    const meta = registry[emitter];

    // Unknown emitters are ignored
    if (!meta) {
      continue;
    }

    // Only process GMX V1 Vault events
    if (meta.protocol !== 'gmx' || emitter !== GMX_VAULT) {
      continue;
    }

    const eventKey = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(eventKey)) {
      throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event detected: ${eventKey}`);
    }
    seenEvents.add(eventKey);

    if (!event.topics || event.topics.length === 0 || event.topics[0].toLowerCase() !== SWAP_TOPIC) {
      continue;
    }

    const hex = event.data.startsWith('0x') ? event.data.slice(2) : event.data;
    if (hex.length < 448) {
      throw new AdapterValidationError('MALFORMED_EVENT', `GMX Swap event data too short: ${event.data}`);
    }

    const tokenIn = '0x' + hex.slice(88, 128).toLowerCase();
    const tokenOut = '0x' + hex.slice(152, 192).toLowerCase();

    let amountIn: bigint;
    let amountOut: bigint;
    let amountOutAfterFees: bigint;

    try {
      amountIn = BigInt('0x' + hex.slice(192, 256));
      amountOut = BigInt('0x' + hex.slice(256, 320));
      amountOutAfterFees = BigInt('0x' + hex.slice(320, 384));
    } catch (e) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Failed to parse GMX Swap amounts: ${(e as Error).message}`);
    }

    // Validate token metadata
    const tokenInMeta = tokens[tokenIn];
    if (!tokenInMeta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for tokenIn: ${tokenIn}`);
    }

    const tokenOutMeta = tokens[tokenOut];
    if (!tokenOutMeta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata for tokenOut: ${tokenOut}`);
    }

    // Validate prices
    const priceIn = prices[tokenIn];
    if (priceIn === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for tokenIn: ${tokenIn}`);
    }

    const priceOut = prices[tokenOut];
    if (priceOut === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for tokenOut: ${tokenOut}`);
    }

    // Volume calculation: volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
    const decimalsIn = BigInt(tokenInMeta.decimals);
    const volumeUSD = (amountIn * priceIn) / (10n ** decimalsIn);

    // Fee calculation: feeTokenOut = amountOut - amountOutAfterFees
    // feeUSD = feeTokenOut * prices[tokenOut] / 10n ** BigInt(tokens[tokenOut].decimals)
    const feeTokenOut = amountOut >= amountOutAfterFees ? amountOut - amountOutAfterFees : 0n;
    const decimalsOut = BigInt(tokenOutMeta.decimals);
    const feeUSD = (feeTokenOut * priceOut) / (10n ** decimalsOut);

    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    protocolFees['gmx'] = (protocolFees['gmx'] || 0n) + feeUSD;
    poolVolumes[GMX_VAULT] = (poolVolumes[GMX_VAULT] || 0n) + volumeUSD;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
