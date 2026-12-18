# SPEC.md — defi-event-adapter-rl contract

This document is the authoritative contract for `calculateFeesAndVolume(input: AdapterInput): AdapterResult`. All code, fixtures and tests must agree with these rules. If there is ever a conflict, fix this file first (in the same commit), then the code.

---

## §1 Units and USD conversion

**Rule 1.1** Prices are expressed as USD per 1 whole token, scaled by 1e18. A price of `3000e18` means $3,000 per token.

**Rule 1.2** USD conversion for a single leg:

```
usd(amount, token) = amount * prices[token] / 10n ** BigInt(tokens[token].decimals)
```

BigInt floor division is used (no rounding up). This is computed **per leg**, then summed. Never compute the aggregate and round once at the end.

**Rule 1.3** All output values (`totalVolumeUSD`, `totalFeesUSD`, `protocolFees` values, `poolVolumes` values) are USD × 1e18 as `bigint`.

**Example 1.1** 2 WETH (18 decimals) at price `3000000000000000000000n` (= 3000e18):
```
usd = 2000000000000000000n * 3000000000000000000000n / 10n**18n
    = 6000000000000000000000n   (= 6000e18 = $6,000)
```

**Example 1.2 (per-leg floor trap)** Two legs each with `amountIn = 999999999999999999n` (= 1e18 − 1) at price `1n` and 18 decimals:
```
per-leg: 999999999999999999n * 1n / 10n**18n = 0n  (floor)
total:   0n + 0n = 0n
```
A naive implementation that sums first and rounds at the end would compute `1999999999999999998n / 10n**18n = 1n`, which is **wrong**.

---

## §2 Event catalog

**Rule 2.1** `topic0` for each event is `keccak256(signature)`, computed with `viem`'s `toEventSelector` and frozen as constants in `src/abi.ts`. Hardcoded hex values must be verified by a unit test that recomputes them.

**Rule 2.2** Address topics are 32-byte left-padded (high 12 bytes must be zero). Non-indexed params are ABI-encoded 32-byte words in `data`.

**Rule 2.3** Event catalog:

| Event | Signature | topic count | data word count | Valid emitter kind |
|---|---|---|---|---|
| Swap | `Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)` | 4 (selector + 3 indexed) | 4 | `dex-pool` |
| FlashLoan | `FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)` | 3 (selector + 2 indexed) | 3 | `lending-pool` |
| RebaseIndex | `RebaseIndex(address indexed token,uint256 index,bytes32 frameId)` | 2 (selector + 1 indexed) | 2 | any registered |
| FrameResult | `FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)` | 3 (selector + 2 indexed) | 1 | any registered |

**Rule 2.4** A `Swap` emitted by a `lending-pool` is ignored (emitter kind mismatch). A `FlashLoan` emitted by a `dex-pool` is ignored. These are not errors.

---

## §3 Pipeline order (normative)

The adapter processes input in the following mandatory order. Steps must not be reordered.

1. **Validate input shape.** Throw `INVALID_INPUT` if `events`, `prices`, `tokens`, or `registry` are missing or of the wrong type. Prices must be `bigint ≥ 0n`. Decimals must be an integer in 0..77.

2. **Drop removed events.** Any event with `removed: true` is discarded before all further processing.

3. **Deduplicate.** Key on `(lower(txHash), logIndex)`. Identical duplicates (after lowercasing every hex field in both events) collapse to one copy. If two events share the same key but differ after normalization, throw `DUPLICATE_EVENT_CONFLICT`.

4. **Filter by registry and topic0.** Discard any event whose emitter address is not in `registry`, whose `topic0` is not in the catalog, or whose emitter `kind` does not match the catalog table (§2.3). These events are silently ignored—never an error.

5. **Validate layout.** For remaining events, strictly validate: topic count matches the catalog, `data` length is `2 + 64 * wordCount` hex chars (the `0x` prefix plus the words), all hex chars are valid, address topics have zero padding in the high 12 bytes, `bool` data words are either `0x000…0` or `0x000…1`. Violations throw `MALFORMED_EVENT` with `details` containing `txHash` and `logIndex`.

6. **Group and order by tx.** Group all remaining events by `lower(txHash)`. Within each group, order by `logIndex` ascending. Input order is irrelevant.

7. **Resolve frames** (§4). Drop any event—including `RebaseIndex`—whose `frameId` is in an effectively failed frame.

8. **Convert rebasing amounts** (§5).

9. **Detect route continuations** (§6).

10. **Price and aggregate** (§7, §8).

---

## §4 Frames (call-frame success propagation)

**Rule 4.1** Frame `0x000…0` (32 zero bytes) is the implicit root frame. It always succeeds. Any event with `frameId = 0x000…0` is in the root frame.

**Rule 4.2** A frame's *effective success* = its own `FrameResult.success` **AND** the effective success of every ancestor frame. If a frame has no `FrameResult` in the transaction, it is treated as successful and as a direct child of the root.

**Rule 4.3** The parent-child relationship is established per transaction by `FrameResult.parentFrameId`. Two `FrameResult` events for the same `frameId` within one transaction throw `INVALID_FRAME_GRAPH`. A `FrameResult` where `frameId == parentFrameId` throws `INVALID_FRAME_GRAPH`. A cycle (A is ancestor of B and B is ancestor of A) throws `INVALID_FRAME_GRAPH`.

**Rule 4.4** Every event (Swap, FlashLoan, RebaseIndex) whose `frameId` resolves to effectively failed is dropped. This check applies after deduplication and before rebasing.

**Example 4.1 (ancestor failure)** Frame F1 reports `success = false`. Frame F2 reports `success = true` with `parentFrameId = F1`. Swaps in F2 are **ignored** because F1 failed. The child's own `success` flag is irrelevant if any ancestor failed.

**Example 4.2 (no FrameResult = success)** A Swap with `frameId = F3` where no `FrameResult` exists for F3 in the same tx is treated as successful and belonging to the root frame.

---

## §5 Rebasing tokens

**Rule 5.1** If `tokens[t].rebasing === true`, every amount of token `t` in Swap and FlashLoan events is in **shares**, not underlying units. Conversion:

```
underlying = shares * index / 10n**27n   (BigInt floor division)
```

where `index` is the value from the `RebaseIndex` event.

**Rule 5.2** The index to use is the value from the **latest** `RebaseIndex` event in the **same transaction** that:
- Has a `logIndex` strictly less than the logIndex of the event being converted, **and**
- Is in an effectively successful frame (§4).

**Rule 5.3** If no qualifying `RebaseIndex` exists for a rebasing token that is needed for a counted leg, throw `MISSING_REBASE_INDEX` with `details: { txHash, logIndex, token }`.

**Rule 5.4** For a Swap event, the rebasing conversion applies to: `amountIn` (if tokenIn is rebasing), `amountOut` (if tokenOut is rebasing), and `feeAmount` (if tokenIn is rebasing, since fees are denominated in tokenIn).

**Rule 5.5** For a FlashLoan event, the rebasing conversion applies to: `amount` and `premium` (if the asset is rebasing).

**Example 5.1** `1e18` shares, index `1.1e27`:
```
underlying = 1000000000000000000n * 1100000000000000000000000000n / 10n**27n
           = 1100000000000000000n   (= 1.1e18)
```
At price `3000e18` and 18 decimals: `usd = 1.1e18 * 3000e18 / 1e18 = 3300e18` USD.

---

## §6 Multi-hop routes

**Rule 6.1** A Swap leg L (emitted by pool `p_L`) is a **continuation** (internal leg) if and only if all three conditions hold simultaneously:
1. There exists an earlier counted Swap leg P in the same transaction (earlier by logIndex).
2. `lower(P.recipient) == lower(p_L)` — the previous leg sent tokens to the current pool.
3. `registry[lower(p_P)].protocol == registry[lower(p_L)].protocol` — same protocol.
4. `lower(P.tokenOut) == lower(L.tokenIn)` — the token flows match.

**Rule 6.2** Volume counting:
- `poolVolumes[lower(p)] += usd(amountIn, tokenIn)` for **every** counted Swap leg, continuation or not.
- `totalVolumeUSD += usd(amountIn, tokenIn)` **only** for non-continuation (entry) legs.
- Fees count on **every** counted Swap leg.

**Rule 6.3** A hop into a pool of a **different** protocol is not a continuation. It starts a new entry leg that counts toward `totalVolumeUSD`.

**Rule 6.4** A continuation leg can be "consumed" as the predecessor of at most one subsequent continuation per `(recipient, tokenOut)` pair. Two independent swaps through the same pool in the same tx are not a route.

**Invariant 6.1** `totalVolumeUSD ≤ Σ poolVolumes`. (Pool-level volume tracks all real per-pool flow; total volume tracks routes counted once at their entry.)

**Example 6.1 (2-hop same protocol)** Pool A → Pool B, same protocol, A.recipient = poolB:
- `poolVolumes[poolA] += usd(amountIn_A, tokenIn_A)`
- `poolVolumes[poolB] += usd(amountIn_B, tokenIn_B)`
- `totalVolumeUSD += usd(amountIn_A, tokenIn_A)` only (B is continuation)
- Fees: both legs contribute to `protocolFees[protocol]`.

---

## §7 Flash loans

**Rule 7.1** The FlashLoan `amount` (principal borrowed) contributes **nothing** to volume. It is not counted in `totalVolumeUSD` or any `poolVolumes`.

**Rule 7.2** The FlashLoan `premium` (fee paid) is priced in `asset` and added to:
- `totalFeesUSD`
- `protocolFees[registry[lower(emitter)].protocol]`

**Rule 7.3** Swap events within a flash-loan transaction are real trades. They are counted normally per §6 and §8. The `DecodedSwap.isFlashLoan` flag is set to `true` for informational purposes but does not change how those swaps are counted.

---

## §8 Fees and output shape

**Rule 8.1** For each counted Swap leg, `feeAmount` is priced in `tokenIn`:
- `swapFeeUSD = usd(feeAmount, tokenIn)`
- Added to `protocolFees[registry[lower(pool)].protocol]`
- Added to `totalFeesUSD`

**Rule 8.2** `protocolFees` has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium. A protocol with zero total fees still appears with value `0n`.

**Rule 8.3** `poolVolumes` has an entry for every pool address that had at least one counted Swap leg.

**Rule 8.4** All keys in `protocolFees` and `poolVolumes` are lowercase.

**Rule 8.5** Empty input or no counted events → `totalVolumeUSD: 0n, totalFeesUSD: 0n, protocolFees: {}, poolVolumes: {}`.

**Invariant 8.1** `totalFeesUSD === Σ protocolFees[p]` for all p.

---

## §9 Prices and metadata validation

**Rule 9.1** A missing price (`prices[token]` is undefined) throws `MISSING_PRICE` only when that token is needed to compute USD for a **counted** leg. Tokens in ignored, spoofed, or failed-frame events never trigger this error.

**Rule 9.2** A missing `TokenMeta` (`tokens[token]` is undefined) throws `MISSING_TOKEN_META` under the same conditions.

**Rule 9.3** Price and token lookups are **case-insensitive**: `prices[lower(token)]`, `tokens[lower(token)]`. The lookup tries the lowercase form.

**Rule 9.4** Prices must be `bigint ≥ 0n`. A `bigint` price of `0n` is valid and contributes 0 to USD. A price that is not a `bigint` throws `INVALID_INPUT`.

**Rule 9.5** `TokenMeta.decimals` must be an integer in the range `[0, 77]`. Values outside this range throw `INVALID_INPUT`.

---

## §10 Purity

**Rule 10.1** `calculateFeesAndVolume` does not mutate its `input` argument. The caller's `events` array and all nested objects remain identical before and after the call (`structuredClone` before/after is equal).

**Rule 10.2** No I/O, no network calls, no filesystem access, no clock reads (`Date.now()`, `performance.now()`), no randomness (`Math.random()`, `crypto.getRandomValues()`).

**Rule 10.3** The output is identical for any permutation of `input.events`. Order of events in the array does not affect results.

---

## §11 Errors

All errors thrown by the adapter are instances of `AdapterValidationError` with a stable `code` from the `ErrorCode` union.

| Code | Trigger | Example |
|---|---|---|
| `INVALID_INPUT` | Input shape is wrong; a price is not a bigint; decimals out of range | `input.events` is not an array; `prices['0xabc'] = 3000` (number, not bigint) |
| `MALFORMED_EVENT` | A registered-emitter event passes step 4 but fails strict layout (§3 step 5) | A Swap with 3 topics instead of 4; `data` has odd hex length; address topic with non-zero high bytes |
| `MISSING_PRICE` | A counted leg's token has no entry in `prices` | Swap with tokenIn `0xweth` but `prices['0xweth']` is undefined |
| `MISSING_TOKEN_META` | A counted leg's token has no entry in `tokens` | Swap with tokenOut `0xusdc` but `tokens['0xusdc']` is undefined |
| `MISSING_REBASE_INDEX` | A counted leg uses a rebasing token but no qualifying `RebaseIndex` precedes it in the tx | Swap with rebasing tokenIn, no `RebaseIndex` with smaller logIndex in the same tx |
| `DUPLICATE_EVENT_CONFLICT` | Two events share `(lower(txHash), logIndex)` but differ after normalization | Same position, different `address` or `data` |
| `INVALID_FRAME_GRAPH` | A tx has two `FrameResult` events for the same frameId; a self-referencing parent; or a cycle | `FrameResult(F1, F1, true)` self-parent; `FrameResult(F1, F2, …)` and `FrameResult(F2, F1, …)` cycle |
