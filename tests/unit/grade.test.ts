import { describe, it, expect } from 'vitest';
import { CATEGORY_WEIGHTS, weightSum, computeGranular, type CategoryResult } from '../../scripts/grade.js';

describe('grade: category weights', () => {
  it('weights sum to exactly 1.0', () => {
    expect(weightSum()).toBeCloseTo(1.0, 10);
  });

  it('every category has a weight > 0', () => {
    for (const [cat, w] of Object.entries(CATEGORY_WEIGHTS)) {
      expect(w, `weight for ${cat}`).toBeGreaterThan(0);
    }
  });

  it('contains all nine required categories', () => {
    const required = ['happy', 'multihop', 'flash', 'rebase', 'frames', 'precision', 'integrity', 'validation', 'properties'];
    for (const cat of required) {
      expect(CATEGORY_WEIGHTS).toHaveProperty(cat);
    }
  });
});

describe('grade: computeGranular', () => {
  function makeCategories(overrides: Partial<Record<string, { passed: number; total: number }>>): Record<string, CategoryResult> {
    const result: Record<string, CategoryResult> = {};
    for (const [cat, weight] of Object.entries(CATEGORY_WEIGHTS)) {
      const ov = overrides[cat];
      result[cat] = { passed: ov?.passed ?? 1, total: ov?.total ?? 1, weight };
    }
    return result;
  }

  it('returns 1.0 when all categories pass 100%', () => {
    const cats = makeCategories({});
    expect(computeGranular(cats)).toBe(1.0);
  });

  it('returns 0.0 when all categories have 0 passed', () => {
    const cats = makeCategories({});
    for (const v of Object.values(cats)) {
      v.passed = 0;
    }
    expect(computeGranular(cats)).toBe(0.0);
  });

  it('returns 0 for a category with total=0 (not NaN)', () => {
    const cats = makeCategories({ happy: { passed: 0, total: 0 } });
    const g = computeGranular(cats);
    expect(g).not.toBeNaN();
    // happy (weight 0.10) contributes 0; rest are 100%
    expect(g).toBeCloseTo(1.0 - 0.10, 4);
  });

  it('rounds to 4 decimal places', () => {
    // partial pass for one category
    const cats = makeCategories({ multihop: { passed: 1, total: 3 } });
    // multihop: 0.15 * (1/3) = 0.05
    // rest: 0.85 * 1 = 0.85
    // total: 0.9
    const g = computeGranular(cats);
    expect(g).toBe(0.9);
  });

  it('handles all zeros gracefully (no division by zero)', () => {
    const cats: Record<string, CategoryResult> = {};
    for (const [cat, weight] of Object.entries(CATEGORY_WEIGHTS)) {
      cats[cat] = { passed: 0, total: 0, weight };
    }
    expect(computeGranular(cats)).toBe(0);
  });

  it('single partially-passing category gives weighted partial reward', () => {
    // Only happy passes 50%, everything else 100%
    const cats = makeCategories({ happy: { passed: 1, total: 2 } });
    // happy contribution: 0.10 * 0.5 = 0.05; rest: 0.90 * 1 = 0.90; total 0.95
    const g = computeGranular(cats);
    expect(g).toBeCloseTo(0.95, 4);
  });
});
