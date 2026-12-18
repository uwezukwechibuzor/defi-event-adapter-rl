import { AdapterInput, AdapterResult, ErrorCode } from './types.js';
import { AdapterValidationError } from './errors.js';
import { keccak256, hexToBigInt, isHex, slice } from 'viem';

const SWAP_TOPIC = keccak256(Buffer.from('Swap(address,address,address,uint256,uint256,uint256,bytes32)'));
const FLASH_TOPIC = keccak256(Buffer.from('FlashLoan(address,address,uint256,uint256,bytes32)'));
const REBASE_TOPIC = keccak256(Buffer.from('RebaseIndex(address,uint256,bytes32)'));
const FRAME_TOPIC = keccak256(Buffer.from('FrameResult(bytes32,bytes32,bool)'));

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  validateInput(input);

  const normalizedEvents = input.events
    .filter((e) => !e.removed)
    .map((e) => ({
      ...e,
      address: e.address.toLowerCase(),
      txHash: e.txHash.toLowerCase(),
      topic0: e.topic0.toLowerCase(),
      topics: e.topics.map((t) => t.toLowerCase()),
      data: e.data.toLowerCase(),
    }));

  const deduped: typeof normalizedEvents = [];
  const seen = new Set<string>();
  for (const e of normalizedEvents) {
    const key = `${e.txHash}-${e.logIndex}`;
    if (seen.has(key)) {
      // Check for conflict
      const existing = deduped.find((ex) => `${ex.txHash}-${ex.logIndex}` === key);
      if (JSON.stringify(existing) !== JSON.stringify(e)) throw new AdapterValidationError(ErrorCode.DUPLICATE_EVENT_CONFLICT);
    } else {
      seen.add(key);
      deduped.push(e);
    }
  }

  const result: AdapterResult = { totalVolumeUSD: 0n, totalFeesUSD: 0n, protocolFees: {}, poolVolumes: {} };
  const txGroups = new Map<string, typeof deduped>();
  for (const e of deduped) {
    const kind = input.registry[e.address]?.kind;
    const isSwap = e.topic0 === SWAP_TOPIC && kind === 'dex-pool';
    const isFlash = e.topic0 === FLASH_TOPIC && kind === 'lending-pool';
    const isRebase = e.topic0 === REBASE_TOPIC && input.registry[e.address];
    const isFrame = e.topic0 === FRAME_TOPIC && input.registry[e.address];

    if (isSwap || isFlash || isRebase || isFrame) {
      if (!txGroups.has(e.txHash)) txGroups.set(e.txHash, []);
      txGroups.get(e.txHash)!.push(e);
    }
  }

  for (const [txHash, events] of txGroups) {
    events.sort((a, b) => a.logIndex - b.logIndex);
    for (const e of events) validateLayout(e);

    const frameStatus = resolveFrames(events);
    const rebaseIndices = getRebaseIndices(events, frameStatus);

    const processedSwaps: any[] = [];
    for (const e of events) {
      if (!frameStatus.get(e.frameId ?? '0x0000000000000000000000000000000000000000000000000000000000000000')) continue;
      
      if (e.topic0 === SWAP_TOPIC) {
        const decoded = decodeSwap(e);
        const tokenIn = decoded.tokenIn.toLowerCase();
        const tokenOut = decoded.tokenOut.toLowerCase();
        
        const amountIn = convert(decoded.amountIn, tokenIn, e, rebaseIndices, input);
        const feeAmount = convert(decoded.feeAmount, tokenIn, e, rebaseIndices, input);
        const usdIn = getUSD(amountIn, tokenIn, input, e);
        const usdFee = getUSD(feeAmount, tokenIn, input, e);
        
        const protocol = input.registry[e.address].protocol.toLowerCase();
        result.protocolFees[protocol] = (result.protocolFees[protocol] || 0n) + usdFee;
        result.poolVolumes[e.address] = (result.poolVolumes[e.address] || 0n) + usdIn;
        result.totalFeesUSD += usdFee;

        const isContinuation = processedSwaps.some((p: any) => 
          p.recipient === e.address && p.tokenOut === tokenIn && input.registry[p.emitter].protocol === protocol
        );
        if (!isContinuation) result.totalVolumeUSD += usdIn;
        processedSwaps.push({ recipient: decoded.recipient.toLowerCase(), tokenOut, emitter: e.address });
      } else if (e.topic0 === FLASH_TOPIC) {
        const decoded = decodeFlash(e);
        const asset = decoded.asset.toLowerCase();
        const premium = convert(decoded.premium, asset, e, rebaseIndices, input);
        const usdFee = getUSD(premium, asset, input, e);
        const protocol = input.registry[e.address].protocol.toLowerCase();
        result.protocolFees[protocol] = (result.protocolFees[protocol] || 0n) + usdFee;
        result.totalFeesUSD += usdFee;
      }
    }
  }
  return result;
}

function validateInput(i: any) {
  if (!i.events || !Array.isArray(i.events) || !i.prices || !i.tokens || !i.registry) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
  for (const p of Object.values(i.prices)) if (typeof p !== 'bigint' || (p as bigint) < 0n) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
  for (const t of Object.values(i.tokens) as any) if (t.decimals < 0 || t.decimals > 77) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
}

function validateLayout(e: any) {
  const check = (len: number) => { if (e.data.length !== 2 + len * 64) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT); };
  if (e.topic0 === SWAP_TOPIC) { if (e.topics.length !== 4) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT); check(4); }
  else if (e.topic0 === FLASH_TOPIC) { if (e.topics.length !== 3) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT); check(3); }
  // Add others...
}

function resolveFrames(events: any[]): Map<string, boolean> {
  const status = new Map<string, boolean>();
  status.set('0x0000000000000000000000000000000000000000000000000000000000000000', true);
  const parentMap = new Map<string, string>();
  const frameSuccess = new Map<string, boolean>();

  for (const e of events) {
    if (e.topic0 === FRAME_TOPIC) {
      const fid = e.topics[1]; const pid = e.topics[2]; const succ = e.data.endsWith('1');
      if (frameSuccess.has(fid) || fid === pid) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
      frameSuccess.set(fid, succ); parentMap.set(fid, pid);
    }
  }

  const resolve = (f: string): boolean => {
    if (f === '0x0000000000000000000000000000000000000000000000000000000000000000') return true;
    if (status.has(f)) return status.get(f)!;
    const parent = parentMap.get(f) ?? '0x0000000000000000000000000000000000000000000000000000000000000000';
    const res = (frameSuccess.get(f) ?? true) && resolve(parent);
    status.set(f, res);
    return res;
  };

  for (const f of frameSuccess.keys()) resolve(f);
  return status;
}

function decodeSwap(e: any) {
  return { tokenIn: '0x' + e.topics[1].slice(26), tokenOut: '0x' + e.topics[2].slice(26), recipient: '0x' + e.topics[3].slice(26), amountIn: hexToBigInt(e.data.slice(2, 66)), amountOut: hexToBigInt(e.data.slice(66, 130)), feeAmount: hexToBigInt(e.data.slice(130, 194)) };
}

function decodeFlash(e: any) {
  return { asset: '0x' + e.topics[2].slice(26), amount: hexToBigInt(e.data.slice(2, 66)), premium: hexToBigInt(e.data.slice(66, 130)) };
}

function getRebaseIndices(events: any[], status: Map<string, boolean>) {
  const m = new Map<string, bigint>();
  for (const e of events.filter(ev => ev.topic0 === REBASE_TOPIC)) {
    if (status.get(e.frameId ?? '0x00...')) m.set(e.topics[1], hexToBigInt(e.data.slice(2, 66)));
  }
  return m;
}

function convert(amt: bigint, token: string, e: any, indices: Map<string, bigint>, input: AdapterInput): bigint {
  const meta = input.tokens[token];
  if (!meta?.rebasing) return amt;
  const idx = indices.get(token);
  if (idx === undefined) throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX);
  return (amt * idx) / (10n ** 27n);
}

function getUSD(amt: bigint, token: string, input: AdapterInput, e: any): bigint {
  const p = input.prices[token];
  const meta = input.tokens[token];
  if (p === undefined) throw new AdapterValidationError(ErrorCode.MISSING_PRICE);
  if (!meta) throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META);
  return (amt * p) / (10n ** BigInt(meta.decimals));
}
