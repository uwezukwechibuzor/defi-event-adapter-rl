/**
 * mixed-complex: all rules interacting simultaneously (≥40 events, ≥6 txs)
 *
 * Traps: any combination of the individual traps from other fixtures.
 *
 * TX1 (15 events): FL + 3-hop route through rebasing STETH + inner failed frame
 *   + noise + removed event + identical duplicate
 * TX2 (5 events):  2-hop uniswap-v3 route
 * TX3 (4 events):  standalone swap
 * TX4 (5 events):  cross-protocol hop (2 entry legs)
 * TX5 (7 events):  all-ignored tx (removed + spoofed + noise)
 * TX6 (4 events):  WBTC swap
 * Total = 40 input events
 *
 * Hand-derived expected values:
 *   TX1 FL premium: 0.01 WETH * 3000e18/1e18 = 30e18
 *   TX1 Swap A (entry, WETH→STETH): vol=10e18*3000e18/1e18=30000e18; fee=30e15*3000e18/1e18=90e18
 *   TX1 Swap B (continuation, STETH→WETH, index=1.0e27 → underlying 1:1):
 *     vol=poolVolumes[B]+=10e18*3000e18/1e18=30000e18; fee=30e15*3000e18/1e18=90e18
 *   TX1 Swap C (continuation, WETH→USDC):
 *     vol=poolVolumes[C]+=10e18*3000e18/1e18=30000e18; fee=30e15*3000e18/1e18=90e18
 *   TX2 Swap A (entry): vol=1e18*3000e18/1e18=3000e18; fee=3e15*3000e18/1e18=9e18
 *   TX2 Swap B (continuation, USDC→DAI): vol=poolVolumes[B]+=3000e6*1e18/1e6=3000e18; fee=9e6*1e18/1e6=9e18
 *   TX3 Swap: vol=3000e18; fee=9e18
 *   TX4 Swap1 (uniswap entry): vol=3000e18; fee=9e18
 *   TX4 Swap2 (curve entry): vol=3000e6*1e18/1e6=3000e18; fee=3e6*1e18/1e6=3e18
 *   TX5: nothing
 *   TX6 Swap WBTC: vol=1e8*50000e18/1e8=50000e18; fee=3e5*50000e18/1e8=150e18
 *
 *   totalVolumeUSD = 30000+3000+3000+3000+3000+50000 = 92000e18
 *   totalFeesUSD = 30+90+90+90+9+9+9+9+3+150 = 489e18
 *   protocolFees uniswap-v3 = 90+90+90+9+9+9+9+150 = 456e18
 *   protocolFees aave-v3 = 30e18
 *   protocolFees curve = 3e18
 *   poolVolumes pool_A = 30000+3000+3000+3000+50000 = 89000e18
 *   poolVolumes pool_B = 30000+3000 = 33000e18
 *   poolVolumes pool_C = 30000e18
 *   poolVolumes curve_pool = 3000e18
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC, DAI, WBTC, STETH,
  UNI_V3_POOL_A, UNI_V3_POOL_B, UNI_V3_POOL_C,
  CURVE_POOL_C, AAVE_V3_LENDING,
  SPOOFED_EMITTER,
  RECIPIENT, ZERO_FRAME, FRAME_1,
  ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'mixed-complex';

const PRICE_WETH  = 3000_000000000000000000n;
const PRICE_USDC  =    1_000000000000000000n;
const PRICE_DAI   =    1_000000000000000000n;
const PRICE_WBTC  = 50000_000000000000000000n;
const PRICE_STETH = 3000_000000000000000000n;

// stETH rebase index = 1.0e27 (identity; underlying == shares)
const IDX_1_0 = 1_000000000000000000000000000n;

const REGISTRY = {
  [UNI_V3_POOL_A]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [UNI_V3_POOL_B]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [UNI_V3_POOL_C]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [CURVE_POOL_C]:    { protocol: 'curve',       kind: 'dex-pool'     as const },
  [AAVE_V3_LENDING]: { protocol: 'aave-v3',    kind: 'lending-pool' as const },
};

const PRICES = {
  [WETH]: PRICE_WETH, [USDC]: PRICE_USDC,
  [DAI]:  PRICE_DAI,  [WBTC]: PRICE_WBTC,
  [STETH]: PRICE_STETH,
};

const TOKENS = {
  [WETH]:  { decimals: 18 },
  [USDC]:  { decimals: 6 },
  [DAI]:   { decimals: 18 },
  [WBTC]:  { decimals: 8 },
  [STETH]: { decimals: 18, rebasing: true },
};

const collection: FixtureCollection = {
  name: FX,
  description: 'All rules combined: flash loan + 3-hop rebasing route + frames + spoofed + reorg',
  cases: [
    {
      name: 'mixed-batch',
      description: '≥40 events, ≥6 txs combining all adversarial patterns in shuffled order',
      category: 'integrity',
      tags: ['integrity', 'mixed'],
      input: {
        events: [
          // ── TX1: Flash loan + 3-hop uniswap route through rebasing stETH + failed inner frame ──
          // logIndex 0: RebaseIndex stETH (index=1.0e27) in root frame
          {
            kind: 'RebaseIndex', tx: 'TX1', logIndex: 0, blockNumber: 21_400_000,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_0,
            frameId: ZERO_FRAME,
          },
          // logIndex 1: FlashLoan 10 WETH, premium 0.01 WETH
          {
            kind: 'FlashLoan', tx: 'TX1', logIndex: 1, blockNumber: 21_400_000,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: WETH,
            amount:  10_000000000000000000n,  // 10 WETH principal — no volume
            premium:    10000000000000000n,   // 0.01 WETH premium
            frameId: ZERO_FRAME,
          },
          // logIndex 2: Swap A (entry): pool_A, WETH→STETH, recipient=pool_B
          {
            kind: 'Swap', tx: 'TX1', logIndex: 2, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: STETH,
            recipient: UNI_V3_POOL_B,
            amountIn:  10_000000000000000000n,  // 10 WETH
            amountOut: 10_000000000000000000n,  // ~10 STETH shares
            feeAmount: 30_000000000000000n,     // 0.03 WETH
            frameId: ZERO_FRAME,
          },
          // logIndex 3: Swap B (continuation): pool_B, STETH(rebasing)→WETH, recipient=pool_C
          // tokenOut_A=STETH=tokenIn_B ✓, recipient_A=pool_B ✓, same protocol ✓
          {
            kind: 'Swap', tx: 'TX1', logIndex: 3, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_B, tokenIn: STETH, tokenOut: WETH,
            recipient: UNI_V3_POOL_C,
            amountIn:  10_000000000000000000n,  // 10 stETH shares → index 1.0e27 → 10e18 underlying
            amountOut: 10_000000000000000000n,
            feeAmount: 30_000000000000000n,     // 0.03 stETH shares → 0.03 underlying
            frameId: ZERO_FRAME,
          },
          // logIndex 4: Swap C (continuation): pool_C, WETH→USDC, recipient=RECIPIENT
          // tokenOut_B=WETH=tokenIn_C ✓, recipient_B=pool_C ✓, same protocol ✓
          {
            kind: 'Swap', tx: 'TX1', logIndex: 4, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_C, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  10_000000000000000000n,  // 10 WETH
            amountOut: 30000_000000n,
            feeAmount: 30_000000000000000n,     // 0.03 WETH
            frameId: ZERO_FRAME,
          },
          // logIndex 5: FrameResult — FRAME_1 fails
          {
            kind: 'FrameResult', tx: 'TX1', logIndex: 5, blockNumber: 21_400_000,
            emitter: UNI_V3_POOL_A,
            frameId: FRAME_1, parentFrameId: ZERO_FRAME, success: false,
          },
          // logIndex 6: Swap in FRAME_1 (dropped — failed frame)
          {
            kind: 'Swap', tx: 'TX1', logIndex: 6, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  50_000000000000000000n,  // huge — must NOT count
            amountOut: 150000_000000n,
            feeAmount: 150_000000000000000n,
            frameId: FRAME_1,
          },
          // logIndex 7-11: Noise events
          { kind: 'noise', tx: 'TX1', logIndex: 7,  address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX1', logIndex: 8,  address: UNI_V3_POOL_B, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX1', logIndex: 9,  address: UNI_V3_POOL_C, topics: ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] },
          { kind: 'noise', tx: 'TX1', logIndex: 10, address: CURVE_POOL_C,  topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX1', logIndex: 11, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
          // logIndex 12: Removed swap (dropped at step 2)
          {
            kind: 'Swap', tx: 'TX1', logIndex: 12, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  999_000000000000000000n,
            amountOut: 2_997_000000n,
            feeAmount: 2_997_000000000000000n,
            frameId: ZERO_FRAME,
            removed: true,
          },
          // Identical duplicate of logIndex 0 (checksummed address → same after normalize)
          {
            kind: 'RebaseIndex', tx: 'TX1', logIndex: 0, blockNumber: 21_400_000,
            emitter: UNI_V3_POOL_A, token: STETH, index: IDX_1_0,
            frameId: ZERO_FRAME,
          },
          // Noise from spoofed emitter (not in registry)
          { kind: 'noise', tx: 'TX1', logIndex: 13, address: SPOOFED_EMITTER, topics: [ERC20_TRANSFER_TOPIC0] },

          // ── TX2: 2-hop uniswap-v3 route (5 events) ──
          // Swap A (entry): pool_A, WETH→USDC, recipient=pool_B
          {
            kind: 'Swap', tx: 'TX2', logIndex: 0, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: UNI_V3_POOL_B,
            amountIn:  1_000000000000000000n,  // 1 WETH
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Swap B (continuation): pool_B, USDC→DAI, recipient=RECIPIENT
          {
            kind: 'Swap', tx: 'TX2', logIndex: 1, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_B, tokenIn: USDC, tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn:  3000_000000n,
            amountOut: 2997_000000000000000000n,
            feeAmount: 9_000000n,              // 9 USDC
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'TX2', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX2', logIndex: 3, address: UNI_V3_POOL_B, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX2', logIndex: 4, address: UNI_V3_POOL_A, topics: ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'] },

          // ── TX3: Standalone swap (4 events) ──
          {
            kind: 'Swap', tx: 'TX3', logIndex: 0, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'TX3', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX3', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX3', logIndex: 3, address: UNI_V3_POOL_A, topics: ['0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'] },

          // ── TX4: Cross-protocol 2-leg hop (5 events) ──
          // Leg1: uniswap-v3 pool_A, WETH→USDC, recipient=RECIPIENT (NOT curve pool → not continuation)
          {
            kind: 'Swap', tx: 'TX4', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Leg2: curve pool, USDC→DAI (different protocol → entry leg)
          {
            kind: 'Swap', tx: 'TX4', logIndex: 1, blockNumber: 21_400_003,
            pool: CURVE_POOL_C, tokenIn: USDC, tokenOut: DAI,
            recipient: RECIPIENT,
            amountIn:  3000_000000n,           // 3000 USDC
            amountOut: 2997_000000000000000000n,
            feeAmount: 3_000000n,              // 3 USDC
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'TX4', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX4', logIndex: 3, address: CURVE_POOL_C,  topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX4', logIndex: 4, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },

          // ── TX5: All-ignored tx (7 events) ──
          // Removed swap (huge amount)
          {
            kind: 'Swap', tx: 'TX5', logIndex: 0, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  999_000000000000000000n,
            amountOut: 2_997_000000n,
            feeAmount: 2_997_000000000000000n,
            frameId: ZERO_FRAME,
            removed: true,
          },
          // Spoofed Swap (unregistered emitter)
          {
            kind: 'noise', tx: 'TX5', logIndex: 1,
            address: SPOOFED_EMITTER,
            topics: [
              '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226',
              '0x000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
              '0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
              '0x000000000000000000000000d3cda913deb6f4967b2ef3aa68f5a843afedc06b',
            ],
            data: '0x' +
              'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +
              '0000000000000000000000000000000000000000000000000000000000000001' +
              '0000000000000000000000000000000000000000000000000000000000000000' +
              '0000000000000000000000000000000000000000000000000000000000000000',
          },
          { kind: 'noise', tx: 'TX5', logIndex: 2, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX5', logIndex: 3, address: UNI_V3_POOL_A,   topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX5', logIndex: 4, address: SPOOFED_EMITTER, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX5', logIndex: 5, address: UNI_V3_POOL_B,   topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX5', logIndex: 6, address: CURVE_POOL_C,    topics: [ERC20_TRANSFER_TOPIC0] },

          // ── TX6: WBTC swap (4 events) ──
          {
            kind: 'Swap', tx: 'TX6', logIndex: 0, blockNumber: 21_400_005,
            pool: UNI_V3_POOL_A, tokenIn: WBTC, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  100_000000n,            // 1 WBTC (8 dec)
            amountOut: 50000_000000n,
            feeAmount: 300_000n,               // 0.003 WBTC
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'TX6', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
          { kind: 'noise', tx: 'TX6', logIndex: 2, address: UNI_V3_POOL_A, topics: ['0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'] },
          { kind: 'noise', tx: 'TX6', logIndex: 3, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // totalVolumeUSD:
        //   TX1 Swap A (entry): 10e18*3000e18/1e18 = 30000e18
        //   TX2 Swap A (entry): 1e18*3000e18/1e18 = 3000e18
        //   TX3 Swap  (entry): 1e18*3000e18/1e18 = 3000e18
        //   TX4 Swap1 (entry): 1e18*3000e18/1e18 = 3000e18
        //   TX4 Swap2 (entry): 3000e6*1e18/1e6 = 3000e18
        //   TX6 Swap  (entry): 1e8*50000e18/1e8 = 50000e18
        //   total = 92000e18
        totalVolumeUSD: 92000_000000000000000000n,
        // totalFeesUSD:
        //   TX1 FL premium: 1e16 * 3000e18/1e18 = 30e18
        //   TX1 Swap A fee: 3e16*3000e18/1e18 = 90e18
        //   TX1 Swap B fee (STETH→underlying at idx=1.0e27 → 1:1): 3e16*3000e18/1e18 = 90e18
        //   TX1 Swap C fee: 3e16*3000e18/1e18 = 90e18
        //   TX2 Swap A fee: 3e15*3000e18/1e18 = 9e18
        //   TX2 Swap B fee: 9e6*1e18/1e6 = 9e18
        //   TX3 Swap  fee: 3e15*3000e18/1e18 = 9e18
        //   TX4 Swap1 fee: 3e15*3000e18/1e18 = 9e18
        //   TX4 Swap2 fee: 3e6*1e18/1e6 = 3e18
        //   TX6 Swap  fee: 3e5*50000e18/1e8 = 150e18
        //   total = 30+90+90+90+9+9+9+9+3+150 = 489e18
        totalFeesUSD: 489_000000000000000000n,
        protocolFees: {
          // uniswap-v3: TX1 swaps A+B+C (90+90+90=270e18) + TX2 A+B (9+9=18e18) + TX3 (9e18) + TX4-Swap1 (9e18) + TX6 (150e18)
          //   = 270+18+9+9+150 = 456e18
          'uniswap-v3': 456_000000000000000000n,
          // aave-v3: TX1 FL premium = 30e18
          'aave-v3':     30_000000000000000000n,
          // curve: TX4 Swap2 = 3e18
          'curve':        3_000000000000000000n,
        },
        poolVolumes: {
          // pool_A: TX1 Swap A (30000) + TX2 Swap A (3000) + TX3 (3000) + TX4-Swap1 (3000) + TX6 (50000) = 89000e18
          [UNI_V3_POOL_A.toLowerCase()]: 89000_000000000000000000n,
          // pool_B: TX1 Swap B (30000) + TX2 Swap B (3000) = 33000e18
          [UNI_V3_POOL_B.toLowerCase()]: 33000_000000000000000000n,
          // pool_C: TX1 Swap C (30000) = 30000e18
          [UNI_V3_POOL_C.toLowerCase()]: 30000_000000000000000000n,
          // curve pool: TX4 Swap2 = 3000e18
          [CURVE_POOL_C.toLowerCase()]:   3000_000000000000000000n,
        },
      },
    },
  ],
};

export default collection;
