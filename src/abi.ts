import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { RawEvent } from './types.js';
import type { ContractMeta } from './types.js';

// @see SPEC.md §2
export const SIGNATURES = {
  Swap: 'Swap(address,address,address,uint256,uint256,uint256,bytes32)',
  FlashLoan: 'FlashLoan(address,address,uint256,uint256,bytes32)',
  RebaseIndex: 'RebaseIndex(address,uint256,bytes32)',
  FrameResult: 'FrameResult(bytes32,bytes32,bool)',
} as const;

// Hardcoded topic0 hex strings — verified by tests/unit/abi.test.ts
export const TOPIC0 = {
  Swap:        '0x4107b1eb90d4f9413b3458eb8d0d469d260bff5a7aae2fce1946366df8730226',
  FlashLoan:   '0x39cf34d60cf3d4fd4cf7d265ef5398e0456f88e95d55da5595967f2d3a038e43',
  RebaseIndex: '0x766919a6ecf3211e5e8e63e989527c1027896e03e9b79f383367c48e298e2ee3',
  FrameResult: '0xe75d205da2a6dc12b9e0e3ef9f98f972a3542da6e5e4f8f9e59c3b922f587f8b',
} as const;

export type Topic0Value = (typeof TOPIC0)[keyof typeof TOPIC0];

export type DecodedAbiEvent =
  | {
      kind: 'Swap';
      txHash: string;
      logIndex: number;
      blockNumber: number;
      pool: string;
      protocol: string;
      tokenIn: string;
      tokenOut: string;
      recipient: string;
      amountIn: bigint;
      amountOut: bigint;
      feeAmount: bigint;
      frameId: string;
    }
  | {
      kind: 'FlashLoan';
      txHash: string;
      logIndex: number;
      blockNumber: number;
      pool: string;
      protocol: string;
      receiver: string;
      asset: string;
      amount: bigint;
      premium: bigint;
      frameId: string;
    }
  | {
      kind: 'RebaseIndex';
      txHash: string;
      logIndex: number;
      blockNumber: number;
      emitter: string;
      token: string;
      index: bigint;
      frameId: string;
    }
  | {
      kind: 'FrameResult';
      txHash: string;
      logIndex: number;
      blockNumber: number;
      emitter: string;
      frameId: string;
      parentFrameId: string;
      success: boolean;
    };

// Reads the i-th 32-byte word (0-indexed) from ABI-encoded data as a bigint.
// data must be lowercase "0x" + 64*k hex chars.
export function readWord(data: string, i: number): bigint {
  const start = 2 + i * 64;
  const wordHex = data.slice(start, start + 64);
  return BigInt('0x' + wordHex);
}

// Reads the i-th 32-byte word as a "0x" + 64 hex char bytes32 value.
export function wordToBytes32(data: string, i: number): string {
  const start = 2 + i * 64;
  return '0x' + data.slice(start, start + 64);
}

// Reads the i-th 32-byte word as a boolean. Throws MALFORMED_EVENT if not 0 or 1.
export function wordToBool(
  data: string,
  i: number,
  txHash: string,
  logIndex: number,
): boolean {
  const word = readWord(data, i);
  if (word !== 0n && word !== 1n) {
    throw new AdapterValidationError(
      'MALFORMED_EVENT',
      `bool word at index ${i} is not 0 or 1 in ${txHash}:${logIndex}`,
      { txHash, logIndex },
    );
  }
  return word === 1n;
}

// Extracts a 20-byte address from a 32-byte topic. The high 12 bytes must be zero.
// topic must be lowercase "0x" + 64 hex chars.
export function topicToAddress(
  topic: string | undefined,
  txHash: string,
  logIndex: number,
): string {
  if (topic === undefined || topic.length !== 66) {
    throw new AdapterValidationError(
      'MALFORMED_EVENT',
      `invalid topic length in ${txHash}:${logIndex}`,
      { txHash, logIndex },
    );
  }
  const high = topic.slice(2, 26);
  if (!/^0{24}$/.test(high)) {
    throw new AdapterValidationError(
      'MALFORMED_EVENT',
      `non-zero padding in address topic in ${txHash}:${logIndex}`,
      { txHash, logIndex },
    );
  }
  return '0x' + topic.slice(26);
}

function malformed(msg: string, txHash: string, logIndex: number): never {
  throw new AdapterValidationError('MALFORMED_EVENT', msg, { txHash, logIndex });
}

function validateData(data: string, wordCount: number, txHash: string, logIndex: number): void {
  const expected = 2 + wordCount * 64;
  if (data.length !== expected) {
    malformed(
      `data length ${data.length} expected ${expected} in ${txHash}:${logIndex}`,
      txHash,
      logIndex,
    );
  }
  if (!/^0x[0-9a-f]*$/.test(data)) {
    malformed(`non-hex data in ${txHash}:${logIndex}`, txHash, logIndex);
  }
}

/**
 * Decodes a normalized (lowercase) RawEvent into a DecodedAbiEvent.
 * Returns null for events that should be silently ignored (step 4 of pipeline):
 *   - unknown emitter (not in registry)
 *   - unknown topic0
 *   - emitter kind mismatch (e.g. Swap from lending-pool)
 * Throws MALFORMED_EVENT for step-5 layout violations on registered-emitter events.
 *
 * @see SPEC.md §3
 */
export function decodeEvent(
  ev: RawEvent,
  registry: Record<string, ContractMeta>,
): DecodedAbiEvent | null {
  const meta = registry[ev.address];
  if (meta === undefined) return null;

  const topic0 = ev.topics[0];
  if (topic0 === undefined) return null;

  const { txHash, logIndex, blockNumber } = ev;

  if (topic0 === TOPIC0.Swap) {
    if (meta.kind !== 'dex-pool') return null;
    if (ev.topics.length !== 4) {
      malformed(`Swap expects 4 topics, got ${ev.topics.length} in ${txHash}:${logIndex}`, txHash, logIndex);
    }
    validateData(ev.data, 4, txHash, logIndex);
    return {
      kind: 'Swap',
      txHash,
      logIndex,
      blockNumber,
      pool: ev.address,
      protocol: meta.protocol,
      tokenIn: topicToAddress(ev.topics[1], txHash, logIndex),
      tokenOut: topicToAddress(ev.topics[2], txHash, logIndex),
      recipient: topicToAddress(ev.topics[3], txHash, logIndex),
      amountIn: readWord(ev.data, 0),
      amountOut: readWord(ev.data, 1),
      feeAmount: readWord(ev.data, 2),
      frameId: wordToBytes32(ev.data, 3),
    };
  }

  if (topic0 === TOPIC0.FlashLoan) {
    if (meta.kind !== 'lending-pool') return null;
    if (ev.topics.length !== 3) {
      malformed(`FlashLoan expects 3 topics, got ${ev.topics.length} in ${txHash}:${logIndex}`, txHash, logIndex);
    }
    validateData(ev.data, 3, txHash, logIndex);
    return {
      kind: 'FlashLoan',
      txHash,
      logIndex,
      blockNumber,
      pool: ev.address,
      protocol: meta.protocol,
      receiver: topicToAddress(ev.topics[1], txHash, logIndex),
      asset: topicToAddress(ev.topics[2], txHash, logIndex),
      amount: readWord(ev.data, 0),
      premium: readWord(ev.data, 1),
      frameId: wordToBytes32(ev.data, 2),
    };
  }

  if (topic0 === TOPIC0.RebaseIndex) {
    if (ev.topics.length !== 2) {
      malformed(`RebaseIndex expects 2 topics, got ${ev.topics.length} in ${txHash}:${logIndex}`, txHash, logIndex);
    }
    validateData(ev.data, 2, txHash, logIndex);
    return {
      kind: 'RebaseIndex',
      txHash,
      logIndex,
      blockNumber,
      emitter: ev.address,
      token: topicToAddress(ev.topics[1], txHash, logIndex),
      index: readWord(ev.data, 0),
      frameId: wordToBytes32(ev.data, 1),
    };
  }

  if (topic0 === TOPIC0.FrameResult) {
    if (ev.topics.length !== 3) {
      malformed(`FrameResult expects 3 topics, got ${ev.topics.length} in ${txHash}:${logIndex}`, txHash, logIndex);
    }
    validateData(ev.data, 1, txHash, logIndex);
    const frid = ev.topics[1];
    const pfrid = ev.topics[2];
    if (frid === undefined || pfrid === undefined) {
      malformed(`FrameResult missing topics in ${txHash}:${logIndex}`, txHash, logIndex);
    }
    return {
      kind: 'FrameResult',
      txHash,
      logIndex,
      blockNumber,
      emitter: ev.address,
      frameId: frid,
      parentFrameId: pfrid,
      success: wordToBool(ev.data, 0, txHash, logIndex),
    };
  }

  return null; // unknown topic0
}

// Re-export for the unit test that verifies the hardcoded values
export { toEventSelector };
