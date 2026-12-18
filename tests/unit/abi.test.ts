import { describe, it, expect } from 'vitest';
import { toEventSelector, encodeAbiParameters, padHex } from 'viem';
import {
  SIGNATURES,
  TOPIC0,
  readWord,
  wordToBytes32,
  topicToAddress,
  decodeEvent,
} from '../../src/abi.js';
import { AdapterValidationError } from '../../src/errors.js';

const ZERO_FRAME = '0x0000000000000000000000000000000000000000000000000000000000000000';

function padAddr(addr: string): string {
  return padHex(addr.toLowerCase() as `0x${string}`, { dir: 'left', size: 32 });
}

describe('TOPIC0 hardcoded values match recomputation', () => {
  for (const [name, sig] of Object.entries(SIGNATURES)) {
    it(`${name}: ${sig}`, () => {
      expect(TOPIC0[name as keyof typeof TOPIC0]).toBe(toEventSelector(sig));
    });
  }
});

describe('word-level decoders', () => {
  it('readWord reads the i-th 32-byte word as bigint', () => {
    // 2 words: 1 and 2
    const data =
      '0x' +
      '0000000000000000000000000000000000000000000000000000000000000001' +
      '0000000000000000000000000000000000000000000000000000000000000002';
    expect(readWord(data, 0)).toBe(1n);
    expect(readWord(data, 1)).toBe(2n);
  });

  it('wordToBytes32 returns lowercase 0x + 64 hex', () => {
    const bytes = 'deadbeef' + '0'.repeat(56);
    const data = '0x' + bytes;
    expect(wordToBytes32(data, 0)).toBe('0x' + bytes);
  });

  it('topicToAddress extracts lower-20-bytes address', () => {
    const addr = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
    const topic = padAddr(addr);
    expect(topicToAddress(topic, '0x0000', 0)).toBe(addr);
  });

  it('topicToAddress throws MALFORMED_EVENT on non-zero high bytes', () => {
    const badTopic =
      '0x' + 'ff'.repeat(12) + 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
    expect(() => topicToAddress(badTopic, '0xabc', 1)).toThrow(AdapterValidationError);
    try {
      topicToAddress(badTopic, '0xabc', 1);
    } catch (e) {
      expect((e as AdapterValidationError).code).toBe('MALFORMED_EVENT');
    }
  });

  it('topicToAddress throws on undefined', () => {
    expect(() => topicToAddress(undefined, '0xabc', 0)).toThrow(AdapterValidationError);
  });
});

describe('decodeEvent round-trips for Swap', () => {
  const pool = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
  const tokenIn = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const tokenOut = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const recipient = '0xd3cda913deb6f4967b2ef3aa68f5a843afedc06b';
  const amountIn = 2_000000000000000000n;
  const amountOut = 6000_000000n;
  const feeAmount = 6_000000000000000n;
  const txHash = '0x0000000000000000000000000000000000000000000000000000000000000001';

  const data = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
    [amountIn, amountOut, feeAmount, ZERO_FRAME as `0x${string}`],
  );

  const ev = {
    txHash,
    logIndex: 0,
    address: pool,
    topics: [TOPIC0.Swap, padAddr(tokenIn), padAddr(tokenOut), padAddr(recipient)],
    data,
    blockNumber: 21_400_000,
    removed: false,
  };

  const registry = { [pool]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const } };

  it('decodes all fields correctly', () => {
    const decoded = decodeEvent(ev, registry);
    expect(decoded).not.toBeNull();
    if (decoded === null || decoded.kind !== 'Swap') throw new Error('expected Swap');
    expect(decoded.kind).toBe('Swap');
    expect(decoded.pool).toBe(pool);
    expect(decoded.protocol).toBe('uniswap-v3');
    expect(decoded.tokenIn).toBe(tokenIn);
    expect(decoded.tokenOut).toBe(tokenOut);
    expect(decoded.recipient).toBe(recipient);
    expect(decoded.amountIn).toBe(amountIn);
    expect(decoded.amountOut).toBe(amountOut);
    expect(decoded.feeAmount).toBe(feeAmount);
    expect(decoded.frameId).toBe(ZERO_FRAME);
  });

  it('returns null for unregistered emitter', () => {
    expect(decodeEvent(ev, {})).toBeNull();
  });

  it('returns null for Swap from lending-pool (kind mismatch)', () => {
    const lendingRegistry = { [pool]: { protocol: 'aave-v3', kind: 'lending-pool' as const } };
    expect(decodeEvent(ev, lendingRegistry)).toBeNull();
  });

  it('throws MALFORMED_EVENT on wrong topic count', () => {
    const bad = { ...ev, topics: ev.topics.slice(0, 3) };
    expect(() => decodeEvent(bad, registry)).toThrow(AdapterValidationError);
  });

  it('throws MALFORMED_EVENT on wrong data length', () => {
    const bad = { ...ev, data: '0x' + '00'.repeat(96) }; // 3 words, needs 4
    expect(() => decodeEvent(bad, registry)).toThrow(AdapterValidationError);
  });
});

describe('decodeEvent FlashLoan from lending-pool', () => {
  const pool = '0x7d2768de32b0b80b7a3454c06bdac94a69ddc7a9';
  const registry = { [pool]: { protocol: 'aave-v3', kind: 'lending-pool' as const } };
  const receiver = '0xd3cda913deb6f4967b2ef3aa68f5a843afedc06b';

  function padAddr(a: string): string {
    return padHex(a.toLowerCase() as `0x${string}`, { dir: 'left', size: 32 });
  }

  it('throws MALFORMED_EVENT on wrong topic count for FlashLoan', () => {
    const ev = {
      txHash: '0x' + '00'.repeat(32),
      logIndex: 0,
      address: pool,
      // FlashLoan expects 3 topics; give 2
      topics: [TOPIC0.FlashLoan, padAddr(receiver)],
      data: '0x' + '00'.repeat(96),
      blockNumber: 1,
      removed: false,
    };
    expect(() => decodeEvent(ev, registry)).toThrow(AdapterValidationError);
    try {
      decodeEvent(ev, registry);
    } catch (e) {
      expect((e as AdapterValidationError).code).toBe('MALFORMED_EVENT');
    }
  });
});

describe('decodeEvent FrameResult', () => {
  const pool = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
  const registry = { [pool]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const } };
  const F1 = '0x' + '0'.repeat(63) + '1';

  it('throws MALFORMED_EVENT on wrong topic count for FrameResult', () => {
    const ev = {
      txHash: '0x' + '00'.repeat(32),
      logIndex: 0,
      address: pool,
      // FrameResult expects 3 topics; give 2
      topics: [TOPIC0.FrameResult, F1],
      data: '0x' + '00'.repeat(32),
      blockNumber: 1,
      removed: false,
    };
    expect(() => decodeEvent(ev, registry)).toThrow(AdapterValidationError);
    try {
      decodeEvent(ev, registry);
    } catch (e) {
      expect((e as AdapterValidationError).code).toBe('MALFORMED_EVENT');
    }
  });
});

describe('decodeEvent returns null for unknown topic0', () => {
  it('ignores events with unknown topic0 from registered emitter', () => {
    const pool = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';
    const registry = { [pool]: { protocol: 'uniswap-v3', kind: 'dex-pool' as const } };
    const ev = {
      txHash: '0x' + '00'.repeat(32),
      logIndex: 0,
      address: pool,
      topics: ['0x' + 'ab'.repeat(32)], // unknown topic0
      data: '0x',
      blockNumber: 1,
      removed: false,
    };
    expect(decodeEvent(ev, registry)).toBeNull();
  });
});
