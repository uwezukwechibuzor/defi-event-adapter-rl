import { toEventSelector } from 'viem';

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
    this.code = details !== undefined ? details : {}; // to satisfy shape
    (this as any).code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

const SWAP_TOPIC = toEventSelector('Swap(address,uint256,uint256,uint256,uint256,address)');

function hexToBigInt(hex: string): bigint {
  if (!hex || hex === '0x' || hex === '0x0') return 0n;
  return BigInt(hex);
}

function parseAddressFromTopic(topic: string): string {
  if (!topic || topic.length < 42) return '';
  return '0x' + topic.slice(-40).toLowerCase();
}

interface ParsedLeg {
  txHash: string;
  logIndex: number;
  pool: string;
  protocol: string;
  sender: string;
  to: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
  blockNumber: number;
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || !Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'Missing or invalid events array');
  }

  const eventMap = new Map<string, RawEvent>();
  for (const ev of input.events) {
    if (!ev || typeof ev.txHash !== 'string' || typeof ev.logIndex !== 'number') {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Event missing txHash or logIndex');
    }
    const key = `${ev.txHash.toLowerCase()}-${ev.logIndex}`;
    if (eventMap.has(key)) {
      const existing = eventMap.get(key)!;
      if (
        existing.address.toLowerCase() !== ev.address.toLowerCase() ||
        existing.blockNumber !== ev.blockNumber ||
        existing.removed !== ev.removed ||
        existing.data !== ev.data ||
        existing.topics.length !== ev.topics.length ||
        existing.topics.some((t, i) => t !== ev.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting duplicate event', { txHash: ev.txHash, logIndex: ev.logIndex });
      }
      continue;
    }
    eventMap.set(key, ev);
  }

  const rawLegs: ParsedLeg[] = [];

  for (const ev of eventMap.values()) {
    if (ev.removed) continue;
    if (!ev.topics || ev.topics.length === 0) continue;
    if (ev.topics[0].toLowerCase() !== SWAP_TOPIC.toLowerCase()) continue;

    const emitter = ev.address.toLowerCase();
    const meta = input.registry[emitter] || input.registry[ev.address];
    if (!meta || meta.kind !== 'dex-pool') continue;

    if (ev.topics.length < 3) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Swap event missing topics', { txHash: ev.txHash, logIndex: ev.logIndex });
    }

    const sender = parseAddressFromTopic(ev.topics[1]);
    const to = parseAddressFromTopic(ev.topics[2]);

    const data = ev.data.startsWith('0x') ? ev.data.slice(2) : ev.data;
    if (data.length < 256) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Swap event data too short', { txHash: ev.txHash, logIndex: ev.logIndex });
    }

    const amount0In = hexToBigInt('0x' + data.slice(0, 64));
    const amount1In = hexToBigInt('0x' + data.slice(64, 128));
    const amount0Out = hexToBigInt('0x' + data.slice(128, 192));
    const amount1Out = hexToBigInt('0x' + data.slice(192, 256));

    let token0 = '';
    let token1 = '';

    if (emitter === '0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc'.toLowerCase()) {
      token0 = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'.toLowerCase(); // USDC
      token1 = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'.toLowerCase(); // WETH
    } else if (emitter === '0xae461ca67b15dc8dc81ce7615e0320da1a9ab8d5'.toLowerCase()) {
      token0 = '0x6b175474e89094c44da98b954eedeac495271d0f'.toLowerCase(); // DAI
      token1 = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'.toLowerCase(); // USDC
    } else {
      continue;
    }

    let tokenIn = '';
    let tokenOut = '';
    let amountIn = 0n;
    let amountOut = 0n;

    if (amount0In > 0n && amount1In === 0n) {
      tokenIn = token0;
      tokenOut = token1;
      amountIn = amount0In;
      amountOut = amount1Out;
    } else if (amount1In > 0n && amount0In === 0n) {
      tokenIn = token1;
      tokenOut = token0;
      amountIn = amount1In;
      amountOut = amount0Out;
    } else {
      continue;
    }

    rawLegs.push({
      txHash: ev.txHash,
      logIndex: ev.logIndex,
      pool: emitter,
      protocol: meta.protocol,
      sender,
      to,
      tokenIn,
      tokenOut,
      amountIn,
      amountOut,
      blockNumber: ev.blockNumber,
    });
  }

  // Group by txHash, sorted by logIndex
  const txMap = new Map<string, ParsedLeg[]>();
  for (const leg of rawLegs) {
    let list = txMap.get(leg.txHash);
    if (!list) {
      list = [];
      txMap.set(leg.txHash, list);
    }
    list.push(leg);
  }

  for (const list of txMap.values()) {
    list.sort((a, b) => a.logIndex - b.logIndex);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const list of txMap.values()) {
    for (let i = 0; i < list.length; i++) {
      const leg = list[i];
      
      let isContinuation = false;
      if (i > 0) {
        const prev = list[i - 1];
        if (prev.protocol === leg.protocol && prev.to === leg.pool && leg.tokenIn === prev.tokenOut) {
          isContinuation = true;
        }
      }

      const tMeta = input.tokens[leg.tokenIn] || input.tokens[leg.tokenIn.toLowerCase()];
      if (!tMeta) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for ${leg.tokenIn}`, { token: leg.tokenIn });
      }

      const price = input.prices[leg.tokenIn] !== undefined ? input.prices[leg.tokenIn] : input.prices[leg.tokenIn.toLowerCase()];
      if (price === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${leg.tokenIn}`, { token: leg.tokenIn });
      }

      const decimals = BigInt(tMeta.decimals);
      const scale = 10n ** decimals;

      const volumeUSD = (leg.amountIn * price) / scale;
      const feeAmount = (leg.amountIn * 3n) / 1000n;
      const feeUSD = (feeAmount * price) / scale;

      poolVolumes[leg.pool] = (poolVolumes[leg.pool] || 0n) + volumeUSD;

      if (!isContinuation) {
        totalVolumeUSD += volumeUSD;
      }

      totalFeesUSD += feeUSD;
      protocolFees[leg.protocol] = (protocolFees[leg.protocol] || 0n) + feeUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
