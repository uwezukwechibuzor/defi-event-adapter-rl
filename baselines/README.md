# Baselines

This directory contains:

| Path | Purpose |
|------|---------|
| `EVAL_PROMPT.md` | The prompt given to evaluated models |
| `negative-controls/` | Reference adapter with one intentional bug each |
| `<model-id>/` | Model run output: `response.ts`, `reward.json`, `meta.json` |

## Running a baseline

```bash
# Requires ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY in environment
npm run baseline -- --model claude-sonnet-4-5
npm run baseline -- --model gpt-4o
npm run baseline -- --model gemini-1.5-pro
```

If no API key is set the script writes a `meta.json` with `"status": "pending"` and
a stub `response.ts`. Run the command again once a key is available.

## Negative controls

Each control is the reference adapter with **exactly one realistic bug**:

| Directory | Bug | Discriminating category |
|-----------|-----|------------------------|
| `double-count-routes` | continuation legs add to totalVolumeUSD | multihop |
| `no-pool-volume-for-hops` | continuation legs omitted from poolVolumes | multihop |
| `flash-principal-as-volume` | principal counted as volume | flash |
| `missing-flash-premium` | premium never counted | flash |
| `shares-as-amounts` | no rebase conversion | rebase |
| `first-rebase-index` | uses earliest index, not latest-before | rebase |
| `own-frame-only` | ignores ancestor frame failure | frames |
| `round-at-end` | floors once on aggregate, not per leg | precision |
| `float-math` | converts to Number for USD math | precision |
| `no-dedup` | counts duplicate logs twice | integrity |
| `trust-any-emitter` | counts Swaps from unregistered emitters | integrity |
| `case-sensitive` | does not lowercase addresses | integrity |
| `eager-price-check` | throws on missing price for dropped events | validation |

All 13 controls score < 1.0 on the graded suite (`npm run grade`).
The reference implementation in `src/` scores exactly 1.0.

## Grader discriminativeness

```bash
npx vitest run tests/meta
```

This runs `tests/meta/discrimination.test.ts`, which verifies that each negative
control produces a different result from the reference on a carefully chosen input.


## Score distribution

<!-- SCORES:BEGIN -->
_Last updated by `npm run baseline:report -- --update`_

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

18 completed · 33 pending/blocked
<!-- SCORES:END -->
