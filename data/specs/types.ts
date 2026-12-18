import type { AdapterResult, TokenMeta, ContractMeta } from '../../src/types.js';
import type { ErrorCode } from '../../src/errors.js';

export type ExpectedResult = AdapterResult | { throws: ErrorCode };

export interface HumanSwap {
  kind: 'Swap';
  tx: string;
  logIndex: number;
  blockNumber?: number;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId?: string;
  removed?: boolean;
}

export interface HumanFlashLoan {
  kind: 'FlashLoan';
  tx: string;
  logIndex: number;
  blockNumber?: number;
  pool: string;
  receiver: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId?: string;
  removed?: boolean;
}

export interface HumanRebaseIndex {
  kind: 'RebaseIndex';
  tx: string;
  logIndex: number;
  blockNumber?: number;
  emitter: string;
  token: string;
  index: bigint;
  frameId?: string;
  removed?: boolean;
}

export interface HumanFrameResult {
  kind: 'FrameResult';
  tx: string;
  logIndex: number;
  blockNumber?: number;
  emitter: string;
  frameId: string;
  parentFrameId: string;
  success: boolean;
  removed?: boolean;
}

// A raw noise event (unknown topic0 or unregistered emitter) — already ABI-encoded
export interface HumanNoise {
  kind: 'noise';
  tx: string;
  logIndex: number;
  blockNumber?: number;
  address: string;
  topics: string[];
  data?: string;
  removed?: boolean;
}

export type HumanEvent =
  | HumanSwap
  | HumanFlashLoan
  | HumanRebaseIndex
  | HumanFrameResult
  | HumanNoise;

export interface HumanInput {
  events: HumanEvent[];
  prices: Record<string, bigint>;
  tokens: Record<string, TokenMeta>;
  registry: Record<string, ContractMeta>;
}

export interface FixtureCase {
  name: string;
  description: string;
  category: string;
  tags: string[];
  input: HumanInput;
  expected: ExpectedResult;
}

export interface FixtureCollection {
  name: string;
  description: string;
  cases: FixtureCase[];
}
