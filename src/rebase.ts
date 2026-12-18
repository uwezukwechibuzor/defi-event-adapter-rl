import { AdapterValidationError } from './errors.js';

export type RebaseEntry = { logIndex: number; index: bigint };

/**
 * Converts shares to underlying using the latest successful-frame RebaseIndex
 * with logIndex strictly less than atLogIndex.
 *
 * underlying = shares * index / 10n**27n  (floor, per SPEC §5)
 *
 * Throws MISSING_REBASE_INDEX if no qualifying index exists.
 *
 * @see SPEC.md §5
 */
export function underlyingAmount(
  shares: bigint,
  token: string,
  atLogIndex: number,
  txHash: string,
  txRebaseMap: Map<string, RebaseEntry[]> | undefined,
): bigint {
  const entries = txRebaseMap?.get(token);

  let latestIndex: bigint | undefined;
  if (entries !== undefined) {
    for (const entry of entries) {
      if (entry.logIndex < atLogIndex) {
        latestIndex = entry.index; // entries are sorted ascending; last qualifying wins
      } else {
        break;
      }
    }
  }

  if (latestIndex === undefined) {
    throw new AdapterValidationError(
      'MISSING_REBASE_INDEX',
      `no RebaseIndex before logIndex ${atLogIndex} for token ${token} in tx ${txHash}`,
      { txHash, token, logIndex: atLogIndex },
    );
  }

  return (shares * latestIndex) / (10n ** 27n);
}
