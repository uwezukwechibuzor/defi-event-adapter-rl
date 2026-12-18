// Bug: doesn't lowercase addresses — case-sensitive lookups fail on mixed-case input (SPEC §2.4)
import type { AdapterInput, AdapterResult, RawEvent, TokenMeta, ContractMeta } from '../../../src/types.js';
import { deduplicateEvents } from '../../../src/normalize.js';
import { decodeEvent } from '../../../src/abi.js';
import type { DecodedAbiEvent } from '../../../src/abi.js';
import { toUsd } from '../../../src/math.js';
import { markContinuations } from '../../../src/routes.js';
import type { SwapLeg } from '../../../src/routes.js';
import { resolveFrames } from '../../../src/frames.js';
import type { FrameResultEvent } from '../../../src/frames.js';
import { underlyingAmount } from '../../../src/rebase.js';
import type { RebaseEntry } from '../../../src/rebase.js';
import { AdapterValidationError } from '../../../src/errors.js';

type FlashLoanEvent = Extract<DecodedAbiEvent, { kind: 'FlashLoan' }>;

function isNonNegativeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && Number.isFinite(n);
}
function isHexString(s: unknown): s is string {
  return typeof s === 'string' && /^0x[0-9a-fA-F]*$/i.test(s);
}
function requireHex(s: unknown, field: string): string {
  if (!isHexString(s)) throw new AdapterValidationError('INVALID_INPUT', `${field} must be a 0x-prefixed hex string`);
  // BUG: do NOT lowercase — keep original case
  return s as string;
}

function buggyNormalizeInput(input: AdapterInput): AdapterInput {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null) throw new AdapterValidationError('INVALID_INPUT', 'input must be an object');
  const inp = raw as Record<string, unknown>;
  const eventsRaw = inp['events'];
  if (!Array.isArray(eventsRaw)) throw new AdapterValidationError('INVALID_INPUT', 'input.events must be an array');
  const events: RawEvent[] = eventsRaw.map((ev: unknown, idx: number) => {
    if (typeof ev !== 'object' || ev === null) throw new AdapterValidationError('INVALID_INPUT', `events[${idx}] must be an object`);
    const e = ev as Record<string, unknown>;
    const txHash = requireHex(e['txHash'], `events[${idx}].txHash`);
    const address = requireHex(e['address'], `events[${idx}].address`);
    const logIndex = e['logIndex'];
    if (!isNonNegativeInt(logIndex)) throw new AdapterValidationError('INVALID_INPUT', `events[${idx}].logIndex must be a non-negative integer`);
    const blockNumber = e['blockNumber'];
    if (!isNonNegativeInt(blockNumber)) throw new AdapterValidationError('INVALID_INPUT', `events[${idx}].blockNumber must be a non-negative integer`);
    const removed = e['removed'];
    if (typeof removed !== 'boolean') throw new AdapterValidationError('INVALID_INPUT', `events[${idx}].removed must be a boolean`);
    const topicsRaw = e['topics'];
    if (!Array.isArray(topicsRaw)) throw new AdapterValidationError('INVALID_INPUT', `events[${idx}].topics must be an array`);
    const topics: string[] = topicsRaw.map((t: unknown, ti: number) => requireHex(t, `events[${idx}].topics[${ti}]`));
    const data = requireHex(e['data'], `events[${idx}].data`);
    return { txHash, logIndex: logIndex as number, address, topics, data, blockNumber: blockNumber as number, removed: removed as boolean };
  });
  const pricesRaw = inp['prices'];
  if (typeof pricesRaw !== 'object' || pricesRaw === null || Array.isArray(pricesRaw)) throw new AdapterValidationError('INVALID_INPUT', 'prices must be an object');
  const prices: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(pricesRaw as Record<string, unknown>)) {
    if (typeof v !== 'bigint') throw new AdapterValidationError('INVALID_INPUT', `prices['${k}'] must be a bigint`);
    if (v < 0n) throw new AdapterValidationError('INVALID_INPUT', `prices['${k}'] must be >= 0n`);
    // BUG: don't lowercase the key
    prices[k] = v;
  }
  const tokensRaw = inp['tokens'];
  if (typeof tokensRaw !== 'object' || tokensRaw === null || Array.isArray(tokensRaw)) throw new AdapterValidationError('INVALID_INPUT', 'tokens must be an object');
  const tokens: Record<string, TokenMeta> = {};
  for (const [k, v] of Object.entries(tokensRaw as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) throw new AdapterValidationError('INVALID_INPUT', `tokens['${k}'] must be an object`);
    const meta = v as Record<string, unknown>;
    const dec = meta['decimals'];
    if (!Number.isInteger(dec) || (dec as number) < 0 || (dec as number) > 77) throw new AdapterValidationError('INVALID_INPUT', `tokens['${k}'].decimals must be an integer in [0, 77]`);
    const entry: TokenMeta = { decimals: dec as number };
    if (typeof meta['rebasing'] === 'boolean') entry.rebasing = meta['rebasing'] as boolean;
    // BUG: don't lowercase the key
    tokens[k] = entry;
  }
  const registryRaw = inp['registry'];
  if (typeof registryRaw !== 'object' || registryRaw === null || Array.isArray(registryRaw)) throw new AdapterValidationError('INVALID_INPUT', 'registry must be an object');
  const registry: Record<string, ContractMeta> = {};
  for (const [k, v] of Object.entries(registryRaw as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) throw new AdapterValidationError('INVALID_INPUT', `registry['${k}'] must be an object`);
    const meta = v as Record<string, unknown>;
    const protocol = meta['protocol'];
    if (typeof protocol !== 'string' || (protocol as string).length === 0) throw new AdapterValidationError('INVALID_INPUT', `registry['${k}'].protocol must be a non-empty string`);
    const kind = meta['kind'];
    if (kind !== 'dex-pool' && kind !== 'lending-pool') throw new AdapterValidationError('INVALID_INPUT', `registry['${k}'].kind must be 'dex-pool' or 'lending-pool'`);
    // BUG: don't lowercase the key
    registry[k] = { protocol: protocol as string, kind: kind as 'dex-pool' | 'lending-pool' };
  }
  return { events, prices, tokens, registry };
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const norm = buggyNormalizeInput(input);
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
