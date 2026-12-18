# CLAUDE.md

@AGENTS.md

## Claude Code specifics

These notes add to `AGENTS.md`. They never override it.

### Working style
- Start each build task by reading `SPEC.md` and the task's prompt in full. Then write a short plan with TodoWrite/TaskCreate: one item per deliverable, with the final item "run acceptance commands, commit, push".
- Make small, verifiable edits. After any change to `src/`, run `npm run typecheck && npm run test:task` before going on.
- When a test fails, read the assertion diff, re-derive the expected value from `SPEC.md` by hand, and decide whether the **code** or the **fixture spec** is wrong. Write that reasoning down in your reply. Never "fix" a failing test by copying the actual output into the expectation.
- Prefer `Read`/`Edit`/`Write` for files. Use the shell for npm, git, docker and generated output.

### Hard stops: report instead of improvising
- `git push` is rejected for any reason.
- Docker isn't installed or the daemon isn't running. Report it. Don't mark the Docker acceptance step as passed.
- A requested change would need weakening strictness, lint, thresholds or the "reference = 1.0 / controls < 1.0" invariant.
- `SPEC.md` and a prompt instruction contradict each other.

### Commits
- Identity: `uwezukwechibuzor <uwezukwechibuzor@gmail.com>`, set with repo-local `git config`.
- **Do not** append `Co-Authored-By: Claude …` or "🤖 Generated with Claude Code". The commit must carry the author name only. Turn attribution off for this repo in `.claude/settings.json` (see below), and still check every commit with the grep in `AGENTS.md` §6.
- Commit and push only after the task's acceptance commands are green. One commit per task.

### Project settings
`.claude/settings.json` is committed:

```json
{
  "includeCoAuthoredBy": false,
  "permissions": {
    "deny": [
      "Bash(git push --force*)",
      "Bash(git push -f*)",
      "Bash(git reset --hard*)",
      "Read(./.env*)"
    ]
  }
}
```

If your Claude Code version uses a newer attribution key, set that one too. The requirement is no co-author trailer.

### Context hygiene
- Don't paste whole fixture JSON files into the conversation. Use `jq` to show one event, or the `name`/`description` fields.
- Don't read `baselines/*/response.ts` while implementing `src/`. They are deliberately wrong.
