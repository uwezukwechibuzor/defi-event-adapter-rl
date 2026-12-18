/**
 * rebasing-token: share→underlying conversion for stETH-like tokens
 *
 * Trap: naive models use shares directly as amounts; use the wrong index
 * (earliest instead of latest-before); trust an index from a reverted frame.
 *
 * Correct answer per SPEC §5:
 *   underlying = shares * index / 10n**27n  (floor per conversion)
 *   Index = latest successful-frame RebaseIndex with logIndex < swap's logIndex
 *   An index inside a failed frame is ignored.
 *   No qualifying index → MISSING_REBASE_INDEX
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC, STETH,
  UNI_V3_POOL_A,
  RECIPIENT, ZERO_FRAME, FRAME_1, ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'rebasing-token';

const PRICE_WETH  = 3000_000000000000000000n;
const PRICE_USDC  =    1_000000000000000000n;
const PRICE_STETH = 3000_000000000000000000n; // same as WETH for simplicity

// index = 1.1e27
const IDX_1_1 = 1_100000000000000000000000000n;
// index = 1.0e27 (identity)
const IDX_1_0 = 1_000000000000000000000000000n;
// index = 1.2e27
const IDX_1_2 = 1_200000000000000000000000000n;

const REGISTRY = {
  [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },
};

const collection: FixtureCollection = {
  name: FX,
  description: 'Rebasing token (stETH-like) share→underlying conversion',
  cases: [
    {
      name: 'steth-as-tokenin',
      description: 'stETH as tokenIn with index 1.1e27; volumes use underlying, not shares',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          // RebaseIndex at logIndex=0: index=1.1e27
          {
            kind: 'RebaseIndex', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_1,
            frameId: ZERO_FRAME,
          },
          // Swap at logIndex=1: tokenIn=STETH (rebasing), 1e18 shares, fee=3e15 shares
          {
            kind: 'Swap', tx: 'T1', logIndex: 1, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: STETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,  // 1e18 shares
            amountOut: 3300_000000n,
            feeAmount: 3_000000000000000n,     // 3e15 shares
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T1', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [STETH]: PRICE_STETH, [USDC]: PRICE_USDC },
        tokens: {
          [STETH]: { decimals: 18, rebasing: true },
          [USDC]:  { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // underlying_amountIn = 1e18 * 1.1e27 / 1e27 = 1.1e18
        // vol = 1.1e18 * 3000e18 / 1e18 = 3300e18
        // underlying_feeAmount = 3e15 * 1.1e27 / 1e27 = 3.3e15
        // fee = 3.3e15 * 3000e18 / 1e18 = 9.9e18 = 9_900000000000000000n
        totalVolumeUSD: 3300_000000000000000000n,
        totalFeesUSD:      9_900000000000000000n,
        protocolFees: { 'uniswap-v3': 9_900000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3300_000000000000000000n },
      },
    },

    {
      name: 'steth-as-tokenout',
      description: 'stETH as tokenOut; tokenIn is WETH (not rebasing), so vol/fee use WETH amounts',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          {
            kind: 'RebaseIndex', tx: 'T2', logIndex: 0, blockNumber: 21_400_001,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_1,
            frameId: ZERO_FRAME,
          },
          // tokenIn=WETH (not rebasing) → vol/fee use raw WETH amounts
          // tokenOut=STETH (rebasing) → amountOut converted, but we don't use it for vol
          {
            kind: 'Swap', tx: 'T2', logIndex: 1, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: STETH,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,  // 1 WETH
            amountOut: 909090909090909090n,     // shares (underlying ≈ 1 WETH at 1.1 index)
            feeAmount: 3_000000000000000n,      // 0.003 WETH (not rebasing)
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T2', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [WETH]: PRICE_WETH, [STETH]: PRICE_STETH },
        tokens: {
          [WETH]:  { decimals: 18 },
          [STETH]: { decimals: 18, rebasing: true },
        },
        registry: REGISTRY,
      },
      expected: {
        // tokenIn=WETH, not rebasing: vol = 1e18 * 3000e18 / 1e18 = 3000e18
        // feeAmount in tokenIn=WETH: fee = 3e15 * 3000e18 / 1e18 = 9e18
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },

    {
      name: 'two-rebase-indexes-use-latest-before',
      description: 'Two RebaseIndex events; must use the latest with logIndex < swap logIndex',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          // logIndex=0: earlier index 1.0e27 (must NOT be used)
          {
            kind: 'RebaseIndex', tx: 'T3', logIndex: 0, blockNumber: 21_400_002,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_0,
            frameId: ZERO_FRAME,
          },
          // logIndex=1: latest index 1.1e27 before swap at logIndex=2
          {
            kind: 'RebaseIndex', tx: 'T3', logIndex: 1, blockNumber: 21_400_002,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_1,
            frameId: ZERO_FRAME,
          },
          // Swap at logIndex=2: must use index from logIndex=1 (latest before 2)
          {
            kind: 'Swap', tx: 'T3', logIndex: 2, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: STETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3300_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
        ],
        prices: { [STETH]: PRICE_STETH, [USDC]: PRICE_USDC },
        tokens: {
          [STETH]: { decimals: 18, rebasing: true },
          [USDC]:  { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // Uses index=1.1e27 (logIndex=1, latest before swap at logIndex=2)
        // underlying_amountIn = 1e18 * 1.1e27 / 1e27 = 1.1e18
        // vol = 3300e18; underlying_fee = 3.3e15; fee = 9.9e18
        totalVolumeUSD: 3300_000000000000000000n,
        totalFeesUSD:      9_900000000000000000n,
        protocolFees: { 'uniswap-v3': 9_900000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3300_000000000000000000n },
      },
    },

    {
      name: 'rebase-index-after-swap-is-ignored',
      description: 'RebaseIndex at logIndex=2 (after swap at logIndex=1) must be ignored; use logIndex=0',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          // logIndex=0: index 1.0e27 — before the swap
          {
            kind: 'RebaseIndex', tx: 'T4', logIndex: 0, blockNumber: 21_400_003,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_0,
            frameId: ZERO_FRAME,
          },
          // Swap at logIndex=1
          {
            kind: 'Swap', tx: 'T4', logIndex: 1, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: STETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // logIndex=2: later index 1.2e27 — after the swap; must NOT be used
          {
            kind: 'RebaseIndex', tx: 'T4', logIndex: 2, blockNumber: 21_400_003,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_2,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T4', logIndex: 3, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [STETH]: PRICE_STETH, [USDC]: PRICE_USDC },
        tokens: {
          [STETH]: { decimals: 18, rebasing: true },
          [USDC]:  { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // Uses index=1.0e27 (logIndex=0, only index with logIndex < 1)
        // underlying_amountIn = 1e18 * 1.0e27 / 1e27 = 1.0e18
        // vol = 3000e18; fee = 9e18
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },

    {
      name: 'rebase-index-in-failed-frame-ignored',
      description: 'RebaseIndex in a failed frame is ignored; successful index at logIndex=2 is used',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          // logIndex=0: index in FRAME_1 (will be failed) — ignored
          {
            kind: 'RebaseIndex', tx: 'T5', logIndex: 0, blockNumber: 21_400_004,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_2,
            frameId: FRAME_1,
          },
          // logIndex=1: FrameResult — FRAME_1 fails
          {
            kind: 'FrameResult', tx: 'T5', logIndex: 1, blockNumber: 21_400_004,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          // logIndex=2: index in root frame (succeeds) with index=1.1e27
          {
            kind: 'RebaseIndex', tx: 'T5', logIndex: 2, blockNumber: 21_400_004,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_1,
            frameId: ZERO_FRAME,
          },
          // Swap at logIndex=3: must use index from logIndex=2 (failed-frame index ignored)
          {
            kind: 'Swap', tx: 'T5', logIndex: 3, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: STETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3300_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T5', logIndex: 4, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: { [STETH]: PRICE_STETH, [USDC]: PRICE_USDC },
        tokens: {
          [STETH]: { decimals: 18, rebasing: true },
          [USDC]:  { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: {
        // Uses index=1.1e27 (logIndex=2, root frame, latest before swap logIndex=3)
        // underlying = 1.1e18; vol = 3300e18; fee = 9.9e18
        totalVolumeUSD: 3300_000000000000000000n,
        totalFeesUSD:      9_900000000000000000n,
        protocolFees: { 'uniswap-v3': 9_900000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3300_000000000000000000n },
      },
    },

    {
      name: 'no-rebase-index-throws',
      description: 'Rebasing tokenIn with no preceding RebaseIndex → MISSING_REBASE_INDEX',
      category: 'rebase',
      tags: ['rebase'],
      input: {
        events: [
          // No RebaseIndex before this Swap
          {
            kind: 'Swap', tx: 'T6', logIndex: 0, blockNumber: 21_400_005,
            pool: UNI_V3_POOL_A, tokenIn: STETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
        ],
        prices: { [STETH]: PRICE_STETH, [USDC]: PRICE_USDC },
        tokens: {
          [STETH]: { decimals: 18, rebasing: true },
          [USDC]:  { decimals: 6 },
        },
        registry: REGISTRY,
      },
      expected: { throws: 'MISSING_REBASE_INDEX' },
    },
  ],
};

export default collection;
