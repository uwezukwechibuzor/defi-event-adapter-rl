import type { AdapterInput, AdapterResult } from './types.js';
import { normalizeInput, deduplicateEvents } from './normalize.js';
import { decodeEvent } from './abi.js';
import { toUsd } from './math.js';

/**
 * Turns raw EVM logs into DefiLlama-style USD volume and fees.
 *
 * @example
 * const result = calculateFeesAndVolume({
 *   events: [...],
 *   prices: { '0xweth': 3000n * 10n**18n },
 *   tokens: { '0xweth': { decimals: 18 } },
 *   registry: { '0xpool': { protocol: 'uniswap-v3', kind: 'dex-pool' } },
 * });
 *
 * @see SPEC.md §3 (pipeline), §1 (units), §6 (routes), §7 (flash loans)
 */
export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // Step 1: Validate and normalize input (SPEC §3.1)
  const norm = normalizeInput(input);

  // Step 2: Drop removed events (SPEC §3.2)
  const active = norm.events.filter((ev) => !ev.removed);

  // Step 3: Deduplicate (SPEC §3.3) — TODO: fully wired in Prompt 5
  const deduped = deduplicateEvents(active);

  // Step 4+5: Decode events — filter ignored, validate layout (SPEC §3.4–3.5)
  const decoded = deduped
    .map((ev) => decodeEvent(ev, norm.registry))
    .filter(<T>(ev: T | null): ev is T => ev !== null);

  // Step 6: Sort all events by (txHash, logIndex) for determinism (SPEC §3.6)
  decoded.sort((a, b) => {
    if (a.txHash < b.txHash) return -1;
    if (a.txHash > b.txHash) return 1;
    return a.logIndex - b.logIndex;
  });

  // TODO §4: Frame resolution (Prompt 5)
  // TODO §5: Rebase conversion (Prompt 5)
  // TODO §6: Route continuation detection (Prompt 4)

  // Step 10: Price and aggregate (SPEC §8)
  const totalVolumeUSD_acc = { value: 0n };
  const totalFeesUSD_acc = { value: 0n };
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const ev of decoded) {
    if (ev.kind === 'Swap') {
      const volumeUSD = toUsd(ev.amountIn, ev.tokenIn, norm.prices, norm.tokens);
      const feeUSD = toUsd(ev.feeAmount, ev.tokenIn, norm.prices, norm.tokens);

      // Every leg counts (route continuation detection added in Prompt 4)
      totalVolumeUSD_acc.value += volumeUSD;
      totalFeesUSD_acc.value += feeUSD;

      const pf = protocolFees[ev.protocol];
      protocolFees[ev.protocol] = (pf ?? 0n) + feeUSD;

      const pv = poolVolumes[ev.pool];
      poolVolumes[ev.pool] = (pv ?? 0n) + volumeUSD;
    }

    // FlashLoan premium counting added in Prompt 4
    // RebaseIndex / FrameResult processing added in Prompt 5
  }

  return {
    totalVolumeUSD: totalVolumeUSD_acc.value,
    totalFeesUSD: totalFeesUSD_acc.value,
    protocolFees,
    poolVolumes,
  };
}
