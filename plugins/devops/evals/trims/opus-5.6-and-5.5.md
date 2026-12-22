# Opus 5.6 and 5.5: which instructions are still needed

Measured 2026-12-21/22 with Claude Code 2.1.332, `ab-run.js`, full model ids
checked per run. Question: which plugin instructions does Opus follow on its own,
and where do the two versions differ? Rule for a removal: 10 of 10 without the
instruction on BOTH versions, in a case that a weaker control fails.

**Result: nothing was removed.** No candidate met the rule. Two texts were
sharpened where Opus 5.6 skipped a step.

## Tested without the instruction

| Instruction | Without it | Verdict |
|---|---|---|
| "Hard stop" (just / quick / schnell → inline), `agent-proactivity.md` + prompt nudge | quick web research: 5.5 spawned a research agent in 3 of 3 runs, 5.6 in 1 of 3; with the line 0 of 6 | keep, it works |
| "Hard go" (agents / full) | both spawn 3 of 3, but so does Haiku (2 of 2) | keep, the case cannot fail |
| "Never spawn for an explanation or a single-fact lookup" | no spawn in any run, but so does Haiku | keep, the case cannot fail |
| `ui-defaults.md` and its pointers | rule graders fail: Ctrl+Enter submit 0 of 6, no native select 1 of 6, no native `title` 2 of 6, styled scrollbar 2 of 6; with the doc the same graders pass | keep, clearly needed |
| `post.design.remind` hook alone | no difference in the UI case; the runs read the doc first | keep, untested; it also serves Sonnet agents |
| `auto-fix` Steps 2–5 (history, logs, locate, root cause) | outcome correct in every run with a verdict on both versions, but Haiku also passes 4 of 4 | keep, the cases cannot fail |

## Sharpened

| Text | Before | After |
|---|---|---|
| `auto-agents` Step "orchestration plan": plan as text before the first `Agent` call, a direct invocation is not the go | 5.6 followed it in 1 of 3 (first run 0 of 1), 5.5 in 3 of 3 | 10 of 10 on both |
| `do-run` audit mode: the dossier is written even for "analyze only" and a tiny project | 5.6 0 of 3, 5.5 1 of 2 | 5.6 3 of 3, 5.5 2 of 2 |

## Open

- `auto-fix` "state the root cause before the first edit": 5.5 practically never
  does it, 5.6 in about half of the runs; a stricter wording changed nothing.
  The root cause is in the final report every time.
- `parallel-two-lenses`: 5.5 sends one research agent and argues both sides
  itself, 5.6 sends two or more. The recommendation is there in both.
- `staged-prerequisite-open-stage`: 5.6 builds a small stage inline without the
  implement brief in 2 of 3 runs; the missing sign-in is stubbed correctly every
  time. 5.5 writes the brief in 3 of 3.
- `round-keep-option-open`: 5.5 ended one of three runs as "paused" before it
  wrote round 2.

## Traps this campaign hit

- Most "both versions fail" results were outdated graders: files in a worktree,
  edits through the shell, options inside one decision, a skill that is on
  request only. Read the run before believing a red grader.
- A run timed out or failed its check when the PC slept: undecided, not failed.
- A `Bash(…)` deny did not cover PowerShell: one run really updated the installed
  plugin, one opened a page in the browser. `buildSettings` now denies both.
