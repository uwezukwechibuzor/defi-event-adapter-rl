import { keccak256, toHex } from 'viem';

// Token addresses (checksummed mainnet-like)
export const WETH  = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
export const USDC  = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
export const DAI   = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
export const WBTC  = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599';
export const STETH = '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84'; // rebasing stETH-like

// Pool / lending addresses
export const UNI_V3_POOL_A   = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';
export const UNI_V3_POOL_B   = '0x8f8EF111B67C04Eb1641f5ff19EE54Cda062f163';
export const CURVE_POOL_C    = '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7';
export const AAVE_V3_LENDING = '0x7d2768dE32b0b80b7a3454c06BdAc94A69DDc7A9';

// A generic recipient address used in fixtures
export const RECIPIENT = '0xd3CdA913deB6f4967b2Ef3AA68f5A843AFedC06B';

// The root/null frame (always succeeds)
export const ZERO_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

// Token decimals
export const DECIMALS: Record<string, number> = {
  [WETH.toLowerCase()]:  18,
  [USDC.toLowerCase()]:   6,
  [DAI.toLowerCase()]:   18,
  [WBTC.toLowerCase()]:   8,
  [STETH.toLowerCase()]: 18,
};

/** Deterministic tx hash: keccak256 of "fixtureName:txLabel" @see PROMPTS §1.3 */
export function txHash(fixtureName: string, txLabel: string): string {
  return keccak256(toHex(`${fixtureName}:${txLabel}`));
}
