/**
 * Happy-path fixtures: basic single-leg swaps, no edge cases.
 *
 * Trap: none — these cases exist to verify the baseline pipeline.
 * Wrong answer (naive): none
 * Correct answer: straightforward per-leg USD conversion
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC, DAI, WBTC,
  UNI_V3_POOL_A, UNI_V3_POOL_B, CURVE_POOL_C,
  RECIPIENT, ZERO_FRAME, txHash,
} from './constants.js';

const FX = 'happy-path';

// Prices (USD per 1 whole token × 1e18)
const PRICE_WETH = 3000_000000000000000000n; // $3000
const PRICE_USDC =    1_000000000000000000n;  // $1
const PRICE_DAI  =    1_000000000000000000n;  // $1
const PRICE_WBTC = 50000_000000000000000000n; // $50000

const collection: FixtureCollection = {
  name: FX,
  description: 'Basic single-leg swaps across protocols',
  cases: [
    {
      name: 'single-swap',
      description: '2 WETH → 6000 USDC on uniswap-v3 pool A, fee 0.006 WETH',
      category: 'happy',
      tags: ['happy'],
      input: {
        events: [
          {
            kind: 'Swap',
            tx: 'T1',
            logIndex: 0,
            blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A,
            tokenIn: WETH,
            tokenOut: USDC,
            recipient: RECIPIENT,
            // amountIn: 2 WETH = 2e18
            amountIn: 2_000000000000000000n,
            // amountOut: 6000 USDC = 6000e6
            amountOut: 6000_000000n,
            // feeAmount: 0.006 WETH = 6e15
            feeAmount: 6_000000000000000n,
            frameId: ZERO_FRAME,
          },
        ],
        prices: {
          [WETH]: PRICE_WETH,
          [USDC]: PRICE_USDC,
        },
        tokens: {
          [WETH]: { decimals: 18 },
          [USDC]: { decimals: 6 },
        },
        registry: {
          [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' },
        },
      },
      expected: {
        // volume: 2e18 * 3000e18 / 1e18 = 6000e18
        totalVolumeUSD: 6000_000000000000000000n,
        // fee:    6e15  * 3000e18 / 1e18 = 18e18
        totalFeesUSD: 18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 6000_000000000000000000n },
      },
    },

    {
      name: 'multi-protocol',
      description: '5 independent single-leg swaps across uniswap-v3 and curve, shuffled order',
      category: 'happy',
      tags: ['happy'],
      input: {
        // Events in shuffled order: T3, T1, T5, T2, T4
        events: [
          // T3: uniswap-v3 pool B — 1 WBTC (8 dec) → DAI, fee 0.003 WBTC
          {
            kind: 'Swap',
            tx: 'T3',
            logIndex: 0,
            blockNumber: 21_400_002,
            pool: UNI_V3_POOL_B,
            tokenIn: WBTC,
            tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn: 100_000_000n,          // 1 WBTC (8 dec)
            amountOut: 50000_000000000000000000n,
            feeAmount: 300_000n,             // 0.003 WBTC (8 dec)
            frameId: ZERO_FRAME,
          },
          // T1: uniswap-v3 pool A — 1 WETH → USDC, fee 0.003 WETH
          {
            kind: 'Swap',
            tx: 'T1',
            logIndex: 0,
            blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A,
            tokenIn: WETH,
            tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n,  // 1 WETH
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,    // 0.003 WETH
            frameId: ZERO_FRAME,
          },
          // T5: curve pool C — 500 USDC → DAI, fee 1.5 USDC
          {
            kind: 'Swap',
            tx: 'T5',
            logIndex: 0,
            blockNumber: 21_400_004,
            pool: CURVE_POOL_C,
            tokenIn: USDC,
            tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn: 500_000000n,            // 500 USDC (6 dec)
            amountOut: 499_000000000000000000n,
            feeAmount: 1_500000n,             // 1.5 USDC (6 dec)
            frameId: ZERO_FRAME,
          },
          // T2: uniswap-v3 pool A — 2 WETH → USDC, fee 0.006 WETH
          {
            kind: 'Swap',
            tx: 'T2',
            logIndex: 0,
            blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A,
            tokenIn: WETH,
            tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 2_000000000000000000n,  // 2 WETH
            amountOut: 6000_000000n,
            feeAmount: 6_000000000000000n,    // 0.006 WETH
            frameId: ZERO_FRAME,
          },
          // T4: curve pool C — 1000 USDC → DAI, fee 3 USDC
          {
            kind: 'Swap',
            tx: 'T4',
            logIndex: 0,
            blockNumber: 21_400_003,
            pool: CURVE_POOL_C,
            tokenIn: USDC,
            tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn: 1000_000000n,           // 1000 USDC (6 dec)
            amountOut: 998_000000000000000000n,
            feeAmount: 3_000000n,             // 3 USDC (6 dec)
            frameId: ZERO_FRAME,
          },
        ],
        prices: {
          [WETH]: PRICE_WETH,
          [USDC]: PRICE_USDC,
          [DAI]:  PRICE_DAI,
          [WBTC]: PRICE_WBTC,
        },
        tokens: {
          [WETH]: { decimals: 18 },
          [USDC]: { decimals: 6 },
          [DAI]:  { decimals: 18 },
          [WBTC]: { decimals: 8 },
        },
        registry: {
          [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' },
          [UNI_V3_POOL_B]: { protocol: 'uniswap-v3', kind: 'dex-pool' },
          [CURVE_POOL_C]:  { protocol: 'curve',       kind: 'dex-pool' },
        },
      },
      expected: {
        // T1: 1e18*3000e18/1e18 = 3000e18
        // T2: 2e18*3000e18/1e18 = 6000e18
        // T3: 1e8*50000e18/1e8  = 50000e18
        // T4: 1e9*1e18/1e6      = 1000e18
        // T5: 5e8*1e18/1e6      = 500e18
        // total = 3000+6000+50000+1000+500 = 60500
        totalVolumeUSD: 60500_000000000000000000n,
        // fees:
        // T1: 3e15*3000e18/1e18 = 9e18
        // T2: 6e15*3000e18/1e18 = 18e18
        // T3: 3e5*50000e18/1e8  = 150e18
        // T4: 3e6*1e18/1e6      = 3e18
        // T5: 1.5e6*1e18/1e6    = 1.5e18 = 1_500000000000000000n
        // total = 9+18+150+3+1.5 = 181.5e18
        totalFeesUSD: 181_500000000000000000n,
        protocolFees: {
          'uniswap-v3': 177_000000000000000000n, // 9+18+150
          'curve':        4_500000000000000000n,  // 3+1.5
        },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]:  9000_000000000000000000n, // 3000+6000
          [UNI_V3_POOL_B.toLowerCase()]: 50000_000000000000000000n,
          [CURVE_POOL_C.toLowerCase()]:   1500_000000000000000000n,  // 1000+500
        },
      },
    },

    {
      name: 'empty',
      description: 'empty events array → all zeros, empty records',
      category: 'happy',
      tags: ['happy'],
      input: {
        events: [],
        prices: {},
        tokens: {},
        registry: {},
      },
      expected: {
        totalVolumeUSD: 0n,
        totalFeesUSD: 0n,
        protocolFees: {},
        poolVolumes: {},
      },
    },
  ],
};

// Derive deterministic tx hashes for all events
for (const c of collection.cases) {
  for (const ev of c.input.events) {
    if (ev.kind === 'noise') continue;
    // Annotate the tx label with the fixture name so we can derive the hash
    // The build script uses txHash(fixtureName, ev.tx)
    void txHash; // used by build-fixtures.ts
  }
}

export default collection;
