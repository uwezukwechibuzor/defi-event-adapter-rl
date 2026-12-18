import { toEventSelector } from 'viem';
import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const SWAP_TOPIC = toEventSelector(
  'Swap(address,address,uint24,bytes32,bytes32,uint24,bytes32,bytes32)'
);

const MASK128 = (1n << 128n) - 1n;

function unpack(word: string): { amountX: bigint; amountY: bigint } {
  const v = BigInt(word);
  return { amountX: v & MASK128, amountY: v >> 128n };
}

interface TraderJoePoolMeta {
  protocol: string;
  kind: string;
  tokenX: string;
  tokenY: string;
  feeBps: number;
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  if (!events || !prices || !tokens || !registry) {
    throw new AdapterValidationError('INVALID_INPUT', 'Missing required input fields');
  }

  // Deduplicate events by txHash + logIndex
  const seenEvents = new Map<string, RawEvent>();
  for (const event of events) {
    if (event.removed) {
      continue;
    }
    const key = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(key)) {
      const existing = seenEvents.get(key)!;
      // Check for conflict (same txHash+logIndex but different data/topics)
      if (
        existing.address.toLowerCase() !== event.address.toLowerCase() ||
        existing.data !== event.data ||
        existing.topics.join(',') !== event.topics.join(',')
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'Conflicting duplicate event found', { key });
      }
      continue;
    }
    seenEvents.set(key, event);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  for (const event of seenEvents.values()) {
    const emitter = event.address.toLowerCase();
    const contractMeta = registry[emitter];
    if (!contractMeta || contractMeta.protocol !== 'traderjoe-v2' || contractMeta.kind !== 'dex-pool') {
      continue;
    }

    if (!event.topics || event.topics.length === 0 || event.topics[0].toLowerCase() !== SWAP_TOPIC.toLowerCase()) {
      continue;
    }

    const poolMeta = contractMeta as unknown as TraderJoePoolMeta;
    const tokenX = poolMeta.tokenX.toLowerCase();
    const tokenY = poolMeta.tokenY.toLowerCase();

    // Data layout:
    // word 0 (offset 0): id
    // word 1 (offset 32): amountsIn
    // word 2 (offset 64): amountsOut
    // word 3 (offset 96): volatilityAccumulator
    // word 4 (offset 128): totalFees
    // word 5 (offset 160): protocolFees
    const data = event.data;
    if (!data || data.startsWith('0x') && data.length < 2 + 192 * 2) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Event data too short for TraderJoe Swap event', { address: emitter });
    }

    const cleanData = data.startsWith('0x') ? data.slice(2) : data;
    const word1 = '0x' + cleanData.slice(64, 128); // amountsIn
    const word4 = '0x' + cleanData.slice(256, 320); // totalFees

    let amountsIn: { amountX: bigint; amountY: bigint };
    let totalFees: { amountX: bigint; amountY: bigint };
    try {
      amountsIn = unpack(word1);
      totalFees = unpack(word4);
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Failed to unpack bytes32 words in Swap event', { address: emitter });
    }

    // Determine tokenIn and input amount
    let tokenIn = '';
    let amountIn = 0n;
    let feeAmount = 0n;

    const hasX = amountsIn.amountX > 0n;
    const hasY = amountsIn.amountY > 0n;

    if (hasX && hasY) {
      // Both non-zero: sum contributions or take tokenX/tokenY appropriately. Usually one-hop has only one.
      // Per spec: "If both are non-zero, sum both contributions."
      // We process X then Y or handle them sequentially. Let's handle them as contributions.
      const legs = [
        { token: tokenX, amount: amountsIn.amountX, fee: totalFees.amountX },
        { token: tokenY, amount: amountsIn.amountY, fee: totalFees.amountY },
      ];

      for (const leg of legs) {
        if (leg.amount === 0n) continue;
        const curToken = leg.token;
        const curAmount = leg.amount;
        let curFee = leg.fee;

        if (curFee === 0n && poolMeta.feeBps) {
          curFee = (curAmount * BigInt(poolMeta.feeBps)) / 10_000n;
        }

        const price = prices[curToken];
        if (price === undefined) {
          throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${curToken}`, { token: curToken });
        }
        const meta = tokens[curToken];
        if (!meta || meta.decimals === undefined) {
          throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for token ${curToken}`, { token: curToken });
        }

        const decimals = BigInt(meta.decimals);
        const denom = 10n ** decimals;

        // floor per leg
        const volUSD = (curAmount * price) / denom;
        const feeUSD = (curFee * price) / denom;

        totalVolumeUSD += volUSD;
        totalFeesUSD += feeUSD;

        protocolFees['traderjoe-v2'] = (protocolFees['traderjoe-v2'] || 0n) + feeUSD;
        poolVolumes[emitter] = (poolVolumes[emitter] || 0n) + volUSD;
      }
      continue;
    } else if (hasX) {
      tokenIn = tokenX;
      amountIn = amountsIn.amountX;
      feeAmount = totalFees.amountX;
    } else if (hasY) {
      tokenIn = tokenY;
      amountIn = amountsIn.amountY;
      feeAmount = totalFees.amountY;
    } else {
      // Zero amount swap, ignore or zero volume
      continue;
    }

    if (feeAmount === 0n && poolMeta.feeBps) {
      feeAmount = (amountIn * BigInt(poolMeta.feeBps)) / 10_000n;
    }

    const price = prices[tokenIn];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${tokenIn}`, { token: tokenIn });
    }
    const meta = tokens[tokenIn];
    if (!meta || meta.decimals === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token metadata for token ${tokenIn}`, { token: tokenIn });
    }

    const decimals = BigInt(meta.decimals);
    const denom = 10n ** decimals;

    const volumeUSD = (amountIn * price) / denom;
    const feeUSD = (feeAmount * price) / denom;

    totalVolumeUSD += volumeUSD;
    totalFeesUSD += feeUSD;

    protocolFees['traderjoe-v2'] = (protocolFees['traderjoe-v2'] || 0n) + feeUSD;
    poolVolumes[emitter] = (poolVolumes[emitter] || 0n) + volumeUSD;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
