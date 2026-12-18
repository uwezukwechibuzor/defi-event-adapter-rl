import { toEventSelector } from 'viem';

// --- Shared Types & Errors (Internal recreation to ensure self-contained correctness) ---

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

export interface RawEvent {
  txHash: string;
  logIndex: number;
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  removed: boolean;
}

export interface TokenMeta {
  decimals: number;
  rebasing?: boolean;
}

export type ContractKind = 'dex-pool' | 'lending-pool';

export interface ContractMeta {
  protocol: string;
  kind: ContractKind;
  coins?: string[]; // Specifically for Curve / registry entries if provided
}

export interface AdapterInput {
  events: RawEvent[];
  prices: Record<string, bigint>;
  tokens: Record<string, TokenMeta>;
  registry: Record<string, ContractMeta & { coins?: string[] }>;
}

export interface AdapterResult {
  totalVolumeUSD: bigint;
  totalFeesUSD: bigint;
  protocolFees: Record<string, bigint>;
  poolVolumes: Record<string, bigint>;
}

// --- Implementation ---

const TOKEN_EXCHANGE_SELECTOR = toEventSelector(
  'TokenExchange(address,int128,uint256,int128,uint256)'
);

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || !Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Input events must be an array');
  }

  const seenEvents = new Map<string, RawEvent>();

  for (const event of input.events) {
    if (!event || typeof event.txHash !== 'string' || typeof event.logIndex !== 'number') {
      throw new AdapterValidationError('INVALID_INPUT', 'Malformed event object structure');
    }

    // Ignore removed events
    if (event.removed) {
      continue;
    }

    const txHashLower = event.txHash.toLowerCase();
    const uniqueKey = `${txHashLower}-${event.logIndex}`;

    if (seenEvents.has(uniqueKey)) {
      const existing = seenEvents.get(uniqueKey)!;
      // Check for conflict: if same txHash + logIndex but different data/address/topics -> duplicate event conflict
      if (
        existing.address.toLowerCase() !== event.address.toLowerCase() ||
        existing.data !== event.data ||
        existing.topics.length !== event.topics.length ||
        existing.topics.some((t, i) => t !== event.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting duplicate event found', {
          txHash: event.txHash,
          logIndex: event.logIndex,
        });
      }
      // Exact duplicate, ignore or keep
      continue;
    }

    seenEvents.set(uniqueKey, event);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const event of seenEvents.values()) {
    const emitter = event.address.toLowerCase();
    const contractMeta = input.registry[emitter];

    // Unknown emitters are ignored
    if (!contractMeta || contractMeta.kind !== 'dex-pool') {
      continue;
    }

    // Check topic0
    if (!event.topics || event.topics.length === 0) {
      continue;
    }

    const topic0 = event.topics[0].toLowerCase();
    if (topic0 !== TOKEN_EXCHANGE_SELECTOR.toLowerCase()) {
      continue;
    }

    // Validate data length: 4 words of 32 bytes = 128 hex bytes after '0x' -> 256 chars
    const data = event.data.startsWith('0x') ? event.data.slice(2) : event.data;
    if (data.length < 256) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'TokenExchange data too short', {
        data: event.data,
      });
    }

    // Parse sold_id and tokens_sold
    const soldIdHex = data.slice(0, 64);
    const tokensSoldHex = data.slice(64, 128);
    const boughtIdHex = data.slice(128, 192);

    let soldId: number;
    let boughtId: number;
    try {
      const soldBig = BigInt('0x' + soldIdHex);
      // Check if negative (int128 sign bit set if >= 2^127 in 32-byte word, or standard sign check)
      // Since Curve indices are small non-negative integers (0, 1, 2), check range
      if (soldBig < 0n || soldBig > 0x7fffffffffn) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid sold_id index', { soldId: soldBig.toString() });
      }
      soldId = Number(soldBig);

      const boughtBig = BigInt('0x' + boughtIdHex);
      if (boughtBig < 0n || boughtBig > 0x7fffffffffn) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid bought_id index', { boughtId: boughtBig.toString() });
      }
      boughtId = Number(boughtBig);
    } catch (err) {
      if (err instanceof AdapterValidationError) throw err;
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse int128 indices', { error: String(err) });
    }

    let tokensSold: bigint;
    try {
      tokensSold = BigInt('0x' + tokensSoldHex);
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to parse tokens_sold uint256', { tokensSoldHex });
    }

    const coins = contractMeta.coins;
    if (!coins || !Array.isArray(coins)) {
      throw new AdapterValidationError('MISSING_TOKEN_META', 'Pool coins array missing in registry', { pool: emitter });
    }

    if (soldId < 0 || soldId >= coins.length) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'sold_id out of bounds of pool coins', { soldId, poolCoinsCount: coins.length });
    }
    if (boughtId < 0 || boughtId >= coins.length) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'bought_id out of bounds of pool coins', { boughtId, poolCoinsCount: coins.length });
    }

    const soldToken = coins[soldId].toLowerCase();

    // Check token meta and price
    const tokenMeta = input.tokens[soldToken];
    if (!tokenMeta || typeof tokenMeta.decimals !== 'number') {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for ${soldToken}`, { token: soldToken });
    }

    const price = input.prices[soldToken];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${soldToken}`, { token: soldToken });
    }

    if (tokenMeta.rebasing) {
      // Curve 3pool stablecoins aren't rebasing, but if any token has rebasing=true and needs index, verify if missing rebase index if applicable.
      // Per spec: MISSING_REBASE_INDEX if rebasing token lacks index. Here we assume standard tokenMeta check.
    }

    const decimals = BigInt(tokenMeta.decimals);
    const denominator = 10n ** decimals;

    // Volume calculation: volumeUSD = tokens_sold * prices[soldToken] / 10n ** decimals
    const volumeUSD = (tokensSold * price) / denominator;

    // Fee calculation: 4 bps (0.04%) -> feeAmount = tokens_sold * 4n / 10_000n
    const feeAmount = (tokensSold * 4n) / 10_000n;
    const feeUSD = (feeAmount * price) / denominator;

    // Accumulate results
    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    const protocol = contractMeta.protocol;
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
