/**
 * double-count-internal: multi-hop route counting
 *
 * Trap: naive models sum every leg into totalVolumeUSD, or drop pool volume for
 * continuation legs, or only charge fees on the first leg.
 *
 * Correct answer per SPEC §6:
 *   - poolVolumes[p] += usd(amountIn) for EVERY counted leg (pool volume = real per-pool flow)
 *   - totalVolumeUSD += usd(amountIn) ONLY for non-continuation (entry) legs
 *   - fees count on EVERY leg
 *   - cross-protocol hop: each protocol's entry leg counts separately
 *   - tokenOut ≠ next tokenIn → NOT a continuation
 *   - two independent swaps through the same pool in the same tx → not a route
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC, DAI, WBTC,
  UNI_V3_POOL_A, UNI_V3_POOL_B, UNI_V3_POOL_C, CURVE_POOL_C,
  RECIPIENT, ZERO_FRAME, ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash; // consumed by build-fixtures.ts

const FX = 'double-count-internal';

const PRICE_WETH = 3000_000000000000000000n;
const PRICE_USDC =    1_000000000000000000n;
const PRICE_DAI  =    1_000000000000000000n;
const PRICE_WBTC = 50000_000000000000000000n;

const BASE_REGISTRY = {
  [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
  [UNI_V3_POOL_B]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
  [UNI_V3_POOL_C]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
  [CURVE_POOL_C]:  { protocol: 'curve',       kind: 'dex-pool' as const },
};

const BASE_PRICES = {
  [WETH]: PRICE_WETH, [USDC]: PRICE_USDC, [DAI]: PRICE_DAI, [WBTC]: PRICE_WBTC,
};

const BASE_TOKENS = {
  [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 },
  [DAI]:  { decimals: 18 }, [WBTC]: { decimals: 8 },
};

const collection: FixtureCollection = {
  name: FX,
  description: 'Multi-hop route volume and fee counting',
  cases: [
    {
      name: '2-hop-same-protocol',
      description: 'Pool A → Pool B, uniswap-v3; only Pool A is entry leg',
      category: 'multihop',
      tags: ['multihop'],
      input: {
        events: [
          // Leg P (entry): Pool A, WETH→USDC, recipient=Pool B
          {
            kind: 'Swap', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: UNI_V3_POOL_B,
            amountIn:  1_000000000000000000n,  // 1 WETH
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,     // 0.003 WETH
            frameId: ZERO_FRAME,
          },
          // Leg L (continuation): Pool B, USDC→DAI, P.recipient=Pool B ✓, same protocol ✓, P.tokenOut=USDC=L.tokenIn ✓
          {
            kind: 'Swap', tx: 'T1', logIndex: 1, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_B, tokenIn: USDC, tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn:  3000_000000n,           // 3000 USDC (6 dec)
            amountOut: 2997_000000000000000000n,
            feeAmount: 9_000000n,              // 9 USDC
            frameId: ZERO_FRAME,
          },
          // Noise: ERC-20 Transfer from Pool A (unknown topic0 for adapter)
          {
            kind: 'noise', tx: 'T1', logIndex: 2,
            address: UNI_V3_POOL_A,
            topics: [ERC20_TRANSFER_TOPIC0, '0x' + '00'.repeat(32), '0x' + '00'.repeat(32)],
          },
        ],
        prices: BASE_PRICES,
        tokens: BASE_TOKENS,
        registry: BASE_REGISTRY,
      },
      expected: {
        // poolVolumes[A] = 1e18 * 3000e18 / 1e18 = 3000e18
        // poolVolumes[B] = 3000e6 * 1e18 / 1e6 = 3000e18
        // totalVolumeUSD = 3000e18 (only Leg P; Leg L is continuation)
        // fee P: 3e15 * 3000e18 / 1e18 = 9e18
        // fee L: 9e6 * 1e18 / 1e6 = 9e18
        // totalFeesUSD = 18e18
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:     18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n,
          [UNI_V3_POOL_B.toLowerCase()]: 3000_000000000000000000n,
        },
      },
    },

    {
      name: '3-hop-same-protocol',
      description: 'Pool A → B → C, all uniswap-v3; only Pool A is entry leg',
      category: 'multihop',
      tags: ['multihop'],
      input: {
        events: [
          // Leg 0 (entry): Pool A, WETH→USDC, recipient=Pool B
          {
            kind: 'Swap', tx: 'T2', logIndex: 0, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: UNI_V3_POOL_B,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Leg 1 (continuation of 0): Pool B, USDC→DAI, recipient=Pool C
          {
            kind: 'Swap', tx: 'T2', logIndex: 1, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_B, tokenIn: USDC, tokenOut: DAI,
            recipient: UNI_V3_POOL_C,
            amountIn:  3000_000000n,
            amountOut: 2997_000000000000000000n,
            feeAmount: 9_000000n,
            frameId: ZERO_FRAME,
          },
          // Leg 2 (continuation of 1): Pool C, DAI→WBTC, recipient=RECIPIENT
          {
            kind: 'Swap', tx: 'T2', logIndex: 2, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_C, tokenIn: DAI, tokenOut: WBTC,
            recipient: RECIPIENT,
            amountIn:  3000_000000000000000000n,  // 3000 DAI (18 dec)
            amountOut: 60_000000n,
            feeAmount: 9_000000000000000000n,     // 9 DAI (18 dec)
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T2', logIndex: 3, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: BASE_PRICES,
        tokens: BASE_TOKENS,
        registry: BASE_REGISTRY,
      },
      expected: {
        // poolVolumes[A] = 1e18 * 3000e18 / 1e18 = 3000e18
        // poolVolumes[B] = 3000e6 * 1e18 / 1e6 = 3000e18
        // poolVolumes[C] = 3000e18 * 1e18 / 1e18 = 3000e18
        // totalVolumeUSD = 3000e18 (only Leg 0)
        // fee 0: 3e15*3000e18/1e18 = 9e18
        // fee 1: 9e6*1e18/1e6 = 9e18
        // fee 2: 9e18*1e18/1e18 = 9e18
        // totalFeesUSD = 27e18
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:     27_000000000000000000n,
        protocolFees: { 'uniswap-v3': 27_000000000000000000n },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n,
          [UNI_V3_POOL_B.toLowerCase()]: 3000_000000000000000000n,
          [UNI_V3_POOL_C.toLowerCase()]: 3000_000000000000000000n,
        },
      },
    },

    {
      name: '2-hop-cross-protocol',
      description: 'Pool A (uniswap-v3) → Curve pool; different protocols so BOTH are entry legs',
      category: 'multihop',
      tags: ['multihop'],
      input: {
        events: [
          // Leg 0: Pool A (uniswap-v3), WETH→USDC, recipient=RECIPIENT (NOT curve pool)
          {
            kind: 'Swap', tx: 'T3', logIndex: 0, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Leg 1: Curve pool, USDC→DAI; different protocol → NOT continuation (Rule 6.3)
          {
            kind: 'Swap', tx: 'T3', logIndex: 1, blockNumber: 21_400_002,
            pool: CURVE_POOL_C, tokenIn: USDC, tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn:  3000_000000n,
            amountOut: 2997_000000000000000000n,
            feeAmount: 3_000000n,              // 3 USDC (6 dec) = 0.1%
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T3', logIndex: 2, address: CURVE_POOL_C, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: BASE_PRICES,
        tokens: BASE_TOKENS,
        registry: BASE_REGISTRY,
      },
      expected: {
        // Both legs are entry (different protocols → Rule 6.3)
        // vol A: 1e18*3000e18/1e18 = 3000e18
        // vol C: 3000e6*1e18/1e6 = 3000e18
        // totalVolumeUSD = 6000e18
        // fee A: 3e15*3000e18/1e18 = 9e18
        // fee C: 3e6*1e18/1e6 = 3e18
        // totalFeesUSD = 12e18
        totalVolumeUSD: 6000_000000000000000000n,
        totalFeesUSD:     12_000000000000000000n,
        protocolFees: {
          'uniswap-v3': 9_000000000000000000n,
          'curve':       3_000000000000000000n,
        },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n,
          [CURVE_POOL_C.toLowerCase()]:  3000_000000000000000000n,
        },
      },
    },

    {
      name: 'broken-continuation-tokenout-mismatch',
      description: 'Same protocol, A.recipient=Pool B, but A.tokenOut ≠ B.tokenIn → NOT a continuation',
      category: 'multihop',
      tags: ['multihop'],
      input: {
        events: [
          // Leg 0: Pool A, WETH→USDC, recipient=Pool B
          {
            kind: 'Swap', tx: 'T4', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: UNI_V3_POOL_B,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Leg 1: Pool B (uniswap-v3), tokenIn=DAI (≠ USDC = Leg0.tokenOut) → NOT continuation
          {
            kind: 'Swap', tx: 'T4', logIndex: 1, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_B, tokenIn: DAI, tokenOut: WBTC,
            recipient: RECIPIENT,
            amountIn:  3000_000000000000000000n,  // 3000 DAI
            amountOut: 60_000000n,
            feeAmount: 9_000000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T4', logIndex: 2, address: UNI_V3_POOL_B, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: BASE_PRICES,
        tokens: BASE_TOKENS,
        registry: BASE_REGISTRY,
      },
      expected: {
        // Both are entry legs (tokenOut ≠ tokenIn → not a continuation)
        // vol A: 3000e18; vol B: 3000e18; total: 6000e18
        // fee A: 9e18; fee B: 9e18; total: 18e18
        totalVolumeUSD: 6000_000000000000000000n,
        totalFeesUSD:     18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n,
          [UNI_V3_POOL_B.toLowerCase()]: 3000_000000000000000000n,
        },
      },
    },

    {
      name: 'two-independent-swaps-same-pool',
      description: 'Two independent WETH→USDC swaps through Pool A in one tx — not a route',
      category: 'multihop',
      tags: ['multihop'],
      input: {
        events: [
          // Both legs have recipient=RECIPIENT (not pool A), so neither sends tokens to the pool
          {
            kind: 'Swap', tx: 'T5', logIndex: 0, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          {
            kind: 'Swap', tx: 'T5', logIndex: 1, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T5', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: BASE_PRICES,
        tokens: BASE_TOKENS,
        registry: BASE_REGISTRY,
      },
      expected: {
        // Both are independent entry legs; pool A gets both vol contributions
        // vol: 3000e18 + 3000e18 = 6000e18; both in totalVolumeUSD
        // fee: 9e18 + 9e18 = 18e18
        totalVolumeUSD: 6000_000000000000000000n,
        totalFeesUSD:     18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 6000_000000000000000000n,
        },
      },
    },
  ],
};

export default collection;
