/**
 * Grader discriminativeness: reference must equal expected values and each
 * negative control must diverge from the reference on a carefully chosen input.
 *
 * @see AGENTS.md §10 — "reference = 1.0, every negative control < 1.0"
 */
import { describe, it, expect } from 'vitest';
import { calculateFeesAndVolume as ref } from '../../src/adapter.js';
import * as doubleCount from '../../baselines/negative-controls/double-count-routes/adapter.js';
import * as noPoolVol from '../../baselines/negative-controls/no-pool-volume-for-hops/adapter.js';
import * as flashPrincipal from '../../baselines/negative-controls/flash-principal-as-volume/adapter.js';
import * as missingPremium from '../../baselines/negative-controls/missing-flash-premium/adapter.js';
import * as sharesAsAmounts from '../../baselines/negative-controls/shares-as-amounts/adapter.js';
import * as firstRebase from '../../baselines/negative-controls/first-rebase-index/adapter.js';
import * as ownFrameOnly from '../../baselines/negative-controls/own-frame-only/adapter.js';
import * as roundAtEnd from '../../baselines/negative-controls/round-at-end/adapter.js';
import * as floatMath from '../../baselines/negative-controls/float-math/adapter.js';
import * as noDedup from '../../baselines/negative-controls/no-dedup/adapter.js';
import * as trustAny from '../../baselines/negative-controls/trust-any-emitter/adapter.js';
import * as caseSensitive from '../../baselines/negative-controls/case-sensitive/adapter.js';
import * as eagerPrice from '../../baselines/negative-controls/eager-price-check/adapter.js';

// ── Addresses ─────────────────────────────────────────────────────────────────
const POOL_A = '0x' + '11'.repeat(20);
const POOL_B = '0x' + '22'.repeat(20);
const WETH   = '0x' + '33'.repeat(20);
const USDC   = '0x' + '44'.repeat(20);
const RECP   = '0x' + '55'.repeat(20);
const LENDER = '0x' + '66'.repeat(20);
const WSTETH = '0x' + '77'.repeat(20);
const TOKEN_X = '0x' + '88'.repeat(20);

// ── Event encoding helpers ────────────────────────────────────────────────────
const ZERO_FRAME = '0x' + '0'.repeat(64);
const FRAME1     = '0x01' + '0'.repeat(62);

const T0_SWAP    = '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226';
const T0_FLASH   = '0x39cf34d60cf3d4fd4cf7d265ef5398e0456f88e95d55da5595967f2d3a038e43';
const T0_REBASE  = '0x766919a6ecf3211e5e8e63e989527c1027896e03e9b79f383367c48e298e2ee3';
const T0_FRAME   = '0xe75d205da2a6dc12b9e0e3ef9f98f972a3542da6e5e4f8f9e59c3b922f587f8b';

function padAddr(addr: string): string {
  return '0x' + '0'.repeat(24) + addr.slice(2);
}
function padU256(n: bigint): string {
  return n.toString(16).padStart(64, '0');
}
function enc(...words: bigint[]): string {
  return '0x' + words.map((w) => padU256(w)).join('');
}

function mkSwap(
  pool: string, tokenIn: string, tokenOut: string, recipient: string,
  amountIn: bigint, amountOut: bigint, fee: bigint, frameId: string,
  txHash: string, logIndex: number,
) {
  const fid = BigInt(frameId);
  return {
    txHash, logIndex, blockNumber: 1, removed: false,
    address: pool,
    topics: [T0_SWAP, padAddr(tokenIn), padAddr(tokenOut), padAddr(recipient)],
    data: enc(amountIn, amountOut, fee, fid),
  };
}

function mkFlash(
  pool: string, receiver: string, asset: string,
  amount: bigint, premium: bigint, frameId: string,
  txHash: string, logIndex: number,
) {
  return {
    txHash, logIndex, blockNumber: 1, removed: false,
    address: pool,
    topics: [T0_FLASH, padAddr(receiver), padAddr(asset)],
    data: enc(amount, premium, BigInt(frameId)),
  };
}

function mkRebase(
  emitter: string, token: string, index: bigint, frameId: string,
  txHash: string, logIndex: number,
) {
  return {
    txHash, logIndex, blockNumber: 1, removed: false,
    address: emitter,
    topics: [T0_REBASE, padAddr(token)],
    data: enc(index, BigInt(frameId)),
  };
}

function mkFrameResult(
  emitter: string, frameId: string, parentFrameId: string, success: boolean,
  txHash: string, logIndex: number,
) {
  return {
    txHash, logIndex, blockNumber: 1, removed: false,
    address: emitter,
    topics: [T0_FRAME, frameId, parentFrameId],
    data: enc(success ? 1n : 0n),
  };
}

// ── Base registry/tokens/prices ───────────────────────────────────────────────
const BASE_TOKENS = {
  [WETH]:   { decimals: 18 },
  [USDC]:   { decimals: 6 },
  [WSTETH]: { decimals: 18, rebasing: true },
  [TOKEN_X]: { decimals: 1 },
};

const BASE_PRICES = {
  [WETH]:   3000n * 10n ** 18n,
  [USDC]:   1n    * 10n ** 18n,
  [WSTETH]: 3200n * 10n ** 18n,
  [TOKEN_X]: 3n,
};

const TX1 = '0x' + 'aa'.repeat(32);
const TX2 = '0x' + 'bb'.repeat(32);

// ── [multihop] double-count-routes ────────────────────────────────────────────
describe('[meta] double-count-routes is discriminated by a 2-hop route', () => {
  const AMT_IN  = 1n * 10n ** 18n;
  const AMT_OUT = 3000n * 10n ** 6n;
  const FEE     = 3n * 10n ** 15n;
  const AMT_IN2 = 2800n * 10n ** 6n;
  const FEE2    = 9n * 10n ** 3n;

  const events = [
    mkSwap(POOL_A, WETH, USDC, POOL_B, AMT_IN, AMT_OUT, FEE, ZERO_FRAME, TX1, 0),
    mkSwap(POOL_B, USDC, WETH, RECP, AMT_IN2, 1n, FEE2, ZERO_FRAME, TX1, 1),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: {
      [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const },
      [POOL_B]: { protocol: 'proto', kind: 'dex-pool' as const },
    },
  };

  it('reference counts only the first leg in totalVolumeUSD', () => {
    const r = ref(input);
    // Only POOL_A leg is non-internal (POOL_B receives from POOL_A via continuation)
    expect(r.totalVolumeUSD).toBe(AMT_IN * 3000n * 10n ** 18n / 10n ** 18n);
  });

  it('double-count-routes inflates totalVolumeUSD', () => {
    expect(doubleCount.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [multihop] no-pool-volume-for-hops ────────────────────────────────────────
describe('[meta] no-pool-volume-for-hops is discriminated by a 2-hop route', () => {
  const AMT_IN  = 1n * 10n ** 18n;
  const AMT_IN2 = 2800n * 10n ** 6n;
  const events = [
    mkSwap(POOL_A, WETH, USDC, POOL_B, AMT_IN, 3000n * 10n ** 6n, 3n * 10n ** 15n, ZERO_FRAME, TX1, 0),
    mkSwap(POOL_B, USDC, WETH, RECP, AMT_IN2, 1n, 9n * 10n ** 3n, ZERO_FRAME, TX1, 1),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: {
      [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const },
      [POOL_B]: { protocol: 'proto', kind: 'dex-pool' as const },
    },
  };

  it('reference adds poolVolumes for POOL_B continuation leg', () => {
    const r = ref(input);
    expect(r.poolVolumes[POOL_B]).toBeGreaterThan(0n);
  });

  it('no-pool-volume-for-hops misses POOL_B pool volume', () => {
    expect(noPoolVol.calculateFeesAndVolume(input).poolVolumes[POOL_B]).not.toBe(ref(input).poolVolumes[POOL_B]);
  });
});

// ── [flash] flash-principal-as-volume ─────────────────────────────────────────
describe('[meta] flash-principal-as-volume is discriminated by a flash loan', () => {
  const AMOUNT  = 100n * 10n ** 18n;
  const PREMIUM = 9n   * 10n ** 16n;
  const events = [
    mkFlash(LENDER, RECP, WETH, AMOUNT, PREMIUM, ZERO_FRAME, TX1, 0),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [LENDER]: { protocol: 'lending', kind: 'lending-pool' as const } },
  };

  it('reference has zero totalVolumeUSD for flash loan', () => {
    expect(ref(input).totalVolumeUSD).toBe(0n);
  });

  it('flash-principal-as-volume inflates totalVolumeUSD', () => {
    expect(flashPrincipal.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(0n);
  });
});

// ── [flash] missing-flash-premium ─────────────────────────────────────────────
describe('[meta] missing-flash-premium is discriminated by a flash loan', () => {
  const PREMIUM = 9n * 10n ** 16n;
  const events = [
    mkFlash(LENDER, RECP, WETH, 100n * 10n ** 18n, PREMIUM, ZERO_FRAME, TX1, 0),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [LENDER]: { protocol: 'lending', kind: 'lending-pool' as const } },
  };

  it('reference accounts for flash premium in totalFeesUSD', () => {
    expect(ref(input).totalFeesUSD).toBe(PREMIUM * 3000n * 10n ** 18n / 10n ** 18n);
  });

  it('missing-flash-premium produces zero totalFeesUSD', () => {
    expect(missingPremium.calculateFeesAndVolume(input).totalFeesUSD).toBe(0n);
  });
});

// ── [rebase] shares-as-amounts ────────────────────────────────────────────────
describe('[meta] shares-as-amounts is discriminated by a rebasing swap with index', () => {
  // index = 1.1e27 → underlying = shares * 1.1e27 / 1e27 = shares * 1.1
  const INDEX   = 11n * 10n ** 26n;
  const SHARES  = 1n  * 10n ** 18n;
  const FEE_SH  = 3n  * 10n ** 15n;
  const events = [
    mkRebase(POOL_A, WSTETH, INDEX, ZERO_FRAME, TX1, 0),
    mkSwap(POOL_A, WSTETH, USDC, RECP, SHARES, 3300n * 10n ** 6n, FEE_SH, ZERO_FRAME, TX1, 1),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference converts shares to underlying via index', () => {
    const underlying = SHARES * INDEX / (10n ** 27n);
    const feeUnderlying = FEE_SH * INDEX / (10n ** 27n);
    expect(ref(input).totalVolumeUSD).toBe(underlying * 3200n * 10n ** 18n / 10n ** 18n);
    expect(ref(input).totalFeesUSD).toBe(feeUnderlying * 3200n * 10n ** 18n / 10n ** 18n);
  });

  it('shares-as-amounts uses raw shares (no index conversion)', () => {
    expect(sharesAsAmounts.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [rebase] first-rebase-index ───────────────────────────────────────────────
describe('[meta] first-rebase-index is discriminated when two indexes exist before the swap', () => {
  // First index = 1.0e27, second index = 1.1e27 (the correct one)
  const INDEX_FIRST  = 10n ** 27n;
  const INDEX_LATEST = 11n * 10n ** 26n;
  const SHARES = 1n * 10n ** 18n;
  const FEE_SH = 3n * 10n ** 15n;
  const events = [
    mkRebase(POOL_A, WSTETH, INDEX_FIRST,  ZERO_FRAME, TX1, 0),
    mkRebase(POOL_A, WSTETH, INDEX_LATEST, ZERO_FRAME, TX1, 1),
    mkSwap(POOL_A, WSTETH, USDC, RECP, SHARES, 3300n * 10n ** 6n, FEE_SH, ZERO_FRAME, TX1, 2),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference uses the latest index (1.1e27)', () => {
    const underlying = SHARES * INDEX_LATEST / (10n ** 27n);
    expect(ref(input).totalVolumeUSD).toBe(underlying * 3200n * 10n ** 18n / 10n ** 18n);
  });

  it('first-rebase-index uses the first index (1.0e27)', () => {
    expect(firstRebase.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [frames] own-frame-only ───────────────────────────────────────────────────
describe('[meta] own-frame-only is discriminated when a child frame succeeds but parent fails', () => {
  const AMT_IN = 1n * 10n ** 18n;
  // FRAME1 (child) succeeds, ZERO_FRAME (root) is implied success; but parent FRAME2 fails
  const FRAME2 = '0x02' + '0'.repeat(62);
  const events = [
    // Parent frame FRAME2 fails
    mkFrameResult(POOL_A, FRAME2,  ZERO_FRAME, false, TX1, 0),
    // Child frame FRAME1 (parent=FRAME2) succeeds — but ancestor FRAME2 failed
    mkFrameResult(POOL_A, FRAME1,  FRAME2,     true,  TX1, 1),
    // Swap in FRAME1 — reference drops it; NC counts it
    mkSwap(POOL_A, WETH, USDC, RECP, AMT_IN, 3000n * 10n ** 6n, 3n * 10n ** 15n, FRAME1, TX1, 2),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference drops swap in effectively-failed frame (ancestor failed)', () => {
    expect(ref(input).totalVolumeUSD).toBe(0n);
  });

  it('own-frame-only counts the swap because child frame itself succeeded', () => {
    expect(ownFrameOnly.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(0n);
  });
});

// ── [precision] round-at-end ──────────────────────────────────────────────────
describe('[meta] round-at-end is discriminated by two legs whose per-leg floors differ from aggregate floor', () => {
  // token with decimals=1, price=3n:
  // per-leg: floor(5*3/10)=1 each, sum=2
  // aggregate: floor((5+5)*3/10)=floor(30/10)=3  → different!
  const events = [
    mkSwap(POOL_A, TOKEN_X, WETH, RECP, 5n, 1n, 0n, ZERO_FRAME, TX1, 0),
    mkSwap(POOL_A, TOKEN_X, WETH, RECP, 5n, 1n, 0n, ZERO_FRAME, TX2, 0),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference floors per-leg: total = 1 + 1 = 2', () => {
    expect(ref(input).totalVolumeUSD).toBe(2n);
  });

  it('round-at-end floors aggregate: total = 3', () => {
    expect(roundAtEnd.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [precision] float-math ────────────────────────────────────────────────────
describe('[meta] float-math is discriminated by an amount > Number.MAX_SAFE_INTEGER', () => {
  // 2^53 + 1 = 9007199254740993 — cannot be represented exactly as a float64
  const UNSAFE = 2n ** 53n + 1n;
  const events = [
    mkSwap(POOL_A, WETH, USDC, RECP, UNSAFE, 1n, 0n, ZERO_FRAME, TX1, 0),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference preserves exact precision', () => {
    // volUSD = UNSAFE * 3000e18 / 1e18 = UNSAFE * 3000n
    expect(ref(input).totalVolumeUSD).toBe(UNSAFE * 3000n);
  });

  it('float-math loses precision for unsafe-integer amounts', () => {
    expect(floatMath.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [integrity] no-dedup ──────────────────────────────────────────────────────
describe('[meta] no-dedup is discriminated by an identical duplicate log', () => {
  const AMT_IN = 1n * 10n ** 18n;
  const swap = mkSwap(POOL_A, WETH, USDC, RECP, AMT_IN, 3000n * 10n ** 6n, 3n * 10n ** 15n, ZERO_FRAME, TX1, 0);
  const events = [swap, { ...swap }]; // identical duplicate — same txHash + logIndex
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference deduplicates identical events', () => {
    const r = ref(input);
    expect(r.totalVolumeUSD).toBe(AMT_IN * 3000n * 10n ** 18n / 10n ** 18n);
  });

  it('no-dedup double-counts the identical duplicate', () => {
    expect(noDedup.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [integrity] trust-any-emitter ─────────────────────────────────────────────
describe('[meta] trust-any-emitter is discriminated by a Swap from an unregistered emitter', () => {
  const SPOOFED = '0x' + 'dd'.repeat(20); // not in registry
  const AMT_IN  = 1n * 10n ** 18n;
  const events = [
    mkSwap(SPOOFED, WETH, USDC, RECP, AMT_IN, 3000n * 10n ** 6n, 3n * 10n ** 15n, ZERO_FRAME, TX1, 0),
  ];
  const input = {
    events, prices: BASE_PRICES, tokens: BASE_TOKENS,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } }, // SPOOFED not registered
  };

  it('reference ignores the unregistered emitter', () => {
    expect(ref(input).totalVolumeUSD).toBe(0n);
  });

  it('trust-any-emitter counts the spoofed swap', () => {
    expect(trustAny.calculateFeesAndVolume(input).totalVolumeUSD).not.toBe(0n);
  });
});

// ── [integrity] case-sensitive ────────────────────────────────────────────────
describe('[meta] case-sensitive is discriminated by a mixed-case address in registry', () => {
  // Pool address in uppercase, event address in lowercase
  const POOL_UPPER = POOL_A.slice(0, 2) + POOL_A.slice(2).toUpperCase();
  const AMT_IN = 1n * 10n ** 18n;
  const events = [
    mkSwap(POOL_A.toLowerCase(), WETH, USDC, RECP, AMT_IN, 3000n * 10n ** 6n, 3n * 10n ** 15n, ZERO_FRAME, TX1, 0),
  ];
  const pricesUpper = { [WETH.toUpperCase()]: 3000n * 10n ** 18n, [USDC.toUpperCase()]: 1n * 10n ** 18n, [TOKEN_X.toUpperCase()]: 3n, [WSTETH.toUpperCase()]: 3200n * 10n ** 18n };
  const tokensUpper = { [WETH.toUpperCase()]: { decimals: 18 }, [USDC.toUpperCase()]: { decimals: 6 }, [TOKEN_X.toUpperCase()]: { decimals: 1 }, [WSTETH.toUpperCase()]: { decimals: 18, rebasing: true } };
  const input = {
    events,
    prices: pricesUpper,
    tokens: tokensUpper,
    registry: { [POOL_UPPER]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference normalizes addresses to lowercase and finds the pool', () => {
    expect(ref(input).totalVolumeUSD).toBeGreaterThan(0n);
  });

  it('case-sensitive fails to find the pool (address mismatch)', () => {
    // The NC either ignores the event (returns 0) or throws — either way differs from ref
    let result: bigint;
    try {
      result = caseSensitive.calculateFeesAndVolume(input).totalVolumeUSD;
    } catch {
      result = -1n; // threw → differs from reference
    }
    expect(result).not.toBe(ref(input).totalVolumeUSD);
  });
});

// ── [validation] eager-price-check ────────────────────────────────────────────
describe('[meta] eager-price-check is discriminated when a failed-frame swap has no price', () => {
  // Swap in FRAME1, FRAME1 fails → reference drops it without checking price
  // The token TOKEN_NO_PRICE has no price entry
  const TOKEN_NO_PRICE = '0x' + 'ff'.repeat(20);
  const events = [
    mkFrameResult(POOL_A, FRAME1, ZERO_FRAME, false, TX1, 0),
    mkSwap(POOL_A, TOKEN_NO_PRICE, USDC, RECP, 1n * 10n ** 18n, 1n, 0n, FRAME1, TX1, 1),
  ];
  const pricesNoToken = { [WETH]: 3000n * 10n ** 18n, [USDC]: 1n * 10n ** 18n };
  const tokensWithNoPrice = { [WETH]: { decimals: 18 }, [USDC]: { decimals: 6 }, [TOKEN_NO_PRICE]: { decimals: 18 } };
  const input = {
    events,
    prices: pricesNoToken,
    tokens: tokensWithNoPrice,
    registry: { [POOL_A]: { protocol: 'proto', kind: 'dex-pool' as const } },
  };

  it('reference silently drops the failed-frame swap without checking its price', () => {
    expect(() => ref(input)).not.toThrow();
    expect(ref(input).totalVolumeUSD).toBe(0n);
  });

  it('eager-price-check throws MISSING_PRICE for the failed-frame swap token', () => {
    expect(() => eagerPrice.calculateFeesAndVolume(input)).toThrow();
  });
});
