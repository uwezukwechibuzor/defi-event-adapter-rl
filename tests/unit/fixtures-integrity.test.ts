/**
 * Structural integrity checks for all built fixture files (not graded).
 * Verifies:
 *   1. Each fixture matches its MANIFEST hash (anti-tamper).
 *   2. Non-throwing expected results satisfy SPEC invariants.
 *   3. All output keys are lowercase.
 *   4. Each fixture has ≥ 1 case tagged with its own category.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { loadAllCases } from '../helpers/fixtures.js';
import type { AdapterResult } from '../../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_DIR = path.resolve(__dirname, '../../data/events');

function collectionsInDir(): string[] {
  return readdirSync(EVENTS_DIR)
    .filter((f) => f.endsWith('.json') && f !== 'MANIFEST.json')
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

function isAdapterResult(v: unknown): v is AdapterResult {
  return (
    typeof v === 'object' &&
    v !== null &&
    'totalVolumeUSD' in v &&
    'totalFeesUSD' in v &&
    'protocolFees' in v &&
    'poolVolumes' in v
  );
}

describe('fixture manifest integrity', () => {
  const collections = collectionsInDir();

  for (const name of collections) {
    it(`${name}: manifest hash matches`, () => {
      // loadAllCases verifies the sha256 internally and throws on mismatch
      expect(() => loadAllCases(name)).not.toThrow();
    });
  }
});

describe('fixture SPEC invariants (non-throwing cases)', () => {
  const collections = collectionsInDir();

  for (const name of collections) {
    const cases = loadAllCases(name);

    for (const c of cases) {
      if (!isAdapterResult(c.expected)) continue; // skip throws cases

      const { totalVolumeUSD, totalFeesUSD, protocolFees, poolVolumes } = c.expected;

      it(`${name}/${c.name}: totalFeesUSD === Σ protocolFees`, () => {
        const sum = Object.values(protocolFees).reduce((a, b) => a + b, 0n);
        expect(totalFeesUSD).toBe(sum);
      });

      it(`${name}/${c.name}: totalVolumeUSD ≤ Σ poolVolumes`, () => {
        const sum = Object.values(poolVolumes).reduce((a, b) => a + b, 0n);
        expect(totalVolumeUSD <= sum).toBe(true);
      });

      it(`${name}/${c.name}: protocolFees keys are lowercase`, () => {
        for (const key of Object.keys(protocolFees)) {
          expect(key).toBe(key.toLowerCase());
        }
      });

      it(`${name}/${c.name}: poolVolumes keys are lowercase`, () => {
        for (const key of Object.keys(poolVolumes)) {
          expect(key).toBe(key.toLowerCase());
        }
      });
    }
  }
});

describe('fixture category tagging', () => {
  const collections = collectionsInDir();

  for (const name of collections) {
    const cases = loadAllCases(name);

    it(`${name}: each distinct category has ≥ 1 case tagged with it`, () => {
      const categories = new Set(cases.map((c) => c.category));
      for (const cat of categories) {
        const tagged = cases.filter((c) => c.tags.includes(cat));
        expect(tagged.length).toBeGreaterThanOrEqual(1);
      }
    });
  }
});
