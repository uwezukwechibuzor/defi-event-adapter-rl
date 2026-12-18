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
