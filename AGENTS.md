# AGENTS.md — defi-event-adapter-rl

Instructions for any coding agent (Claude Code, Codex, Cursor, Gemini CLI, etc.) working in this repository. `CLAUDE.md` imports this file. If the two ever disagree, this file wins.

## 1. What this repository is

An RL environment that tests whether a model can write a **DefiLlama-style fee and volume adapter** that stays correct on hard on-chain event data. Tasks include multi-hop routes, flash loans, rebasing tokens, reverted call frames, spoofed emitters, reorgs, duplicate logs and extreme BigInt precision.

The repository contains four things. Never mix them up:

| Part | Path | Who sees it |
|---|---|---|
| **Contract** (the semantics, the source of truth) | `SPEC.md` | Builders and the evaluated agent |
| **Reference solution** | `src/` | Builders and the grader only. **Never** goes into the agent workspace |
| **Graded test suite and fixtures** | `tests/task/`, `data/events/` | Grader only (hidden) |
| **Task package** | `task/` (TASK.md, starter stub, public examples) | The evaluated agent |

## 2. Non-negotiable engineering rules

1. **`SPEC.md` is the source of truth.** Code, fixtures and tests must agree with it. If you find an ambiguity, fix `SPEC.md` first (in the same commit), then the code. Never change a test's expected value to match code without checking it against `SPEC.md` by hand first.
2. **BigInt only.** No `number` arithmetic on amounts, prices, indexes or USD values anywhere in `src/`. Don't use `Number()`, `parseInt`, `parseFloat`, `Math.*`, `toFixed` or floating-point literals on value paths. `number` is allowed only for `logIndex`, `blockNumber`, `decimals` and array indexes. ESLint enforces this (`no-restricted-syntax` / `no-restricted-globals`).
3. **Rounding is part of the contract.** USD conversion floors **per leg**: `amount * price / 10n ** BigInt(decimals)`. Then sum. Never round once at the end.
4. **Pure function.** `calculateFeesAndVolume` does no I/O, doesn't mutate its input, reads no clock, uses no randomness, and is deterministic for any permutation of `input.events`.
5. **Addresses and hashes are case-insensitive.** Normalize to lowercase at the boundary. All output keys are lowercase.
6. **Fail loudly on bad data, silently skip irrelevant data.** Malformed events from registered emitters throw `AdapterValidationError` with a stable `code`. Events from unregistered emitters, or with unknown `topic0`, are ignored. A missing price throws only if a *counted* leg needs that price.
7. **Expected values in fixtures are derived by hand**, with the arithmetic in a comment in `data/specs/*.ts`. They are **never** produced by running the adapter. The reference implementation is checked *against* them, not the other way around.
8. **Fixtures are generated, never hand-edited.** Edit `data/specs/*.ts`, then run `npm run fixtures:build`. `npm run fixtures:check` must report no diff.
9. **Tests are the reward function, so treat them like production code.** Each graded test lives in exactly one category (`[happy]`, `[multihop]`, `[flash]`, `[rebase]`, `[frames]`, `[precision]`, `[integrity]`, `[validation]`, `[properties]`). The category tag is the first token of the top-level `describe` name.
10. **Every negative control must score < 1.0, and the reference must score exactly 1.0.** If you add a test that no negative control fails, think about whether it adds signal. If you add a failure mode, add a negative control for it.
11. Don't add runtime dependencies beyond `viem` without a written reason in the commit body.
12. Don't weaken TypeScript strictness, lint rules, coverage thresholds or test timeouts to get green. Fix the code.

## 3. Commands

```bash
npm ci                     # install (lockfile is authoritative)
npm run typecheck          # tsc --noEmit
npm run lint               # eslint, includes the no-float rules
npm run fixtures:build     # data/specs/*.ts -> data/events/*.json
npm run fixtures:check     # regenerate in memory and fail on any diff
npm test                   # full vitest run (unit + task + meta)
npm run test:task          # graded suite only, against ADAPTER_PATH (default src/adapter.ts)
npm run grade -- --submission <dir> [--out reward.json] [--expect-reward 1]
npm run verify             # typecheck + lint + fixtures:check + test + grade reference (must be 1.0)
make docker-test           # docker compose up --build --exit-code-from verifier
```

Run `npm run verify` before every commit. It's the definition of green.

## 4. Repository layout

```
SPEC.md                  authoritative semantics (event ABI, processing rules, rounding, errors)
src/                     reference solution
  types.ts               public types
  errors.ts              AdapterValidationError + ErrorCode union
  abi.ts                 event signatures, topic0 constants, word-level decoders
  normalize.ts           address/hash normalization, input validation
  frames.ts              call-frame graph resolution
  rebase.ts              share -> underlying conversion
  routes.ts              multi-hop continuation detection
  math.ts                toUsd(), bigint helpers
  adapter.ts             calculateFeesAndVolume (public entry)
  mock-rpc.ts            deterministic in-memory log source for local experiments
  index.ts               public re-exports
data/specs/*.ts          human-readable fixture sources with hand-derived expected values
data/events/*.json       generated fixtures (bigints as decimal strings)
scripts/                 build-fixtures.ts, grade.ts, package-task.ts, run-baseline.ts
tests/unit/              tests for reference internals (not graded)
tests/task/              graded suite. Imports ONLY from "@adapter"
tests/meta/              grader discriminativeness: reference = 1.0, every negative control < 1.0
task/                    what the evaluated agent receives
baselines/               eval prompt, negative controls, real model runs
```

## 5. Testing conventions

- Vitest. Graded tests import the system under test **only** through the `@adapter` alias, which resolves `ADAPTER_PATH`. Never import `src/` internals from `tests/task/`.
- One `describe('[category] …')` per behavior. Test names state the rule being checked, e.g. `continuation legs add pool volume but not total volume`.
- Assert the whole `AdapterResult` with `toEqual` on bigint values. Don't use loose matchers.
- Property tests use `fast-check` with a fixed `seed` and `numRuns`, so failures reproduce exactly.
- Per-test timeout 5 s. No test may touch the network or the filesystem outside `data/`.

## 6. Git and delivery protocol

- Identity is **repo-local**, never global:
  ```bash
  git config user.name  "uwezukwechibuzor"
  git config user.email "uwezukwechibuzor@gmail.com"
  ```
- **Author name only.** Don't add `Co-Authored-By:` trailers, "Generated with …" footers, or any other attribution lines. Check after every commit:
  ```bash
  git log -1 --format='%an <%ae>%n%B' | grep -iE 'co-authored|generated with' && echo "FIX TRAILER" || true
  ```
- Conventional Commits (`feat:`, `fix:`, `test:`, `data:`, `docs:`, `chore:`, `ci:`). One commit per build task, with a short bullet body.
- Remote: `https://github.com/uwezukwechibuzor/defi-event-adapter-rl.git`, branch `main`.
- **Never** `--force`, `--force-with-lease`, rewrite pushed history, or put a token inside the remote URL. If a push is rejected (auth, or the remote has unknown commits), stop and report. Don't work around it.
- Never commit `node_modules/`, `dist/`, `coverage/`, `.env*`, `reward*.json` outside `baselines/`, or API keys.

## 7. When you're unsure

Re-read `SPEC.md`. If it really doesn't decide the case, choose the reading that matches DefiLlama adapter conventions, write it into `SPEC.md` as a numbered rule with an example, add a fixture that pins it, and mention it in the commit body.
