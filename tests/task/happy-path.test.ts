import { describe, it, expect } from 'vitest';
import { calculateFeesAndVolume } from '@adapter';
import { loadFixture } from '../helpers/fixtures.js';
import type { AdapterInput } from '../../src/types.js';

describe('[happy] single-swap', () => {
  it('computes correct volume and fees for a single-leg swap', () => {
    const { input, expected } = loadFixture('happy-path', 'single-swap');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });

  it('output keys are lowercase', () => {
    const { input, expected } = loadFixture('happy-path', 'single-swap');
    if ('throws' in expected) throw new Error('expected result, not throw');
    const result = calculateFeesAndVolume(input);
    for (const key of Object.keys(result.protocolFees)) {
      expect(key).toBe(key.toLowerCase());
    }
    for (const key of Object.keys(result.poolVolumes)) {
      expect(key).toBe(key.toLowerCase());
    }
  });

  it('does not mutate the input', () => {
    const { input } = loadFixture('happy-path', 'single-swap');
    const before = structuredClone(input);
    calculateFeesAndVolume(input);
    expect(input).toEqual(before);
  });
});

describe('[happy] multi-protocol aggregation', () => {
  it('aggregates 5 independent swaps across 3 pools and 2 protocols', () => {
    const { input, expected } = loadFixture('happy-path', 'multi-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });

  it('result is identical under 3 fixed permutations of events', () => {
    const { input, expected } = loadFixture('happy-path', 'multi-protocol');
    if ('throws' in expected) throw new Error('expected result, not throw');

    const perm1: AdapterInput = {
      ...input,
      events: [...input.events].reverse(),
    };
    const perm2: AdapterInput = {
      ...input,
      events: [
        ...(input.events.slice(2)),
        ...(input.events.slice(0, 2)),
      ],
    };
    const perm3: AdapterInput = {
      ...input,
      events: [
        input.events[4]!,
        input.events[2]!,
        input.events[0]!,
        input.events[3]!,
        input.events[1]!,
      ],
    };

    const baseline = calculateFeesAndVolume(input);
    expect(calculateFeesAndVolume(perm1)).toEqual(baseline);
    expect(calculateFeesAndVolume(perm2)).toEqual(baseline);
    expect(calculateFeesAndVolume(perm3)).toEqual(baseline);
  });

  it('does not mutate input', () => {
    const { input } = loadFixture('happy-path', 'multi-protocol');
    const before = structuredClone(input);
    calculateFeesAndVolume(input);
    expect(input).toEqual(before);
  });
});

describe('[happy] empty input', () => {
  it('returns all zeros and empty records for empty events', () => {
    const { input, expected } = loadFixture('happy-path', 'empty');
    if ('throws' in expected) throw new Error('expected result, not throw');
    expect(calculateFeesAndVolume(input)).toEqual(expected);
  });
});
