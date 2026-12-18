import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const FLASH_LOAN_TOPIC0 = '0x631042c832b07452973831137f2d73e395028b44b250dedc5abb0ee766e168ac';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  if (!events || !Array.isArray(events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Events must be an array');
  }

  // Deduplication map: txHash-logIndex -> RawEvent
  const seenEvents = new Map<string, RawEvent>();
  for (const event of events) {
    if (event.removed) {
      continue;
    }
    const key = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(key)) {
      const existing = seenEvents.get(key)!;
      // Check for conflict if duplicate has different data/topics/address
      if (
        existing.address.toLowerCase() !== event.address.toLowerCase() ||
        existing.data !== event.data ||
        existing.topics.length !== event.topics.length ||
        existing.topics.some((t, i) => t !== event.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Duplicate event with conflicting content', { key });
      }
      continue;
    }
    seenEvents.set(key, event);
  }

  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const event of seenEvents.values()) {
    const emitter = event.address.toLowerCase();
    const contractMeta = registry[emitter];

    // Ignore events from unregistered emitters
    if (!contractMeta) {
      continue;
    }

    // We only care about FlashLoan events for Aave V3 lending pools
    if (event.topics.length === 0 || event.topics[0].toLowerCase() !== FLASH_LOAN_TOPIC0) {
      continue;
    }

    if (contractMeta.kind !== 'lending-pool') {
      continue;
    }

    // Extract asset from topics[2]
    if (!event.topics[2] || event.topics[2].length < 42) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan event missing or malformed asset in topics[2]');
    }
    const asset = ('0x' + event.topics[2].slice(-40)).toLowerCase();

    // Check data length (minimum 4 words = 128 bytes = 256 hex chars + '0x' = 258 chars)
    if (!event.data || event.data.length < 258) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan event data is too short');
    }

    const hex = event.data.slice(2);
    let premium: bigint;
    try {
      premium = BigInt('0x' + hex.slice(128, 192));
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse premium from FlashLoan data');
    }

    if (premium === 0n) {
      continue;
    }

    const price = prices[asset];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for asset ${asset}`, { asset });
    }

    const tokenMeta = tokens[asset];
    if (!tokenMeta || tokenMeta.decimals === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for asset ${asset}`, { asset });
    }

    const decimals = BigInt(tokenMeta.decimals);
    const denominator = 10n ** decimals;

    // feeUSD = premium * prices[asset] / 10n ** BigInt(tokens[asset].decimals)
    // Floor rounding is naturally applied via integer division in BigInt
    const feeUSD = (premium * price) / denominator;

    totalFeesUSD += feeUSD;

    const protocol = contractMeta.protocol;
    protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;
  }

  return {
    totalVolumeUSD: 0n,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
