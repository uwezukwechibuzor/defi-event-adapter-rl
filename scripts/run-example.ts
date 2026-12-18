/**
 * Runs a single protocol example against an adapter.
 * Called by grade-protocol.ts as a child process so tsx handles
 * TypeScript type imports cleanly.
 *
 * Usage (internal):
 *   node --import tsx/esm scripts/run-example.ts <adapterPath> <exampleJsonPath>
 *
 * Writes one of:
 *   OK\n<json result>
 *   ERR\n<error message>
 */
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';

function reviveBigints(_: string, v: unknown): unknown {
  if (typeof v === 'string' && v.startsWith('bigint:')) return BigInt(v.slice(7));
  return v;
}

async function main(): Promise<void> {
  const [, , adapterPath, examplePath] = process.argv;
  if (!adapterPath || !examplePath) {
    process.stdout.write('ERR\nUsage: run-example <adapterPath> <exampleJsonPath>\n');
    process.exit(1);
  }

  // Load example
  const ex = JSON.parse(readFileSync(examplePath, 'utf8'), reviveBigints) as {
    input: unknown;
    expected: unknown;
  };

  // Import adapter — tsx handles TypeScript type erasure here
  const mod = await import(pathToFileURL(adapterPath).href) as Record<string, unknown>;
  const fn = mod['calculateFeesAndVolume'];
  if (typeof fn !== 'function') {
    process.stdout.write('ERR\ncalculateFeesAndVolume not exported\n');
    process.exit(0);
  }

  try {
    const result = (fn as (i: unknown) => unknown)(ex.input);
    process.stdout.write(
      'OK\n' + JSON.stringify(result, (_, x) => (typeof x === 'bigint' ? `bigint:${x}` : x)) + '\n',
    );
  } catch (err) {
    process.stdout.write('ERR\n' + String(err) + '\n');
  }
}

main().catch((err) => {
  process.stdout.write('ERR\n' + String(err) + '\n');
  process.exit(0);
});
