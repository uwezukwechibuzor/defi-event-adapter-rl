// Bug: accumulates amount*price per token then floors once (not per-leg floor) (SPEC §1)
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

function getPrice(token: string, prices: Record<string, bigint>): bigint {
  const p = prices[token];
  if (p === undefined) throw new AdapterValidationError('MISSING_PRICE', `missing price for token ${token}`, { token });
  return p;
}

function getDecimals(token: string, tokens: Record<string, { decimals: number; rebasing?: boolean }>): bigint {
  const m = tokens[token];
  if (m === undefined) throw new AdapterValidationError('MISSING_TOKEN_META', `missing token metadata for ${token}`, { token });
  return 10n ** BigInt(m.decimals);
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

  // BUG: accumulate numerators per (pool/protocol/token) then floor once at end
  let totalVolumeNumerator = 0n;
  let totalFeesNumerator = 0n;
  let commonDivisor = 1n;
  const poolVolumeNumerators = new Map<string, { raw: bigint; divisor: bigint }>();
  const protocolFeeNumerators = new Map<string, { raw: bigint; divisor: bigint }>();

  for (const fl of survivingFlashLoans) {
    const premiumUnderlying = convertIfRebasing(fl.premium, fl.asset, fl.txHash, fl.logIndex);
    const price = getPrice(fl.asset, norm.prices);
    const divisor = getDecimals(fl.asset, norm.tokens);
    totalFeesNumerator += premiumUnderlying * price / divisor;
    const existing = protocolFeeNumerators.get(fl.protocol) ?? { raw: 0n, divisor };
    protocolFeeNumerators.set(fl.protocol, { raw: existing.raw + premiumUnderlying * price, divisor });
    commonDivisor = divisor;
  }

  for (const swap of markedSwaps) {
    const price = getPrice(swap.tokenIn, norm.prices);
    const divisor = getDecimals(swap.tokenIn, norm.tokens);
    const poolEntry = poolVolumeNumerators.get(swap.pool) ?? { raw: 0n, divisor };
    poolVolumeNumerators.set(swap.pool, { raw: poolEntry.raw + swap.amountIn * price, divisor });
    const feeEntry = protocolFeeNumerators.get(swap.protocol) ?? { raw: 0n, divisor };
    protocolFeeNumerators.set(swap.protocol, { raw: feeEntry.raw + swap.feeAmount * price, divisor });
    // BUG: accumulate totalVolumeNumerator and divide at end
    if (!swap.isInternal) { totalVolumeNumerator += swap.amountIn * price; }
    totalFeesNumerator += swap.feeAmount * price;
    commonDivisor = divisor;
  }

  // BUG: single floor at end for totals
  const totalVolumeUSD = commonDivisor > 1n ? totalVolumeNumerator / commonDivisor : totalVolumeNumerator;
  const totalFeesUSD = commonDivisor > 1n ? totalFeesNumerator / commonDivisor : totalFeesNumerator;
  const poolVolumes: Record<string, bigint> = {};
  for (const [pool, { raw, divisor }] of poolVolumeNumerators) {
    poolVolumes[pool] = raw / divisor; // BUG: floor once per pool, not per leg
  }
  const protocolFees: Record<string, bigint> = {};
  for (const [protocol, { raw, divisor }] of protocolFeeNumerators) {
    protocolFees[protocol] = raw / divisor;
  }
  return { totalVolumeUSD, totalFeesUSD, protocolFees, poolVolumes };
}
