# Task: Balancer V2 Adapter

Decode raw Balancer V2 `Swap` and `FlashLoan` events from the Balancer Vault on Ethereum
mainnet and return correct USD volume and fees.

**Chain**: Ethereum mainnet  
**Reference contract**: Balancer Vault: `0xba12222222228d8ba445958a75a0704d566bf2c8`

---

## Events

### Swap

```solidity
event Swap(
    bytes32 indexed poolId,
    address indexed tokenIn,
    address indexed tokenOut,
    uint256 amountIn,
    uint256 amountOut
)
```

**topic0**: `0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b`

#### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `poolId` — a 32-byte value (NOT an address!) |
| `topics[2]` | `tokenIn` — padded to 32 bytes |
| `topics[3]` | `tokenOut` — padded to 32 bytes |

#### Data layout (64 bytes = 2 × 32-byte words)

| Offset | Field | Type |
|--------|-------|------|
| 0 | `amountIn` | uint256 |
| 32 | `amountOut` | uint256 |

#### Extracting the pool address from `poolId`

`poolId` is a `bytes32` whose **first 20 bytes** (most significant, big-endian) are the pool's
contract address. The remaining 12 bytes encode the pool type and nonce and can be ignored.

```typescript
// topics[1] is 0x{64 hex chars} — first 40 hex chars after '0x' = pool address
function poolAddressFromId(poolId: `0x${string}`): string {
  return ('0x' + poolId.slice(2, 42)).toLowerCase();
}
```

Example: poolId `0x5c6ee304399dbdb9c8ef030ab642b10820db8f56000200000000000000000014`
→ pool address `0x5c6ee304399dbdb9c8ef030ab642b10820db8f56`

---

### FlashLoan

```solidity
event FlashLoan(
    address indexed recipient,
    address indexed token,
    uint256 amount,
    uint256 feeAmount
)
```

**topic0**: `0x0d7d75e01ab95780d3cd1c8ec0dd6c2ce19e3a20427eec8bf53283b6fb8e95f0`

#### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `recipient` padded |
| `topics[2]` | `token` padded |

#### Data layout (64 bytes = 2 × 32-byte words)

| Offset | Field | Type |
|--------|-------|------|
| 0 | `amount` | uint256 — flash loan principal (NOT counted as volume) |
| 32 | `feeAmount` | uint256 — fee charged in `token` units |

---

## Volume and fee rules

### Swap volume
`volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)`

Apply **per-leg floor rounding**.

### Swap fee (from registry)

The registry maps the **pool address** (extracted from poolId) to a `swapFeePercentage`
stored in 1e18 basis (e.g., `3000000000000000` = 0.3%):

```json
"registry": {
  "0x5c6ee304…": {
    "protocol": "balancer-v2",
    "kind": "dex-pool",
    "swapFeePercentage": "bigint:3000000000000000"
  }
}
```

```
feeAmount = amountIn * swapFeePercentage / 10n**18n
feeUSD    = feeAmount * prices[tokenIn] / 10n**BigInt(tokens[tokenIn].decimals)
```

### Flash loan fee
`feeUSD = feeAmount * prices[token] / 10n**BigInt(tokens[token].decimals)`

Flash loan `amount` (principal) is **NOT** added to `totalVolumeUSD` or `poolVolumes`.
Flash loan `feeUSD` IS added to `totalFeesUSD`.

Flash loans come from the Vault, not a pool — they do NOT contribute to `poolVolumes`.

---

## AdapterResult

```
totalVolumeUSD  — sum of swap amountIn USD only (not flash loans)
totalFeesUSD    — swap fees + flash loan fees
protocolFees    — { "balancer-v2": totalFeesUSD }
poolVolumes     — { poolAddress: amountIn_USD } for each swap, all lowercase keys
```

The Vault emits all events. The registry is keyed on **pool addresses** (20-byte, extracted from poolId), not the Vault address.

---

## Edge cases

### Unknown poolId
If `poolAddressFromId(topics[1])` is not in `registry`, ignore the event.

### Both Swap and FlashLoan in one transaction
Count both. Add swap fee and flash loan fee to `totalFeesUSD`. Only swap adds to `poolVolumes`.

### BigInt registry value
`swapFeePercentage` is serialized as `"bigint:3000000000000000"` in the fixture — parse it
as a BigInt before arithmetic.

---

## Starter notes

- The Vault is a single contract that routes swaps through many pools. All `Swap` and
  `FlashLoan` events come from the Vault address.
- The registry key is the **pool address** (20 bytes from poolId), NOT the Vault address.
- Normalize all addresses to lowercase before lookup.
- Use BigInt arithmetic throughout — `swapFeePercentage` is 1e18-based, like token prices.
