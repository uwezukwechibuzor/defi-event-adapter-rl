# Evaluation Prompt

You are being evaluated on your ability to implement a correct DefiLlama-style on-chain event adapter.

## Your task

Implement a TypeScript function called `calculateFeesAndVolume` that accepts an `AdapterInput` and returns an `AdapterResult`.

The types, semantics, edge-cases, and rounding rules are specified in full in `SPEC.md` and `TASK.md` (provided below).

## Deliverable

Respond with a **single TypeScript code block** (```typescript ... ```) containing the complete implementation.

Requirements:
- Export `calculateFeesAndVolume` as a named export
- Use **BigInt arithmetic only** — no `Number()`, `parseFloat`, `parseInt`, `Math.*`, or floating-point literals on value paths
- Match the exact rounding rule: floor per leg, not at the end
- Handle all edge-cases described in SPEC.md: multi-hop routes, flash loans, rebasing tokens, frame graphs, deduplication, spoofed emitters, removed events

The function signature must be:
```typescript
export function calculateFeesAndVolume(input: AdapterInput): AdapterResult
```

You may import from the following modules:
- `viem` (for `toEventSelector` and other utilities)

Do not import from `src/` internals — implement everything from scratch based on SPEC.md.

Your implementation will be run through an automated grader. Each category of behavior has a weight; see TASK.md for the scoring table.
