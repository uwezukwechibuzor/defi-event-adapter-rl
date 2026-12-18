import { AdapterInput, AdapterResult, RawEvent, TokenMeta } from './types';
import { AdapterValidationError } from './errors';

const TOKEN_EXCHANGE_SELECTOR = '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || !Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Input events must be an array');
  }

  // Deduplicate events by txHash and logIndex
  const seenEvents = new Set<string>();
  const uniqueEvents: RawEvent[] = [];

  for (const event of input.events) {
    if (!event || typeof event.txHash !== 'string' || typeof event.logIndex !== 'number') {
      throw new AdapterValidationError('INVALID_INPUT', 'Event is malformed or missing identification fields');
    }

    // Ignore removed events
    if (event.removed) {
      continue;
    }

    const txHashLower = event.txHash.toLowerCase();
    const uniqueKey = `${txHashLower}-${event.logIndex}`;

    if (seenEvents.has(uniqueKey)) {
      throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event found: ${uniqueKey}`);
    }
    seenEvents.add(uniqueKey);
    uniqueEvents.push(event);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const event of uniqueEvents) {
    if (!event.topics || event.topics.length === 0) {
      continue;
    }

    const topic0 = event.topics[0]?.toLowerCase();
    if (topic0 !== TOKEN_EXCHANGE_SELECTOR) {
      continue;
    }

    const emitter = event.address.toLowerCase();
    const contractMeta = input.registry[emitter];
    if (!contractMeta) {
      continue;
    }

    // Expecting kind 'dex-pool' for Curve pools
    if (contractMeta.kind !== 'dex-pool') {
      continue;
    }

    const protocol = contractMeta.protocol;

    // Check data length (128 hex characters for 4 * 32-byte words, excluding '0x')
    const cleanData = event.data.startsWith('0x') ? event.data.slice(2) : event.data;
    if (cleanData.length < 256) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'TokenExchange event data is too short');
    }

    let soldIdBig: bigint;
    let tokensSold: bigint;
    let boughtIdBig: bigint;

    try {
      soldIdBig = BigInt('0x' + cleanData.slice(0, 64));
      tokensSold = BigInt('0x' + cleanData.slice(64, 128));
      boughtIdBig = BigInt('0x' + cleanData.slice(128, 192));
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse TokenExchange parameters');
    }

    // Validate int128 bounds and non-negative
    // Max int128: 2^127 - 1
    const MAX_INT_128 = (1n << 127n) - 1n;
    const MIN_INT_128 = -(1n << 127n);

    if (soldIdBig < MIN_INT_128 || soldIdBig > MAX_INT_128 || soldIdBig < 0n) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Invalid sold_id: ${soldIdBig.toString()}`);
    }
    if (boughtIdBig < MIN_INT_128 || boughtIdBig > MAX_INT_128 || boughtIdBig < 0n) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Invalid bought_id: ${boughtIdBig.toString()}`);
    }

    // Access coins array from registry entry (handled dynamically per pool/protocol)
    // We expect registry to have a coins array or we can look it up from custom properties if defined.
    // Spec notes: registry entry carries a `coins` array. Since ContractMeta doesn't strictly type `coins` in the base interface,
    // we safely inspect it from the input registry record.
    const registryEntry = (input.registry as Record<string, any>)[emitter];
    const coins = registryEntry?.coins;
    if (!Array.isArray(coins)) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Registry entry for pool ${emitter} is missing coins array`);
    }

    const soldIdNum = Number(soldIdBig);
    if (soldIdNum >= coins.length) {
      throw new AdapterValidationError('MALFORMED_EVENT', `sold_id ${soldIdNum} out of bounds for pool coins array length ${coins.length}`);
    }

    const soldToken = String(coins[soldIdNum]).toLowerCase();

    const tokenMeta: TokenMeta = input.tokens[soldToken];
    if (!tokenMeta || typeof tokenMeta.decimals !== 'number') {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for ${soldToken}`);
    }

    const price = input.prices[soldToken];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${soldToken}`);
    }

    const decimals = BigInt(tokenMeta.decimals);
    const tokenDenominator = 10n ** decimals;

    // Volume USD calculation with floor rounding per leg:
    // volumeUSD = tokens_sold * prices[soldToken] / (10 ** decimals)
    const volumeUSD = (tokensSold * price) / tokenDenominator;

    // Fee USD calculation (0.04% = 4 / 10,000):
    // feeAmount = tokens_sold * 4n / 10_000n
    // feeUSD = feeAmount * prices[soldToken] / (10 ** decimals)
    const feeAmount = (tokensSold * 4n) / 10_000n;
    const feeUSD = (feeAmount * price) / tokenDenominator;

    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;
    poolVolumes[emitter] = (poolVolumes[emitter] || 0n) + volumeUSD;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
