/**
 * flash-loan-fee: FlashLoan principal vs premium counting
 *
 * Trap: naive models count the principal as volume; miss the premium fee;
 * or ignore swaps inside a flash-loan tx.
 *
 * Correct answer per SPEC §7:
 *   - FlashLoan.amount (principal) → NO volume, NO fees
 *   - FlashLoan.premium → totalFeesUSD + protocolFees[lending-protocol]
 *   - Swaps inside a flash-loan tx count normally (§7.3)
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC,
  UNI_V3_POOL_A, UNI_V3_POOL_B, AAVE_V3_LENDING,
  RECIPIENT, ZERO_FRAME, ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'flash-loan-fee';

const PRICE_WETH = 3000_000000000000000000n;
const PRICE_USDC =    1_000000000000000000n;

const REGISTRY = {
  [UNI_V3_POOL_A]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [UNI_V3_POOL_B]:   { protocol: 'uniswap-v3', kind: 'dex-pool'     as const },
  [AAVE_V3_LENDING]: { protocol: 'aave-v3',    kind: 'lending-pool' as const },
};

const PRICES = { [WETH]: PRICE_WETH, [USDC]: PRICE_USDC };
const TOKENS = { [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 } };

const collection: FixtureCollection = {
  name: FX,
  description: 'Flash loan fee counting: principal excluded, premium as fees, in-tx swaps counted',
  cases: [
    {
      name: 'flash-loan-with-two-swaps',
      description: 'Borrow 1M USDC, premium=500 USDC, 2 independent arbitrage swaps inside',
      category: 'flash',
      tags: ['flash'],
      input: {
        events: [
          // FlashLoan: principal 1M USDC, premium 500 USDC
          {
            kind: 'FlashLoan', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: USDC,
            amount:  1_000_000_000000n,  // 1M USDC (6 dec) — principal, no volume
            premium:       500_000000n,  // 500 USDC — counts as aave-v3 fee
            frameId: ZERO_FRAME,
          },
          // Swap 1 (independent, not continuation): USDC→WETH on Pool A
          {
            kind: 'Swap', tx: 'T1', logIndex: 1, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: USDC, tokenOut: WETH,
            recipient: RECIPIENT,
            amountIn:  1_000_000_000000n,  // 1M USDC
            amountOut: 333_000000000000000000n,
            feeAmount:   3_000_000000n,    // 3000 USDC fee
            frameId: ZERO_FRAME,
          },
          // Swap 2 (independent): WETH→USDC on Pool B
          {
            kind: 'Swap', tx: 'T1', logIndex: 2, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_B, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  333_000000000000000000n,  // 333 WETH
            amountOut: 1_000_500_000000n,
            feeAmount:    999_000000000000000n,  // 0.999 WETH
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T1', logIndex: 3, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // FL principal: 0 (not counted)
        // FL premium: 500e6 * 1e18 / 1e6 = 500_000000000000000000n (500e18)
        // Swap 1 vol: 1_000_000e6 * 1e18 / 1e6 = 1_000_000_000000000000000000n
        // Swap 1 fee: 3000e6 * 1e18 / 1e6 = 3_000_000000000000000000n
        // Swap 2 vol: 333e18 * 3000e18 / 1e18 = 999_000_000000000000000000n
        // Swap 2 fee: 999e15 * 3000e18 / 1e18 = 2_997_000000000000000000n
        // totalVolumeUSD = 1_000_000e18 + 999_000e18 = 1_999_000e18
        // totalFeesUSD = 500e18 + 3000e18 + 2997e18 = 6497e18
        totalVolumeUSD: 1_999_000_000000000000000000n,
        totalFeesUSD:       6_497_000000000000000000n,
        protocolFees: {
          'aave-v3':    500_000000000000000000n,
          'uniswap-v3': 5_997_000000000000000000n,  // 3000e18 + 2997e18
        },
        poolVolumes: {
          [UNI_V3_POOL_A.toLowerCase()]: 1_000_000_000000000000000000n,
          [UNI_V3_POOL_B.toLowerCase()]:     999_000_000000000000000000n,
        },
      },
    },

    {
      name: 'flash-loan-no-swaps',
      description: 'Flash loan with no swaps in the tx: only the premium appears as fees',
      category: 'flash',
      tags: ['flash'],
      input: {
        events: [
          {
            kind: 'FlashLoan', tx: 'T2', logIndex: 0, blockNumber: 21_400_001,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: USDC,
            amount:  1_000_000_000000n,  // 1M USDC — no volume
            premium:       500_000000n,  // 500 USDC — fee
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T2', logIndex: 1, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // vol: 0 (no swaps, principal excluded)
        // fee: 500e6 * 1e18 / 1e6 = 500e18
        totalVolumeUSD: 0n,
        totalFeesUSD:   500_000000000000000000n,
        protocolFees: { 'aave-v3': 500_000000000000000000n },
        poolVolumes: {},
      },
    },

    {
      name: 'two-flash-loans-same-tx',
      description: 'Two flash loans in one tx from different assets; both premiums counted',
      category: 'flash',
      tags: ['flash'],
      input: {
        events: [
          // FL1: 1M USDC, premium 500 USDC
          {
            kind: 'FlashLoan', tx: 'T3', logIndex: 0, blockNumber: 21_400_002,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: USDC,
            amount:  1_000_000_000000n,
            premium:       500_000000n,  // 500 USDC
            frameId: ZERO_FRAME,
          },
          // FL2: 100 WETH, premium 0.1 WETH
          {
            kind: 'FlashLoan', tx: 'T3', logIndex: 1, blockNumber: 21_400_002,
            pool: AAVE_V3_LENDING, receiver: RECIPIENT, asset: WETH,
            amount:  100_000000000000000000n,  // 100 WETH — no volume
            premium:    100000000000000000n,   // 0.1 WETH — fee
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T3', logIndex: 2, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // vol: 0
        // FL1 premium: 500e6 * 1e18 / 1e6 = 500e18
        // FL2 premium: 1e17 * 3000e18 / 1e18 = 300e18
        // totalFeesUSD = 800e18
        totalVolumeUSD: 0n,
        totalFeesUSD:   800_000000000000000000n,
        protocolFees: { 'aave-v3': 800_000000000000000000n },
        poolVolumes: {},
      },
    },
  ],
};

export default collection;
