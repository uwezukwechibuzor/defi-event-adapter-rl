/**
 * Property-based tests using fast-check.
 * Category tag: [properties].
 * seed: 42, numRuns: 200 (each describe block).
 */
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { calculateFeesAndVolume } from '@adapter';
import type { AdapterInput, RawEvent } from '../../src/types.js';

// ── Encoding helpers ───────────────────────────────────────────────────────────

const ZERO_FRAME = '0x' + '0'.repeat(64);
const T0_SWAP    = '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226';

function padAddr(addr: string): string {
  return '0x' + '00'.repeat(12) + addr.replace('0x', '').toLowerCase().padStart(40, '0');
}

function padU256(n: bigint): string {
  const hex = n.toString(16);
  if (hex.length > 64) throw new Error('overflow');
  return hex.padStart(64, '0');
}

interface SwapParams {
  txHash: string;
  logIndex: number;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId?: string;
}

function makeSwap(p: SwapParams): RawEvent {
  const fid = (p.frameId ?? ZERO_FRAME).slice(2).padStart(64, '0');
  return {
    txHash: p.txHash,
    logIndex: p.logIndex,
    blockNumber: 21_000_000,
    address: p.pool,
    topics: [T0_SWAP, padAddr(p.tokenIn), padAddr(p.tokenOut), padAddr(p.recipient)],
    data: '0x' + padU256(p.amountIn) + padU256(p.amountOut) + padU256(p.feeAmount) + fid,
    removed: false,
  };
}

// ── Fixed addresses (constant across all tests) ────────────────────────────────

const POOL_A = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
const POOL_B = '0x8f8ef111b67c04eb1641f5ff19ee54cda062f163';
const WETH   = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC   = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const RECP   = '0xd3cda913deb6f4967b2ef3aa68f5a843afedc06b';

// 1 WETH = 3000 USDC (both prices in 18-decimal USD units)
const WETH_PRICE = 3_000n * 10n ** 18n;
const USDC_PRICE = 1n * 10n ** 18n;

function baseInput(events: RawEvent[]): AdapterInput {
  return {
    events,
    prices:   { [WETH]: WETH_PRICE, [USDC]: USDC_PRICE },
    tokens:   { [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 } },
    registry: {
      [POOL_A]: { protocol: 'uniswap-v3', kind: 'dex-pool' },
      [POOL_B]: { protocol: 'uniswap-v3', kind: 'dex-pool' },
    },
  };
}

// ── Arbitraries ────────────────────────────────────────────────────────────────

// Swap amountIn: 1 to 100 WETH (18 dec)
const amountArb = fc.bigInt({ min: 1n, max: 100n * 10n ** 18n });
// feeAmount: 0–1% of amountIn
const feeRatioArb = fc.integer({ min: 0, max: 100 }); // basis-points-ish

function singleSwapInputArb(pool: string, txSuffix: string): fc.Arbitrary<AdapterInput> {
  return fc.record({ amountIn: amountArb, feeRatioBp: feeRatioArb }).map(({ amountIn, feeRatioBp }) => {
    const feeAmount = (amountIn * BigInt(feeRatioBp)) / 10_000n;
    const event = makeSwap({
      txHash: '0xaabbccdd' + txSuffix.padStart(56, '0'),
      logIndex: 0,
      pool,
      tokenIn: WETH,
      tokenOut: USDC,
      recipient: RECP,
      amountIn,
      amountOut: amountIn,
      feeAmount,
    });
    return baseInput([event]);
  });
}

const FCOpts = { seed: 42, numRuns: 200 };

// ── [properties] 1 · all outputs are non-negative ─────────────────────────────

describe('[properties] all outputs are non-negative bigints', () => {
  it('totalVolumeUSD, totalFeesUSD, all poolVolumes and protocolFees ≥ 0n', () => {
    fc.assert(
      fc.property(singleSwapInputArb(POOL_A, '01'), (input) => {
        const r = calculateFeesAndVolume(input);
        expect(r.totalVolumeUSD).toBeGreaterThanOrEqual(0n);
        expect(r.totalFeesUSD).toBeGreaterThanOrEqual(0n);
        for (const v of Object.values(r.poolVolumes))   expect(v).toBeGreaterThanOrEqual(0n);
        for (const v of Object.values(r.protocolFees))  expect(v).toBeGreaterThanOrEqual(0n);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 2 · event permutation invariance ─────────────────────────────

describe('[properties] permuting events gives the same result', () => {
  it('any permutation of multi-tx events produces identical AdapterResult', () => {
    const twoSwapArb = fc.record({
      amountA: amountArb,
      feeA:    feeRatioArb,
      amountB: amountArb,
      feeB:    feeRatioArb,
    }).map(({ amountA, feeA, amountB, feeB }) => {
      const events: RawEvent[] = [
        makeSwap({ txHash: '0x' + 'aa'.repeat(32), logIndex: 0, pool: POOL_A,
          tokenIn: WETH, tokenOut: USDC, recipient: RECP,
          amountIn: amountA, amountOut: amountA,
          feeAmount: (amountA * BigInt(feeA)) / 10_000n }),
        makeSwap({ txHash: '0x' + 'bb'.repeat(32), logIndex: 0, pool: POOL_B,
          tokenIn: WETH, tokenOut: USDC, recipient: RECP,
          amountIn: amountB, amountOut: amountB,
          feeAmount: (amountB * BigInt(feeB)) / 10_000n }),
      ];
      return baseInput(events);
    });

    fc.assert(
      fc.property(twoSwapArb, (input) => {
        const r1 = calculateFeesAndVolume(input);
        const r2 = calculateFeesAndVolume({ ...input, events: [...input.events].reverse() });
        expect(r1).toEqual(r2);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 3 · removed events are excluded ──────────────────────────────

describe('[properties] removed events are always excluded', () => {
  it('adding a removed=true copy of an event produces the same result', () => {
    fc.assert(
      fc.property(singleSwapInputArb(POOL_A, '03'), (input) => {
        const removedCopy = { ...input.events[0]!, removed: true };
        const r1 = calculateFeesAndVolume(input);
        const r2 = calculateFeesAndVolume({ ...input, events: [input.events[0]!, removedCopy] });
        expect(r1).toEqual(r2);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 4 · identical duplicates counted once ────────────────────────

describe('[properties] identical duplicate events are deduplicated', () => {
  it('submitting the same event twice gives the same result as once', () => {
    fc.assert(
      fc.property(singleSwapInputArb(POOL_A, '04'), (input) => {
        const event = input.events[0]!;
        const r1 = calculateFeesAndVolume(input);
        const r2 = calculateFeesAndVolume({ ...input, events: [event, event] });
        expect(r1).toEqual(r2);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 5 · protocol fees sum to totalFeesUSD ────────────────────────

describe('[properties] protocolFees values sum to totalFeesUSD', () => {
  it('sum of all protocolFees[p] equals totalFeesUSD for any single-swap input', () => {
    fc.assert(
      fc.property(singleSwapInputArb(POOL_A, '05'), (input) => {
        const r = calculateFeesAndVolume(input);
        const summedFees = Object.values(r.protocolFees).reduce((a, b) => a + b, 0n);
        expect(summedFees).toBe(r.totalFeesUSD);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 6 · pool volumes contain the swap's pool ─────────────────────

describe('[properties] pool volumes keyed on the swap emitter pool', () => {
  it('a single non-zero amountIn swap always produces a poolVolumes entry for its pool', () => {
    fc.assert(
      fc.property(
        fc.record({ amountIn: amountArb }).map(({ amountIn }) => ({
          input: baseInput([makeSwap({
            txHash: '0x' + '06'.repeat(32), logIndex: 0, pool: POOL_A,
            tokenIn: WETH, tokenOut: USDC, recipient: RECP,
            amountIn, amountOut: amountIn, feeAmount: 0n,
          })]),
        })),
        ({ input }) => {
          const r = calculateFeesAndVolume(input);
          expect(r.poolVolumes[POOL_A]).toBeDefined();
          expect(r.poolVolumes[POOL_A]).toBeGreaterThan(0n);
        },
      ),
      FCOpts,
    );
  });
});

// ── [properties] 7 · continuation leg adds pool volume but not total volume ───

describe('[properties] continuation leg adds pool volume only, not total volume', () => {
  it('2-hop route: totalVolumeUSD equals first leg volume, poolVolumes includes both legs', () => {
    fc.assert(
      fc.property(amountArb, (amount) => {
        // 2-hop: POOL_A tokenIn=WETH → recipient=POOL_B; POOL_B tokenIn=WETH → recipient=RECP
        // For continuation: leg2.pool == leg1.recipient AND same protocol AND leg2.tokenIn == leg1.tokenOut
        // Here tokenIn=WETH, tokenOut=USDC, recipient=POOL_B for leg1; leg2.pool=POOL_B, tokenIn=USDC
        // Actually, continuation check: leg2.pool matches POOL_B (leg1.recipient) AND
        // leg2.protocol == leg1.protocol == 'uniswap-v3' AND leg2.tokenIn == leg1.tokenOut == USDC
        const feeAmount = 0n;
        const events = [
          makeSwap({
            txHash: '0x' + '07'.repeat(32), logIndex: 0, pool: POOL_A,
            tokenIn: WETH, tokenOut: USDC, recipient: POOL_B,
            amountIn: amount, amountOut: amount, feeAmount,
          }),
          makeSwap({
            txHash: '0x' + '07'.repeat(32), logIndex: 1, pool: POOL_B,
            tokenIn: USDC, tokenOut: WETH, recipient: RECP,
            amountIn: amount, amountOut: amount, feeAmount,
          }),
        ];
        // Extend prices and tokens for USDC as tokenIn in leg2
        const input = baseInput(events);

        const r = calculateFeesAndVolume(input);

        // Leg1 is first; leg2 is a continuation (pool_B = leg1.recipient, same protocol, tokenIn = leg1.tokenOut)
        // So only leg1 adds to totalVolumeUSD
        const leg1USD = (amount * WETH_PRICE) / 10n ** 18n;
        const leg2USD = (amount * USDC_PRICE) / 10n ** 6n;

        expect(r.totalVolumeUSD).toBe(leg1USD);
        expect(r.poolVolumes[POOL_A]).toBe(leg1USD);
        expect(r.poolVolumes[POOL_B]).toBe(leg2USD);
      }),
      FCOpts,
    );
  });
});

// ── [properties] 8 · independent transactions are additive ───────────────────

describe('[properties] independent transactions are additive', () => {
  it('processing two independent-tx inputs separately and adding equals processing them together', () => {
    const independentPairArb = fc.record({ amountA: amountArb, amountB: amountArb }).map(
      ({ amountA, amountB }) => {
        const feeA = (amountA * 30n) / 10_000n; // 0.3%
        const feeB = (amountB * 30n) / 10_000n;
        const evA = makeSwap({
          txHash: '0x' + 'aa'.repeat(32), logIndex: 0, pool: POOL_A,
          tokenIn: WETH, tokenOut: USDC, recipient: RECP,
          amountIn: amountA, amountOut: amountA, feeAmount: feeA,
        });
        const evB = makeSwap({
          txHash: '0x' + 'bb'.repeat(32), logIndex: 0, pool: POOL_B,
          tokenIn: WETH, tokenOut: USDC, recipient: RECP,
          amountIn: amountB, amountOut: amountB, feeAmount: feeB,
        });
        return { evA, evB };
      },
    );

    fc.assert(
      fc.property(independentPairArb, ({ evA, evB }) => {
        const rA = calculateFeesAndVolume(baseInput([evA]));
        const rB = calculateFeesAndVolume(baseInput([evB]));
        const rAB = calculateFeesAndVolume(baseInput([evA, evB]));

        // Totals should be additive
        expect(rAB.totalVolumeUSD).toBe(rA.totalVolumeUSD + rB.totalVolumeUSD);
        expect(rAB.totalFeesUSD).toBe(rA.totalFeesUSD + rB.totalFeesUSD);

        // Pool volumes for different pools should be additive
        expect(rAB.poolVolumes[POOL_A]).toBe(rA.poolVolumes[POOL_A]);
        expect(rAB.poolVolumes[POOL_B]).toBe(rB.poolVolumes[POOL_B]);
      }),
      FCOpts,
    );
  });
});
