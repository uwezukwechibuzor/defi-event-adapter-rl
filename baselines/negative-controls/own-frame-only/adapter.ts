// Bug: ignores ancestor frame failure — only checks frame.success, not effective success (SPEC §4.1)
import type { AdapterInput, AdapterResult } from '../../../src/types.js';
import { normalizeInput, deduplicateEvents } from '../../../src/normalize.js';
import { decodeEvent } from '../../../src/abi.js';
import type { DecodedAbiEvent } from '../../../src/abi.js';
import { toUsd } from '../../../src/math.js';
import { markContinuations } from '../../../src/routes.js';
import type { SwapLeg } from '../../../src/routes.js';
import { AdapterValidationError } from '../../../src/errors.js';
import { underlyingAmount } from '../../../src/rebase.js';
import type { RebaseEntry } from '../../../src/rebase.js';
import type { FrameResultEvent } from '../../../src/frames.js';

type FlashLoanEvent = Extract<DecodedAbiEvent, { kind: 'FlashLoan' }>;

const ZERO_FRAME = '0x' + '0'.repeat(64);

function buggyResolveFrames(results: FrameResultEvent[], txHash: string): (frameId: string) => boolean {
  const frameMap = new Map<string, { success: boolean }>();
  for (const r of results) {
    if (r.frameId === r.parentFrameId) throw new AdapterValidationError('INVALID_FRAME_GRAPH', `self-parent frame ${r.frameId} in tx ${txHash}`, { txHash });
    if (frameMap.has(r.frameId)) throw new AdapterValidationError('INVALID_FRAME_GRAPH', `duplicate FrameResult for frame ${r.frameId} in tx ${txHash}`, { txHash });
    // BUG: only store own success, ignore parent chain
    frameMap.set(r.frameId, { success: r.success });
  }
  // No cycle detection (matches reference otherwise)
  return (fid: string) => {
    if (fid === ZERO_FRAME) return true;
    const info = frameMap.get(fid);
    if (info === undefined) return true; // unknown frame → success
    // BUG: only frame.success, not effectiveSuccess(parent)
    return info.success;
  };
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const norm = normalizeInput(input);
  const active = norm.events.filter((ev) => !ev.removed);
  const deduped = deduplicateEvents(active);
  const decoded = deduped.map((ev) => decodeEvent(ev, norm.registry)).filter(<T>(ev: T | null): ev is T => ev !== null);
  decoded.sort((a, b) => a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : a.logIndex - b.logIndex);
  const byTx = new Map<string, DecodedAbiEvent[]>();
  for (const ev of decoded) { const list = byTx.get(ev.txHash); if (list === undefined) byTx.set(ev.txHash, [ev]); else list.push(ev); }
  const survivingSwaps: SwapLeg[] = [];
  const survivingFlashLoans: FlashLoanEvent[] = [];
  const rebaseIndexes = new Map<string, Map<string, RebaseEntry[]>>();
  for (const [txHash, txEvents] of byTx) {
    const frameResults = txEvents.filter((ev): ev is FrameResultEvent => ev.kind === 'FrameResult');
    const isSuccess = buggyResolveFrames(frameResults, txHash);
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
