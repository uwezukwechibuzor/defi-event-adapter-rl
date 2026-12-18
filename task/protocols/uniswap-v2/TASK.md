# Task: Uniswap V2 Adapter

Decode raw Uniswap V2 `Swap` events from Ethereum mainnet and return correct USD volume and fees.

**Chain**: Ethereum mainnet  
**Reference contracts**:  
- USDC/WETH pool: `0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc`  
- DAI/USDC pool: `0xae461ca67b15dc8dc81ce7615e0320da1a9ab8d5`

---

## Event ABI

```solidity
event Swap(
    address indexed sender,
    uint256 amount0In,
    uint256 amount1In,
    uint256 amount0Out,
    uint256 amount1Out,
    address indexed to
)
```

**topic0** (keccak256 of the canonical signature):
```
0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822
```

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 (`0xd78ad95…`) |
| `topics[1]` | `sender` padded to 32 bytes (`0x000...{address}`) |
| `topics[2]` | `to` padded to 32 bytes |

### Data layout (ABI-encoded, 128 bytes = 4 × 32-byte words)

| Offset | Field | Type |
|--------|-------|------|
| 0 | `amount0In` | uint256 |
| 32 | `amount1In` | uint256 |
| 64 | `amount0Out` | uint256 |
| 96 | `amount1Out` | uint256 |

---

## Token ordering

Each pool has a fixed `token0` / `token1` pair where `uint160(token0) < uint160(token1)`:

| Pool | token0 | token1 |
|------|--------|--------|
| USDC/WETH | USDC (`0xa0b8…`) | WETH (`0xc02a…`) |
| DAI/USDC | DAI (`0x6b17…`) | USDC (`0xa0b8…`) |

**Determining tokenIn / amountIn**:
- If `amount0In > 0`: `tokenIn = token0`, `amountIn = amount0In`
- If `amount1In > 0`: `tokenIn = token1`, `amountIn = amount1In`

(Exactly one of `amount0In`, `amount1In` is non-zero in a normal swap.)

---

## Volume and fee rules

### Volume
`volumeUSD = amountIn * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)`

Apply **per-leg floor rounding** — compute USD for each leg independently before summing.

### Fee (0.3% taken from amountIn)
```
feeAmount  = amountIn * 3n / 1000n
feeUSD     = feeAmount * prices[tokenIn] / 10n ** BigInt(tokens[tokenIn].decimals)
```

The fee is implicitly charged inside the pool — you calculate it from `amountIn`, **not** from the difference between `amountIn` and `amountOut`.

### Multi-hop continuation
When a user routes through two pools in a single transaction (e.g. WETH → USDC → DAI), the
router sends the intermediate token directly to the second pool. Leg 2 must NOT add to
`totalVolumeUSD` — it is a **continuation**:

```
isContinuation(leg2) = leg1.to == leg2.address
                    && leg2.tokenIn == leg1.tokenOut
```

Continuation legs still:
- Add to `poolVolumes[leg2.address]`
- Add to `totalFeesUSD`

---

## AdapterResult

```
totalVolumeUSD  — sum of entry-leg volumeUSD only
totalFeesUSD    — sum of all legs (including continuation) feeUSD
protocolFees    — { "uniswap-v2": totalFeesUSD }
poolVolumes     — { poolAddress: amountIn_USD } for every leg (all lowercase keys)
```

---

## Worked arithmetic: basic-swap.json

```
Pool   : USDC/WETH (0xb4e16d…)
tokenIn: WETH (0xc02a…)        decimals = 18
amountIn = 1_000_000_000_000_000_000  (1 WETH)

WETH price = 3_000_000_000_000_000_000_000  (=$3000, 18-dec fixed-point)

volumeUSD = 1e18 * 3000e18 / 1e18 = 3_000_000_000_000_000_000_000
feeAmount = 1e18 * 3 / 1000       = 3_000_000_000_000_000
feeUSD    = 3e15 * 3000e18 / 1e18 = 9_000_000_000_000_000_000

totalVolumeUSD = 3_000_000_000_000_000_000_000
totalFeesUSD   = 9_000_000_000_000_000_000
protocolFees   = { "uniswap-v2": 9_000_000_000_000_000_000 }
poolVolumes    = { "0xb4e16d…": 3_000_000_000_000_000_000_000 }
```

## Worked arithmetic: multi-hop.json

```
Leg 1 (Pool A = USDC/WETH, entry leg):
  tokenIn = WETH, amountIn = 1e18
  to = Pool B  → Leg 2 IS a continuation
  volumeUSD = 1e18 * 3000e18 / 1e18 = 3000e18
  feeUSD    = 3e15 * 3000e18 / 1e18 = 9e18

Leg 2 (Pool B = DAI/USDC, continuation):
  tokenIn = USDC (amount1In = 3000e6), to = USER
  continuation → not added to totalVolumeUSD
  poolVolumeUSD = 3000e6 * 1e18 / 1e6 = 3000e18
  feeAmount = 3000e6 * 3 / 1000 = 9e6 USDC
  feeUSD    = 9e6 * 1e18 / 1e6  = 9e18

totalVolumeUSD = 3000e18             (leg 1 only)
totalFeesUSD   = 9e18 + 9e18 = 18e18 (both legs)
protocolFees   = { "uniswap-v2": 18e18 }
poolVolumes    = { pool_A: 3000e18, pool_B: 3000e18 }
```

---

## Starter notes

- The registry maps **pool addresses** (not token addresses) to `{ protocol: "uniswap-v2", kind: "dex-pool" }`.
- You must derive `token0` / `token1` from the token ordering rule above and from what you see in the event's `amount0In`/`amount1In`/`amount0Out`/`amount1Out`.
- The registry does NOT tell you which token is `token0` — you infer this from the prices/tokens metadata and the non-zero amount field.
- Use `input.tokens` to look up `decimals` for each token.
- Use `input.prices` to look up the USD price for each token.
