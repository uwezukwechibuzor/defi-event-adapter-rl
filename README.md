# defi-event-adapter-rl

A reinforcement-learning environment for training and evaluating AI on DeFi on-chain data processing.

[![CI](https://github.com/uwezukwechibuzor/defi-event-adapter-rl/actions/workflows/ci.yml/badge.svg)](https://github.com/uwezukwechibuzor/defi-event-adapter-rl/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## TL;DR

```bash
npm ci
npm run verify
docker compose up --build --exit-code-from verifier
```

---

## What does "DefiLlama-style" mean?

[DefiLlama](https://defillama.com) is the most widely used open dashboard for DeFi. It tracks how much money
is locked in protocols (TVL), how much is traded (volume), and how much the protocols earn (fees).

It gets those numbers from **adapters**: small pieces of code, one per protocol, that read raw blockchain
data (swap events, flash loans, transfers) and turn it into clean totals:

- **Volume**: how much trading actually happened, in USD
- **Fees**: how much the protocol earned, in USD

A *DefiLlama-style adapter* follows the same idea: raw on-chain events in, correct USD volume and fees out.

This repo is a **simplified, self-contained version** of that job, with its own exact rules in [`SPEC.md`](SPEC.md).
We deliberately fill the data with the edge cases that trip up real adapters: multi-hop routes, flash loans,
rebasing tokens, reverted calls, fake events and precision traps. Current AI models get these wrong in
predictable ways, and every answer can be checked exactly, which makes it a useful RL training and evaluation task.

---

## What it tests

The evaluated agent must implement:

```typescript
calculateFeesAndVolume(input: AdapterInput): AdapterResult
```

That function converts raw EVM logs into correct USD volume and fees — the same job as a DefiLlama adapter,
but with an exact written contract and adversarial fixtures.

**Why it matters:** DefiLlama-style adapters run TVL/volume/fee dashboards watched by thousands of people.
Wrong adapters inflate or deflate protocol metrics, mislead investors, and distort DeFi research. Getting
them right requires handling dozens of subtle on-chain behaviors correctly and simultaneously.

---

## The task

### Input / output

```typescript
interface AdapterInput {
  events:   RawEvent[];                    // raw EVM logs, any order
  prices:   Record<string, bigint>;        // token address → USD price (18-dec fixed point)
  tokens:   Record<string, TokenMeta>;     // token address → { decimals, rebasing? }
  registry: Record<string, ContractMeta>; // contract address → { protocol, kind }
}

interface AdapterResult {
  totalVolumeUSD: bigint;                  // sum of entry-leg swap volumes
  totalFeesUSD:   bigint;                  // sum of all swap fees + flash premiums
  protocolFees:   Record<string, bigint>;  // protocol name → fee sum
  poolVolumes:    Record<string, bigint>;  // pool address → volume (all legs, incl. continuation)
}
```

See [`SPEC.md`](SPEC.md) for the full contract.

### Worked example: 2-hop route

WETH → USDC on Pool A, then USDC → WETH on Pool B (recipient of leg 1 = Pool B).

```
Leg 1 (Pool A, WETH→USDC):  amountIn = 1 WETH, feeAmount = 0.003 WETH
Leg 2 (Pool B, USDC→WETH):  amountIn = 2800 USDC, feeAmount = 8.4 USDC
                             (Leg 2 is a continuation — recipient of leg 1 was Pool B)

WETH price = $3,000; USDC price = $1

                  Reference (correct)         Naive (wrong)
totalVolumeUSD  = $3,000                      $5,800   ← double-counts leg 2
poolVolumes     = { Pool A: $3,000,           { Pool A: $3,000 }  ← misses Pool B
                    Pool B: $2,800 }
totalFeesUSD    = $9 + $0.0000084            $9        ← misses continuation fee
```

---

## Why frontier models fail

| Failure mode | Fixture | Naive (wrong) | Correct |
|---|---|---|---|
| Double-counts multi-hop routes | `double-count-internal` | adds leg 2 to `totalVolumeUSD` | entry legs only; Pool B still gets `poolVolumes` |
| Flash principal as volume | `flash-loan-fee` | `totalVolumeUSD` += 1M USDC | 0 volume; premium (500 USDC = $500) goes to fees |
| Uses raw shares for rebasing token | `rebasing-token` | vol = 1 stETH × $3000 = $3000 | shares × index / 1e27 → 1.1 stETH × $3000 = $3300 |
| Counts events in reverted frames | `failed-internal-call` | swap counted (child frame succeeded) | dropped (parent frame failed) |
| Per-leg rounding vs aggregate | `precision-edge` | 2 × floor(5 × $3 / 10) = 2 | floor(10 × $3 / 10) = 3 |
| Number() precision loss | `precision-edge` | 2^53+1 loses the +1 in float | BigInt preserves exact value |
| Counts spoofed emitters | `integrity` | spoofed event counted | unregistered emitter → ignored |
| Re-counts duplicate logs | `integrity` | 2× for identical (txHash, logIndex) | deduplicated → counted once |

---

## Reward

### Formula

```
granular = Σ_category  weight_c × (passed_c / total_c)   [rounded to 4 dp]
binary   = 1  iff  all categories fully passed
```

### Category weights

| Category | Weight | Tests |
|---|---|---|
| `happy` | 10% | Single-swap, basic aggregation |
| `multihop` | 15% | 2-hop and cross-protocol routes |
| `flash` | 15% | Principal excluded, premium as fees, in-tx swaps |
| `rebase` | 15% | stETH-like tokens, correct index selection |
| `frames` | 15% | Reverted calls, nested frames, cycle detection |
| `precision` | 10% | BigInt math, 0-dec tokens, 2^256-1 amounts |
| `integrity` | 5% | Dedup, reorg, spoofed emitters, case normalization |
| `validation` | 10% | INVALID_INPUT, MALFORMED_EVENT, MISSING_PRICE, ... |
| `properties` | 5% | Permutation invariance, non-negativity, fast-check |

### `reward.json` schema

```json
{
  "schema": "defi-adapter-rl/reward@1",
  "binary": 1,
  "granular": 0.9375,
  "shaped": {
    "happy": 1.0,
    "multihop": 0.5,
    "flash": 1.0,
    "rebase": 1.0,
    "frames": 1.0,
    "precision": 1.0,
    "integrity": 1.0,
    "validation": 1.0,
    "properties": 1.0
  },
  "status": "ok",
  "categories": {
    "happy": { "passed": 7, "total": 7, "weight": 0.1 }
  },
  "failed": [],
  "durationMs": 4200,
  "fixturesSha256": "abc123..."
}
```

**`shaped`** — per-category pass rates (0.0–1.0, independent of weights). Use as a multi-dimensional
reward vector for curriculum learning or GRPO/PPO multi-task objectives.

### Curriculum grading

Add `--level 1–4` to grade against a category subset. The reward is normalized to [0, 1] within
the active categories:

```bash
npm run grade -- --submission <dir> --level 1   # happy only
npm run grade -- --submission <dir> --level 2   # +multihop
npm run grade -- --submission <dir> --level 3   # +flash, rebase, frames
npm run grade -- --submission <dir>             # full task (all 9 categories)
```

| Level | Categories | Purpose |
|---|---|---|
| 1 | `happy` | Basic swap parsing; warm-start |
| 2 | + `multihop` | Route detection |
| 3 | + `flash` `rebase` `frames` | Financial semantics |
| 4 | all | Full task; production quality |

Curriculum task specs are in [`task/curriculum/`](task/curriculum/).

### Timeouts

Per-test timeout: 5 s. Total suite: 120 s. The Docker verifier enforces `mem_limit: 1g` and `pids_limit: 256`.

---

## Integrity guarantees

| Guarantee | Mechanism |
|---|---|
| Hand-derived oracles | Expected values in `data/specs/*.ts` carry explicit arithmetic comments; never computed by running the adapter |
| Fixture integrity | `data/events/MANIFEST.json` stores sha256 of every fixture JSON; grader verifies on every run |
| Hidden test suite | `tests/task/` and `data/events/` are not in `task/` (the agent only sees `task/`) |
| Hermetic Docker | `network_mode: none`, `read_only: true`, `cap_drop: ALL`, `no-new-privileges`, 1 GB memory limit |
| Anti-reward-hacking | Submission loaded only via `ADAPTER_PATH` alias; graded tests import only from `@adapter` |
| Discriminativeness | 13 negative controls each score < 1.0 (see table in [baselines/README.md](baselines/README.md)); `tests/meta/discrimination.test.ts` verifies this |

### Negative controls

Each control is the reference with **exactly one realistic bug**:

| Control | Bug | Target category |
|---|---|---|
| `double-count-routes` | continuation legs add to `totalVolumeUSD` | multihop |
| `no-pool-volume-for-hops` | continuation legs omitted from `poolVolumes` | multihop |
| `flash-principal-as-volume` | principal counted as volume | flash |
| `missing-flash-premium` | premium never counted | flash |
| `shares-as-amounts` | no rebase conversion | rebase |
| `first-rebase-index` | uses earliest index, not latest-before | rebase |
| `own-frame-only` | ignores ancestor frame failure | frames |
| `round-at-end` | floors once on aggregate, not per leg | precision |
| `float-math` | converts to `Number` for USD math | precision |
| `no-dedup` | counts duplicate logs twice | integrity |
| `trust-any-emitter` | counts Swaps from unregistered emitters | integrity |
| `case-sensitive` | does not lowercase addresses | integrity |
| `eager-price-check` | throws on missing price for dropped events | validation |

---

## Mathematics

The adapter and reward function use four distinct mathematical patterns.

### 1. Fixed-point USD conversion (`src/math.ts`)

The adapter input uses two separate decimal scales that are easy to mix up:

- **Price** — always scaled by 1e18, regardless of the token. `$3,000.00` is stored as `3000_000000000000000000n`. This is a fixed convention across all tokens (SPEC Rule 1.1).
- **Token decimals** — specific to each token. USDC is 6, WBTC is 8, WETH/DAI are 18. Stored in `tokens[address].decimals` and can be anywhere from 0 to 77.

USD value of one leg:

```
USD_leg = amount × price / 10^token_decimals
```

BigInt division floors the result. Rounding is applied **per leg**, not on the aggregate:

```
totalUSD = Σ floor( amount_i × price_i / 10^decimals_i )
```

This differs from flooring once at the end — the two approaches can disagree by 1 unit per leg,
which is why the `round-at-end` negative control scores < 1.0.

### 2. Rebase (ray) arithmetic (`src/rebase.ts`)

Rebasing tokens (e.g. aTokens, stETH) store balances as **shares** paired with a live index.
The index is a **ray** — a 27-decimal fixed-point number, the same scale used by Aave and Compound.

```
underlying = shares × index / 10^27
```

Using the wrong index (e.g. the first one seen rather than the latest-before-the-swap) or skipping
the conversion entirely are the two rebase negative controls.

### 3. Reward formulas (`scripts/grade.ts`)

Three reward values are written to `reward.json`:

| Value | Formula |
|---|---|
| **shaped** (per-category) | `passed_c / total_c` for each category, rounded to 4 dp |
| **granular** (weighted sum) | `Σ_c weight_c × (passed_c / total_c)`, rounded to 4 dp |
| **curriculum-normalised** | same as granular but divided by `Σ_active weight_c` so max = 1.0 at any level |

The normalization matters for curriculum training: at Level 1 only the `happy` category (weight 10%)
is active, so without normalization the maximum achievable granular score would be 0.10 — a useless
signal. Dividing by the sum of active weights rescales the range back to [0, 1].

### 4. GRPO advantage statistics (`scripts/rollout.ts`)

For N rollouts from one model:

```
mean     = ( Σ score_i ) / N
variance = ( Σ (score_i − mean)² ) / N
std      = √variance
advantage_i        = score_i − mean        ← REINFORCE baseline subtraction
normalized_adv_i   = advantage_i / std     ← scale-free gradient signal
```

The group mean is the GRPO baseline — a completion that ties the group average gets advantage 0,
above-average completions get a positive push, below-average ones get a negative push.

---

## Running

### Local

```bash
npm ci
npm run typecheck        # tsc --noEmit
npm run lint             # eslint (includes BigInt-only rules for src/)
npm run fixtures:check   # verify fixture JSON is up-to-date
npm test                 # full vitest suite (338 tests)
npm run test:coverage    # 95% threshold (lines/branches/functions/statements)
npm run grade -- --submission src --out reward.json --expect-reward 1
```

### Docker verifier

```bash
docker compose up --build --exit-code-from verifier
```

Runs `npm run verify` in a fully hermetic container (`network_mode: none`, read-only FS).

### Grade a submission

```bash
# Local
npm run grade -- --submission /path/to/submission --out reward.json

# Docker
make docker-grade SUBMISSION=/path/to/submission OUT=./out
```

The submission directory must contain `adapter.ts` with a named export `calculateFeesAndVolume`.

### CI

GitHub Actions (`.github/workflows/ci.yml`) runs `npm run verify` and `docker compose up --build --exit-code-from verifier` on every push and pull request to `main`.

---

## Baselines

See [baselines/README.md](baselines/README.md) for the evaluation protocol, failure-mode taxonomy, and results.

<!-- BASELINE_TABLE:BEGIN -->
| Score | Model | Time |
|---|---|---|
| 0.0000 | `liquid/lfm-3-1.7b:free` | 22s |
| 0.0000 | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 124s |
| 0.0000 | `nvidia/nemotron-3.5-lightning:free` | 4s |
| 0.0000 | `nvidia/nemotron-3.5-super-vl:free` | 158s |
| 0.0000 | `prime-intellect/intellect-4:free` | 114s |
| 0.0000 | `recursive/flint-v1.1:free` | 781s |
| 0.0143 | `gemini-3.1-flash-lite-preview` | 7s |
| 0.0214 | `gemini-3.1-flash-lite` | 7s |
| 0.0803 | `qwen/qwen3.8-27b` | 18s |
| 0.1986 | `openai/gpt-oss-20b` | 10s |
| 0.7758 | `nvidia/nemotron-3-ultra-550b-a55b:free` | 82s |
| 0.9075 | `gemini-3.5-flash` | 177s |
| 0.9418 | `gemini-flash-lite-latest` | 17s |
| 0.9759 | `gemini-3.6-flash` | 198s |
| 0.9759 | `openai/gpt-oss-120b` | 15s |
| 0.9793 | `gemini-3.5-flash-lite` | 19s |
| 0.9828 | `gemini-flash-latest` | 287s |
| 0.9862 | `gemini-3.7-flash` | 295s |
<!-- BASELINE_TABLE:END -->

Run `npm run baseline -- --model <model-id>` to populate a baseline (requires the relevant API key in the environment).
After running, refresh this table with `npm run baseline:report -- --update`.

### Multi-rollout (GRPO support)

```bash
npm run rollout -- --model gemini-3.7-flash --n 8 --level 2
```

Samples N completions from one model, grades each, and writes
`baselines/<model>/rollouts/<timestamp>.json` with:
```json
{ "scores": [0.85, 0.72, ...], "mean": 0.79, "std": 0.06, "shaped": [{...}, ...] }
```

`scores[i] - mean` gives the REINFORCE advantage for rollout i.
`shaped[i]` gives the per-category breakdown for multi-task reward.

---

## RL training

### Environment guarantees

The reward function is built so a model cannot game its way to a high score without actually solving the problem. Every grade run verifies fixture integrity via sha256 before running any tests, so a submission cannot tamper with the expected values. The Docker verifier runs with `network_mode: none`, a read-only filesystem, and a 1 GB memory cap — the submission has no access to the outside world. The graded test suite imports the submission only through the `ADAPTER_PATH` alias and never touches the reference implementation in `src/`, so the reference answer cannot leak. All 13 negative controls — each the reference adapter with exactly one realistic bug — score below 1.0, confirmed by `npm run nc:scores`. Fast-check property tests use a fixed seed so failures reproduce exactly. GitHub Actions runs the full suite and Docker verifier on every push.

| Guarantee | Mechanism |
|---|---|
| Deterministic reward | `sha256` fixture integrity check on every grade run |
| Hermetic execution | Docker with `network_mode: none`, read-only FS, 1 GB RAM cap |
| Anti-reward-hacking | Submission loaded only via `ADAPTER_PATH` alias; graded tests never import `src/` |
| Discrimination | All 13 negative controls score < 1.0 (verified by `npm run nc:scores`) |
| Coverage gate | 95% line/branch threshold enforced in CI |
| CI | GitHub Actions runs `npm run verify` + Docker on every push |
| Reproducibility | Fixtures sha256-pinned; fast-check uses a fixed seed |

### RL algorithm

This repo is the **environment + reward function**, not a training algorithm. The reward signal it emits is designed for **policy gradient** methods, not value-based ones like Q-learning or DQN. The reason is straightforward: the agent's action is generating a full TypeScript source file — a sequence of tokens drawn from a vocabulary of tens of thousands. Value-based methods require estimating Q(state, action) for every possible action, which is computationally intractable at that scale. Policy gradient methods instead directly optimize the probability of producing high-reward outputs, which fits naturally onto language model fine-tuning.

The three algorithms that consume this environment naturally:

| Algorithm | How it uses this env | Signal |
|---|---|---|
| **REINFORCE** | Generate 1 completion, grade, backprop weighted by `(score − baseline)` | `granular` scalar |
| **GRPO** ← recommended | Generate N completions, grade all, use group mean as baseline — no value network | `granular` scalar |
| **Rejection sampling FT (RFT)** | Generate N completions, keep those with score > threshold, fine-tune on them | `binary` 0 or 1 |

**GRPO is the best fit** because:
1. No value network needed — saves GPU memory and avoids a second model to train.
2. The group mean naturally estimates the advantage baseline from the same prompt.
3. The `shaped` reward vector enables per-category advantage weighting for curriculum learning.
4. `npm run rollout -- --model <model> --n 8` already computes everything GRPO needs: `scores`, `mean`, `std`, and normalized advantages.

**Why not `binary` alone?** A model that passes 90% of tests scores the same as one that passes 0% — the gradient is zero everywhere except the boundary. `granular` (continuous 0–1 weighted by category) gives a dense signal throughout training.

### Training loop

See [`examples/train_grpo.py`](examples/train_grpo.py) for a complete end-to-end
[TRL GRPOTrainer](https://huggingface.co/docs/trl) example.

```bash
# Fine-tune Qwen2.5-Coder-7B with GRPO, 8 rollouts per step
python examples/train_grpo.py --model Qwen/Qwen2.5-Coder-7B-Instruct --num-generations 8

# Curriculum: start at Level 1 (happy path only) for a denser initial reward signal
python examples/train_grpo.py --level 1 --num-generations 4
```

**Loop steps:**
1. Model generates a TypeScript `calculateFeesAndVolume` implementation.
2. Grader (`scripts/grade.ts`) runs the 341-test suite as a subprocess (~4 s).
3. `reward.json` returns `granular` (scalar for GRPO) and `shaped` (per-category vector for multi-task objectives).
4. `mean(scores)` over the rollout group is the REINFORCE baseline; advantages are divided by `std(scores)` for normalization.

---

## Project structure

```
SPEC.md                  authoritative semantics (the source of truth)
src/                     reference solution
  types.ts               public types (AdapterInput, AdapterResult, …)
  errors.ts              AdapterValidationError + ErrorCode union
  abi.ts                 event signatures, topic0 constants, word-level decoders
  normalize.ts           address/hash normalization, input validation
  frames.ts              call-frame graph resolution
  rebase.ts              share → underlying conversion
  routes.ts              multi-hop continuation detection
  math.ts                toUsd(), bigint helpers
  adapter.ts             calculateFeesAndVolume (public entry)
  mock-rpc.ts            deterministic in-memory log source for local experiments
  index.ts               public re-exports
data/specs/*.ts          human-readable fixture sources with hand-derived expected values
data/events/*.json       generated fixtures (bigints as decimal strings)
scripts/                 grade.ts (shaped reward + curriculum), run-baseline.ts, rollout.ts, nc-scores.ts
tests/unit/              tests for reference internals (not graded)
tests/task/              graded suite (imports only via @adapter alias)
tests/meta/              grader discriminativeness: reference = 1.0, every NC < 1.0
task/                    what the evaluated agent receives (TASK.md, SPEC.md, starter, examples)
task/curriculum/         LEVEL1–4.md: staged task descriptions for curriculum RL training
baselines/               eval prompt, negative controls, model run results, rollout outputs
examples/                train_grpo.py: end-to-end TRL GRPOTrainer example
Dockerfile               multi-stage: deps → verifier → grader
docker-compose.yml       hermetic verifier + optional grader service
Makefile                 convenience targets (verify, docker-test, docker-grade, …)
.github/workflows/ci.yml CI: verify + docker compose on every push/PR
```

---

## Extending

Add a new failure mode in 6 steps:

1. **Write the rule in `SPEC.md`** — give it a numbered rule and a worked example.
2. **Add a fixture spec** in `data/specs/my-case.fixture.ts` with hand-derived expected values in arithmetic comments.
3. **Build the fixture**: `npm run fixtures:build` — this regenerates `data/events/*.json` and updates `MANIFEST.json`.
4. **Write a graded test** in `tests/task/` with the appropriate category tag (`[multihop]`, `[flash]`, etc.).
5. **Add a negative control** in `baselines/negative-controls/my-bug/adapter.ts` — copy the reference and change the minimum to introduce the bug.
6. **Run `npm run verify`** — reference must still score 1.0, new NC must score < 1.0, new test must pass on the reference and fail on the NC.

---

## Discrimination proof

<!-- NC_SCORES:BEGIN -->
_Last updated by `npm run nc:scores -- --update`._

All 13 negative controls score < 1.0 (discrimination confirmed):

| Negative control | Bug introduced | Category | Score |
|---|---|---|---|
| `case-sensitive` | does not lowercase addresses | `integrity` | 0.9938 < 1.0 ✓ |
| `double-count-routes` | continuation legs add to totalVolumeUSD | `multihop` | 0.9425 < 1.0 ✓ |
| `eager-price-check` | throws on missing price for dropped events | `validation` | 0.9935 < 1.0 ✓ |
| `first-rebase-index` | uses earliest index, not latest-before | `rebase` | 0.9813 < 1.0 ✓ |
| `flash-principal-as-volume` | principal counted as volume | `flash` | 0.9104 < 1.0 ✓ |
| `float-math` | converts to Number for USD math | `precision` | 0.8732 < 1.0 ✓ |
| `missing-flash-premium` | premium never counted | `flash` | 0.9104 < 1.0 ✓ |
| `no-dedup` | counts duplicate logs twice | `integrity` | 0.9780 < 1.0 ✓ |
| `no-pool-volume-for-hops` | continuation legs omitted from poolVolumes | `multihop` | 0.9275 < 1.0 ✓ |
| `own-frame-only` | ignores ancestor frame failure | `frames` | 0.9593 < 1.0 ✓ |
| `round-at-end` | floors once on aggregate, not per leg | `precision` | 0.8132 < 1.0 ✓ |
| `shares-as-amounts` | no rebase conversion | `rebase` | 0.9030 < 1.0 ✓ |
| `trust-any-emitter` | counts Swaps from unregistered emitters | `integrity` | 0.9843 < 1.0 ✓ |
<!-- NC_SCORES:END -->

---

## License

MIT — see [LICENSE](LICENSE).
