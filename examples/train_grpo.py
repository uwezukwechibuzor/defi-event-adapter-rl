"""
End-to-end GRPO fine-tuning of Qwen2.5-Coder-7B-Instruct on the defi-event-adapter-rl task.

Requirements:
  pip install trl>=0.11 transformers>=4.46 torch datasets accelerate

Usage:
  # From the repo root:
  python examples/train_grpo.py

  # With curriculum (start at Level 1, easier reward signal):
  python examples/train_grpo.py --level 1

  # Adjust rollout count for VRAM budget:
  python examples/train_grpo.py --num-generations 4

The grader (npm run grade) must be callable from this directory.
Install Node >=22 and run `npm ci` before training.
"""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path

# ── Reward function ────────────────────────────────────────────────────────────

REPO_ROOT = Path(__file__).parent.parent  # defi-event-adapter-rl/

def reward_fn(completions: list[str], level: int | None = None, **kwargs) -> list[float]:
    """
    Grade each completion (TypeScript adapter source) using grade.ts.
    Returns a list of granular reward values in [0.0, 1.0].
    """
    scores: list[float] = []

    for code in completions:
        with tempfile.TemporaryDirectory() as tmp:
            adapter_path = os.path.join(tmp, "adapter.ts")
            reward_path  = os.path.join(tmp, "reward.json")

            with open(adapter_path, "w") as f:
                f.write(code)

            cmd = [
                "node", "--import", "tsx/esm",
                "scripts/grade.ts",
                "--submission", tmp,
                "--out", reward_path,
            ]
            if level is not None:
                cmd += ["--level", str(level)]

            result = subprocess.run(
                cmd,
                cwd=REPO_ROOT,
                capture_output=True,
                timeout=120,
            )

            try:
                r = json.loads(Path(reward_path).read_text())
                scores.append(float(r["granular"]))
            except Exception:
                # Compile error, timeout, or malformed output → 0
                scores.append(0.0)

    return scores


def shaped_reward_fn(completions: list[str], level: int | None = None, **kwargs):
    """
    Returns shaped (per-category) rewards for multi-task curriculum learning.
    Each element is a dict: { "happy": 0.9, "multihop": 0.5, ... }
    """
    shaped: list[dict[str, float]] = []

    for code in completions:
        with tempfile.TemporaryDirectory() as tmp:
            adapter_path = os.path.join(tmp, "adapter.ts")
            reward_path  = os.path.join(tmp, "reward.json")

            with open(adapter_path, "w") as f:
                f.write(code)

            cmd = [
                "node", "--import", "tsx/esm",
                "scripts/grade.ts",
                "--submission", tmp,
                "--out", reward_path,
            ]
            if level is not None:
                cmd += ["--level", str(level)]

            subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, timeout=120)

            try:
                r = json.loads(Path(reward_path).read_text())
                shaped.append(r.get("shaped", {}))
            except Exception:
                shaped.append({})

    return shaped


# ── Prompt builder ─────────────────────────────────────────────────────────────

def build_prompt(level: int | None = None) -> str:
    eval_prompt = (REPO_ROOT / "baselines" / "EVAL_PROMPT.md").read_text()
    if level is not None:
        task_md = (REPO_ROOT / "task" / "curriculum" / f"LEVEL{level}.md").read_text()
        spec_md = (REPO_ROOT / "SPEC.md").read_text()
        return f"{eval_prompt}\n\n---\n\n## Task (Level {level})\n\n{task_md}\n\n## SPEC.md\n\n{spec_md}"
    task_md = (REPO_ROOT / "task" / "TASK.md").read_text()
    spec_md = (REPO_ROOT / "SPEC.md").read_text()
    return f"{eval_prompt}\n\n---\n\n## TASK.md\n\n{task_md}\n\n## SPEC.md\n\n{spec_md}"


# ── Training ───────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model",           default="Qwen/Qwen2.5-Coder-7B-Instruct")
    parser.add_argument("--level",           type=int, default=None,
                        help="Curriculum level 1-4 (omit for full task)")
    parser.add_argument("--num-generations", type=int, default=8,
                        help="Rollouts per step (GRPO group size)")
    parser.add_argument("--num-steps",       type=int, default=200)
    parser.add_argument("--lr",              type=float, default=1e-5)
    parser.add_argument("--output-dir",      default="./output/grpo-defi-adapter")
    args = parser.parse_args()

    # Import heavy deps here so the file is importable without them installed
    from trl import GRPOConfig, GRPOTrainer                        # type: ignore
    from transformers import AutoTokenizer                          # type: ignore
    from datasets import Dataset                                    # type: ignore

    prompt = build_prompt(args.level)
    level  = args.level

    # Wrap reward_fn so it captures the level from the outer scope
    def _reward(completions, **kw):
        return reward_fn(completions, level=level, **kw)

    # Single-prompt dataset repeated for training steps
    dataset = Dataset.from_dict({"prompt": [prompt] * (args.num_steps * args.num_generations)})

    tokenizer = AutoTokenizer.from_pretrained(args.model)

    config = GRPOConfig(
        model_name_or_path          = args.model,
        learning_rate               = args.lr,
        num_train_epochs            = 1,
        per_device_train_batch_size = 1,
        gradient_accumulation_steps = args.num_generations,
        num_generations             = args.num_generations,  # rollouts per step
        max_new_tokens              = 4096,
        output_dir                  = args.output_dir,
        logging_steps               = 1,
        save_steps                  = 25,
        # Keep prompt+response in context — the adapter can be long
        max_length                  = 8192,
        # GRPO-specific: normalize advantages within the group
        temperature                 = 0.9,
        top_p                       = 0.95,
    )

    trainer = GRPOTrainer(
        model           = args.model,
        args            = config,
        reward_funcs    = _reward,
        train_dataset   = dataset,
        tokenizer       = tokenizer,
    )

    print(f"Training {args.model} on defi-event-adapter-rl "
          f"(level={args.level or 'full'}, {args.num_generations} rollouts/step)")
    print(f"Reward function: scripts/grade.ts (Node.js subprocess)")
    print(f"Output dir: {args.output_dir}")
    print()

    trainer.train()
    trainer.save_model(args.output_dir)
    print(f"Saved to {args.output_dir}")


if __name__ == "__main__":
    main()
