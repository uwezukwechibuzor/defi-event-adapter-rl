# Curriculum Level 2 — Multi-Hop Routes

**Reward scope:** `happy` + `multihop` (25% combined weight, normalized to 0–1)
**Grade with:** `npm run grade -- --submission <dir> --level 2`

## What you must implement (adds to Level 1)

Extend your adapter to handle **multi-hop swap routes** correctly.

A multi-hop route is two or more swaps in the same transaction where the recipient of swap N is the pool executing swap N+1 (a "continuation leg"). Example: WETH → USDC on Pool A, then USDC → WETH on Pool B (recipient of leg 1 = Pool B).

### Key rules

- **`totalVolumeUSD`** counts **only entry legs** (the first leg of each route). Do not add continuation legs.
- **`poolVolumes`** includes **all legs**, including continuations. Each pool that participates in the route gets its leg's volume.
- **`totalFeesUSD`** includes fees from **all legs** (entry and continuation).

### Continuation detection

Leg B is a continuation of leg A when: same transaction (`txHash`) AND `recipient_A == pool_B`.

## Reward formula (Level 2)

```
granular = (0.10 × happy_rate + 0.15 × multihop_rate) / 0.25   [0.0 – 1.0]
```

Perfect Level 2 score = **1.0**. Move to Level 3 once you score ≥ 0.9.

## Why models fail here

The most common bug: adding continuation leg volumes to `totalVolumeUSD`. This double-counts
the value that moves through Pool A into Pool B's output. Only the first leg is "new" volume
entering the system.

See `examples/` for a worked multi-hop example with expected values.
