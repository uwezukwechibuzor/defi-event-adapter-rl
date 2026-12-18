# Task: DefiLlama-style Fee and Volume Adapter

## Your job

Implement `calculateFeesAndVolume(input: AdapterInput): AdapterResult` in `adapter.ts`.

This function takes raw EVM event logs and returns USD volume and fees in the DefiLlama style. The full contract is in `SPEC.md` (also in this directory). Read it carefully — every edge case the grader checks is specified there.

## What you're given

```
task/
├── TASK.md          ← this file
├── SPEC.md          ← the authoritative contract
├── starter/
│   ├── adapter.ts   ← put your implementation here
│   ├── types.ts     ← public types (do not modify)
│   └── errors.ts    ← AdapterValidationError (do not modify)
└── examples/
    ├── single-swap.json    ← a simple single-leg Swap example
    └── two-hop-route.json  ← a 2-hop same-protocol route example
```

## Rules

- Do not modify `types.ts` or `errors.ts`.
- Your adapter must export `calculateFeesAndVolume` as a named export.
- No network access. No I/O. No randomness. Pure function.
- Use **BigInt only** for all amount, price, USD and index arithmetic. Never use `Number()`, `parseInt`, `parseFloat`, `Math.*` or `.toFixed()` on value paths.
- USD is computed **per leg** using floor division: `amount * price / 10n ** BigInt(decimals)`. Never aggregate first and round once at the end.
- All output keys (pool addresses, protocol names) must be lowercase.
- Unknown extra fields in input are tolerated.

## Scoring

The grader runs hidden tests in categories:

| Category | Weight | What it checks |
|---|---|---|
| happy | 10% | Single-leg swaps, empty input, permutation invariance |
| multihop | 15% | Same-protocol routes counted once at total level |
| flash | 15% | Flash loan premiums as fees only, principal excluded |
| rebase | 15% | Share-to-underlying conversion, correct index selection |
| frames | 15% | Failed sub-calls dropped; cycle/duplicate graph detection |
| precision | 10% | Extreme BigInt values, per-leg floor rounding |
| integrity | 5% | Dedup, reorg removal, spoofed emitter exclusion |
| validation | 10% | Input validation, all 7 error codes |
| properties | 5% | Permutation, monotonicity, additivity properties |

Binary reward = 1 iff every test passes. Granular reward = weighted sum.

## Quick example

```typescript
import { calculateFeesAndVolume } from './adapter.js';

const result = calculateFeesAndVolume({
  events: [...],
  prices: {
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 3000n * 10n**18n, // WETH
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 1n * 10n**18n,    // USDC
  },
  tokens: {
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': { decimals: 18 },
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { decimals: 6 },
  },
  registry: {
    '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640': {
      protocol: 'uniswap-v3',
      kind: 'dex-pool',
    },
  },
});
// result.totalVolumeUSD  → USD × 1e18 as bigint
// result.totalFeesUSD    → USD × 1e18 as bigint
// result.protocolFees    → { 'uniswap-v3': bigint }
// result.poolVolumes     → { '0x88e6...': bigint }
```

See `SPEC.md` for the complete contract with worked examples.
