/**
 * Graded validation tests. Category tag is [validation].
 * ≥ 20 negative cases covering every ErrorCode + positive edge cases.
 */
import { describe, it, expect } from 'vitest';
import { calculateFeesAndVolume } from '@adapter';
import { loadFixture } from '../helpers/fixtures.js';
import type { AdapterInput } from '../../src/types.js';

// ── Helpers ────────────────────────────────────────────────────────────────────

const POOL_A   = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
const POOL_B   = '0x8f8ef111b67c04eb1641f5ff19ee54cda062f163';
const LENDING  = '0x7d2768de32b0b80b7a3454c06bdac94a69ddc7a9';
const WETH     = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC     = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const RECP     = '0xd3cda913deb6f4967b2ef3aa68f5a843afedc06b';
const ZERO_FRAME = '0x' + '0'.repeat(64);
const FRAME_1    = '0x' + '0'.repeat(63) + '1';
const SPOOFED    = '0x000000000000000000000000000000000000dead';

// Topic0 constants
const T0_SWAP         = '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226';
const T0_FLASH_LOAN   = '0x39cf34d60cf3d4fd4cf7d265ef5398e0456f88e95d55da5595967f2d3a038e43';
const T0_REBASE_INDEX = '0x766919a6ecf3211e5e8e63e989527c1027896e03e9b79f383367c48e298e2ee3';
const T0_FRAME_RESULT = '0xe75d205da2a6dc12b9e0e3ef9f98f972a3542da6e5e4f8f9e59c3b922f587f8b';

function padAddr(addr: string): string {
  return '0x' + '00'.repeat(12) + addr.slice(2).toLowerCase().padStart(40, '0');
}

function padU256(n: bigint): string {
  return n.toString(16).padStart(64, '0');
}

const TX1 = '0x' + '01'.repeat(32);

// A well-formed single Swap RawEvent
const GOOD_SWAP_EVENT = {
  txHash: TX1,
  logIndex: 0,
  blockNumber: 21_400_000,
  address: POOL_A,
  topics: [T0_SWAP, padAddr(WETH), padAddr(USDC), padAddr(RECP)],
  data: '0x' +
    padU256(2_000000000000000000n) +   // amountIn: 2 WETH
    padU256(6000_000000n) +            // amountOut: 6000 USDC
    padU256(6_000000000000000n) +      // feeAmount: 0.006 WETH
    ZERO_FRAME.slice(2).padStart(64, '0'), // frameId
  removed: false,
};

const BASE_REGISTRY: AdapterInput['registry'] = {
  [POOL_A]:  { protocol: 'uniswap-v3', kind: 'dex-pool' },
  [POOL_B]:  { protocol: 'uniswap-v3', kind: 'dex-pool' },
  [LENDING]: { protocol: 'aave-v3',    kind: 'lending-pool' },
};
const BASE_PRICES: AdapterInput['prices'] = {
  [WETH]: 3000_000000000000000000n,
  [USDC]: 1_000000000000000000n,
};
const BASE_TOKENS: AdapterInput['tokens'] = {
  [WETH]: { decimals: 18 },
  [USDC]: { decimals: 6 },
};

// ── [validation] INVALID_INPUT ─────────────────────────────────────────────────

describe('[validation] INVALID_INPUT: input not an object', () => {
  it('throws INVALID_INPUT when input is null', () => {
    expect(() => calculateFeesAndVolume(null as unknown as AdapterInput))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: events not an array', () => {
  it('throws INVALID_INPUT when events is a string', () => {
    expect(() => calculateFeesAndVolume({
      events: 'not-an-array' as unknown as [],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: price value is not a bigint', () => {
  it('throws INVALID_INPUT when price is a string', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: { [WETH]: '3000' as unknown as bigint, [USDC]: BASE_PRICES[USDC]! },
      tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: price is negative', () => {
  it('throws INVALID_INPUT when price is negative', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: { [WETH]: -1n, [USDC]: BASE_PRICES[USDC]! },
      tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: logIndex not a non-negative integer', () => {
  it('throws INVALID_INPUT when logIndex is negative', () => {
    expect(() => calculateFeesAndVolume({
      events: [{ ...GOOD_SWAP_EVENT, logIndex: -1 }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('throws INVALID_INPUT when logIndex is a float', () => {
    expect(() => calculateFeesAndVolume({
      events: [{ ...GOOD_SWAP_EVENT, logIndex: 1.5 }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: removed is not a boolean', () => {
  it('throws INVALID_INPUT when removed is a string', () => {
    expect(() => calculateFeesAndVolume({
      events: [{ ...GOOD_SWAP_EVENT, removed: 'false' as unknown as boolean }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: txHash is not hex', () => {
  it('throws INVALID_INPUT when txHash contains non-hex chars', () => {
    expect(() => calculateFeesAndVolume({
      events: [{ ...GOOD_SWAP_EVENT, txHash: '0xGGGG' }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: decimals out of range', () => {
  it('throws INVALID_INPUT when decimals > 77', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES,
      tokens: { [WETH]: { decimals: 78 }, [USDC]: BASE_TOKENS[USDC]! },
      registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

// ── [validation] MALFORMED_EVENT ──────────────────────────────────────────────

describe('[validation] MALFORMED_EVENT: Swap with wrong topic count', () => {
  it('throws MALFORMED_EVENT when Swap has 3 topics instead of 4', () => {
    expect(() => calculateFeesAndVolume({
      events: [{
        ...GOOD_SWAP_EVENT,
        topics: [T0_SWAP, padAddr(WETH), padAddr(USDC)], // missing recipient
      }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MALFORMED_EVENT' }));
  });
});

describe('[validation] MALFORMED_EVENT: Swap with wrong data length', () => {
  it('throws MALFORMED_EVENT when Swap data is too short', () => {
    expect(() => calculateFeesAndVolume({
      events: [{
        ...GOOD_SWAP_EVENT,
        data: '0x' + '00'.repeat(96), // 3 words instead of 4
      }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MALFORMED_EVENT' }));
  });
});

describe('[validation] MALFORMED_EVENT: address topic has non-zero high bytes', () => {
  it('throws MALFORMED_EVENT when tokenIn topic has non-zero padding', () => {
    const badTopic = '0x' + 'aa'.repeat(12) + WETH.slice(2); // non-zero padding
    expect(() => calculateFeesAndVolume({
      events: [{
        ...GOOD_SWAP_EVENT,
        topics: [T0_SWAP, badTopic, padAddr(USDC), padAddr(RECP)],
      }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MALFORMED_EVENT' }));
  });
});

describe('[validation] MALFORMED_EVENT: FrameResult bool word invalid', () => {
  it('throws MALFORMED_EVENT when FrameResult success is not 0 or 1', () => {
    expect(() => calculateFeesAndVolume({
      events: [{
        txHash: TX1, logIndex: 0, blockNumber: 21_400_000, address: POOL_A, removed: false,
        topics: [T0_FRAME_RESULT, FRAME_1, ZERO_FRAME],
        data: '0x' + '02'.padStart(64, '0'), // 2 is not a valid bool
      }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MALFORMED_EVENT' }));
  });
});

// ── [validation] MISSING_PRICE ─────────────────────────────────────────────────

describe('[validation] MISSING_PRICE: price absent for counted swap token', () => {
  it('throws MISSING_PRICE when tokenIn price is missing for a counted Swap', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: { [USDC]: BASE_PRICES[USDC]! }, // WETH price missing
      tokens: BASE_TOKENS,
      registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MISSING_PRICE' }));
  });
});

// ── [validation] MISSING_TOKEN_META ───────────────────────────────────────────

describe('[validation] MISSING_TOKEN_META: token meta absent for counted swap token', () => {
  it('throws MISSING_TOKEN_META when tokenIn meta is missing for a counted Swap', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES,
      tokens: { [USDC]: BASE_TOKENS[USDC]! }, // WETH meta missing
      registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MISSING_TOKEN_META' }));
  });
});

// ── [validation] MISSING_REBASE_INDEX ─────────────────────────────────────────

describe('[validation] MISSING_REBASE_INDEX: rebasing token with no preceding index', () => {
  it('throws MISSING_REBASE_INDEX from fixture case', () => {
    const { input, expected } = loadFixture('rebasing-token', 'no-rebase-index-throws');
    if (!('throws' in expected)) throw new Error('expected throw case');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

// ── [validation] DUPLICATE_EVENT_CONFLICT ─────────────────────────────────────

describe('[validation] DUPLICATE_EVENT_CONFLICT: conflicting events at same position', () => {
  it('throws DUPLICATE_EVENT_CONFLICT from fixture case', () => {
    const { input, expected } = loadFixture('integrity', 'conflicting-duplicate-throws');
    if (!('throws' in expected)) throw new Error('expected throw case');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

// ── [validation] INVALID_FRAME_GRAPH ──────────────────────────────────────────

describe('[validation] INVALID_FRAME_GRAPH: self-parent', () => {
  it('throws INVALID_FRAME_GRAPH on self-referencing parent', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'self-parent-frame-throws');
    if (!('throws' in expected)) throw new Error('expected throw case');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

describe('[validation] INVALID_FRAME_GRAPH: duplicate FrameResult', () => {
  it('throws INVALID_FRAME_GRAPH on duplicate FrameResult for same frameId', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'duplicate-frame-result-throws');
    if (!('throws' in expected)) throw new Error('expected throw case');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

describe('[validation] INVALID_FRAME_GRAPH: cycle', () => {
  it('throws INVALID_FRAME_GRAPH on frame cycle', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'cycle-in-frame-graph-throws');
    if (!('throws' in expected)) throw new Error('expected throw case');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

// ── [validation] Positive edge cases: no throw ────────────────────────────────

describe('[validation] missing price for spoofed/ignored emitter does NOT throw', () => {
  it('does not throw when price is absent for token in spoofed-only event', () => {
    // SPOOFED emitter is not in registry → event ignored → price for WBTC not needed
    const WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
    expect(() => calculateFeesAndVolume({
      events: [
        GOOD_SWAP_EVENT,  // legitimate WETH→USDC swap (WETH price present)
        {
          txHash: '0x' + '02'.repeat(32), logIndex: 0, blockNumber: 21_400_000,
          address: SPOOFED, removed: false,
          topics: [T0_SWAP, padAddr(WBTC), padAddr(USDC), padAddr(RECP)],
          data: '0x' + padU256(1n) + padU256(1n) + padU256(0n) + ZERO_FRAME.slice(2).padStart(64, '0'),
        },
      ],
      prices: BASE_PRICES, // WBTC price absent — but SPOOFED is not in registry → ignored
      tokens: BASE_TOKENS,
      registry: BASE_REGISTRY,
    })).not.toThrow();
  });
});

describe('[validation] missing price for Swap from lending-pool does NOT throw', () => {
  it('does not throw when price is absent for token in Swap from lending-pool (kind mismatch)', () => {
    const WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
    // LENDING emitter has kind=lending-pool → Swap ignored (kind mismatch) → WBTC price not needed
    expect(() => calculateFeesAndVolume({
      events: [
        GOOD_SWAP_EVENT,
        {
          txHash: '0x' + '02'.repeat(32), logIndex: 0, blockNumber: 21_400_000,
          address: LENDING, removed: false,
          topics: [T0_SWAP, padAddr(WBTC), padAddr(USDC), padAddr(RECP)],
          data: '0x' + padU256(1n) + padU256(1n) + padU256(0n) + ZERO_FRAME.slice(2).padStart(64, '0'),
        },
      ],
      prices: BASE_PRICES,
      tokens: BASE_TOKENS,
      registry: BASE_REGISTRY,
    })).not.toThrow();
  });
});

describe('[validation] unknown extra fields in input are tolerated', () => {
  it('does not throw on extra fields in input object', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES,
      tokens: BASE_TOKENS,
      registry: BASE_REGISTRY,
      extraField: 'ignored',
    } as unknown as AdapterInput)).not.toThrow();
  });
});

describe('[validation] MALFORMED_EVENT: RebaseIndex with wrong topic count', () => {
  it('throws MALFORMED_EVENT when RebaseIndex has 3 topics instead of 2', () => {
    expect(() => calculateFeesAndVolume({
      events: [{
        txHash: TX1, logIndex: 0, blockNumber: 21_400_000, address: POOL_A, removed: false,
        topics: [T0_REBASE_INDEX, padAddr(WETH), padAddr(USDC)], // extra topic
        data: '0x' + padU256(10n ** 27n) + ZERO_FRAME.slice(2).padStart(64, '0'),
      }],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).toThrow(expect.objectContaining({ code: 'MALFORMED_EVENT' }));
  });
});

// ── [validation] INVALID_INPUT: registry structure ────────────────────────────

describe('[validation] INVALID_INPUT: registry is null', () => {
  it('throws INVALID_INPUT when registry is null', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES, tokens: BASE_TOKENS,
      registry: null as unknown as AdapterInput['registry'],
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: registry entry with null value', () => {
  it('throws INVALID_INPUT when a registry entry is null', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES, tokens: BASE_TOKENS,
      registry: { [POOL_A]: null as unknown as AdapterInput['registry'][string] },
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: registry entry with empty protocol', () => {
  it('throws INVALID_INPUT when registry entry has empty protocol string', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES, tokens: BASE_TOKENS,
      registry: { [POOL_A]: { protocol: '', kind: 'dex-pool' } },
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] INVALID_INPUT: registry entry with invalid kind', () => {
  it('throws INVALID_INPUT when registry entry has unrecognized kind', () => {
    expect(() => calculateFeesAndVolume({
      events: [GOOD_SWAP_EVENT],
      prices: BASE_PRICES, tokens: BASE_TOKENS,
      registry: { [POOL_A]: { protocol: 'uniswap-v3', kind: 'oracle' as unknown as 'dex-pool' } },
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('[validation] MALFORMED_EVENT: FlashLoan from dex-pool is ignored, not malformed', () => {
  it('ignores FlashLoan from dex-pool (kind mismatch) without throwing', () => {
    // FlashLoan from POOL_A (dex-pool) → kind mismatch → returns null → not counted → no throw
    expect(() => calculateFeesAndVolume({
      events: [
        GOOD_SWAP_EVENT,
        {
          txHash: TX1, logIndex: 1, blockNumber: 21_400_000, address: POOL_A, removed: false,
          topics: [T0_FLASH_LOAN, padAddr(RECP), padAddr(USDC)],
          data: '0x' + padU256(1_000_000n) + padU256(500n) + ZERO_FRAME.slice(2).padStart(64, '0'),
        },
      ],
      prices: BASE_PRICES, tokens: BASE_TOKENS, registry: BASE_REGISTRY,
    })).not.toThrow();
  });
});

describe('[validation] missing price for swap in failed call frame does NOT throw', () => {
  it('silently drops a failed-frame swap without checking its token price', () => {
    // FRAME_1 fails (FrameResult says success=false).
    // Swap in FRAME_1 uses TOKEN_NO_PRICE which has no entry in prices.
    // SPEC §2.6: price check only on counted legs. Failed-frame legs are dropped before price check.
    const TOKEN_NO_PRICE = '0x' + 'ff'.repeat(20);
    const TX2 = '0x' + '02'.repeat(32);
    expect(() => calculateFeesAndVolume({
      events: [
        // FrameResult: FRAME_1 failed
        {
          txHash: TX2, logIndex: 0, blockNumber: 21_400_000, address: POOL_A, removed: false,
          topics: [T0_FRAME_RESULT, FRAME_1, ZERO_FRAME],
          data: '0x' + padU256(0n), // success=false
        },
        // Swap inside the failed frame — must be dropped, NOT price-checked
        {
          txHash: TX2, logIndex: 1, blockNumber: 21_400_000, address: POOL_A, removed: false,
          topics: [T0_SWAP, padAddr(TOKEN_NO_PRICE), padAddr(USDC), padAddr(RECP)],
          data: '0x' +
            padU256(1_000000000000000000n) +
            padU256(1n) + padU256(0n) +
            FRAME_1.slice(2).padStart(64, '0'),
        },
      ],
      prices: BASE_PRICES, // TOKEN_NO_PRICE deliberately absent
      tokens: { ...BASE_TOKENS, [TOKEN_NO_PRICE]: { decimals: 18 } },
      registry: BASE_REGISTRY,
    })).not.toThrow();
  });

  it('dropped failed-frame swap returns zero volume', () => {
    const TOKEN_NO_PRICE = '0x' + 'ff'.repeat(20);
    const TX2 = '0x' + '02'.repeat(32);
    const result = calculateFeesAndVolume({
      events: [
        {
          txHash: TX2, logIndex: 0, blockNumber: 21_400_000, address: POOL_A, removed: false,
          topics: [T0_FRAME_RESULT, FRAME_1, ZERO_FRAME],
          data: '0x' + padU256(0n),
        },
        {
          txHash: TX2, logIndex: 1, blockNumber: 21_400_000, address: POOL_A, removed: false,
          topics: [T0_SWAP, padAddr(TOKEN_NO_PRICE), padAddr(USDC), padAddr(RECP)],
          data: '0x' +
            padU256(1_000000000000000000n) +
            padU256(1n) + padU256(0n) +
            FRAME_1.slice(2).padStart(64, '0'),
        },
      ],
      prices: BASE_PRICES,
      tokens: { ...BASE_TOKENS, [TOKEN_NO_PRICE]: { decimals: 18 } },
      registry: BASE_REGISTRY,
    });
    expect(result.totalVolumeUSD).toBe(0n);
    expect(result.totalFeesUSD).toBe(0n);
  });
});
