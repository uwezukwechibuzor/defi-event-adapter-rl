# Curriculum Level 1 — Happy Path

**Reward scope:** `happy` only (10% of full task weight, normalized to 0–1)
**Grade with:** `npm run grade -- --submission <dir> --level 1`

## What you must implement

Implement `calculateFeesAndVolume(input: AdapterInput): AdapterResult` for the **single-swap, single-protocol case only**.

A single swap event arrives. You must:

1. Decode the `Swap` event from a registered emitter (ignore events from unregistered addresses).
2. Convert the token amount to USD: `amountUSD = amountIn * price / 10n ** BigInt(decimals)` using **BigInt arithmetic only** (no `Number`, no `parseFloat`).
3. Count the swap fee similarly.
4. Return:
   - `totalVolumeUSD` — the volume in USD
   - `totalFeesUSD` — the fee in USD
   - `protocolFees` — `{ protocolName: feeUSD }`
   - `poolVolumes` — `{ poolAddress: volumeUSD }`

## What you do NOT need for Level 1

- Multi-hop route detection (continuation legs)
- Flash loan handling
- Rebasing token conversion
- Call frame / reverted transaction handling
- Duplicate log deduplication
- Adversarial inputs

## Reward formula (Level 1)

```
granular = (happy_passed / happy_total)   [0.0 – 1.0]
```

Perfect Level 1 score = **1.0**. Move to Level 2 once you consistently score ≥ 0.9.

## Files

- `starter/adapter.ts` — stub with the correct type signature
- `starter/types.ts` — `AdapterInput`, `AdapterResult`, `RawEvent`, `TokenMeta`, `ContractMeta`
- `starter/errors.ts` — `AdapterValidationError` with `ErrorCode`
- `examples/` — worked examples for the happy-path case
- `SPEC.md` — full specification (read the §1–§3 sections for Level 1)
