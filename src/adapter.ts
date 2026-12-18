import type { AdapterInput, AdapterResult } from './types.js';
import { normalizeInput, deduplicateEvents } from './normalize.js';
import { decodeEvent } from './abi.js';
import { toUsd } from './math.js';
import { markContinuations } from './routes.js';
import type { SwapLeg } from './routes.js';
import type { DecodedAbiEvent } from './abi.js';

type FlashLoanEvent = Extract<DecodedAbiEvent, { kind: 'FlashLoan' }>;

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

  // Step 3: Deduplicate on (lower(txHash), logIndex) (SPEC §3.3)
  const deduped = deduplicateEvents(active);

  // Steps 4+5: Decode events — filter ignored, validate layout (SPEC §3.4–3.5)
  const decoded = deduped
    .map((ev) => decodeEvent(ev, norm.registry))
    .filter(<T>(ev: T | null): ev is T => ev !== null);

  // Step 6: Sort all events by (txHash ASC, logIndex ASC) for determinism (SPEC §3.6)
  decoded.sort((a, b) => {
    if (a.txHash < b.txHash) return -1;
    if (a.txHash > b.txHash) return 1;
    return a.logIndex - b.logIndex;
  });

  // TODO §4: Frame resolution — Prompt 5
  // TODO §5: Rebase conversion — Prompt 5

  // Step 9: Detect route continuations (SPEC §6)
  const swaps = decoded.filter((ev): ev is SwapLeg => ev.kind === 'Swap');
  const markedSwaps = markContinuations(swaps);

  // Collect flash loans (sorted order preserved by filter)
  const flashLoans = decoded.filter((ev): ev is FlashLoanEvent => ev.kind === 'FlashLoan');


  // Step 10: Price and aggregate (SPEC §7, §8)
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // FlashLoan: principal → nothing; premium → fees under lending protocol (SPEC §7.1–7.2)
  for (const fl of flashLoans) {
    const premiumUSD = toUsd(fl.premium, fl.asset, norm.prices, norm.tokens);
    totalFeesUSD += premiumUSD;
    protocolFees[fl.protocol] = (protocolFees[fl.protocol] ?? 0n) + premiumUSD;
  }

  // Swap legs (SPEC §6.2, §8.1)
  for (const swap of markedSwaps) {
    const volUSD = toUsd(swap.amountIn, swap.tokenIn, norm.prices, norm.tokens);
    const feeUSD = toUsd(swap.feeAmount, swap.tokenIn, norm.prices, norm.tokens);

    // Every counted leg contributes to pool-level volume and fees (SPEC §6.2)
    poolVolumes[swap.pool] = (poolVolumes[swap.pool] ?? 0n) + volUSD;
    totalFeesUSD += feeUSD;
    protocolFees[swap.protocol] = (protocolFees[swap.protocol] ?? 0n) + feeUSD;

    // Only entry (non-continuation) legs count toward totalVolumeUSD (SPEC §6.2)
    if (!swap.isInternal) {
      totalVolumeUSD += volUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
