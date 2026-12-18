// Bug: counts Swap events from unregistered emitters (spoofed events) (SPEC §2.5)
import type { AdapterInput, AdapterResult } from '../../../src/types.js';
import { normalizeInput, deduplicateEvents } from '../../../src/normalize.js';
import { decodeEvent, TOPIC0 } from '../../../src/abi.js';
import type { DecodedAbiEvent } from '../../../src/abi.js';
import { toUsd } from '../../../src/math.js';
import { markContinuations } from '../../../src/routes.js';
import type { SwapLeg } from '../../../src/routes.js';
import { resolveFrames } from '../../../src/frames.js';
import type { FrameResultEvent } from '../../../src/frames.js';
import { underlyingAmount } from '../../../src/rebase.js';
import type { RebaseEntry } from '../../../src/rebase.js';
import type { RawEvent, ContractMeta } from '../../../src/types.js';

type FlashLoanEvent = Extract<DecodedAbiEvent, { kind: 'FlashLoan' }>;

// BUG: register every emitter seen in a Swap event, regardless of registry
function buggyDecodeEvent(ev: RawEvent, registry: Record<string, ContractMeta>): DecodedAbiEvent | null {
  const t0 = ev.topics[0];
  if (t0 !== TOPIC0.Swap && t0 !== TOPIC0.FlashLoan && t0 !== TOPIC0.RebaseIndex && t0 !== TOPIC0.FrameResult) return null;
  if (t0 === TOPIC0.Swap) {
    const realMeta = registry[ev.address];
    if (realMeta === undefined) {
      // BUG: treat unknown emitters as a default protocol
      const fakeMeta: ContractMeta = { protocol: 'unknown', kind: 'dex-pool' };
      return decodeEvent(ev, { ...registry, [ev.address]: fakeMeta });
    }
  }
  return decodeEvent(ev, registry);
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const norm = normalizeInput(input);
  const active = norm.events.filter((ev) => !ev.removed);
  const deduped = deduplicateEvents(active);
  const decoded = deduped.map((ev) => buggyDecodeEvent(ev, norm.registry)).filter(<T>(ev: T | null): ev is T => ev !== null);
  decoded.sort((a, b) => a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : a.logIndex - b.logIndex);
  const byTx = new Map<string, DecodedAbiEvent[]>();
  for (const ev of decoded) { const list = byTx.get(ev.txHash); if (list === undefined) byTx.set(ev.txHash, [ev]); else list.push(ev); }
  const survivingSwaps: SwapLeg[] = [];
  const survivingFlashLoans: FlashLoanEvent[] = [];
  const rebaseIndexes = new Map<string, Map<string, RebaseEntry[]>>();
  for (const [txHash, txEvents] of byTx) {
    const frameResults = txEvents.filter((ev): ev is FrameResultEvent => ev.kind === 'FrameResult');
    const isSuccess = resolveFrames(frameResults, txHash);
    for (const ev of txEvents) {
      if (ev.kind === 'FrameResult') continue;
      if (!isSuccess(ev.frameId)) continue;
      if (ev.kind === 'RebaseIndex') {
        let txMap = rebaseIndexes.get(txHash);
        if (txMap === undefined) { txMap = new Map(); rebaseIndexes.set(txHash, txMap); }
        let list = txMap.get(ev.token);
        if (list === undefined) { list = []; txMap.set(ev.token, list); }
        list.push({ logIndex: ev.logIndex, index: ev.index });
      } else if (ev.kind === 'Swap') { survivingSwaps.push(ev); } else { survivingFlashLoans.push(ev); }
    }
  }
  function convertIfRebasing(amount: bigint, token: string, txHash: string, logIndex: number): bigint {
    if (norm.tokens[token]?.rebasing !== true) return amount;
    return underlyingAmount(amount, token, logIndex, txHash, rebaseIndexes.get(txHash));
  }
  const convertedSwaps: SwapLeg[] = survivingSwaps.map((swap) => ({ ...swap, amountIn: convertIfRebasing(swap.amountIn, swap.tokenIn, swap.txHash, swap.logIndex), feeAmount: convertIfRebasing(swap.feeAmount, swap.tokenIn, swap.txHash, swap.logIndex) }));
  const markedSwaps = markContinuations(convertedSwaps);
  let totalVolumeUSD = 0n; let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {}; const poolVolumes: Record<string, bigint> = {};
  for (const fl of survivingFlashLoans) {
    const premiumUSD = toUsd(convertIfRebasing(fl.premium, fl.asset, fl.txHash, fl.logIndex), fl.asset, norm.prices, norm.tokens);
    totalFeesUSD += premiumUSD; protocolFees[fl.protocol] = (protocolFees[fl.protocol] ?? 0n) + premiumUSD;
  }
  for (const swap of markedSwaps) {
    const volUSD = toUsd(swap.amountIn, swap.tokenIn, norm.prices, norm.tokens);
    const feeUSD = toUsd(swap.feeAmount, swap.tokenIn, norm.prices, norm.tokens);
    poolVolumes[swap.pool] = (poolVolumes[swap.pool] ?? 0n) + volUSD;
    totalFeesUSD += feeUSD; protocolFees[swap.protocol] = (protocolFees[swap.protocol] ?? 0n) + feeUSD;
    if (!swap.isInternal) { totalVolumeUSD += volUSD; }
  }
  return { totalVolumeUSD, totalFeesUSD, protocolFees, poolVolumes };
}
