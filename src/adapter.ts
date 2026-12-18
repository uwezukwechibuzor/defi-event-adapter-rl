import type { AdapterInput, AdapterResult } from './types.js';
import { normalizeInput, deduplicateEvents } from './normalize.js';
import { decodeEvent } from './abi.js';
import type { DecodedAbiEvent } from './abi.js';
import { toUsd } from './math.js';
import { markContinuations } from './routes.js';
import type { SwapLeg } from './routes.js';
import { resolveFrames } from './frames.js';
import type { FrameResultEvent } from './frames.js';
import { underlyingAmount } from './rebase.js';
import type { RebaseEntry } from './rebase.js';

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
 * @see SPEC.md §3 (pipeline), §1 (units), §4 (frames), §5 (rebase), §6 (routes), §7 (flash loans)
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

  // Step 7: Frame resolution per tx — drop events in effectively-failed frames (SPEC §4)
  // Build a per-tx list (sort order preserved from above)
  const byTx = new Map<string, DecodedAbiEvent[]>();
  for (const ev of decoded) {
    const list = byTx.get(ev.txHash);
    if (list === undefined) byTx.set(ev.txHash, [ev]);
    else list.push(ev);
  }

  const survivingSwaps: SwapLeg[] = [];
  const survivingFlashLoans: FlashLoanEvent[] = [];
  // Map: txHash → token → RebaseEntry[] sorted by logIndex (built from successful frames only)
  const rebaseIndexes = new Map<string, Map<string, RebaseEntry[]>>();

  for (const [txHash, txEvents] of byTx) {
    const frameResults = txEvents.filter(
      (ev): ev is FrameResultEvent => ev.kind === 'FrameResult',
    );
    const isSuccess = resolveFrames(frameResults, txHash);

    for (const ev of txEvents) {
      if (ev.kind === 'FrameResult') continue; // used for graph only, not aggregation
      if (!isSuccess(ev.frameId)) continue;    // drop events in failed frames

      if (ev.kind === 'RebaseIndex') {
        let txMap = rebaseIndexes.get(txHash);
        if (txMap === undefined) {
          txMap = new Map();
          rebaseIndexes.set(txHash, txMap);
        }
        let list = txMap.get(ev.token);
        if (list === undefined) {
          list = [];
          txMap.set(ev.token, list);
        }
        list.push({ logIndex: ev.logIndex, index: ev.index });
      } else if (ev.kind === 'Swap') {
        survivingSwaps.push(ev);
      } else {
        survivingFlashLoans.push(ev);
      }
    }
  }

  // Step 8: Rebase conversion — replace shares with underlying for rebasing tokens (SPEC §5)
  function convertIfRebasing(
    amount: bigint,
    token: string,
    txHash: string,
    logIndex: number,
  ): bigint {
    if (norm.tokens[token]?.rebasing !== true) return amount;
    return underlyingAmount(amount, token, logIndex, txHash, rebaseIndexes.get(txHash));
  }

  // Apply rebase to Swap amounts denominated in tokenIn (amountIn and feeAmount)
  const convertedSwaps: SwapLeg[] = survivingSwaps.map((swap) => ({
    ...swap,
    amountIn:  convertIfRebasing(swap.amountIn,  swap.tokenIn, swap.txHash, swap.logIndex),
    feeAmount: convertIfRebasing(swap.feeAmount, swap.tokenIn, swap.txHash, swap.logIndex),
  }));

  // Step 9: Detect route continuations (SPEC §6)
  const markedSwaps = markContinuations(convertedSwaps);

  // Step 10: Price and aggregate (SPEC §7, §8)
  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // FlashLoan: principal → nothing; premium → fees under lending protocol (SPEC §7.1–7.2)
  for (const fl of survivingFlashLoans) {
    const premiumUnderlying = convertIfRebasing(fl.premium, fl.asset, fl.txHash, fl.logIndex);
    const premiumUSD = toUsd(premiumUnderlying, fl.asset, norm.prices, norm.tokens);
    totalFeesUSD += premiumUSD;
    protocolFees[fl.protocol] = (protocolFees[fl.protocol] ?? 0n) + premiumUSD;
  }

  // Swap legs (SPEC §6.2, §8.1)
  for (const swap of markedSwaps) {
    const volUSD = toUsd(swap.amountIn, swap.tokenIn, norm.prices, norm.tokens);
    const feeUSD = toUsd(swap.feeAmount, swap.tokenIn, norm.prices, norm.tokens);

    poolVolumes[swap.pool] = (poolVolumes[swap.pool] ?? 0n) + volUSD;
    totalFeesUSD += feeUSD;
    protocolFees[swap.protocol] = (protocolFees[swap.protocol] ?? 0n) + feeUSD;

    if (!swap.isInternal) {
      totalVolumeUSD += volUSD;
    }
  }

  return { totalVolumeUSD, totalFeesUSD, protocolFees, poolVolumes };
}
