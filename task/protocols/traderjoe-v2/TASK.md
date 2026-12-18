# Task: Trader Joe V2.1 LBPair Adapter

Decode raw `Swap` events from Trader Joe V2.1 Liquidity Book (LBPair) pools on Avalanche
and return correct USD volume and fees.

**Chain**: Avalanche C-Chain  
**Reference pool**: USDC/WAVAX LBPair: `0xd446eb1660f766d533beceef890df7a69d26f7d1`

---

## Protocol overview

Trader Joe V2.1 (LBPair) is a concentrated-liquidity AMM where liquidity is organised into
discrete price bins. The key challenge in this adapter is that the `Swap` event packs **two
uint128 values into a single bytes32 word** for `amountsIn`, `amountsOut`, `totalFees` and
`protocolFees`.

---

## Event ABI

```solidity
event Swap(
    address indexed sender,
    address indexed to,
    uint24  id,
    bytes32 amountsIn,
    bytes32 amountsOut,
    uint24  volatilityAccumulator,
    bytes32 totalFees,
    bytes32 protocolFees
)
```

**topic0**: `0xad7d6f97abf51ce18e17a38f4d70e975be9c0708474987bb3e26ad21bd93ca70`

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `sender` padded to 32 bytes |
| `topics[2]` | `to` padded to 32 bytes |

### Data layout (192 bytes = 6 × 32-byte words)

| Offset | Word | Field | Type |
|--------|------|-------|------|
| 0 | 0 | `id` | uint24 (zero-padded to 32 bytes) |
| 32 | 1 | `amountsIn` | bytes32 — packed uint128×2 |
| 64 | 2 | `amountsOut` | bytes32 — packed uint128×2 |
| 96 | 3 | `volatilityAccumulator` | uint24 (informational) |
| 128 | 4 | `totalFees` | bytes32 — packed uint128×2 |
| 160 | 5 | `protocolFees` | bytes32 — packed uint128×2 |

---

## Unpacking bytes32 → two uint128 values

Each `bytes32` field encodes two independent 128-bit amounts:

```
bytes32 word (256 bits total):
  bits 255 … 128  =  amountY  (tokenY, upper half)
  bits 127 …   0  =  amountX  (tokenX, lower half)
```

In TypeScript:
```typescript
function unpack(word: `0x${string}`): { amountX: bigint; amountY: bigint } {
  const v = BigInt(word);
  const MASK128 = (1n << 128n) - 1n;
  return { amountX: v & MASK128, amountY: v >> 128n };
}
```

Where `tokenX = registry[pool].tokenX` and `tokenY = registry[pool].tokenY`.

---

## Token ordering

LBPair always has `tokenX` and `tokenY` with `uint256(tokenX) < uint256(tokenY)`.
The registry provides both:

```json
"registry": {
  "0xd446eb1660f766d533beceef890df7a69d26f7d1": {
    "protocol": "traderjoe-v2",
    "kind": "dex-pool",
    "tokenX": "0xa7d7079b0fead91f3e65f86e8915cb59c1a4c664",
    "tokenY": "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7",
    "feeBps": 20
  }
}
```

`feeBps` is the pool fee in basis points (20 = 0.2%).

---

## Volume and fee rules

### Determine tokenIn
- If `amountsIn.amountX > 0`: tokenIn = tokenX, amountIn = amountsIn.amountX
- If `amountsIn.amountY > 0`: tokenIn = tokenY, amountIn = amountsIn.amountY
- (Exactly one of amountX or amountY in `amountsIn` is non-zero in a normal swap.)

### Volume
```
volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
```

### Fee from totalFees
Unpack `totalFees` the same way. The fee is on the **input side**:
- If `amountsIn.amountX > 0`: fee = `totalFees.amountX`
- If `amountsIn.amountY > 0`: fee = `totalFees.amountY`

```
feeUSD = feeAmount * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
```

Apply **per-leg floor rounding**.

### Alternative: derive fee from feeBps
If `totalFees` is zero (some pools omit it), derive from input amount:
```
feeAmount = amountIn * BigInt(feeBps) / 10_000n
```

---

## AdapterResult

```
totalVolumeUSD  — sum of entry-leg volumeUSD
totalFeesUSD    — sum of feeUSD from totalFees
protocolFees    — { "traderjoe-v2": totalFeesUSD }
poolVolumes     — { poolAddress: volumeUSD } (all lowercase)
```

---

## Edge cases

### Both amountX and amountY non-zero in amountsIn
This should not occur in a normal one-hop swap. Treat the non-zero side as tokenIn
(if only one is non-zero). If both are non-zero, sum both contributions.

### Zero-fee swap
If `totalFees` decodes to 0 on both sides, feeUSD = 0. Valid — do not throw.

---

## Starter notes

- Do not use the `amountsOut` or `protocolFees` fields for the basic volume/fee calculation.
- `volatilityAccumulator` and `id` are informational — decode them if useful but they are not
  needed for volume/fee math.
- Normalize pool addresses to lowercase for `poolVolumes` keys.
