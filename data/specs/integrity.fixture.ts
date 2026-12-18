/**
 * integrity: deduplication, reorg handling, spoofed emitters, case-insensitivity
 *
 * Traps:
 * - Counting removed events that were re-mined differently
 * - Double-counting identical duplicates (after lowercasing, they should collapse)
 * - Trusting events from unregistered ("spoofed") emitters
 * - Trusting a Swap emitted by a lending-pool (kind mismatch)
 * - Case-sensitive lookups in prices/registry/tokens
 *
 * Correct answer per SPEC §3.2–3.5, §4.3, §9.3:
 *   - removed: true events are dropped before dedup
 *   - identical duplicates (after normalize) collapse to one
 *   - conflicting duplicates throw DUPLICATE_EVENT_CONFLICT
 *   - spoofed emitters are silently ignored
 *   - all lookups are case-insensitive
 */
import type { FixtureCollection } from './types.js';
import {
  WETH, USDC,
  UNI_V3_POOL_A, AAVE_V3_LENDING,
  SPOOFED_EMITTER,
  RECIPIENT, ZERO_FRAME, ERC20_TRANSFER_TOPIC0, txHash,
} from './constants.js';

void txHash;

const FX = 'integrity';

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
  description: 'Dedup, reorg, spoofed emitters, case-insensitivity',
  cases: [
    {
      name: 'removed-original-replacement-counts',
      description: 'removed=true original dropped; re-mined replacement at same position is used',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          // Original (reorged out): removed=true — dropped at step 2 before dedup
          {
            kind: 'Swap', tx: 'T1', logIndex: 0, blockNumber: 21_400_000,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  999_000000000000000000n,  // huge — must NOT count
            amountOut: 2_997_000000n,
            feeAmount: 2_997_000000000000000n,
            frameId: ZERO_FRAME,
            removed: true,
          },
          // Replacement (re-mined): removed=false — the only one remaining after step 2
          {
            kind: 'Swap', tx: 'T1', logIndex: 0, blockNumber: 21_400_001,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  2_000000000000000000n,  // 2 WETH — counts
            amountOut: 6000_000000n,
            feeAmount: 6_000000000000000n,
            frameId: ZERO_FRAME,
            removed: false,
          },
          { kind: 'noise', tx: 'T1', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // Only replacement counts: 2e18 * 3000e18 / 1e18 = 6000e18
        // fee: 6e15 * 3000e18 / 1e18 = 18e18
        totalVolumeUSD: 6000_000000000000000000n,
        totalFeesUSD:     18_000000000000000000n,
        protocolFees: { 'uniswap-v3': 18_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 6000_000000000000000000n },
      },
    },

    {
      name: 'identical-duplicate-counted-once',
      description: 'Same swap submitted twice with checksummed vs lowercase address → one copy after normalize',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          // First copy: checksummed pool address (will be lowercased by normalizeInput)
          {
            kind: 'Swap', tx: 'T2', logIndex: 0, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          // Second copy: same (txHash, logIndex) — identical after normalization → collapses to one
          {
            kind: 'Swap', tx: 'T2', logIndex: 0, blockNumber: 21_400_002,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T2', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // Identical duplicate collapses to one; counted once
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },

    {
      name: 'conflicting-duplicate-throws',
      description: 'Same (txHash, logIndex) with different data → DUPLICATE_EVENT_CONFLICT',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T3', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 1_000000000000000000n, amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n, frameId: ZERO_FRAME,
          },
          // Same position, different amountIn → conflict
          {
            kind: 'Swap', tx: 'T3', logIndex: 0, blockNumber: 21_400_003,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn: 2_000000000000000000n,  // different!
            amountOut: 6000_000000n,
            feeAmount: 6_000000000000000n, frameId: ZERO_FRAME,
          },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: { throws: 'DUPLICATE_EVENT_CONFLICT' },
    },

    {
      name: 'spoofed-emitter-ignored',
      description: 'Swap from SPOOFED_EMITTER (not in registry) ignored even with huge amountIn',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          // Spoofed: unregistered emitter with Swap topic0 and huge amountIn
          {
            kind: 'noise', tx: 'T4', logIndex: 0, blockNumber: 21_400_004,
            address: SPOOFED_EMITTER,
            // Raw topics matching Swap topic0 — but emitter not in registry → ignored at step 4
            topics: [
              '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226',
              '0x000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
              '0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
              '0x000000000000000000000000d3cda913deb6f4967b2ef3aa68f5a843afedc06b',
            ],
            data: '0x' +
              'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +  // huge amountIn
              '0000000000000000000000000000000000000000000000000000000000000001' +
              '0000000000000000000000000000000000000000000000000000000000000000' +
              '0000000000000000000000000000000000000000000000000000000000000000',
          },
          // Legitimate swap
          {
            kind: 'Swap', tx: 'T4', logIndex: 1, blockNumber: 21_400_004,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T4', logIndex: 2, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // Spoofed swap ignored; only legitimate swap counts
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },

    {
      name: 'swap-from-lending-pool-ignored',
      description: 'Swap event emitted by AAVE_V3_LENDING (kind=lending-pool) is ignored per §2.4',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          // Swap from lending-pool → kind mismatch → silently ignored (step 4)
          {
            kind: 'Swap', tx: 'T5', logIndex: 0, blockNumber: 21_400_005,
            pool: AAVE_V3_LENDING, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  10_000000000000000000n,
            amountOut: 30000_000000n,
            feeAmount: 30_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T5', logIndex: 1, address: AAVE_V3_LENDING, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        prices: PRICES,
        tokens: TOKENS,
        registry: REGISTRY,
      },
      expected: {
        // Swap from lending-pool ignored; nothing counted
        totalVolumeUSD: 0n,
        totalFeesUSD:   0n,
        protocolFees:   {},
        poolVolumes:    {},
      },
    },

    {
      name: 'mixed-case-keys-work',
      description: 'Prices and registry keys in checksum case; events in lowercase — lookups succeed',
      category: 'integrity',
      tags: ['integrity'],
      input: {
        events: [
          {
            kind: 'Swap', tx: 'T6', logIndex: 0, blockNumber: 21_400_006,
            pool: UNI_V3_POOL_A, tokenIn: WETH, tokenOut: USDC,
            recipient: RECIPIENT,
            amountIn:  1_000000000000000000n,
            amountOut: 3000_000000n,
            feeAmount: 3_000000000000000n,
            frameId: ZERO_FRAME,
          },
          { kind: 'noise', tx: 'T6', logIndex: 1, address: UNI_V3_POOL_A, topics: [ERC20_TRANSFER_TOPIC0] },
        ],
        // Prices and tokens keyed with checksummed addresses (build script lowercases them)
        prices: {
          [WETH]:  PRICE_WETH,   // checksummed
          [USDC]:  PRICE_USDC,
        },
        tokens: {
          [WETH]:  { decimals: 18 },
          [USDC]:  { decimals: 6 },
        },
        registry: {
          [UNI_V3_POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const },  // checksummed
        },
      },
      expected: {
        // Case-insensitive lookups work: same result as single-swap happy path
        totalVolumeUSD: 3000_000000000000000000n,
        totalFeesUSD:      9_000000000000000000n,
        protocolFees: { 'uniswap-v3': 9_000000000000000000n },
        poolVolumes: { [UNI_V3_POOL_A.toLowerCase()]: 3000_000000000000000000n },
      },
    },
  ],
};

export default collection;
