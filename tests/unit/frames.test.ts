import { describe, it, expect } from 'vitest';
import { resolveFrames } from '../../src/frames.js';
import type { FrameResultEvent } from '../../src/frames.js';
import { AdapterValidationError } from '../../src/errors.js';

const TX = '0x' + '01'.repeat(32);
const ZERO_FRAME = '0x' + '0'.repeat(64);
const F1 = '0x' + '0'.repeat(63) + '1';
const F2 = '0x' + '0'.repeat(63) + '2';
const F3 = '0x' + '0'.repeat(63) + '3';

function makeResult(
  frameId: string,
  parentFrameId: string,
  success: boolean,
): FrameResultEvent {
  return {
    kind: 'FrameResult',
    txHash: TX,
    logIndex: 0,
    blockNumber: 1,
    emitter: '0x' + 'aa'.repeat(20),
    frameId,
    parentFrameId,
    success,
  };
}

describe('resolveFrames', () => {
  it('ZERO_FRAME always succeeds regardless of input', () => {
    const isSuccess = resolveFrames([], TX);
    expect(isSuccess(ZERO_FRAME)).toBe(true);
  });

  it('frame with no FrameResult is treated as success (rule 4.2)', () => {
    const isSuccess = resolveFrames([], TX);
    expect(isSuccess(F1)).toBe(true);
  });

  it('frame with success=true is effectively successful', () => {
    const isSuccess = resolveFrames([makeResult(F1, ZERO_FRAME, true)], TX);
    expect(isSuccess(F1)).toBe(true);
  });

  it('frame with success=false is effectively failed', () => {
    const isSuccess = resolveFrames([makeResult(F1, ZERO_FRAME, false)], TX);
    expect(isSuccess(F1)).toBe(false);
  });

  it('nested: parent fails → child is false even if child says true', () => {
    const isSuccess = resolveFrames([
      makeResult(F1, ZERO_FRAME, false),
      makeResult(F2, F1, true),
    ], TX);
    expect(isSuccess(F1)).toBe(false);
    expect(isSuccess(F2)).toBe(false);
  });

  it('nested: parent succeeds, child fails → child is false', () => {
    const isSuccess = resolveFrames([
      makeResult(F1, ZERO_FRAME, true),
      makeResult(F2, F1, false),
    ], TX);
    expect(isSuccess(F1)).toBe(true);
    expect(isSuccess(F2)).toBe(false);
  });

  it('nested: parent succeeds, child succeeds → child is true', () => {
    const isSuccess = resolveFrames([
      makeResult(F1, ZERO_FRAME, true),
      makeResult(F2, F1, true),
    ], TX);
    expect(isSuccess(F1)).toBe(true);
    expect(isSuccess(F2)).toBe(true);
  });

  it('3-level chain: grandparent fails → all descendants false', () => {
    const isSuccess = resolveFrames([
      makeResult(F1, ZERO_FRAME, false),
      makeResult(F2, F1, true),
      makeResult(F3, F2, true),
    ], TX);
    expect(isSuccess(F3)).toBe(false);
  });

  it('sibling frames are independent', () => {
    const isSuccess = resolveFrames([
      makeResult(F1, ZERO_FRAME, false),
      makeResult(F2, ZERO_FRAME, true),
    ], TX);
    expect(isSuccess(F1)).toBe(false);
    expect(isSuccess(F2)).toBe(true);
  });

  it('throws INVALID_FRAME_GRAPH on self-parent', () => {
    expect(() => resolveFrames([makeResult(F1, F1, true)], TX))
      .toThrow(expect.objectContaining({ code: 'INVALID_FRAME_GRAPH' }));
  });

  it('throws INVALID_FRAME_GRAPH on duplicate FrameResult for same frameId', () => {
    expect(() => resolveFrames([
      makeResult(F1, ZERO_FRAME, true),
      makeResult(F1, ZERO_FRAME, false),
    ], TX)).toThrow(expect.objectContaining({ code: 'INVALID_FRAME_GRAPH' }));
  });

  it('throws INVALID_FRAME_GRAPH on 2-node cycle (F1→F2→F1)', () => {
    expect(() => resolveFrames([
      makeResult(F1, F2, true),
      makeResult(F2, F1, true),
    ], TX)).toThrow(expect.objectContaining({ code: 'INVALID_FRAME_GRAPH' }));
  });

  it('throws INVALID_FRAME_GRAPH on 3-node cycle', () => {
    expect(() => resolveFrames([
      makeResult(F1, F3, true),
      makeResult(F2, F1, true),
      makeResult(F3, F2, true),
    ], TX)).toThrow(expect.objectContaining({ code: 'INVALID_FRAME_GRAPH' }));
  });

  it('already-traversed parent frame is skipped on second outer-loop iteration', () => {
    // F2 (child of F1) inserted before F1; cycle detection traverses F2→F1→ZERO,
    // marking F1 as done. When outer loop reaches F1 as startFid, done.has(F1)=true → skip.
    const isSuccess = resolveFrames([
      makeResult(F2, F1, true),
      makeResult(F1, ZERO_FRAME, true),
    ], TX);
    expect(isSuccess(F1)).toBe(true);
    expect(isSuccess(F2)).toBe(true);
  });

  it('parent with no FrameResult is treated as success (cycle detection breaks on undefined info)', () => {
    // F1 has F2 as parent, but F2 has no FrameResult → not in frameMap → info=undefined → break
    const isSuccess = resolveFrames([makeResult(F1, F2, true)], TX);
    expect(isSuccess(F1)).toBe(true);  // F1 success; F2 no FrameResult → treated as success
    expect(isSuccess(F2)).toBe(true);
  });

  it('error is AdapterValidationError', () => {
    try {
      resolveFrames([makeResult(F1, F1, true)], TX);
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterValidationError);
    }
  });
});
