# Task: gTrade (Gains Network) Perpetuals Fee Adapter

Decode raw fee events from the gTrade Diamond on Arbitrum and return total fees collected.
gTrade is a decentralised perpetuals exchange — there is no swap volume to report, only fees.

**Chain**: Arbitrum  
**Reference contract**: GNSMultiCollatDiamond: `0xff162c694eaa571f685030649814282ea457f169`

---

## Protocol overview

Every trade on gTrade emits one or more fee events at settlement. Each event carries:
- `trader` — the trader's address (indexed)
- `collateralIndex` — a 1-based uint8 identifying which collateral token was used (indexed)
- `amountCollateral` — the fee amount in that collateral's native units (data word)

The `collateralIndex` must be mapped to a token address using the `collaterals` array in the
registry entry:

```json
"registry": {
  "0xff162c694eaa571f685030649814282ea457f169": {
    "protocol": "gtrade",
    "kind": "perp-vault",
    "collaterals": [
      null,
      "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8",
      "0x82af49447d8a07e3bd95bd0d56f35241523fbab1"
    ]
  }
}
```

`collaterals[0]` is `null` (placeholder — indices are 1-based). `collaterals[1]` = USDC.e,
`collaterals[2]` = WETH.

---

## Fee events

All five events have the **same ABI shape** and **same topics layout**:

```solidity
event GovFeeCharged(address indexed trader, uint8 indexed collateralIndex, uint256 amountCollateral)
event GTokenFeeCharged(address indexed trader, uint8 indexed collateralIndex, uint256 amountCollateral)
event GnsStakingFeeCharged(address indexed trader, uint8 indexed collateralIndex, uint256 amountCollateral)
event TriggerFeeCharged(address indexed trader, uint8 indexed collateralIndex, uint256 amountCollateral)
event ReferralFeeCharged(address indexed trader, uint8 indexed collateralIndex, uint256 amountCollateral)
```

| Event | topic0 |
|-------|--------|
| `GovFeeCharged` | `0xeb561f0609b402569e8a7e8fe9d4f408b92c96fb83001b2cd78fd55c29bbbac3` |
| `GTokenFeeCharged` | `0xfe4ab97508a97bb85ad1e2680662e58549e51982d965eed4ef6d7fcd4cc4295f` |
| `GnsStakingFeeCharged` | `0x8e4c272f039ef17bb8cb5a5bc5d6f0cebf9c5037dceae9528bb05b0c4f5a7b80` |
| `TriggerFeeCharged` | `0x9460073dee9bbc6b4566aae39b3ec7308696e65ec5d376434076d72afabe3eba` |
| `ReferralFeeCharged` | `0x264425c9f39f6b517f96e5447a9347098bfbe112753fada5068de9fdf6d5168c` |

### Topics layout (identical for all five)

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 (identifies which fee event) |
| `topics[1]` | `trader` padded to 32 bytes |
| `topics[2]` | `collateralIndex` as uint8 padded to 32 bytes (value 1 or 2) |

### Data layout (32 bytes = 1 word)

| Offset | Field | Type |
|--------|-------|------|
| 0 | `amountCollateral` | uint256 — fee amount in collateral native units |

---

## Volume and fee rules

gTrade has **no swap volume** — this is a perpetuals exchange. All events represent fees:

```
totalVolumeUSD = 0
poolVolumes    = {}
```

For each fee event:
```
token   = registry[diamond].collaterals[collateralIndex]
feeUSD  = amountCollateral * prices[token] / 10n ** BigInt(tokens[token].decimals)
```

Sum `feeUSD` across **all five event types** to get `totalFeesUSD`.

Apply **per-event floor rounding**.

---

## AdapterResult

```
totalVolumeUSD  = 0n
totalFeesUSD    — sum of all fee events in USD
protocolFees    — { "gtrade": totalFeesUSD }
poolVolumes     = {}
```

---

## Edge cases

### collateralIndex out of range
If `collateralIndex` >= `registry[diamond].collaterals.length` or maps to `null`, throw
`AdapterValidationError('MALFORMED_EVENT', …)`.

### Missing price
If `prices[token]` is undefined for a counted fee token, throw
`AdapterValidationError('MISSING_PRICE', …)`.

### Multiple fees in one transaction
Sum all events. A single trade close typically emits 2-4 fee events.

---

## Starter notes

- All five fee events come from the same contract address (the diamond).
- Decode `collateralIndex` from `topics[2]` as `Number(BigInt(topics[2]))`.
- `collaterals[0]` is `null` — real indices start at 1.
- Use only `amountCollateral` from the data for fee math; `trader` is not needed.
