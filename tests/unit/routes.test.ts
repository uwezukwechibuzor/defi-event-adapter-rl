import { describe, it, expect } from 'vitest';
import { markContinuations } from '../../src/routes.js';
import type { SwapLeg } from '../../src/routes.js';

const TX1 = '0x' + '01'.repeat(32);
const TX2 = '0x' + '02'.repeat(32);
const POOL_A = '0xaaa' + '0'.repeat(37);
const POOL_B = '0xbbb' + '0'.repeat(37);
const POOL_C = '0xccc' + '0'.repeat(37);
const WETH  = '0x' + 'ee'.repeat(20);
const USDC  = '0x' + 'cc'.repeat(20);
const DAI   = '0x' + 'da'.repeat(20);
const ALICE = '0x' + 'aa'.repeat(20);

function makeSwap(overrides: Partial<SwapLeg> & { logIndex: number; pool: string; tokenIn: string; tokenOut: string; recipient: string }): SwapLeg {
  return {
    kind: 'Swap',
    txHash: TX1,
    blockNumber: 1,
    protocol: 'uniswap-v3',
    amountIn: 1_000000000000000000n,
    amountOut: 3000_000000n,
    feeAmount: 3_000000000000000n,
    frameId: '0x' + '00'.repeat(32),
    ...overrides,
  };
}

describe('markContinuations', () => {
  it('single entry leg — not a continuation', () => {
    const legs = [makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: ALICE })];
    const [result] = markContinuations(legs);
    expect(result?.isInternal).toBe(false);
  });

  it('2-hop same protocol: second leg is a continuation', () => {
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B }),
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false); // Pool A is entry
    expect(result[1]?.isInternal).toBe(true);  // Pool B is continuation
  });

  it('3-hop same protocol: legs 1 and 2 are continuations', () => {
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B }),
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: POOL_C }),
      makeSwap({ logIndex: 2, pool: POOL_C, tokenIn: DAI,  tokenOut: WETH, recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result.map((r) => r.isInternal)).toEqual([false, true, true]);
  });

  it('cross-protocol: second leg is NOT a continuation (different protocol)', () => {
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B, protocol: 'uniswap-v3' }),
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE,  protocol: 'curve' }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false);
    expect(result[1]?.isInternal).toBe(false); // different protocol → entry
  });

  it('tokenOut ≠ next tokenIn: not a continuation', () => {
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B }),
      // tokenIn=DAI ≠ USDC (predecessor's tokenOut) → NOT continuation
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: DAI,  tokenOut: WETH, recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false);
    expect(result[1]?.isInternal).toBe(false);
  });

  it('recipient ≠ next pool: not a continuation', () => {
    const legs = [
      // recipient=ALICE, not POOL_B → cannot trigger continuation into POOL_B
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: ALICE }),
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false);
    expect(result[1]?.isInternal).toBe(false);
  });

  it('two independent swaps same pool in same tx: neither is a continuation (Rule 6.4)', () => {
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: ALICE }),
      makeSwap({ logIndex: 1, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false);
    expect(result[1]?.isInternal).toBe(false);
  });

  it('predecessor can only be consumed once (Rule 6.4)', () => {
    // Pool A sends USDC to Pool B (one predecessor slot)
    // Two legs in Pool B both want to consume it; only the first should
    const legs = [
      makeSwap({ logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B }),
      makeSwap({ logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE }),
      makeSwap({ logIndex: 2, pool: POOL_B, tokenIn: USDC, tokenOut: WETH, recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false); // Pool A entry
    expect(result[1]?.isInternal).toBe(true);  // first Pool B consumes Pool A
    expect(result[2]?.isInternal).toBe(false); // second Pool B — no predecessor left
  });

  it('two separate txs are independent: tx2 legs not affected by tx1 state', () => {
    const legs = [
      // TX1: Pool A → Pool B (continuation)
      makeSwap({ txHash: TX1, logIndex: 0, pool: POOL_A, tokenIn: WETH, tokenOut: USDC, recipient: POOL_B }),
      makeSwap({ txHash: TX1, logIndex: 1, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE }),
      // TX2: Pool B appears but no predecessor in this tx
      makeSwap({ txHash: TX2, logIndex: 0, pool: POOL_B, tokenIn: USDC, tokenOut: DAI,  recipient: ALICE }),
    ];
    const result = markContinuations(legs);
    expect(result[0]?.isInternal).toBe(false);
    expect(result[1]?.isInternal).toBe(true);
    expect(result[2]?.isInternal).toBe(false); // new tx, no predecessor
  });

  it('empty input returns empty output', () => {
    expect(markContinuations([])).toEqual([]);
  });
});
