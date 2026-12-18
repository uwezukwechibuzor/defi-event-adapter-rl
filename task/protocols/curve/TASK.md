# Task: Curve StableSwap Adapter

Decode raw Curve 3pool `TokenExchange` events from Ethereum mainnet and return correct USD
volume and fees.

**Chain**: Ethereum mainnet  
**Reference contract**: Curve 3pool: `0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7`

---

## Protocol overview

Curve StableSwap is an AMM optimised for stablecoins. The 3pool holds three coins:

| Index | Token | Address | Decimals |
|-------|-------|---------|---------|
| 0 | DAI | `0x6b175474e89094c44da98b954eedeac495271d0f` | 18 |
| 1 | USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` | 6 |
| 2 | USDT | `0xdac17f958d2ee523a2206206994597c13d831ec7` | 6 |

The coin list is **not** encoded in the event — your adapter must look up each `sold_id` /
`bought_id` integer index against `input.tokens` to find the token address and decimals.
The registry entry for the pool carries a `coins` array in order:

```json
"registry": {
  "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7": {
    "protocol": "curve",
    "kind": "dex-pool",
    "coins": [
      "0x6b175474e89094c44da98b954eedeac495271d0f",
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      "0xdac17f958d2ee523a2206206994597c13d831ec7"
    ]
  }
}
```

---

## Event ABI

```solidity
event TokenExchange(
    address indexed buyer,
    int128  sold_id,
    uint256 tokens_sold,
    int128  bought_id,
    uint256 tokens_bought
)
```

**topic0** (keccak256 of `TokenExchange(address,int128,uint256,int128,uint256)`):
```
0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140
```

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `buyer` padded to 32 bytes |

### Data layout (128 bytes = 4 × 32-byte words)

| Offset | Field | Type | Notes |
|--------|-------|------|-------|
| 0 | `sold_id` | int128 (padded to 32 bytes) | Index of token being sold |
| 32 | `tokens_sold` | uint256 | Amount in, in token's native units |
| 64 | `bought_id` | int128 (padded to 32 bytes) | Index of token being received |
| 96 | `tokens_bought` | uint256 | Amount out, in token's native units |

**Note on int128 encoding**: Solidity `int128` values are ABI-encoded as sign-extended 32-byte
words. For the small non-negative indices (0, 1, 2), the encoding is identical to uint256.

```typescript
// For small non-negative values (coin indices are always 0, 1, or 2):
const sold_id  = Number(BigInt('0x' + hex.slice(0,   64)));
const tokens_sold = BigInt('0x' + hex.slice(64, 128));
const bought_id   = Number(BigInt('0x' + hex.slice(128, 192)));
// tokens_bought = BigInt('0x' + hex.slice(192, 256)); // not needed for vol/fee
```

---

## Volume and fee rules

### Volume (based on `tokens_sold`)

```
soldToken = registry[pool].coins[sold_id]
volumeUSD = tokens_sold * prices[soldToken] / 10n ** BigInt(tokens[soldToken].decimals)
```

### Fee (0.04% of tokens_sold)

The Curve 3pool charges a 4 bps (0.04%) swap fee on the input amount:

```
feeAmount = tokens_sold * 4n / 10_000n
feeUSD    = feeAmount * prices[soldToken] / 10n ** BigInt(tokens[soldToken].decimals)
```

Apply **per-leg floor rounding** for both volumeUSD and feeUSD.

---

## AdapterResult

```
totalVolumeUSD  — sum of volumeUSD
totalFeesUSD    — sum of feeUSD
protocolFees    — { "curve": totalFeesUSD }
poolVolumes     — { poolAddress: volumeUSD } (all lowercase keys)
```

---

## Worked arithmetic: stableswap.json

```
Pool   : Curve 3pool (0xbebc44…)
sold_id    = 0 → DAI  (0x6b17…), decimals = 18
bought_id  = 1 → USDC (0xa0b8…), decimals = 6
tokens_sold    = 1_000_000_000_000_000_000_000  (1000 DAI = 1000 × 10^18)
tokens_bought  =             998_000_000        (998 USDC = 998 × 10^6)

DAI price = 1_000_000_000_000_000_000  (=$1, 18-dec fixed-point)

volumeUSD = 1000e18 × 1e18 / 1e18 = 1_000_000_000_000_000_000_000
feeAmount = 1000e18 × 4 / 10_000  = 400_000_000_000_000_000
feeUSD    = 400_000_000_000_000_000 × 1e18 / 1e18
          = 400_000_000_000_000_000  ($0.40)

totalVolumeUSD = 1_000_000_000_000_000_000_000
totalFeesUSD   = 400_000_000_000_000_000
protocolFees   = { "curve": 400_000_000_000_000_000 }
poolVolumes    = { "0xbebc44…": 1_000_000_000_000_000_000_000 }
```

---

## Edge cases

### Multi-asset pools
If you extend this adapter to other Curve pools (e.g., stETH/ETH, FRAX/USDC), the `coins`
array in the registry entry will differ. Always use `registry[pool].coins[sold_id]` to look
up the token — never hard-code the 3pool token list.

### Large `sold_id` or `bought_id`
Indices are always small non-negative integers for Curve StableSwap. If you see a negative
int128 or an out-of-range index, treat it as a malformed event and throw
`AdapterValidationError('MALFORMED_EVENT', …)`.

---

## Starter notes

- Use `sold_id` for volume and fee; `bought_id` and `tokens_bought` are informational.
- The `buyer` address in topics[1] is not needed for vol/fee calculation.
- The registry `coins` array is always lowercase — normalize any address before comparing.
