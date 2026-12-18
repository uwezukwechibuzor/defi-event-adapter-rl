# Task: GMX V1 Adapter

Decode raw GMX V1 `Swap` events from Arbitrum mainnet and return correct USD volume and fees.
GMX charges fees in `tokenOut` — fees are the spread between `amountOut` and `amountOutAfterFees`.

**Chain**: Arbitrum mainnet  
**Reference contract**: GMX V1 Vault: `0x489ee077994b6658eafa855c308275ead8097c4a`

---

## Event ABI

```solidity
event Swap(
    address account,
    address tokenIn,
    address tokenOut,
    uint256 amountIn,
    uint256 amountOut,
    uint256 amountOutAfterFees,
    uint256 feeBasisPoints
)
```

All parameters are **non-indexed** — there is only one topic (topic0).

**topic0** (keccak256 of `Swap(address,address,address,uint256,uint256,uint256,uint256)`):
```
0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db
```

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 (only topic) |

### Data layout (224 bytes = 7 × 32-byte words)

| Offset | Field | Type | Notes |
|--------|-------|------|-------|
| 0 | `account` | address (32-byte padded) | Trader address |
| 32 | `tokenIn` | address (32-byte padded) | Token sold |
| 64 | `tokenOut` | address (32-byte padded) | Token bought |
| 96 | `amountIn` | uint256 | Input amount, in tokenIn's native units |
| 128 | `amountOut` | uint256 | Output amount before fees, in tokenOut's units |
| 160 | `amountOutAfterFees` | uint256 | Output amount net of fees, in tokenOut's units |
| 192 | `feeBasisPoints` | uint256 | Fee rate in bps (e.g. 50 = 0.5%) |

---

## Extracting fields

```typescript
const hex = event.data.slice(2);                       // strip '0x'
const account  = '0x' + hex.slice(24,  64).toLowerCase();  // word0 last 20 bytes
const tokenIn  = '0x' + hex.slice(88, 128).toLowerCase();  // word1 last 20 bytes
const tokenOut = '0x' + hex.slice(152, 192).toLowerCase(); // word2 last 20 bytes
const amountIn          = BigInt('0x' + hex.slice(192, 256)); // word3
const amountOut         = BigInt('0x' + hex.slice(256, 320)); // word4
const amountOutAfterFees = BigInt('0x' + hex.slice(320, 384)); // word5
// feeBasisPoints = BigInt('0x' + hex.slice(384, 448));        // word6 (informational)
```

---

## Volume and fee rules

### Volume (based on `amountIn`)

```
volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
```

### Fee (from tokenOut spread)

GMX deducts fees from the output — the difference between `amountOut` and `amountOutAfterFees`
is paid to the protocol in `tokenOut` units:

```
feeTokenOut = amountOut - amountOutAfterFees
feeUSD      = feeTokenOut * prices[tokenOut] / 10n ** BigInt(tokens[tokenOut].decimals)
```

Apply **per-leg floor rounding** for both volumeUSD and feeUSD.

---

## AdapterResult

```
totalVolumeUSD  — sum of volumeUSD
totalFeesUSD    — sum of feeUSD
protocolFees    — { "gmx": totalFeesUSD }
poolVolumes     — { vaultAddress: volumeUSD } (all lowercase keys)
```

---

## Worked arithmetic: swap.json

```
Vault   : GMX V1 Arbitrum (0x489ee0…)
tokenIn  = WETH Arb (0x82af49…), decimals = 18
tokenOut = USDC.e Arb (0xff970a…), decimals = 6
amountIn           = 1_000_000_000_000_000_000  (1 WETH)
amountOut          =         3_000_000_000       (3000 USDC.e)
amountOutAfterFees =         2_985_000_000       (2985 USDC.e, net of 0.5% fee)
feeBasisPoints     = 50                          (= 0.5%)

WETH price  = 3_000_000_000_000_000_000_000  (=$3000, 18-dec)
USDC.e price = 1_000_000_000_000_000_000  (=$1, 18-dec)

volumeUSD = 1e18 × 3000e18 / 1e18 = 3_000_000_000_000_000_000_000  ($3000)

feeTokenOut = 3_000_000_000 − 2_985_000_000 = 15_000_000  (15 USDC.e)
feeUSD      = 15_000_000 × 1e18 / 1e6 = 15_000_000_000_000_000_000  ($15)

totalVolumeUSD = 3_000_000_000_000_000_000_000
totalFeesUSD   = 15_000_000_000_000_000_000
protocolFees   = { "gmx": 15_000_000_000_000_000_000 }
poolVolumes    = { "0x489ee0…": 3_000_000_000_000_000_000_000 }
```

---

## Edge cases

### Price for tokenOut
You need `prices[tokenOut]` to compute `feeUSD`. If it is missing, throw
`AdapterValidationError('MISSING_PRICE', …)`.

### Zero fee
If `amountOut == amountOutAfterFees`, the fee is 0. This is valid — do not throw.

### Arbitrum addresses differ from Ethereum mainnet
GMX operates on Arbitrum. Use the correct Arbitrum token addresses in `prices`, `tokens`,
and your registry — these differ from Ethereum mainnet addresses.

---

## Starter notes

- Since there are no indexed params, `topics` only has one entry (topic0). The addresses
  appear in the data field, not in topics.
- Always extract addresses from the **last 20 bytes** (40 hex chars) of each 32-byte word,
  then normalize to lowercase. The upper 12 bytes are zero-padding.
- Both `amountIn` and `feeTokenOut` can be used independently for volume/fee.
  You do NOT need to convert one into the other.
