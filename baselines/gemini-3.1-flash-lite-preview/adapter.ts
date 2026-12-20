import { AdapterInput, AdapterResult, ErrorCode } from './types.js';
import { AdapterValidationError } from './errors.js';
import { keccak256, hexToBigInt, isHex, padHex, getAddress } from 'viem';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || typeof input !== 'object' || !Array.isArray(input.events)) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
  for (const t in input.tokens) if (input.tokens[t].decimals < 0 || input.tokens[t].decimals > 77) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);

  const swapTopic = keccak256(Buffer.from("Swap(address,address,address,uint256,uint256,uint256,bytes32)"));
  const flashTopic = keccak256(Buffer.from("FlashLoan(address,address,uint256,uint256,bytes32)"));
  const rebaseTopic = keccak256(Buffer.from("RebaseIndex(address,uint256,bytes32)"));
  const frameTopic = keccak256(Buffer.from("FrameResult(bytes32,bytes32,bool)"));

  const normalized: Map<string, any> = new Map();
  for (const e of input.events) {
    if (e.removed) continue;
    const key = `${e.transactionHash.toLowerCase()}-${e.logIndex}`;
    const entry = { ...e, transactionHash: e.transactionHash.toLowerCase(), address: e.address.toLowerCase() };
    if (normalized.has(key)) {
      const prev = normalized.get(key);
      if (JSON.stringify(prev) !== JSON.stringify(entry)) throw new AdapterValidationError(ErrorCode.DUPLICATE_EVENT_CONFLICT);
    }
    normalized.set(key, entry);
  }

  const events = Array.from(normalized.values()).filter(e => {
    const reg = input.registry[e.address];
    if (!reg) return false;
    const t0 = e.topics[0];
    if (t0 === swapTopic && reg.kind === 'dex-pool') return true;
    if (t0 === flashTopic && reg.kind === 'lending-pool') return true;
    if (t0 === rebaseTopic) return true;
    if (t0 === frameTopic) return true;
    return false;
  });

  const txGroups: Record<string, any[]> = {};
  for (const e of events) {
    (txGroups[e.transactionHash] ||= []).push(e);
    if (e.topics.length !== (e.topics[0] === swapTopic ? 4 : e.topics[0] === flashTopic ? 3 : e.topics[0] === rebaseTopic ? 2 : 3)) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT);
    if (!e.data.startsWith('0x') || (e.data.length - 2) % 64 !== 0) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT);
  }

  const result: AdapterResult = { totalVolumeUSD: 0n, totalFeesUSD: 0n, protocolFees: {}, poolVolumes: {} };

  for (const txHash in txGroups) {
    const txEvents = txGroups[txHash].sort((a, b) => a.logIndex - b.logIndex);
    const frameResults: Record<string, { parent: string, success: boolean }> = { ["0x" + "0".repeat(64)]: { parent: "", success: true } };
    
    for (const e of txEvents) {
      if (e.topics[0] === frameTopic) {
        const fid = e.topics[1], pid = e.topics[2];
        if (fid === pid || frameResults[fid]) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
        frameResults[fid] = { parent: pid, success: e.data === "0x" + "0".repeat(63) + "1" };
      }
    }

    const isSuccess = (fid: string): boolean => {
      if (fid === "0x" + "0".repeat(64)) return true;
      const res = frameResults[fid];
      if (!res) return true;
      return res.success && isSuccess(res.parent);
    };

    const getUnderlying = (token: string, amount: bigint, logIdx: number): bigint => {
      const meta = input.tokens[token.toLowerCase()];
      if (!meta) throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META);
      if (!meta.rebasing) return amount;
      const idxEvent = txEvents.filter(e => e.topics[0] === rebaseTopic && e.topics[1].toLowerCase() === token.toLowerCase() && e.logIndex < logIdx && isSuccess(e.topics[2])).pop();
      if (!idxEvent) throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX);
      return (amount * hexToBigInt(idxEvent.data.slice(0, 66))) / (10n ** 27n);
    };

    const usd = (amount: bigint, token: string): bigint => {
      const meta = input.tokens[token.toLowerCase()];
      const price = input.prices[token.toLowerCase()];
      if (price === undefined) throw new AdapterValidationError(ErrorCode.MISSING_PRICE);
      if (!meta) throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META);
      return (amount * price) / (10n ** BigInt(meta.decimals));
    };

    let lastSwap: any = null;
    for (const e of txEvents) {
      const fid = e.topics[e.topics.length - 1];
      if (!isSuccess(fid)) continue;

      if (e.topics[0] === swapTopic) {
        const tokenIn = "0x" + e.topics[1].slice(-40);
        const tokenOut = "0x" + e.topics[2].slice(-40);
        const amountIn = getUnderlying(tokenIn, hexToBigInt("0x" + e.data.slice(2, 66)), e.logIndex);
        const feeAmount = getUnderlying(tokenIn, hexToBigInt("0x" + e.data.slice(130, 194)), e.logIndex);
        const protocol = input.registry[e.address].protocol;
        
        result.protocolFees[protocol] ||= 0n;
        result.poolVolumes[e.address] ||= 0n;
        
        const usdIn = usd(amountIn, tokenIn);
        const feeUsd = usd(feeAmount, tokenIn);
        
        result.poolVolumes[e.address] += usdIn;
        result.protocolFees[protocol] += feeUsd;
        result.totalFeesUSD += feeUsd;

        const isContinuation = lastSwap && lastSwap.recipient.toLowerCase() === e.address && 
          input.registry[lastSwap.address].protocol === protocol && lastSwap.tokenOut.toLowerCase() === tokenIn.toLowerCase();
        
        if (!isContinuation) result.totalVolumeUSD += usdIn;
        lastSwap = { ...e, tokenIn, tokenOut, recipient: "0x" + e.topics[3].slice(-40) };
      } else if (e.topics[0] === flashTopic) {
        const asset = "0x" + e.topics[2].slice(-40);
        const premium = getUnderlying(asset, hexToBigInt("0x" + e.data.slice(66, 130)), e.logIndex);
        const feeUsd = usd(premium, asset);
        const protocol = input.registry[e.address].protocol;
        result.protocolFees[protocol] ||= 0n;
        result.protocolFees[protocol] += feeUsd;
        result.totalFeesUSD += feeUsd;
      }
    }
  }
  return result;
}
