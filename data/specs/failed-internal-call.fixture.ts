/**
 * failed-internal-call: call-frame success propagation
 *
 * Trap: naive models count events in failed frames; trust a child's own
 * success flag when an ancestor failed; treat "no FrameResult" as failure.
 *
 * Correct answer per SPEC §4:
 *   - effective_success(frame) = frame.success AND effective_success(parent)
 *   - Frame with no FrameResult in the tx → treated as successful, child of root (§4.2)
 *   - Duplicate FrameResult, self-parent, or cycle → INVALID_FRAME_GRAPH (§4.3)
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC,
  UNI_V3_POOL_A, AAVE_V3_LENDING,
  RECIPIENT, ZERO_FRAME, FRAME_1, FRAME_2,
  ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'failed-internal-call';

const PRICE_WETH = 3000_000000000000000000n;
const PRICE_USDC =    1_000000000000000000n;

const REGISTRY = {
  [UNI_V3_POOL_A]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [AAVE_V3_LENDING]: { protocol: 'aave-v3',    kind: 'lending-pool' as const },
};

const PRICES = { [WETH]: PRICE_WETH, [USDC]: PRICE_USDC };
const TOKENS = { [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 } };

const collection: FixtureCollection = {
  name: FX,
  description: 'Call-frame success propagation: failed inner frames, nested ancestors, no-FrameResult',
  cases: [
    {
      name: 'outer-success-inner-frame-failed',
      description: 'FRAME_1 fails; swap inside FRAME_1 is dropped; root-frame swap counts',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          // FrameResult: FRAME_1 fails (parent = root)
          {
            kind: 'FrameResult', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          // Swap in FRAME_1 → dropped (failed frame)
          {
            kind: 'Swap', tx: 'T1', logIndex: 1, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 10_000000000000000000n,  // 10 WETH — must NOT count
            amountOut: 30000_000000n,
            feeAmount:  30_000000000000000n,
            frameId: FRAME_1,
          },
          // Swap in root frame → counts
          {
            kind: 'Swap', tx: 'T1', logIndex: 2, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  2_000000000000000000n,  // 2 WETH
            amountOut: 6000_000000n,
            feeAmount: 6_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T1', logIndex: 3, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // Only root-frame swap counts
        // vol: 2e18 * 3000e18 / 1e18 = 6000e18
        // fee: 6e15 * 3000e18 / 1e18 = 18e18
        totalVolumeUSD: 6000_000000000000000000n,
        totalFeesUSD:     18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 6000_000000000000000000n },
      },
    },

    {
      name: 'nested-parent-failed-child-reports-success',
      description: 'FRAME_1 fails; FRAME_2 (child of FRAME_1) says success=true but is ignored anyway',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          // FRAME_1 fails (parent = root)
          {
            kind: 'FrameResult', tx: 'T2', logIndex: 0, blockNumber: 21_400_001,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          // FRAME_2 says success=true, but parent FRAME_1 failed → effective=false
          {
            kind: 'FrameResult', tx: 'T2', logIndex: 1, blockNumber: 21_400_001,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_2, parentFrameId: FRAME_1, success: true,
          },
          // Swap in FRAME_2 → dropped (ancestor FRAME_1 failed)
          {
            kind: 'Swap', tx: 'T2', logIndex: 2, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: FRAME_2,
          },
          { kind: 'noise', tx: 'T2', logIndex: 3, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // All swaps dropped (ancestor failure propagates)
        totalVolumeUSD: 0n,
        totalFeesUSD:   0n,
        protocolFees:   {},
        poolVolumes:    {},
      },
    },

    {
      name: 'failed-frame-with-flash-loan',
      description: 'FlashLoan inside a failed frame is dropped (no premium counted)',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          // FRAME_1 fails
          {
            kind: 'FrameResult', tx: 'T3', logIndex: 0, blockNumber: 21_400_002,
            emitter: AAVE_V3_LENDING,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          // FlashLoan inside FRAME_1 → dropped
          {
            kind: 'FlashLoan', tx: 'T3', logIndex: 1, blockNumber: 21_400_002,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: USDC,
            amount:  1_000_000_000000n,
            premium:       500_000000n,
            frameId: FRAME_1,
          },
          { kind: 'noise', tx: 'T3', logIndex: 2, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // FlashLoan in failed frame → no fees, no volume
        totalVolumeUSD: 0n,
        totalFeesUSD:   0n,
        protocolFees:   {},
        poolVolumes:    {},
      },
    },

    {
      name: 'no-frame-result-treated-as-success',
      description: 'Swap in FRAME_1 with no FrameResult in this tx → FRAME_1 treated as root-child success',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          // FRAME_1 has no FrameResult in this tx → treated as successful per Rule 4.2
          {
            kind: 'Swap', tx: 'T4', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: FRAME_1,
          },
          { kind: 'noise', tx: 'T4', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // FRAME_1 has no FrameResult → treated as success → swap counts
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },

    {
      name: 'duplicate-frame-result-throws',
      description: 'Two FrameResult events for the same frameId in one tx → INVALID_FRAME_GRAPH',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          {
            kind: 'FrameResult', tx: 'T5', logIndex: 0, blockNumber: 21_400_004,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: true,
          },
          // Second FrameResult for FRAME_1 → INVALID_FRAME_GRAPH
          {
            kind: 'FrameResult', tx: 'T5', logIndex: 1, blockNumber: 21_400_004,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          {
            kind: 'Swap', tx: 'T5', logIndex: 2, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n, amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n, frameId: FRAME_1,
          },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: { throws: 'INVALID_FRAME_GRAPH' },
    },

    {
      name: 'self-parent-frame-throws',
      description: 'FrameResult with frameId == parentFrameId → INVALID_FRAME_GRAPH',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          {
            kind: 'FrameResult', tx: 'T6', logIndex: 0, blockNumber: 21_400_005,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: FRAME_1, success: true,  // self-parent
          },
          {
            kind: 'Swap', tx: 'T6', logIndex: 1, blockNumber: 21_400_005,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n, amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n, frameId: ZERO_FRAME,
          },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: { throws: 'INVALID_FRAME_GRAPH' },
    },

    {
      name: 'cycle-in-frame-graph-throws',
      description: 'FRAME_1 parent=FRAME_2 AND FRAME_2 parent=FRAME_1 → INVALID_FRAME_GRAPH',
      category: 'frames',
      tags: ['frames'],
      input: {
        events: [
          {
            kind: 'FrameResult', tx: 'T7', logIndex: 0, blockNumber: 21_400_006,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: FRAME_2, success: true,
          },
          {
            kind: 'FrameResult', tx: 'T7', logIndex: 1, blockNumber: 21_400_006,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_2, parentFrameId: FRAME_1, success: true,  // cycle
          },
          {
            kind: 'Swap', tx: 'T7', logIndex: 2, blockNumber: 21_400_006,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n, amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n, frameId: ZERO_FRAME,
          },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: { throws: 'INVALID_FRAME_GRAPH' },
    },
  ],
};

export default collection;
