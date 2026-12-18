import { AdapterValidationError } from './errors.js';
import type { DecodedAbiEvent } from './abi.js';

export type FrameResultEvent = Extract<DecodedAbiEvent, { kind: 'FrameResult' }>;

const ZERO_FRAME = '0x' + '0'.repeat(64);

type FrameInfo = { parentFrameId: string; success: boolean };

/**
 * Builds the frame graph for one tx and returns a function that maps any
 * frameId → effective success.  Effective success = frame.success AND every
 * ancestor's effective success.  ZERO_FRAME always succeeds.  A frameId with
 * no FrameResult is treated as a successful child of the root (SPEC §4.2).
 *
 * Throws INVALID_FRAME_GRAPH on duplicate FrameResult, self-parent, or cycle.
 *
 * @see SPEC.md §4
 */
export function resolveFrames(
  results: FrameResultEvent[],
  txHash: string,
): (frameId: string) => boolean {
  const frameMap = new Map<string, FrameInfo>();

  for (const r of results) {
    if (r.frameId === r.parentFrameId) {
      throw new AdapterValidationError(
        'INVALID_FRAME_GRAPH',
        `self-parent frame ${r.frameId} in tx ${txHash}`,
        { txHash },
      );
    }
    if (frameMap.has(r.frameId)) {
      throw new AdapterValidationError(
        'INVALID_FRAME_GRAPH',
        `duplicate FrameResult for frame ${r.frameId} in tx ${txHash}`,
        { txHash },
      );
    }
    frameMap.set(r.frameId, { parentFrameId: r.parentFrameId, success: r.success });
  }

  // Cycle detection: for each frame, follow parent chain.
  // If we revisit a node already in the current path, there is a cycle.
  const done = new Set<string>();
  for (const startFid of frameMap.keys()) {
    if (done.has(startFid)) continue;
    const inPath = new Set<string>();
    const path: string[] = [];
    let cur = startFid;
    while (cur !== ZERO_FRAME && !done.has(cur)) {
      if (inPath.has(cur)) {
        throw new AdapterValidationError(
          'INVALID_FRAME_GRAPH',
          `cycle detected involving frame ${cur} in tx ${txHash}`,
          { txHash },
        );
      }
      inPath.add(cur);
      path.push(cur);
      const info = frameMap.get(cur);
      if (info === undefined) break; // no FrameResult → success, no further parent
      cur = info.parentFrameId;
    }
    for (const fid of path) done.add(fid);
  }

  // Memoized effective success: frame.success AND effectiveSuccess(parent)
  const memo = new Map<string, boolean>();

  function effectiveSuccess(fid: string): boolean {
    if (fid === ZERO_FRAME) return true;
    const cached = memo.get(fid);
    if (cached !== undefined) return cached;
    const info = frameMap.get(fid);
    if (info === undefined) {
      // No FrameResult for this frame → treated as successful child of root
      memo.set(fid, true);
      return true;
    }
    const result = info.success && effectiveSuccess(info.parentFrameId);
    memo.set(fid, result);
    return result;
  }

  return effectiveSuccess;
}
