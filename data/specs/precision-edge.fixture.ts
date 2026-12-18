/**
 * precision-edge: BigInt arithmetic correctness
 *
 * Traps:
 * - Using Number() causes precision loss on large amounts
 * - Per-leg floor trap: rounding once at the end gives wrong answer (SPEC §1.2 Example 1.2)
 * - 0-decimal tokens: dividing by 10n**0n = 1n
 * - 24-decimal tokens: very large divisor
 * - price=0n is legal and contributes 0 USD
 *
 * Correct answer per SPEC §1.2: usd = amount * price / 10n**BigInt(decimals), floor, per leg.
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC,
  TOKEN_0DEC, TOKEN_24DEC, TOKEN_TINY, TOKEN_MAX,
  UNI_V3_POOL_A, UNI_V3_POOL_B,
  RECIPIENT, ZERO_FRAME, ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'precision-edge';

const PRICE_USDC =    1_000000000000000000n;

// 2^256 - 1 (max uint256)
const UINT256_MAX = 115792089237316195423570985008687907853269984665640564039457584007913129639935n;

const REGISTRY = {
  [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
  [UNI_V3_POOL_B]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
};

const collection: FixtureCollection = {
  name: FX,
  description: 'BigInt precision: extreme amounts, edge decimals, per-leg floor trap',
  cases: [
    {
      name: 'uint256-max-amount',
      description: 'amountIn = 2^256-1, price=1e18, 18 decimals → usd = 2^256-1',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_MAX, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  UINT256_MAX,
            amountOut: 1_000000n,
            feeAmount: 1_000000000000000000n,  // 1 TOKEN_MAX
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T1', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: {
          [TOKEN_MAX]: 1_000000000000000000n,  // $1 per token (1e18 scale)
          [USDC]:      PRICE_USDC,
        },
        tokens: {
          [TOKEN_MAX]: { decimals: 18 },
          [USDC]:      { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // vol = UINT256_MAX * 1e18 / 1e18 = UINT256_MAX
        // fee = 1e18 * 1e18 / 1e18 = 1e18
        totalVolumeUSD: UINT256_MAX,
        totalFeesUSD:   1_000000000000000000n,
        protocolFees: { 'uniswap-v3': 1_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: UINT256_MAX },
      },
    },

    {
      name: 'zero-decimal-token',
      description: '0-decimal token: divisor = 10n**0n = 1n; usd = amountIn * price',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T2', logIndex: 0, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_0DEC, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1000n,          // 1000 "whole tokens" (0 dec)
            amountOut: 5000_000000n,
            feeAmount: 3n,             // 3 tokens fee
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T2', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: {
          [TOKEN_0DEC]: 5_000000000000000000n,  // $5 per token
          [USDC]:       PRICE_USDC,
        },
        tokens: {
          [TOKEN_0DEC]: { decimals: 0 },
          [USDC]:       { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // vol = 1000n * 5e18 / 1n = 5000e18
        // fee = 3n * 5e18 / 1n = 15e18
        totalVolumeUSD: 5000_000000000000000000n,
        totalFeesUSD:     15_000000000000000000n,
        protocolFees: { 'uniswap-v3': 15_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 5000_000000000000000000n },
      },
    },

    {
      name: 'twenty-four-decimal-token',
      description: '24-decimal token: divisor = 10n**24n; usd = amount * price / 1e24',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T3', logIndex: 0, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_24DEC, tokenOut: USDC,
            recipient: RECIPIENT,
            // 1000 whole tokens (24 dec) = 1000 * 10^24
            amountIn:  1000_000000000000000000000000n,
            amountOut: 2000_000000n,
            feeAmount: 3_000000000000000000000000n,  // 3 tokens (24 dec)
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T3', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: {
          [TOKEN_24DEC]: 2_000000000000000000n,  // $2 per token
          [USDC]:        PRICE_USDC,
        },
        tokens: {
          [TOKEN_24DEC]: { decimals: 24 },
          [USDC]:        { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // vol = 1000e24 * 2e18 / 1e24 = 2000e18
        // fee = 3e24 * 2e18 / 1e24 = 6e18
        totalVolumeUSD: 2000_000000000000000000n,
        totalFeesUSD:      6_000000000000000000n,
        protocolFees: { 'uniswap-v3': 6_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 2000_000000000000000000n },
      },
    },

    {
      name: 'price-one',
      description: 'price=1n (effectively $10^-18); usd rounds to 0 for small amounts, 1 for large',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T4', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_TINY, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,  // 1e18 raw units
            amountOut: 1_000000n,
            feeAmount: 1_000000000000000000n,  // same as amountIn for simplicity
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T4', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [TOKEN_TINY]: 1n, [USDC]: PRICE_USDC },
        tokens: { [TOKEN_TINY]: { decimals: 18 }, [USDC]: { decimals: 6 } },
        registry: REGISTRY,
      },
      expected: {
        // vol = 1e18 * 1n / 1e18 = 1n (floor)
        // fee = 1e18 * 1n / 1e18 = 1n
        totalVolumeUSD: 1n,
        totalFeesUSD:   1n,
        protocolFees: { 'uniswap-v3': 1n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 1n },
      },
    },

    {
      name: 'per-leg-floor-trap',
      description: 'Two legs each with amountIn=999...999 (1e18-1), price=1n, 18 dec → 0+0=0 (not 1)',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          // Leg A: amountIn = 1e18 - 1; usd per-leg = (1e18-1)*1 / 1e18 = 0 (floor)
          {
            kind: 'Swap', tx: 'TA', logIndex: 0, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_TINY, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  999999999999999999n,  // 1e18 - 1
            amountOut: 1_000000n,
            feeAmount: 0n,
            frameId: ZERO_FRAME,
          },
          // Leg B: same amount in a different tx → also 0
          {
            kind: 'Swap', tx: 'TB', logIndex: 0, blockNumber: 21_400_005,
            pool: UNI_V3_POOL_A, tokenIn: TOKEN_TINY, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  999999999999999999n,
            amountOut: 1_000000n,
            feeAmount: 0n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'TA', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [TOKEN_TINY]: 1n, [USDC]: PRICE_USDC },
        tokens: { [TOKEN_TINY]: { decimals: 18 }, [USDC]: { decimals: 6 } },
        registry: REGISTRY,
      },
      expected: {
        // per-leg: 999999999999999999 * 1 / 10^18 = 0 (floor)
        // aggregate (wrong model): 1999999999999999998 / 10^18 = 1 — WRONG
        // correct total: 0 + 0 = 0
        totalVolumeUSD: 0n,
        totalFeesUSD:   0n,
        protocolFees: { 'uniswap-v3': 0n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 0n },
      },
    },

    {
      name: 'price-zero',
      description: 'price=0n is legal; every USD amount becomes 0 (§9.4)',
      category: 'precision',
      tags: ['precision'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T5', logIndex: 0, blockNumber: 21_400_006,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T5', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [WETH]: 0n, [USDC]: PRICE_USDC },
        tokens: { [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 } },
        registry: REGISTRY,
      },
      expected: {
        // vol = 1e18 * 0 / 1e18 = 0; fee = 3e15 * 0 / 1e18 = 0
        totalVolumeUSD: 0n,
        totalFeesUSD:   0n,
        protocolFees: { 'uniswap-v3': 0n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 0n },
      },
    },
  ],
};

export default collection;
