/**
 * Graded edge-case tests. Category tag is the first token of each describe name.
 * All it.todo entries replaced in Prompts 4 and 5.
 */
import { describe, it, expect } from 'vitest';
import { calculateFeesAndVolume } from '@adapter';
import { loadFixture } from '../helpers/fixtures.js';

// ── [multihop] double-count-internal ──────────────────────────────────────────

describe('[multihop] 2-hop same protocol: only entry leg counts toward totalVolumeUSD', () => {
  it('totalVolumeUSD equals first-leg USD only', () => {
    const { input, expected } = loadFixture('double-count-internal', '2-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });

  it('poolVolumes has entries for BOTH pools', () => {
    const { input, expected } = loadFixture('double-count-internal', '2-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.poolVolumes).toEqual(expected.poolVolumes);
  });

  it('fees count on both legs', () => {
    const { input, expected } = loadFixture('double-count-internal', '2-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalFeesUSD).toEqual(expected.totalFeesUSD);
    expect(result.protocolFees).toEqual(expected.protocolFees);
  });
});

describe('[multihop] 3-hop same protocol: only first leg is entry', () => {
  it('totalVolumeUSD equals first-leg USD only', () => {
    const { input, expected } = loadFixture('double-count-internal', '3-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });

  it('poolVolumes has entries for all 3 pools', () => {
    const { input, expected } = loadFixture('double-count-internal', '3-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(Object.keys(result.poolVolumes)).toHaveLength(3);
    expect(result.poolVolumes).toEqual(expected.poolVolumes);
  });

  it('totalVolumeUSD < Σ poolVolumes', () => {
    const { input, expected } = loadFixture('double-count-internal', '3-hop-same-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    const sumPoolVol = Object.values(result.poolVolumes).reduce((a, b) => a + b, 0n);
    expect(result.totalVolumeUSD).toBeLessThan(sumPoolVol);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });
});

describe('[multihop] 2-hop cross-protocol: each protocol entry counts separately', () => {
  it('both legs contribute to totalVolumeUSD (different protocols)', () => {
    const { input, expected } = loadFixture('double-count-internal', '2-hop-cross-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });

  it('protocolFees has entries for both protocols', () => {
    const { input, expected } = loadFixture('double-count-internal', '2-hop-cross-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(Object.keys(result.protocolFees).sort()).toEqual(['curve', 'uniswap-v3']);
    expect(result.protocolFees).toEqual(expected.protocolFees);
  });
});

describe('[multihop] broken continuation: tokenOut ≠ next tokenIn is not a continuation', () => {
  it('both legs are entry legs when tokenOut ≠ next tokenIn', () => {
    const { input, expected } = loadFixture('double-count-internal', 'broken-continuation-tokenout-mismatch');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[multihop] two independent swaps same pool in one tx', () => {
  it('neither leg is a continuation; poolVolumes[pool] = sum of both', () => {
    const { input, expected } = loadFixture('double-count-internal', 'two-independent-swaps-same-pool');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

// ── [flash] flash-loan-fee ─────────────────────────────────────────────────────

describe('[flash] flash loan with 2 swaps: principal excluded, premium as fee', () => {
  it('totalVolumeUSD excludes flash-loan principal', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-with-two-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });

  it('totalFeesUSD includes flash-loan premium', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-with-two-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalFeesUSD).toEqual(expected.totalFeesUSD);
  });

  it('in-tx swaps count normally', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-with-two-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[flash] flash loan with no swaps: premium only', () => {
  it('totalVolumeUSD = 0', () => {
    const { input } = loadFixture('flash-loan-fee', 'flash-loan-no-swaps');
    expect(calculateFeesAndVolume(input).totalVolumeUSD).toEqual(0n);
  });

  it('totalFeesUSD = flash-loan premium USD', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-no-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input).totalFeesUSD).toEqual(expected.totalFeesUSD);
  });

  it('protocolFees has entry for lending protocol', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-no-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input).protocolFees).toEqual(expected.protocolFees);
  });

  it('poolVolumes is empty', () => {
    const { input } = loadFixture('flash-loan-fee', 'flash-loan-no-swaps');
    expect(calculateFeesAndVolume(input).poolVolumes).toEqual({});
  });
});

describe('[flash] two flash loans in one tx', () => {
  it('both premiums appear in totalFeesUSD', () => {
    const { input, expected } = loadFixture('flash-loan-fee', 'two-flash-loans-same-tx');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });

  it('totalVolumeUSD = 0', () => {
    const { input } = loadFixture('flash-loan-fee', 'two-flash-loans-same-tx');
    expect(calculateFeesAndVolume(input).totalVolumeUSD).toEqual(0n);
  });
});

// ── [rebase] rebasing-token ────────────────────────────────────────────────────

describe('[rebase] stETH as tokenIn: volumes use underlying not shares', () => {
  it('volume = underlying_amountIn * price / decimals', () => {
    const { input, expected } = loadFixture('rebasing-token', 'steth-as-tokenin');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });

  it('fee = underlying_feeAmount * price / decimals', () => {
    const { input, expected } = loadFixture('rebasing-token', 'steth-as-tokenin');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[rebase] stETH as tokenOut: tokenIn not rebasing, vol/fee use raw tokenIn', () => {
  it('volume uses WETH amountIn (not rebasing)', () => {
    const { input, expected } = loadFixture('rebasing-token', 'steth-as-tokenout');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });

  it('fee uses WETH feeAmount (not rebasing)', () => {
    const { input, expected } = loadFixture('rebasing-token', 'steth-as-tokenout');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[rebase] two RebaseIndex events: use latest before swap logIndex', () => {
  it('uses latest RebaseIndex with logIndex < swap logIndex', () => {
    const { input, expected } = loadFixture('rebasing-token', 'two-rebase-indexes-use-latest-before');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[rebase] RebaseIndex after swap is ignored', () => {
  it('uses only the RebaseIndex before the swap', () => {
    const { input, expected } = loadFixture('rebasing-token', 'rebase-index-after-swap-is-ignored');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[rebase] RebaseIndex in failed frame is ignored', () => {
  it('failed-frame index is not used; successful-frame index is used instead', () => {
    const { input, expected } = loadFixture('rebasing-token', 'rebase-index-in-failed-frame-ignored');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[rebase] no RebaseIndex before swap throws', () => {
  it('throws MISSING_REBASE_INDEX when no preceding RebaseIndex exists', () => {
    const { input, expected } = loadFixture('rebasing-token', 'no-rebase-index-throws');
    if (!('throws' in expected)) throw new Error('expected a throw');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

// ── [frames] failed-internal-call ─────────────────────────────────────────────

describe('[frames] outer success + inner frame failed: inner swap dropped', () => {
  it('swap in failed frame is not counted', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'outer-success-inner-frame-failed');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    expect(result.totalVolumeUSD).toEqual(expected.totalVolumeUSD);
  });

  it('swap in root frame is counted normally', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'outer-success-inner-frame-failed');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[frames] nested ancestor failure: child reports success but is dropped', () => {
  it('child swap dropped because ancestor failed', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'nested-parent-failed-child-reports-success');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[frames] failed frame with flash loan: premium not counted', () => {
  it('flash loan in failed frame contributes no fees', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'failed-frame-with-flash-loan');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[frames] no FrameResult = treated as success', () => {
  it('swap in frame with no FrameResult is counted normally', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'no-frame-result-treated-as-success');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[frames] duplicate FrameResult throws', () => {
  it('throws INVALID_FRAME_GRAPH on duplicate FrameResult for same frameId', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'duplicate-frame-result-throws');
    if (!('throws' in expected)) throw new Error('expected a throw');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

describe('[frames] self-parent FrameResult throws', () => {
  it('throws INVALID_FRAME_GRAPH on self-referencing parent', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'self-parent-frame-throws');
    if (!('throws' in expected)) throw new Error('expected a throw');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

describe('[frames] cycle in frame graph throws', () => {
  it('throws INVALID_FRAME_GRAPH on frame cycle', () => {
    const { input, expected } = loadFixture('failed-internal-call', 'cycle-in-frame-graph-throws');
    if (!('throws' in expected)) throw new Error('expected a throw');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

// ── [precision] precision-edge ────────────────────────────────────────────────

describe('[precision] uint256 max amount', () => {
  it('usd = UINT256_MAX * price / 10^decimals without overflow', () => {
    const { input, expected } = loadFixture('precision-edge', 'uint256-max-amount');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[precision] 0-decimal token', () => {
  it('usd = amount * price (divisor = 1)', () => {
    const { input, expected } = loadFixture('precision-edge', 'zero-decimal-token');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[precision] 24-decimal token', () => {
  it('usd = amount * price / 10^24 without precision loss', () => {
    const { input, expected } = loadFixture('precision-edge', 'twenty-four-decimal-token');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[precision] price=1n (sub-cent price)', () => {
  it('usd rounds correctly with tiny price', () => {
    const { input, expected } = loadFixture('precision-edge', 'price-one');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[precision] floors per leg, not on the aggregate', () => {
  it('two legs each giving 0 sum to 0, not 1', () => {
    const { input, expected } = loadFixture('precision-edge', 'per-leg-floor-trap');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[precision] price=0n is legal, contributes 0 USD', () => {
  it('swap with zero-price token gives 0 volume and 0 fees', () => {
    const { input, expected } = loadFixture('precision-edge', 'price-zero');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

// ── [integrity] integrity ──────────────────────────────────────────────────────

describe('[integrity] removed event replaced by re-mined replacement', () => {
  it('removed original is dropped; replacement is used', () => {
    const { input, expected } = loadFixture('integrity', 'removed-original-replacement-counts');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[integrity] identical duplicate log counted once', () => {
  it('two identical events at same (txHash, logIndex) collapse to one', () => {
    const { input, expected } = loadFixture('integrity', 'identical-duplicate-counted-once');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[integrity] conflicting duplicate throws', () => {
  it('throws DUPLICATE_EVENT_CONFLICT on conflicting events at same position', () => {
    const { input, expected } = loadFixture('integrity', 'conflicting-duplicate-throws');
    if (!('throws' in expected)) throw new Error('expected a throw');
    expect(() => calculateFeesAndVolume(input)).toThrow(
      expect.objectContaining({ code: expected.throws }),
    );
  });
});

describe('[integrity] spoofed emitter ignored', () => {
  it('swap from unregistered emitter contributes nothing', () => {
    const { input, expected } = loadFixture('integrity', 'spoofed-emitter-ignored');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[integrity] Swap from lending-pool ignored', () => {
  it('Swap emitted by a lending-pool address is silently dropped', () => {
    const { input, expected } = loadFixture('integrity', 'swap-from-lending-pool-ignored');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[integrity] mixed-case keys work (case-insensitive lookups)', () => {
  it('checksummed registry/prices keys yield same result as lowercase', () => {
    const { input, expected } = loadFixture('integrity', 'mixed-case-keys-work');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});

describe('[integrity] uppercase event address is normalized to lowercase', () => {
  // Pool is registered under lowercase key; event emits uppercase address.
  // SPEC §2.4: normalize to lowercase at the boundary.
  // The case-sensitive NC skips this normalization and misses the pool → returns 0.
  it('computes correct volume when event address is uppercase but registry key is lowercase', () => {
    const POOL_LOWER = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
    const POOL_UPPER = '0x88E6A0C2DDD26FEEB64F039A2C41296FCB3F5640';
    const WETH_LOWER = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
    const USDC_LOWER = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
    const T0_SWAP    = '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226';
    const padAddr    = (a: string) => '0x' + '00'.repeat(12) + a.slice(2).toLowerCase().padStart(40, '0');
    const padU256    = (n: bigint) => n.toString(16).padStart(64, '0');
    const ZERO_FR    = '0'.repeat(64);

    const AMT_IN = 1_000000000000000000n;
    const result = calculateFeesAndVolume({
      events: [{
        txHash: '0x' + 'ab'.repeat(32), logIndex: 0, blockNumber: 21_500_000,
        address: POOL_UPPER,  // uppercase — must be normalized
        removed: false,
        topics: [T0_SWAP, padAddr(WETH_LOWER), padAddr(USDC_LOWER), padAddr('0x' + 'dd'.repeat(20))],
        data: '0x' + padU256(AMT_IN) + padU256(3000_000000n) + padU256(3_000000000000000n) + ZERO_FR,
      }],
      prices: { [WETH_LOWER]: 3000_000000000000000000n, [USDC_LOWER]: 1_000000000000000000n },
      tokens: { [WETH_LOWER]: { decimals: 18 }, [USDC_LOWER]: { decimals: 6 } },
      registry: { [POOL_LOWER]: { protocol: 'uniswap-v3', kind: 'dex-pool' } },
    });

    // AMT_IN * price / 10^decimals = 1e18 * 3000e18 / 1e18 = 3000e18
    expect(result.totalVolumeUSD).toBe(3000_000000000000000000n);
    expect(result.poolVolumes[POOL_LOWER]).toBe(3000_000000000000000000n);
  });
});

describe('[integrity] mixed batch: all rules combined', () => {
  it('40-event batch with flash loan + 3-hop rebasing route + frames + spoofed + reorg', () => {
    const { input, expected } = loadFixture('mixed-complex', 'mixed-batch');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});
