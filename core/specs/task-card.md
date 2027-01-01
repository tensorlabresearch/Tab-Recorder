# Task card template

Every Wave 1+ task handed to an agent is a beads issue whose description follows this card. A task
that cannot name its acceptance command is not ready to hand out.

```
Goal:          one sentence, what exists when this is done
Owned path:    the only directory/files this task may change (e.g. core/tensor/matmul)
Contracts:     specs it must follow (core/specs/ops.md#matmul, core/specs/pack.md#q8) — read-only
Fixtures:      fixture names/sha256s it is checked against, if any
Acceptance:    exact commands that must pass, e.g.
               cd core && blood check && blood test tr.tensor && blood lint
               plus any harness/fixture command
Out of scope:  what not to touch or build (other packages, perf tuning, UI)
Budget:        rough size (lines) and time box; stop and report if exceeded
```

# Agent brief template (DeepSeek implementers)

Paste into the delegate task, filling the braces:

```
You are implementing beads issue {id}: {title}, in /home/wes/code/personal/Tab-Recorder (your own
git worktree and branch). Run `bd show {id}` for the full card.

Before writing code:
1. Read core/BLOOD-NOTES.md and the Blood skill at ~/.blood/toolchains/v0.0.30/share/skill/SKILL.md.
   Blood is a new language you have not seen in training; do not guess syntax — grep the skill
   and `blood guide` when unsure, and use `blood map --sig` to find std functions.
2. Read the contracts the card names under core/specs/. They are read-only. If one is wrong or
   missing something, stop and report what you need instead of changing it.

Rules:
- Change only files under the owned path.
- Inner loop: edit, then `cd core && blood test {package}`. Finish with `blood check && blood lint`.
- Write tests first when porting JS: translate the module's vitest cases into Blood tests.
- If you learn a Blood pitfall, add one row to core/BLOOD-NOTES.md in the same commit.
- Commit on your branch with a conventional message ending in the repo's attribution lines.

Report back: what you built, the acceptance commands and their output, anything you could not do.
```
