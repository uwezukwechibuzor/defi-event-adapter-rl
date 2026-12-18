# Protocol Challenges

Five standalone tasks, each requiring a production decoder for a real on-chain protocol.
Each task uses the same `AdapterInput` / `AdapterResult` interface from `../starter/types.ts`,
but the events carry **real protocol event ABIs** — not the custom `Swap` signature from SPEC.md.

You must decode raw EVM logs from scratch, following only the ABI documented in each task.

---

## Challenges

| Task | Protocol | Chain | Edge cases |
|---|---|---|---|
| [uniswap-v2/](uniswap-v2/TASK.md) | Uniswap V2 AMM | Ethereum | Multi-hop continuation, 0.3% fee from amountIn |
| [uniswap-v3/](uniswap-v3/TASK.md) | Uniswap V3 concentrated liquidity | Ethereum | Signed int256 amounts, fee tier from registry |
| [aave-v3/](aave-v3/TASK.md) | Aave V3 flash loans | Ethereum | Principal excluded from volume; premium = fees |
| [curve/](curve/TASK.md) | Curve StableSwap (3pool) | Ethereum | int128 indices, fee from sold tokens |
| [gmx/](gmx/TASK.md) | GMX V1 Perpetuals DEX | Arbitrum | Fee = amountOut − amountOutAfterFees |

---

## Shared rules (apply to all five tasks)

These are the same non-negotiable rules from the main task's `SPEC.md`:

1. **BigInt only.** No `Number()`, `parseInt`, `parseFloat`, `Math.*`, `.toFixed`, or float literals on value paths.
2. **Per-leg floor rounding.** Convert each leg independently: `amount * price / 10n ** BigInt(decimals)`. Never round once at the end.
3. **Normalize addresses to lowercase** at every boundary — event addresses, registry keys, output keys.
4. **Ignore events from unregistered addresses.** Only events whose `address` appears in `input.registry` are counted.
5. **Missing price throws `AdapterValidationError('MISSING_PRICE', …)`** only if a counted leg needs that price.
6. **Deterministic output** for any permutation of `input.events`.

---

## Interface recap

```typescript
// From ../starter/types.ts
interface AdapterInput {
  events:   RawEvent[];
  prices:   Record<string, bigint>;      // token address → USD price, 18-dec fixed-point
  tokens:   Record<string, TokenMeta>;   // token address → { decimals, rebasing? }
  registry: Record<string, ContractMeta>;// contract address → { protocol, kind }
}

interface AdapterResult {
  totalVolumeUSD: bigint;
  totalFeesUSD:   bigint;
  protocolFees:   Record<string, bigint>;
  poolVolumes:    Record<string, bigint>;
}
```

Each task provides:
- A `TASK.md` with the exact event ABI, decoding rules, and worked arithmetic.
- `examples/` JSON files you can run against your implementation immediately.

---

## Running an example

```bash
# Install deps once
npm ci

# Run any single example (import types from task/starter/types.ts)
node --import tsx/esm - << 'EOF'
import { readFileSync } from 'fs';
import { calculateFeesAndVolume } from './my-adapter.ts';

const ex = JSON.parse(readFileSync('./task/protocols/uniswap-v2/examples/basic-swap.json', 'utf8'));
// bigint strings are stored as "bigint:NNN" — deserialize before passing:
const revive = (_, v) => typeof v === 'string' && v.startsWith('bigint:') ? BigInt(v.slice(7)) : v;
const input  = JSON.parse(JSON.stringify(ex.input),    revive);
const expect = JSON.parse(JSON.stringify(ex.expected), revive);
const result = calculateFeesAndVolume(input);
console.log(JSON.stringify(result, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
EOF
```
