# Curriculum Level 4 — Full Task (All Categories)

**Reward scope:** all 9 categories (100% weight)
**Grade with:** `npm run grade -- --submission <dir>` (or `--level 4`)

This is identical to the full task in `TASK.md`. Level 4 adds four more categories on top of Level 3:

## Additional categories

### Precision (`precision`)

- **BigInt only**: never use `Number`, `parseInt`, `parseFloat`, `Math.*`, or floating-point literals on value paths.
- **Per-leg rounding**: floor each leg's USD value individually (`amountUSD = amountIn * price / 10n**decimals`), then sum. Never round the aggregate.
- Handle extreme values: 0-decimal tokens, amounts up to 2^256-1.

### Integrity (`integrity`)

- **Deduplicate logs**: if two events share the same `(txHash, logIndex)`, count only once.
- **Reject spoofed emitters**: events from addresses not in `registry` must be silently ignored.
- **Case normalization**: normalize all addresses and hashes to lowercase before comparison.
- **Reorg handling**: events with `removed: true` must be ignored.

### Validation (`validation`)

Throw `AdapterValidationError` with the correct stable `code` for:
- Malformed event data (`MALFORMED_EVENT`)
- Invalid input structure (`INVALID_INPUT`)
- Missing price for a counted swap leg (`MISSING_PRICE`)

Do NOT throw for missing price on a dropped leg (failed frame, unregistered emitter, etc.).

### Properties (`properties`)

Fast-check property tests verify:
- **Permutation invariance**: result is identical for any ordering of `input.events`
- **Non-negativity**: all numeric outputs ≥ 0

## Reward formula (Level 4)

```
granular = Σ_c weight_c × (passed_c / total_c)   [same as full task]
```

This is the same formula as `npm run grade` with no `--level` flag.

## Target

Reference solution scores exactly **1.0**. See `SPEC.md` for the complete contract.
