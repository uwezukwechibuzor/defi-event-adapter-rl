import { describe, it, expect } from 'vitest';
import { underlyingAmount } from '../../src/rebase.js';
import type { RebaseEntry } from '../../src/rebase.js';
import { AdapterValidationError } from '../../src/errors.js';

const TX = '0x' + '01'.repeat(32);
const STETH = '0x' + 'ae'.repeat(20);
const IDX_1_0 = 1_000000000000000000000000000n; // 1.0e27
const IDX_1_1 = 1_100000000000000000000000000n; // 1.1e27

function makeMap(token: string, entries: RebaseEntry[]): Map<string, RebaseEntry[]> {
  return new Map([[token, entries]]);
}

describe('underlyingAmount', () => {
  it('converts shares to underlying with index 1.0e27 (identity)', () => {
    const map = makeMap(STETH, [{ logIndex: 0, index: IDX_1_0 }]);
    expect(underlyingAmount(1_000000000000000000n, STETH, 1, TX, map)).toBe(1_000000000000000000n);
  });

  it('converts shares to underlying with index 1.1e27', () => {
    // 1e18 shares * 1.1e27 / 1e27 = 1.1e18 underlying
    const map = makeMap(STETH, [{ logIndex: 0, index: IDX_1_1 }]);
    expect(underlyingAmount(1_000000000000000000n, STETH, 1, TX, map)).toBe(1_100000000000000000n);
  });

  it('uses latest index before atLogIndex (not the first)', () => {
    // Two indexes: 1.0 at logIndex=0, 1.1 at logIndex=1; swap at logIndex=2 → use 1.1
    const map = makeMap(STETH, [
      { logIndex: 0, index: IDX_1_0 },
      { logIndex: 1, index: IDX_1_1 },
    ]);
    expect(underlyingAmount(1_000000000000000000n, STETH, 2, TX, map)).toBe(1_100000000000000000n);
  });

  it('ignores index with logIndex >= atLogIndex', () => {
    // Index at logIndex=2 is NOT < 2 → ignored; index at logIndex=0 is used
    const map = makeMap(STETH, [
      { logIndex: 0, index: IDX_1_0 },
      { logIndex: 2, index: IDX_1_1 }, // after swap at logIndex=2 → not used
    ]);
    expect(underlyingAmount(1_000000000000000000n, STETH, 2, TX, map)).toBe(1_000000000000000000n);
  });

  it('throws MISSING_REBASE_INDEX when no index exists for the token', () => {
    expect(() => underlyingAmount(1n, STETH, 0, TX, new Map()))
      .toThrow(expect.objectContaining({ code: 'MISSING_REBASE_INDEX' }));
  });

  it('throws MISSING_REBASE_INDEX when txRebaseMap is undefined', () => {
    expect(() => underlyingAmount(1n, STETH, 0, TX, undefined))
      .toThrow(expect.objectContaining({ code: 'MISSING_REBASE_INDEX' }));
  });

  it('throws MISSING_REBASE_INDEX when all indexes are after atLogIndex', () => {
    const map = makeMap(STETH, [{ logIndex: 5, index: IDX_1_1 }]);
    expect(() => underlyingAmount(1n, STETH, 3, TX, map))
      .toThrow(expect.objectContaining({ code: 'MISSING_REBASE_INDEX' }));
  });

  it('floors the result (BigInt division)', () => {
    // 999999999999999999n (1e18-1) * 1.1e27 / 1e27 = floor(1099999999999999998.9...) = 1099999999999999998n
    const map = makeMap(STETH, [{ logIndex: 0, index: IDX_1_1 }]);
    const result = underlyingAmount(999999999999999999n, STETH, 1, TX, map);
    // 999999999999999999 * 1.1e27 / 1e27 = 1099999999999999998.9 → floor = 1099999999999999998
    expect(result).toBe(1099999999999999998n);
  });

  it('error is AdapterValidationError with MISSING_REBASE_INDEX code', () => {
    try {
      underlyingAmount(1n, STETH, 0, TX, undefined);
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterValidationError);
      expect((err as AdapterValidationError).code).toBe('MISSING_REBASE_INDEX');
    }
  });
});
