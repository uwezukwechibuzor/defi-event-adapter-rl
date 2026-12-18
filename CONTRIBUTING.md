# Contributing

This file summarises the [AGENTS.md](AGENTS.md) rules for human contributors.

## Engineering rules (non-negotiable)

1. `SPEC.md` is the source of truth. If code and SPEC disagree, fix the code — or update SPEC first (same commit) if SPEC is genuinely wrong.
2. **BigInt only** in `src/`. No `Number()`, `parseInt`, `parseFloat`, `Math.*`, `.toFixed`, or floating-point literals on value paths. ESLint enforces this.
3. **Per-leg floor rounding**: `usd(amount, token) = amount * prices[token] / 10n ** BigInt(decimals)`. Never round at the aggregate.
4. **Pure function**: `calculateFeesAndVolume` does no I/O, doesn't mutate input, reads no clock, is deterministic for any permutation of `input.events`.
5. **Addresses and hashes are case-insensitive.** Normalize to lowercase at the boundary.
6. Expected values in fixtures are **hand-derived**, not produced by running the adapter. See `data/specs/*.ts`.
7. Fixtures are **generated**, never hand-edited. Edit `data/specs/*.ts`, then run `npm run fixtures:build`.

## Before every commit

```bash
npm run verify
```

This runs: `typecheck → lint → fixtures:check → test → test:coverage → grade (reference = 1.0)`.

## Git identity (repo-local only)

```bash
git config user.name  "uwezukwechibuzor"
git config user.email "uwezukwechibuzor@gmail.com"
```

## Commit style

Conventional Commits: `feat:`, `fix:`, `test:`, `data:`, `docs:`, `chore:`, `ci:`. One commit per task, short bullet body. No co-author trailers.

```bash
git log -1 --format='%an <%ae>%n%B' | grep -iE 'co-authored|generated with' && echo "FIX TRAILER" || true
```

## Never

- Force-push or rewrite pushed history.
- Commit `node_modules/`, `dist/`, `coverage/`, `.env*`, API keys, or `reward*.json` outside `baselines/`.
- Weaken TypeScript strictness, lint rules, coverage thresholds, or test timeouts.
- Change a test's expected value to match code output — re-derive from `SPEC.md` by hand.

## Adding a failure mode

See the [Extending](README.md#extending) section of the README.

## Docker hard stop

If Docker isn't installed or the daemon isn't running, **report it** — do not mark the Docker acceptance step as passed.
