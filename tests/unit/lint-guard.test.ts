import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../../src');

const FORBIDDEN = ['Number(', 'parseFloat', 'parseInt', 'Math.'];

function collectTsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => path.join(dir, f));
}

describe('[lint-guard] no floating-point operations in src/', () => {
  const files = collectTsFiles(SRC_DIR);

  for (const filePath of files) {
    const fileName = path.basename(filePath);
    it(`${fileName} contains no forbidden float/number operations`, () => {
      const content = readFileSync(filePath, 'utf8');
      for (const pattern of FORBIDDEN) {
        expect(content, `${fileName} uses ${pattern}`).not.toContain(pattern);
      }
    });
  }
});
