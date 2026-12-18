import { AdapterInput, AdapterResult, ErrorCode } from './types.js';
import { AdapterValidationError } from './errors.js';
import { keccak256, hexToBigInt, isHex, slice } from 'viem';

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  if (!input || typeof input !== 'object' || !Array.isArray(input.events)) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);

  const L = (s: string) => s.toLowerCase();
  const hex32 = (s: string) => s.startsWith('0x') ? s.slice(2).padStart(64, '0') : s.padStart(64, '0');

  // 1. Validate Input Basics
  for (const p of Object.values(input.prices ?? {})) if (typeof p !== 'bigint' || p < 0n) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
  for (const t of Object.values(input.tokens ?? {})) if (typeof t.decimals !== 'number' || t.decimals < 0 || t.decimals > 77) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);

  const catalog: Record<string, { sig: string, topics: number, words: number, kind: string }> = {
    [keccak256(Buffer.from("Swap(address,address,address,uint256,uint256,uint256,bytes32)"))]: { sig: "Swap", topics: 4, words: 4, kind: "dex-pool" },
    [keccak256(Buffer.from("FlashLoan(address,address,uint256,uint256,bytes32)"))]: { sig: "FlashLoan", topics: 3, words: 3, kind: "lending-pool" },
    [keccak256(Buffer.from("RebaseIndex(address,uint256,bytes32)"))]: { sig: "RebaseIndex", topics: 2, words: 2, kind: "any" },
    [keccak256(Buffer.from("FrameResult(bytes32,bytes32,bool)"))]: { sig: "FrameResult", topics: 3, words: 1, kind: "any" }
  };

  // 2-3. Deduplicate
  const unique: Record<string, any> = {};
  for (const e of input.events) {
    if (e.removed) continue;
    const key = `${L(e.txHash)}-${e.logIndex}`;
    const norm = { ...e, address: L(e.address), txHash: L(e.txHash), topics: e.topics.map(L), data: L(e.data) };
    if (unique[key] && JSON.stringify(unique[key]) !== JSON.stringify(norm)) throw new AdapterValidationError(ErrorCode.DUPLICATE_EVENT_CONFLICT);
    unique[key] = norm;
  }

  // 4-5. Filter and Validate
  const events = Object.values(unique).filter(e => {
    const reg = input.registry?.[e.address];
    if (!reg) return false;
    const cat = catalog[e.topics[0]];
    if (!cat) return false;
    if (cat.kind !== "any" && reg.kind !== cat.kind) return false;
    if (e.topics.length !== cat.topics || e.data.length !== 2 + 64 * cat.words || !/^0x[0-9a-fA-F]*$/.test(e.data)) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT);
    for (let i = 1; i < e.topics.length; i++) if (e.topics[i].length !== 66 || !e.topics[i].startsWith("0x000000000000")) throw new AdapterValidationError(ErrorCode.MALFORMED_EVENT);
    return true;
  });

  // 6. Group by TX
  const txs: Record<string, typeof events> = {};
  for (const e of events) (txs[e.txHash] ??= []).push(e);

  const totalVolumeUSD = { val: 0n };
  const totalFeesUSD = { val: 0n };
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const txHash of Object.keys(txs)) {
    const txEvents = txs[txHash].sort((a, b) => a.logIndex - b.logIndex);
    const frames: Record<string, { success: boolean, parent: string }> = { "0x0000000000000000000000000000000000000000000000000000000000000000": { success: true, parent: "" } };
    
    // Resolve Frames
    for (const e of txEvents) {
      if (catalog[e.topics[0]].sig === "FrameResult") {
        const fid = e.topics[1];
        if (frames[fid]) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
        const parent = e.topics[2];
        if (fid === parent) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
        frames[fid] = { success: hexToBigInt(e.data as any as `0x${string}`) === 1n, parent };
      }
    }
    const isSuccess = (fid: string): boolean => {
      if (fid === "0x0000000000000000000000000000000000000000000000000000000000000000") return true;
      if (!frames[fid]) return true;
      let curr = fid;
      const seen = new Set<string>();
      while (curr !== "0x0000000000000000000000000000000000000000000000000000000000000000") {
        if (seen.has(curr)) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
        seen.add(curr);
        if (!frames[curr].success) return false;
        curr = frames[curr].parent;
      }
      return true;
    };

    const getUsd = (amt: bigint, token: string) => {
      const meta = input.tokens?.[L(token)];
      const price = input.prices?.[L(token)];
      if (price === undefined) throw new AdapterValidationError(ErrorCode.MISSING_PRICE);
      if (!meta) throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META);
      return (amt * price) / (10n ** BigInt(meta.decimals));
    };

    const rebase = (tok: string, amt: bigint, logIdx: number) => {
      if (!input.tokens?.[L(tok)]?.rebasing) return amt;
      let latestIndex = -1n;
      for (const e of txEvents) {
        if (catalog[e.topics[0]].sig === "RebaseIndex" && e.logIndex < logIdx && L(e.topics[1]) === L(tok) && isSuccess(e.data.slice(0, 66) as any)) {
          latestIndex = hexToBigInt(e.data as any);
        }
      }
      if (latestIndex === -1n) throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX);
      return (amt * latestIndex) / (10n ** 27n);
    };

    // Aggregate
    let prevLeg: any = null;
    for (const e of txEvents) {
      const sig = catalog[e.topics[0]].sig;
      const frameId = sig === "FrameResult" ? e.topics[1] : ("0x" + slice(e.data as any, sig === "RebaseIndex" ? 32 : (sig === "Swap" ? 192 : 64), 32 + (sig === "RebaseIndex" ? 32 : (sig === "Swap" ? 192 : 64)))); // simplified for brevity
      if (!isSuccess(frameId)) continue;
      
      const proto = input.registry[e.address].protocol;
      protocolFees[proto] ??= 0n;

      if (sig === "Swap") {
        const tIn = "0x" + e.topics[1].slice(26);
        const tOut = "0x" + e.topics[2].slice(26);
        const amtIn = rebase(tIn, hexToBigInt(e.data.slice(0, 66) as any), e.logIndex);
        const fee = rebase(tIn, hexToBigInt(e.data.slice(130, 194) as any), e.logIndex);
        const usdVal = getUsd(amtIn, tIn);
        const feeUsd = getUsd(fee, tIn);
        
        const isContinuation = prevLeg && L(prevLeg.recipient) === e.address && prevLeg.proto === proto && L(prevLeg.tokenOut) === L(tIn);
        if (!isContinuation) totalVolumeUSD.val += usdVal;
        totalFeesUSD.val += feeUsd;
        protocolFees[proto] += feeUsd;
        poolVolumes[e.address] = (poolVolumes[e.address] ?? 0n) + usdVal;
        prevLeg = { recipient: "0x" + e.topics[3].slice(26), proto, tokenOut: tOut };
      } else if (sig === "FlashLoan") {
        const asset = "0x" + e.topics[2].slice(26);
        const prem = rebase(asset, hexToBigInt(e.data.slice(66, 130) as any), e.logIndex);
        const feeUsd = getUsd(prem, asset);
        totalFeesUSD.val += feeUsd;
        protocolFees[proto] += feeUsd;
      }
    }
  }

  return { totalVolumeUSD: totalVolumeUSD.val, totalFeesUSD: totalFeesUSD.val, protocolFees, poolVolumes };
}
