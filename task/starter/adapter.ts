import type { AdapterInput, AdapterResult } from './types.js';

/**
 * Turns raw EVM logs into DefiLlama-style USD volume and fees.
 *
 * @see SPEC.md for the complete contract.
 * @example
 * const result = calculateFeesAndVolume({
 *   events: [...],
 *   prices: { '0xweth': 3000n * 10n**18n },
 *   tokens: { '0xweth': { decimals: 18 } },
 *   registry: { '0xpool': { protocol: 'uniswap-v3', kind: 'dex-pool' } },
 * });
 */
export function calculateFeesAndVolume(_input: AdapterInput): AdapterResult {
  throw new Error('not implemented');
}
