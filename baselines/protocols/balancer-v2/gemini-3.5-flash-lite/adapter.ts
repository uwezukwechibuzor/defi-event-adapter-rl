import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const SWAP_TOPIC0 = '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b';
const FLASH_LOAN_TOPIC0 = '0x0d7d75e01ab95780d3cd1c8ec0dd6c2ce19e3a20427eec8bf53283b6fb8e95f0';
const VAULT_ADDRESS = '0xba12222222228d8ba445958a75a0704d566bf2c8';

function parseBigIntRegistryValue(val: any): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' || typeof val === 'string') {
    if (typeof val === 'string' && val.startsWith('bigint:')) {
      return BigInt(val.slice(7));
    }
    return BigInt(val);
  }
  throw new AdapterValidationError('INVALID_INPUT', `Invalid registry value: ${val}`);
}

function poolAddressFromId(poolId: string): string {
  if (!poolId || poolId.length < 42) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid poolId: ${poolId}`);
  }
  return ('0x' + poolId.slice(2, 42)).toLowerCase();
}

function parseAddressFromTopic(topic: string): string {
  if (!topic || topic.length < 66) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Invalid address topic: ${topic}`);
  }
  return ('0x' + topic.slice(26)).toLowerCase();
}

function decodeUint256(data: string, offset: number): bigint {
  const start = 2 + offset * 2;
  const end = start + 64;
  if (data.length < end) {
    throw new AdapterValidationError('MALFORMED_EVENT', `Data too short for decoding at offset ${offset}`);
  }
  return BigInt('0x' + data.slice(start, end));
}

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFees: Record<string, bigint> = {};
  const poolVolumes: Record<string, bigint> = {};

  // Deduplicate events by txHash + logIndex
  const seenEvents = new Set<string>();

  for (const event of events) {
    if (event.removed) continue;

    const eventKey = `${event.txHash.toLowerCase()}-${event.logIndex}`;
    if (seenEvents.has(eventKey)) {
      throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Duplicate event detected: ${eventKey}`);
    }
    seenEvents.add(eventKey);

    // Filter by Vault address
    if (event.address.toLowerCase() !== VAULT_ADDRESS) {
      continue;
    }

    if (event.topics.length === 0) continue;
    const topic0 = event.topics[0].toLowerCase();

    if (topic0 === SWAP_TOPIC0) {
      if (event.topics.length < 4) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'Swap event missing topics');
      }

      const poolId = event.topics[1];
      const poolAddress = poolAddressFromId(poolId);
      const contractMeta = registry[poolAddress];

      if (!contractMeta) {
        // Unknown pool
        continue;
      }

      const protocol = contractMeta.protocol;

      const tokenIn = parseAddressFromTopic(event.topics[2]);
      const tokenOut = parseAddressFromTopic(event.topics[3]);

      const amountIn = decodeUint256(event.data, 0);

      // Validate token meta and prices
      const tokenInMeta = tokens[tokenIn];
      if (!tokenInMeta) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${tokenIn}`);
      }
      const priceIn = prices[tokenIn];
      if (priceIn === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${tokenIn}`);
      }

      if (tokenInMeta.decimals < 0 || tokenInMeta.decimals > 77) {
        throw new AdapterValidationError('INVALID_INPUT', `Invalid decimals for ${tokenIn}`);
      }

      // Calculate volume USD with floor rounding per leg
      // volumeUSD = amountIn * prices[tokenIn] / 10n ** decimals
      const divisorIn = 10n ** BigInt(tokenInMeta.decimals);
      const volumeUSD = (amountIn * priceIn) / divisorIn;

      totalVolumeUSD += volumeUSD;
      poolVolumes[poolAddress] = (poolVolumes[poolAddress] || 0n) + volumeUSD;

      // Calculate swap fee
      // registry contains swapFeePercentage
      const rawFeePercentage = (registry[poolAddress] as any).swapFeePercentage;
      if (rawFeePercentage === undefined) {
        throw new AdapterValidationError('INVALID_INPUT', `Missing swapFeePercentage for pool ${poolAddress}`);
      }
      const swapFeePercentage = parseBigIntRegistryValue(rawFeePercentage);

      const feeAmount = (amountIn * swapFeePercentage) / 10n ** 18n;
      const feeUSD = (feeAmount * priceIn) / divisorIn;

      totalFeesUSD += feeUSD;
      protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;

    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      if (event.topics.length < 3) {
        throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan event missing topics');
      }

      const token = parseAddressFromTopic(event.topics[2]);
      // data: amount (0), feeAmount (32)
      const feeAmount = decodeUint256(event.data, 32);

      const tokenMeta = tokens[token];
      if (!tokenMeta) {
        throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for ${token}`);
      }
      const price = prices[token];
      if (price === undefined) {
        throw new AdapterValidationError('MISSING_PRICE', `Missing price for ${token}`);
      }

      if (tokenMeta.decimals < 0 || tokenMeta.decimals > 77) {
        throw new AdapterValidationError('INVALID_INPUT', `Invalid decimals for ${token}`);
      }

      const divisor = 10n ** BigInt(tokenMeta.decimals);
      const feeUSD = (feeAmount * price) / divisor;

      totalFeesUSD += feeUSD;
      // Flash loans are from Vault, usually attributed to protocol balancer-v2 or similar from vault registry, 
      // but SPEC says: "protocolFees — { "balancer-v2": totalFeesUSD }", let's check vault registry or assign to balancer-v2.
      // Wait, let's look up protocol from vault or default to 'balancer-v2' if vault is in registry, or registry[VAULT_ADDRESS]?.protocol
      const vaultMeta = registry[VAULT_ADDRESS];
      const protocol = vaultMeta ? vaultMeta.protocol : 'balancer-v2';

      protocolFees[protocol] = (protocolFees[protocol] || 0n) + feeUSD;
    }
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
