# Task: Uniswap V3 Adapter

Decode raw Uniswap V3 `Swap` events from Ethereum mainnet and return correct USD volume and fees.

**Chain**: Ethereum mainnet  
**Reference contract**: USDC/WETH 0.05% pool: `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640`

---

## Event ABI

```solidity
event Swap(
    address indexed sender,
    address indexed recipient,
    int256  amount0,
    int256  amount1,
    uint160 sqrtPriceX96,
    uint128 liquidity,
    int24   tick
)
```

**topic0** (keccak256 of the canonical signature):
```
0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67
```

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `sender` padded to 32 bytes |
| `topics[2]` | `recipient` padded to 32 bytes |

### Data layout (160 bytes = 5 × 32-byte words)

| Offset | Field | Type | Notes |
|--------|-------|------|-------|
| 0 | `amount0` | int256 (signed) | Negative = token0 flows out of pool |
| 32 | `amount1` | int256 (signed) | Positive = token1 flows into pool |
| 64 | `sqrtPriceX96` | uint256 | sqrt(price) × 2^96; informational |
| 96 | `liquidity` | uint256 | Active liquidity; informational |
| 128 | `tick` | int256 (sign-extended int24) | Current tick; informational |

---

## Signed int256 decoding

`amount0` and `amount1` are **signed** 256-bit two's complement integers (ABI type `int256`).
Positive means that token flowed **into** the pool; negative means it flowed **out**.

Decode from a 32-byte hex word:

```typescript
function decodeInt256(word: `0x${string}`): bigint {
  const raw = BigInt(word);
  const TWO256 = 1n << 256n;
  const INT256_MAX = (1n << 255n) - 1n;
  return raw > INT256_MAX ? raw - TWO256 : raw;
}
```

### Determining tokenIn / amountIn

For a sell-token1 swap (user sends token1 → receives token0):
- `amount1 > 0` → `tokenIn = token1`, `amountIn = amount1`
- `amount0 < 0` → `tokenOut = token0`, `amountOut = -amount0`

For a sell-token0 swap (user sends token0 → receives token1):
- `amount0 > 0` → `tokenIn = token0`, `amountIn = amount0`
- `amount1 < 0` → `tokenOut = token1`, `amountOut = -amount1`

**Rule**: `tokenIn` is the token whose signed amount is **positive** (flowing into the pool).

### Token ordering

The pool address maps to two tokens where `uint160(token0) < uint160(token1)`:

| Pool | token0 | token1 |
|------|--------|--------|
| 0x88e6a0… | USDC (`0xa0b8…`) | WETH (`0xc02a…`) |

---

## Volume and fee rules

### Volume
`volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)`

Apply **per-leg floor rounding**.

### Fee (from registry)

The registry provides `feePips`, `token0`, and `token1` for V3 pools:

```json
"registry": {
  "0x88e6a0…": {
    "protocol": "uniswap-v3",
    "kind": "dex-pool",
    "feePips": 500,
    "token0": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "token1": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"
  }
}
```

`token0` / `token1` are always lowercase. `uint160(token0) < uint160(token1)` by convention.

`feePips` = fee in hundredths of a basis point (500 = 0.05%, 3000 = 0.3%, 10000 = 1%).

```
feeAmount = amountIn * BigInt(feePips) / 1_000_000n
feeUSD    = feeAmount * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
```

If `feePips` is not provided in the registry, default to `3000` (0.3%).

---

## AdapterResult

```
totalVolumeUSD  — sum of entry-leg volumeUSD
totalFeesUSD    — sum of all feeUSD
protocolFees    — { "uniswap-v3": totalFeesUSD }
poolVolumes     — { poolAddress: volumeUSD } (all lowercase keys)
```

Multi-hop continuation detection follows the same rule as Uniswap V2 (see `../uniswap-v2/TASK.md`):
Leg 2 is a continuation if `topics[2]` (recipient of leg 1) equals the pool address of leg 2 AND
`leg2.tokenIn == leg1.tokenOut`.

---

## Worked arithmetic: basic-swap.json

```
Pool   : USDC/WETH 0.05% (0x88e6a0…)
feePips: 500

amount0 = -3_000_000_000  (USDC flows out, int256 negative)
amount1 = +1_000_000_000_000_000_000  (WETH flows in, int256 positive)

tokenIn = WETH (token1, amount1 > 0)
amountIn = 1_000_000_000_000_000_000

WETH price = 3_000_000_000_000_000_000_000  (=$3000, 18-dec fixed-point)

volumeUSD = 1e18 * 3000e18 / 1e18 = 3_000_000_000_000_000_000_000
feeAmount = 1e18 * 500 / 1_000_000 = 500_000_000_000_000
feeUSD    = 500_000_000_000_000 * 3000e18 / 1e18 = 1_500_000_000_000_000_000

totalVolumeUSD = 3_000_000_000_000_000_000_000
totalFeesUSD   = 1_500_000_000_000_000_000
protocolFees   = { "uniswap-v3": 1_500_000_000_000_000_000 }
poolVolumes    = { "0x88e6a0…": 3_000_000_000_000_000_000_000 }
```

---

## Starter notes

- The `sqrtPriceX96`, `liquidity`, and `tick` fields are present in the data but are **not needed** for volume/fee calculation. You may decode them for validation purposes, or skip them.
- The `int256` values must be decoded as **signed** BigInts — do not use `BigInt(hexWord)` directly (that always produces a non-negative result). Use the `decodeInt256` helper above.
- Always normalize pool addresses to lowercase before using them as `poolVolumes` keys.
