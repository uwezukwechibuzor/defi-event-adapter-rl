import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import path from 'path';
import type { AdapterInput, AdapterResult } from '../../src/types.js';
import type { ErrorCode } from '../../src/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_DIR = path.resolve(__dirname, '../../data/events');

export type ExpectedResult = AdapterResult | { throws: ErrorCode };

export interface LoadedCase {
  name: string;
  description: string;
  category: string;
  tags: string[];
  input: AdapterInput;
  expected: ExpectedResult;
}

// Revives bigint values encoded as "bigint:<decimal>" strings
function reviver(_key: string, val: unknown): unknown {
  if (typeof val === 'string' && val.startsWith('bigint:')) {
    return BigInt(val.slice(7));
  }
  return val;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Loads a fixture case by collection name and case name.
 * Verifies the fixture's sha256 against MANIFEST.json (anti-tamper).
 */
export function loadFixture(collectionName: string, caseName: string): LoadedCase {
  const filePath = path.join(EVENTS_DIR, `${collectionName}.json`);
  const raw = readFileSync(filePath, 'utf8');

  // Verify integrity
  const manifestPath = path.join(EVENTS_DIR, 'MANIFEST.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
  const expectedHash = manifest[collectionName];
  if (expectedHash === undefined) {
    throw new Error(`Fixture '${collectionName}' not found in MANIFEST.json`);
  }
  const actualHash = sha256(raw);
  if (actualHash !== expectedHash) {
    throw new Error(
      `Fixture '${collectionName}' failed integrity check (sha256 mismatch). Run npm run fixtures:build.`,
    );
  }

  const collection = JSON.parse(raw, reviver) as {
    name: string;
    description: string;
    cases: LoadedCase[];
  };

  const c = collection.cases.find((x) => x.name === caseName);
  if (c === undefined) {
    throw new Error(`Case '${caseName}' not found in fixture '${collectionName}'`);
  }
  return c;
}

/** Loads all cases from a fixture collection. */
export function loadAllCases(collectionName: string): LoadedCase[] {
  const filePath = path.join(EVENTS_DIR, `${collectionName}.json`);
  const raw = readFileSync(filePath, 'utf8');

  const manifestPath = path.join(EVENTS_DIR, 'MANIFEST.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
  const expectedHash = manifest[collectionName];
  if (expectedHash !== undefined && sha256(raw) !== expectedHash) {
    throw new Error(`Fixture '${collectionName}' failed integrity check.`);
  }

  const collection = JSON.parse(raw, reviver) as { cases: LoadedCase[] };
  return collection.cases;
}
