import type { DecodedAbiEvent } from './abi.js';

export type SwapLeg = Extract<DecodedAbiEvent, { kind: 'Swap' }>;
export type MarkedSwap = SwapLeg & { isInternal: boolean };

/**
 * Tags each swap leg as a route continuation (isInternal) or entry leg.
 *
 * A leg L (at pool p_L) is a continuation iff all four hold (SPEC §6.1):
 *   1. An earlier leg P exists in the same tx (by logIndex).
 *   2. lower(P.recipient) === lower(p_L)  — tokens flowed into L's pool.
 *   3. P.protocol === L.protocol          — same DEX.
 *   4. P.tokenOut === L.tokenIn           — token type matches.
 *
 * @example
 *   Pool A WETH→USDC (recipient=Pool B) ← entry
 *   Pool B USDC→DAI  (recipient=ALICE)  ← continuation (P.recipient=Pool B=p_L,
 *                                          P.tokenOut=USDC=L.tokenIn, same protocol)
 *
 * Each predecessor can be consumed at most once per (recipient, tokenOut) pair
 * (SPEC §6.4). Two independent swaps entering Pool B with the same tokenIn are
 * NOT a route unless each has its own distinct predecessor that sent tokens there.
 *
 * The input array must be sorted by (txHash ASC, logIndex ASC) — callers guarantee this.
 * Runs O(n) total across all txs.
 */
export function markContinuations(legs: SwapLeg[]): MarkedSwap[] {
  const result: MarkedSwap[] = [];

  // Map from `${recipient}:${tokenOut}` → available predecessor legs for the current tx.
  // Reset at every tx boundary.
  let currentTx = '';
  let available = new Map<string, SwapLeg[]>();

  for (const leg of legs) {
    if (leg.txHash !== currentTx) {
      currentTx = leg.txHash;
      available = new Map<string, SwapLeg[]>();
    }

    // Can leg be a continuation? Look for a predecessor that sent tokenIn here.
    const inKey = `${leg.pool}:${leg.tokenIn}`;
    const candidates = available.get(inKey);
    let isInternal = false;

    if (candidates !== undefined && candidates.length > 0) {
      const idx = candidates.findIndex((c) => c.protocol === leg.protocol);
      if (idx >= 0) {
        candidates.splice(idx, 1); // consume predecessor (Rule 6.4)
        isInternal = true;
      }
    }

    result.push({ ...leg, isInternal });

    // Register this leg as a potential predecessor for later legs in the same tx.
    const outKey = `${leg.recipient}:${leg.tokenOut}`;
    const existing = available.get(outKey);
    if (existing === undefined) {
      available.set(outKey, [leg]);
    } else {
      existing.push(leg);
    }
  }

  return result;
}
