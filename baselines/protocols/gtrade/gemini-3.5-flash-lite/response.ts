import { AdapterInput, AdapterResult, RawEvent } from './types';
import { AdapterValidationError } from './errors';

const DIAMOND_ADDRESS = '0xff162c694eaa571f685030649814282ea457f169';

const COLLATERALS: Record<number, string> = {
  1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
  2: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
};

const FEE_TOPICS = new Set([
  '0xeb561f0609b402569e8a7e8fe9d4f408b92c96fb83001b2cd78fd55c29bbbac3', // GovFeeCharged
  '0xfe4ab97508a97bb85ad1e2680662e58549e51982d965eed4ef6d7fcd4cc4295f', // GTokenFeeCharged
  '0x8e4c272f039ef17bb8cb5a5bc5d6f0cebf9c5037dceae9528bb05b0c4f5a7b80', // GnsStakingFeeCharged
  '0x9460073dee9bbc6b4566aae39b3ec7308696e65ec5d376434076d72afabe3eba', // TriggerFeeCharged
  '0x264425c9f39f6b517f96e5447a9347098bfbe112753fada5068de9fdf6d5168c', // ReferralFeeCharged
]);

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const { events, prices, tokens, registry } = input;

  let totalFeesUSD = 0n;

  for (const event of events) {
    if (event.removed) {
      continue;
    }

    const emitter = event.address.toLowerCase();
    if (emitter !== DIAMOND_ADDRESS) {
      continue;
    }

    const topic0 = event.topics[0]?.toLowerCase();
    if (!topic0 || !FEE_TOPICS.has(topic0)) {
      continue;
    }

    const contractMeta = registry[emitter] || registry[DIAMOND_ADDRESS];
    if (!contractMeta || contractMeta.protocol !== 'gtrade') {
      continue;
    }

    const topic2 = event.topics[2];
    if (!topic2) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Missing collateralIndex in topics[2]');
    }

    let collateralIndex: number;
    try {
      collateralIndex = Number(BigInt(topic2));
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid collateralIndex format in topics[2]');
    }

    if (collateralIndex <= 0 || collateralIndex >= 3) {
      throw new AdapterValidationError('MALFORMED_EVENT', `collateralIndex out of range: ${collateralIndex}`);
    }

    const token = COLLATERALS[collateralIndex];
    if (!token) {
      throw new AdapterValidationError('MALFORMED_EVENT', `No collateral mapped for index ${collateralIndex}`);
    }

    const data = event.data;
    if (!data || data.length < 66) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Missing or invalid data word for amountCollateral');
    }

    let amountCollateral: bigint;
    try {
      amountCollateral = BigInt(data);
    } catch {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Invalid amountCollateral hex data');
    }

    const price = prices[token];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${token}`);
    }

    const tokenMeta = tokens[token];
    if (!tokenMeta || tokenMeta.decimals === undefined) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing metadata or decimals for token ${token}`);
    }

    const decimals = BigInt(tokenMeta.decimals);
    const divisor = 10n ** decimals;

    // feeUSD = amountCollateral * prices[token] / 10n ** decimals
    const feeUSD = (amountCollateral * price) / divisor;

    totalFeesUSD += feeUSD;
  }

  return {
    totalVolumeUSD: 0n,
    totalFeesUSD,
    protocolFees: {
      gtrade: totalFeesUSD,
    },
    poolVolumes: {},
  };
}
