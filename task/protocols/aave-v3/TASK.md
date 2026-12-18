# Task: Aave V3 Flash Loan Adapter

Decode raw Aave V3 `FlashLoan` events from Ethereum mainnet and return correct USD fees.
Flash loan principals are **excluded from volume** — only the premium counts as fees.

**Chain**: Ethereum mainnet  
**Reference contract**: Aave V3 Pool: `0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2`

---

## Event ABI

```solidity
event FlashLoan(
    address indexed target,
    address           initiator,
    address indexed   asset,
    uint256           amount,
    uint256           premium,
    uint16            referralCode
)
```

**topic0** (keccak256 of `FlashLoan(address,address,address,uint256,uint256,uint16)`):
```
0x631042c832b07452973831137f2d73e395028b44b250dedc5abb0ee766e168ac
```

### Topics layout

| Slot | Content |
|------|---------|
| `topics[0]` | topic0 |
| `topics[1]` | `target` (borrower / receiver contract) padded to 32 bytes |
| `topics[2]` | `asset` (token borrowed) padded to 32 bytes |

Note: `initiator` is **not indexed** — it appears in the data field.

### Data layout (128 bytes = 4 × 32-byte words)

| Offset | Field | Type | Notes |
|--------|-------|------|-------|
| 0 | `initiator` | address (32-byte padded) | Caller who initiated the flash loan |
| 32 | `amount` | uint256 | Principal borrowed, in token's native units |
| 64 | `premium` | uint256 | Fee paid to the protocol, in token's native units |
| 96 | `referralCode` | uint16 (padded to 32 bytes) | Informational |

---

## Extracting fields from raw bytes

```typescript
// topics[2] holds the asset address (indexed)
const asset = ('0x' + event.topics[2].slice(-40)).toLowerCase();

// data words (each 32 bytes = 64 hex chars, after '0x')
const hex  = event.data.slice(2);
const initiator = '0x' + hex.slice(24, 64).toLowerCase();  // word0 last 20 bytes
const amount    = BigInt('0x' + hex.slice(64, 128));         // word1
const premium   = BigInt('0x' + hex.slice(128, 192));        // word2
// referralCode = BigInt('0x' + hex.slice(192, 256));        // word3 (not needed)
```

---

## Volume and fee rules

### Volume
Flash loan principals are **not trading volume**.

```
totalVolumeUSD = 0n
poolVolumes    = {}   // empty — flash loans carry no price-discovery volume
```

### Fee
The borrower pays `premium` tokens back on top of the principal.

```
feeUSD = premium * prices[asset] / 10n ** BigInt(tokens[asset].decimals)
```

Apply **per-event floor rounding** (each flash loan event is treated as one fee leg).

---

## AdapterResult

```
totalVolumeUSD  — 0n for a pure flash loan
totalFeesUSD    — sum of feeUSD across all flash loan events
protocolFees    — { "aave-v3": totalFeesUSD }
poolVolumes     — {} (empty)
```

---

## Worked arithmetic: flash-loan.json

```
Pool  : Aave V3 Ethereum Pool (0x87870b…)
Asset : USDC (topics[2] → 0xa0b8…), decimals = 6
amount  = 1_000_000_000_000  (1,000,000 USDC = 1M × 10^6)
premium =     900_000_000  (900 USDC = 9 basis points of 1M)

USDC price = 1_000_000_000_000_000_000  (=$1, 18-dec fixed-point)

feeUSD = 900_000_000 × 1_000_000_000_000_000_000 / 10^6
       = 900_000_000_000_000_000_000 / 1_000_000
       = 900_000_000_000_000_000  ($900)

totalVolumeUSD = 0
totalFeesUSD   = 900_000_000_000_000_000
protocolFees   = { "aave-v3": 900_000_000_000_000_000 }
poolVolumes    = {}
```

---

## Edge cases

### Unregistered emitters
If the event comes from an address **not in `input.registry`**, ignore it. Aave forks or
spoofed addresses must not be counted.

### Missing price
If `prices[asset]` is undefined when processing a flash loan, throw
`AdapterValidationError('MISSING_PRICE', …)`.

### Mixed transactions
If the same transaction contains both a flash loan (from the Aave Pool) and a swap (from
a registered DEX pool), count the swap volume separately. The flash loan adds only fees.

---

## Starter notes

- Both `amount` and `premium` are unsigned uint256 — decode with `BigInt('0x' + hexWord)`.
- The `target` address (topics[1]) is the receiver contract, not necessarily the user wallet.
- Always normalize addresses to lowercase before looking them up in `prices`, `tokens`, or `registry`.
