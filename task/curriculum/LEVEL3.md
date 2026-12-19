# Curriculum Level 3 — Financial Semantics

**Reward scope:** `happy` + `multihop` + `flash` + `rebase` + `frames` (70% combined, normalized to 0–1)
**Grade with:** `npm run grade -- --submission <dir> --level 3`

## What you must implement (adds to Level 2)

### Flash loans (`flash`)

A `FlashLoan` event represents a borrow-and-repay in one transaction:
- The **principal** (amount borrowed) is **NOT volume** — the borrower returns it in the same tx.
- The **premium** (fee paid to the lender) IS a fee: add it to `totalFeesUSD` and `protocolFees`.
- Flash loans contribute **zero** to `totalVolumeUSD`.

### Rebasing tokens (`rebase`)

Tokens like stETH hold *shares*, not raw balances. The event emits amounts in **shares**.
Before pricing:
- Look for a `RebaseIndex` event for the same token and pool, emitted **before** the swap in the same transaction.
- Convert: `underlying = shares × index / 1e27`
- Use the **latest** index (highest `logIndex`) that precedes the swap.

### Call frames (`frames`)

A `CallFrameResult` event reports whether a subcall (internal call) succeeded or failed:
- If a frame **fails**, all events nested inside it must be **dropped** — they are reverted.
- Ancestry: an event is in a frame if its `frameId` matches a failed frame, **or** if its frame's parent (recursively) failed.
- Root frame (frameId = `0x00...`) is always implicitly successful unless a `CallFrameResult` says otherwise.

## Reward formula (Level 3)

```
granular = (Σ_active weight_c × rate_c) / 0.70   [0.0 – 1.0]
```

where active = {happy, multihop, flash, rebase, frames}.

Perfect Level 3 score = **1.0**. Move to Level 4 once you score ≥ 0.85.

## Why models fail here

- **Flash principal as volume**: counting the borrowed amount inflates volume by orders of magnitude.
- **Shares as amounts**: ignoring the rebase index means prices are wrong by the rebase factor (~1.1x for stETH).
- **Own-frame-only**: checking only the immediate frame, not ancestors, allows reverted swaps to be counted.
