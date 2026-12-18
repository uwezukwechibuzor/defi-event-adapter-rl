import { describe, it, expect } from 'vitest';
import { calculateFeesAndVolume } from '@adapter';
import { AdapterValidationError } from '../../src/errors.js';
import { MockRpc } from '../../src/mock-rpc.js';
import type { RawEvent } from '../../src/types.js';

describe('smoke', () => {
  it('calculateFeesAndVolume is a function', () => {
    expect(typeof calculateFeesAndVolume).toBe('function');
  });

  it('AdapterValidationError is an Error with a code', () => {
    const err = new AdapterValidationError('INVALID_INPUT', 'test message');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.name).toBe('AdapterValidationError');
    expect(err.message).toBe('test message');

    const errWithDetails = new AdapterValidationError('MALFORMED_EVENT', 'bad event', {
      txHash: '0xabc',
      logIndex: 2,
    });
    expect(errWithDetails.code).toBe('MALFORMED_EVENT');
    expect(errWithDetails.details).toEqual({ txHash: '0xabc', logIndex: 2 });
  });

  it('MockRpc.getLogs filters by address case-insensitively', () => {
    const events: RawEvent[] = [
      {
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000001',
        logIndex: 0,
        address: '0xabcdef0000000000000000000000000000000001',
        topics: ['0x1111000000000000000000000000000000000000000000000000000000000000'],
        data: '0x',
        blockNumber: 100,
        removed: false,
      },
      {
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000002',
        logIndex: 0,
        address: '0xABCDEF0000000000000000000000000000000002',
        topics: ['0x2222000000000000000000000000000000000000000000000000000000000000'],
        data: '0x',
        blockNumber: 101,
        removed: false,
      },
    ];

    const rpc = new MockRpc(events);

    const result1 = rpc.getLogs({
      address: '0xabcdef0000000000000000000000000000000001',
    });
    expect(result1).toHaveLength(1);

    const result2 = rpc.getLogs({
      address: '0xABCDEF0000000000000000000000000000000001',
    });
    expect(result2).toHaveLength(1);
  });

  it('MockRpc.getLogs returns logs sorted by (blockNumber, txHash, logIndex)', () => {
    const events: RawEvent[] = [
      {
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000002',
        logIndex: 1,
        address: '0xaaaa000000000000000000000000000000000000',
        topics: [],
        data: '0x',
        blockNumber: 100,
        removed: false,
      },
      {
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000001',
        logIndex: 0,
        address: '0xaaaa000000000000000000000000000000000000',
        topics: [],
        data: '0x',
        blockNumber: 100,
        removed: false,
      },
      {
        txHash: '0x0000000000000000000000000000000000000000000000000000000000000002',
        logIndex: 0,
        address: '0xaaaa000000000000000000000000000000000000',
        topics: [],
        data: '0x',
        blockNumber: 100,
        removed: false,
      },
    ];

    const rpc = new MockRpc(events);
    const logs = rpc.getLogs({ address: '0xaaaa000000000000000000000000000000000000' });

    expect(logs).toHaveLength(3);
    // sorted by (blockNumber, txHash, logIndex)
    // tx1 logIndex0, tx2 logIndex0, tx2 logIndex1
    expect(logs[0]?.txHash).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000001',
    );
    expect(logs[0]?.logIndex).toBe(0);
    expect(logs[1]?.txHash).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    );
    expect(logs[1]?.logIndex).toBe(0);
    expect(logs[2]?.logIndex).toBe(1);
  });
});
