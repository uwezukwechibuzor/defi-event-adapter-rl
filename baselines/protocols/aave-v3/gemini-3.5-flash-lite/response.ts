import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const FLASH_LOAN_TOPIC0 = '0x631042c832b07452973831137f2d73e395028b44b250dedc5abb0ee766e168ac';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};

  // Deduplicate events by txHash and logIndex
  const seen = new Set<string>();
  const uniqueEvents: RawEvent[] = [];

  for (const event of events) {
    if (event.removed) {
      continue;
    }
    const key = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seen.has(key)) {
      throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event detected for key: ${key}`, { txHash: event.txHash, logIndex: event.logIndex });
    }
    seen.add(key);
    uniqueEvents.push(event);
  }

  for (const event of uniqueEvents) {
    const emitter = event.address.toLowerCase();
    const contractMeta = registry[emitter];

    // If the event comes from an address not in input.registry, ignore it.
    if (!contractMeta) {
      continue;
    }

    // Check if it's a FlashLoan event
    if (event.topics.length > 0 && event.topics[0].toLowerCase() === FLASH_LOAN_TOPIC0) {
      if (contractMeta.protocol !== 'aave-v3') {
        // Only process if it matches the expected protocol for the reference implementation / task
        // Or process generically if registered, but Aave v3 is specified.
      }

      if (event.topics.length < 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan event missing required topics');
      }

      const asset = ('0x' + event.topics[2].slice(-40)).toLowerCase();
      
      if (!event.data || event.data.length < 258) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan event data too short');
      }

      const hex = event.data.slice(2);
      let premium: bigint;
      try {
        premium = BigInt('0x' + hex.slice(128, 192));
      } catch {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse premium from FlashLoan event data');
      }

      if (premium > 0n) {
        const price = prices[asset];
        if (price === undefined) {
          throw new AdapterValidationError('MISSING_PRICE', `Missing price for asset: ${asset}`, { asset });
        }

        const tokenMeta = tokens[asset];
        if (!tokenMeta || tokenMeta.decimals === undefined) {
          throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for asset: ${asset}`, { asset });
        }

        const decimals = BigInt(tokenMeta.decimals);
        const divisor = 10n ** decimals;

        // Apply per-event floor rounding
        const feeUSD = (premium * price) / divisor;

        totalFeesUSD += feeUSD;

        const proto = contractMeta.protocol;
        protocolFees[proto] = (protocolFees[proto] || 0n) + feeUSD;
      }
    }
  }

  return {
    totalVolumeUSD: 0n,
    totalFeesUSD,
    protocolFees,
    poolVolumes: {},
  };
}
