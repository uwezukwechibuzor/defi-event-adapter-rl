/**
 * Graded edge-case tests. Category tag is the first token of each describe name.
 * [rebase], [frames], [precision], [integrity] wired up in Prompt 5.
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
    // sanity: totalVolumeUSD = first-leg only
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
    const { input, expected } = loadFixture('flash-loan-fee', 'flash-loan-no-swaps');
    if ('throws' in expected) throw new Error('expected result, not throw');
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
    const result = calculateFeesAndVolume(input);
    expect(result.protocolFees).toEqual(expected.protocolFees);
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
  it.todo('volume = underlying_amountIn * price / decimals');
  it.todo('fee = underlying_feeAmount * price / decimals');
});

describe('[rebase] stETH as tokenOut: tokenIn not rebasing, vol/fee use raw tokenIn', () => {
  it.todo('volume uses WETH amountIn (not rebasing)');
  it.todo('fee uses WETH feeAmount (not rebasing)');
});

describe('[rebase] two RebaseIndex events: use latest before swap logIndex', () => {
  it.todo('uses latest RebaseIndex with logIndex < swap logIndex');
});

describe('[rebase] RebaseIndex after swap is ignored', () => {
  it.todo('uses only the RebaseIndex before the swap');
});

describe('[rebase] RebaseIndex in failed frame is ignored', () => {
  it.todo('failed-frame index is not used; successful-frame index is used instead');
});

describe('[rebase] no RebaseIndex before swap throws', () => {
  it.todo('throws MISSING_REBASE_INDEX when no preceding RebaseIndex exists');
});

// ── [frames] failed-internal-call ─────────────────────────────────────────────

describe('[frames] outer success + inner frame failed: inner swap dropped', () => {
  it.todo('swap in failed frame is not counted');
  it.todo('swap in root frame is counted normally');
});

describe('[frames] nested ancestor failure: child reports success but is dropped', () => {
  it.todo('child swap dropped because ancestor failed');
});

describe('[frames] failed frame with flash loan: premium not counted', () => {
  it.todo('flash loan in failed frame contributes no fees');
});

describe('[frames] no FrameResult = treated as success', () => {
  it.todo('swap in frame with no FrameResult is counted normally');
});

describe('[frames] duplicate FrameResult throws', () => {
  it.todo('throws INVALID_FRAME_GRAPH on duplicate FrameResult for same frameId');
});

describe('[frames] self-parent FrameResult throws', () => {
  it.todo('throws INVALID_FRAME_GRAPH on self-referencing parent');
});

describe('[frames] cycle in frame graph throws', () => {
  it.todo('throws INVALID_FRAME_GRAPH on frame cycle');
});

// ── [precision] precision-edge ────────────────────────────────────────────────

describe('[precision] uint256 max amount', () => {
  it.todo('usd = UINT256_MAX * price / 10^decimals without overflow');
});

describe('[precision] 0-decimal token', () => {
  it.todo('usd = amount * price (divisor = 1)');
});

describe('[precision] 24-decimal token', () => {
  it.todo('usd = amount * price / 10^24 without precision loss');
});

describe('[precision] price=1n (sub-cent price)', () => {
  it.todo('usd rounds correctly with tiny price');
});

describe('[precision] floors per leg, not on the aggregate', () => {
  it.todo('two legs each giving 0 sum to 0, not 1');
});

describe('[precision] price=0n is legal, contributes 0 USD', () => {
  it.todo('swap with zero-price token gives 0 volume and 0 fees');
});

// ── [integrity] integrity ──────────────────────────────────────────────────────

describe('[integrity] removed event replaced by re-mined replacement', () => {
  it.todo('removed original is dropped; replacement is used');
});

describe('[integrity] identical duplicate log counted once', () => {
  it.todo('two identical events at same (txHash, logIndex) collapse to one');
});

describe('[integrity] conflicting duplicate throws', () => {
  it.todo('throws DUPLICATE_EVENT_CONFLICT on conflicting events at same position');
});

describe('[integrity] spoofed emitter ignored', () => {
  it.todo('swap from unregistered emitter contributes nothing');
});

describe('[integrity] Swap from lending-pool ignored', () => {
  it.todo('Swap emitted by a lending-pool address is silently dropped');
});

describe('[integrity] mixed-case keys work (case-insensitive lookups)', () => {
  it.todo('checksummed registry/prices keys yield same result as lowercase');
});

describe('[integrity] mixed batch: all rules combined', () => {
  it.todo('40-event batch with flash loan + 3-hop rebasing route + frames + spoofed + reorg');
});
