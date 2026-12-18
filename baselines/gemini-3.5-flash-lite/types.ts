/** A raw EVM log as returned by eth_getLogs / a trace-derived indexer. */
export interface RawEvent {
  txHash: string;      // 0x + 64 hex, any case
  logIndex: number;    // non-negative integer, unique per tx
  address: string;     // emitter, 0x + 40 hex, any case
  topics: string[];    // each 0x + 64 hex; topics[0] = event selector
  data: string;        // 0x + 64*k hex (ABI-encoded non-indexed params)
  blockNumber: number; // non-negative integer
  removed: boolean;    // true = log was reorged out; must be ignored
}

/** Internal decoded representation of one counted swap leg (exported for tests/tools). */
export interface DecodedSwap {
  protocol: string;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;    // underlying units (after rebase conversion)
  amountOut: bigint;
  feeAmount: bigint;   // denominated in tokenIn
  isFlashLoan: boolean;
  isInternal: boolean; // true = continuation leg of a same-protocol multi-hop route
  success: boolean;    // effective frame success
  timestamp: number;   // blockNumber is used as a stand-in; no clock access
}

export interface AdapterResult {
  totalVolumeUSD: bigint;               // USD * 1e18
  totalFeesUSD: bigint;                 // USD * 1e18
  protocolFees: Record<string, bigint>; // protocol id → USD * 1e18
  poolVolumes: Record<string, bigint>;  // lowercase pool address → USD * 1e18
}

export interface TokenMeta {
  decimals: number;    // integer 0..77
  rebasing?: boolean;  // true → event amounts are SHARES (see SPEC §5)
}

export type ContractKind = 'dex-pool' | 'lending-pool';

export interface ContractMeta {
  protocol: string;    // e.g. "uniswap-v3", "aave-v3"; non-empty, lowercase [a-z0-9-]
  kind: ContractKind;
}

export interface AdapterInput {
  events: RawEvent[];
  prices: Record<string, bigint>;        // token → USD per 1 whole token, 1e18-scaled
  tokens: Record<string, TokenMeta>;     // token → metadata
  registry: Record<string, ContractMeta>;// emitter address → metadata (unknown emitters are ignored)
}
