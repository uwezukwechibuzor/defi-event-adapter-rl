import { AdapterValidationError } from './errors.js';
import type { TokenMeta } from './types.js';

/**
 * Converts an amount to USD, floor-rounding per SPEC.md §1.
 * usd(amount, token) = amount * prices[token] / 10n ** BigInt(decimals)
 * Throws MISSING_PRICE or MISSING_TOKEN_META for tokens of counted legs.
 *
 * @example
 * // 2 WETH (18 dec) at 3000e18 → 2e18 * 3000e18 / 1e18 = 6000e18
 * toUsd(2n * 10n**18n, '0xweth', prices, tokens) // => 6000n * 10n**18n
 *
 * @see SPEC.md §1, §9
 */
export function toUsd(
  amount: bigint,
  token: string,
  prices: Record<string, bigint>,
  tokens: Record<string, TokenMeta>,
): bigint {
  const price = prices[token];
  if (price === undefined) {
    throw new AdapterValidationError('MISSING_PRICE', `missing price for token ${token}`, {
      token,
    });
  }
  const meta = tokens[token];
  if (meta === undefined) {
    throw new AdapterValidationError(
      'MISSING_TOKEN_META',
      `missing token metadata for ${token}`,
      { token },
    );
  }
  const divisor = 10n ** BigInt(meta.decimals);
  return (amount * price) / divisor;
}
