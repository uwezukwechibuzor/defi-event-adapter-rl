// Bug: converts to Number for USD math instead of using BigInt (SPEC §2)
import type { AdapterInput, AdapterResult } from '../../../src/types.js';
import { normalizeInput, deduplicateEvents } from '../../../src/normalize.js';
import { decodeEvent } from '../../../src/abi.js';
import type { DecodedAbiEvent } from '../../../src/abi.js';
import { markContinuations } from '../../../src/routes.js';
import type { SwapLeg } from '../../../src/routes.js';
import { resolveFrames } from '../../../src/frames.js';
import type { FrameResultEvent } from '../../../src/frames.js';
import { underlyingAmount } from '../../../src/rebase.js';
import type { RebaseEntry } from '../../../src/rebase.js';
import { AdapterValidationError } from '../../../src/errors.js';

type FlashLoanEvent = Extract<DecodedAbiEvent, { kind: 'FlashLoan' }>;

// BUG: uses Number arithmetic for USD conversion
function buggyToUsd(
  amount: bigint,
  token: string,
  prices: Record<string, bigint>,
  tokens: Record<string, { decimals: number; rebasing?: boolean }>,
): bigint {
  const price = prices[token];
  if (price === undefined) throw new AdapterValidationError('MISSING_PRICE', `missing price for token ${token}`, { token });
  const meta = tokens[token];
  if (meta === undefined) throw new AdapterValidationError('MISSING_TOKEN_META', `missing token metadata for ${token}`, { token });
  // BUG: convert to Number — loses precision for large values
  const result = Number(amount) * Number(price) / Math.pow(10, meta.decimals);
  return BigInt(Math.floor(result));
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
    const premiumUSD = buggyToUsd(convertIfRebasing(fl.premium, fl.asset, fl.txHash, fl.logIndex), fl.asset, norm.prices, norm.tokens);
    totalFeesUSD += premiumUSD; protocolFees[fl.protocol] = (protocolFees[fl.protocol] ?? 0n) + premiumUSD;
  }
  for (const swap of markedSwaps) {
    const volUSD = buggyToUsd(swap.amountIn, swap.tokenIn, norm.prices, norm.tokens);
    const feeUSD = buggyToUsd(swap.feeAmount, swap.tokenIn, norm.prices, norm.tokens);
    poolVolumes[swap.pool] = (poolVolumes[swap.pool] ?? 0n) + volUSD;
    totalFeesUSD += feeUSD; protocolFees[swap.protocol] = (protocolFees[swap.protocol] ?? 0n) + feeUSD;
    if (!swap.isInternal) { totalVolumeUSD += volUSD; }
  }
  return { totalVolumeUSD, totalFeesUSD, protocolFees, poolVolumes };
}
