import { AdapterInput, AdapterResult, ErrorCode } from './types.js';
import { AdapterValidationError } from './errors.js';
import { keccak256, hexToBigInt, isHex, slice } from 'viem';

const SWAP_TOPIC = keccak256(Buffer.from("Swap(address,address,address,uint256,uint256,uint256,bytes32)"));
const FLASH_TOPIC = keccak256(Buffer.from("FlashLoan(address,address,uint256,uint256,bytes32)"));
const REBASE_TOPIC = keccak256(Buffer.from("RebaseIndex(address,uint256,bytes32)"));
const FRAME_TOPIC = keccak256(Buffer.from("FrameResult(bytes32,bytes32,bool)"));

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
    if (!input || !Array.isArray(input.events) || !input.prices || !input.tokens || !input.registry) {
        throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
    }

    const { events, prices, tokens, registry } = input;
    const normalizedPrices: Record<string, bigint> = {};
    for (const [k, v] of Object.entries(prices)) {
        if (typeof v !== 'bigint' || v < 0n) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
        normalizedPrices[k.toLowerCase()] = v;
    }
    const normalizedTokens: Record<string, { decimals: number, rebasing?: boolean }> = {};
    for (const [k, v] of Object.entries(tokens)) {
        if (typeof v.decimals !== 'number' || v.decimals < 0 || v.decimals > 77) throw new AdapterValidationError(ErrorCode.INVALID_INPUT);
        normalizedTokens[k.toLowerCase()] = v;
    }

    // 2. Drop removed & 3. Deduplicate
    const dedup: Record<string, any> = {};
    for (const e of events) {
        if (e.removed) continue;
        const key = `${e.transactionHash.toLowerCase()}:${e.logIndex}`;
        const normalized = { ...e, address: e.address.toLowerCase(), transactionHash: e.transactionHash.toLowerCase() };
        if (dedup[key] && JSON.stringify(dedup[key]) !== JSON.stringify(normalized)) throw new AdapterValidationError(ErrorCode.DUPLICATE_EVENT_CONFLICT);
        dedup[key] = normalized;
    }

    const txGroups: Record<string, any[]> = {};
    for (const e of Object.values(dedup)) {
        const reg = registry[e.address];
        if (!reg || ![SWAP_TOPIC, FLASH_TOPIC, REBASE_TOPIC, FRAME_TOPIC].includes(e.topics[0] as any)) continue;
        const valid = (e.topics[0] === SWAP_TOPIC && reg.kind === 'dex-pool') ||
                      (e.topics[0] === FLASH_TOPIC && reg.kind === 'lending-pool') ||
                      (e.topics[0] === REBASE_TOPIC) || (e.topics[0] === FRAME_TOPIC);
        if (!valid) continue;
        txGroups[e.transactionHash] = txGroups[e.transactionHash] || [];
        txGroups[e.transactionHash].push(e);
    }

    const totalVolumeUSD = { val: 0n };
    const totalFeesUSD = { val: 0n };
    const protocolFees: Record<string, bigint> = {};
    const poolVolumes: Record<string, bigint> = {};

    for (const txHash in txGroups) {
        const txEvents = txGroups[txHash].sort((a, b) => a.logIndex - b.logIndex);
        // Frame Resolution
        const frames: Record<string, { parent: string, success: boolean, exists: boolean }> = { "0x0000000000000000000000000000000000000000000000000000000000000000": { parent: "", success: true, exists: true } };
        const frameResults = txEvents.filter(e => e.topics[0] === FRAME_TOPIC);
        for (const fr of frameResults) {
            const fid = fr.topics[1]!;
            if (frames[fid]) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
            const parent = fr.topics[2]!;
            if (fid === parent) throw new AdapterValidationError(ErrorCode.INVALID_FRAME_GRAPH);
            frames[fid] = { parent, success: hexToBigInt(fr.data as any) === 1n, exists: true };
        }
        
        const isFrameSuccessful = (fid: string): boolean => {
            if (!frames[fid]) return true;
            if (!frames[fid].success) return false;
            return frames[fid].parent === "" ? true : isFrameSuccessful(frames[fid].parent);
        };

        // Execution
        let lastLeg: any = null;
        for (const e of txEvents) {
            if (e.topics[0] === FRAME_TOPIC) continue;
            const fid = (e.topics[0] === REBASE_TOPIC ? e.topics[2] : e.topics[4] || "0x0000000000000000000000000000000000000000000000000000000000000000") as string;
            if (!isFrameSuccessful(fid)) continue;

            if (e.topics[0] === SWAP_TOPIC) {
                const tokenIn = ("0x" + e.topics[1]!.slice(-40)).toLowerCase();
                const tokenOut = ("0x" + e.topics[2]!.slice(-40)).toLowerCase();
                const recipient = ("0x" + e.topics[3]!.slice(-40)).toLowerCase();
                const amountIn = hexToBigInt(slice(e.data as any, 0, 32));
                const feeAmount = hexToBigInt(slice(e.data as any, 64, 96));
                
                const protocol = registry[e.address].protocol.toLowerCase();
                protocolFees[protocol] = protocolFees[protocol] || 0n;
                poolVolumes[e.address.toLowerCase()] = poolVolumes[e.address.toLowerCase()] || 0n;

                const getUnderlying = (t: string, amt: bigint, idx: number): bigint => {
                    if (!normalizedTokens[t]?.rebasing) return amt;
                    const rIdx = txEvents.filter(ev => ev.topics[0] === REBASE_TOPIC && ev.topics[1] === t && ev.logIndex < idx).pop();
                    if (!rIdx) throw new AdapterValidationError(ErrorCode.MISSING_REBASE_INDEX);
                    return (amt * hexToBigInt(slice(rIdx.data as any, 0, 32))) / (10n ** 27n);
                };

                const uAmountIn = getUnderlying(tokenIn, amountIn, e.logIndex);
                const uFee = getUnderlying(tokenIn, feeAmount, e.logIndex);
                
                const pIn = normalizedPrices[tokenIn];
                if (pIn === undefined) throw new AdapterValidationError(ErrorCode.MISSING_PRICE);
                const dec = normalizedTokens[tokenIn]?.decimals;
                if (dec === undefined) throw new AdapterValidationError(ErrorCode.MISSING_TOKEN_META);
                
                const usdIn = (uAmountIn * pIn) / (10n ** BigInt(dec));
                const usdFee = (uFee * pIn) / (10n ** BigInt(dec));

                const isCont = lastLeg && lastLeg.recipient === e.address.toLowerCase() && 
                               registry[lastLeg.address].protocol === protocol && lastLeg.tokenOut === tokenIn;
                
                poolVolumes[e.address.toLowerCase()] += usdIn;
                if (!isCont) totalVolumeUSD.val += usdIn;
                totalFeesUSD.val += usdFee;
                protocolFees[protocol] += usdFee;
                lastLeg = { ...e, address: e.address.toLowerCase(), recipient, tokenOut };
            } else if (e.topics[0] === FLASH_TOPIC) {
                const asset = ("0x" + e.topics[2]!.slice(-40)).toLowerCase();
                const premium = hexToBigInt(slice(e.data as any, 32, 64));
                const uPrem = normalizedTokens[asset]?.rebasing ? (premium * hexToBigInt(slice(txEvents.filter(ev => ev.topics[0] === REBASE_TOPIC && ev.topics[1] === asset && ev.logIndex < e.logIndex).pop()!.data as any, 0, 32))) / (10n ** 27n) : premium;
                const p = normalizedPrices[asset];
                const dec = normalizedTokens[asset]?.decimals;
                if (p === undefined || dec === undefined) throw new AdapterValidationError(ErrorCode.MISSING_PRICE);
                const usdFee = (uPrem * p) / (10n ** BigInt(dec));
                const protocol = registry[e.address].protocol.toLowerCase();
                protocolFees[protocol] = (protocolFees[protocol] || 0n) + usdFee;
                totalFeesUSD.val += usdFee;
            }
        }
    }

    return { totalVolumeUSD: totalVolumeUSD.val, totalFeesUSD: totalFeesUSD.val, protocolFees, poolVolumes };
}
