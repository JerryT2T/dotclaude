---
name: auto-fix
version: 0.4.0
description: >-
  Root-cause-first bug fix that reports file:line. On request only (typed
  /auto-fix, asked for by name, or a Fix button prompt); a plain bug report is
  fixed inline, not here.
layer: 2
invokes: [auto-agents]
user-invocable: false
triggers: {}
argument-hint: "[optional: describe the symptom or paste error]"
allowed-tools: Read, Grep, Glob, Bash(git log *), Bash(git diff *), Bash(git bisect *), Bash(npm *), Bash(node *), AskUserQuestion, mcp__plugin_devops_dotclaude__health_check, mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_devops_dotclaude__render_completion_card
---

# Fix

Diagnose and fix the issue: `$ARGUMENTS`

## Step 0 — Load Extensions

Injected by the override loader (`[skill-overrides]` block); none shown → none exist.

Project extensions define framework-specific log paths (e.g., Electron logs in
`%APPDATA%/<app>/logs/`, Angular dev server console, etc.).

Codex context: Read `{PLUGIN_ROOT}/deep-knowledge/codex-integration.md` — this skill auto-invokes Codex on unclear root cause (§2 in that doc). Codex **MUST** be called via `{PLUGIN_ROOT}/scripts/codex-safe.sh` (5-min hard timeout, see "Hard Timeout & Failure-Tolerance" section), NEVER via the `/codex:rescue` Agent tool. Detect Codex availability now so Step 6 can act on it.

## Step 1 — Triage: what broke?

If `$ARGUMENTS` is empty or vague, ask ONE focused question via `AskUserQuestion`:
- "Was ist passiert?" with options like: "Error in console", "Blank screen", "Crash on startup", "Wrong behavior"
- Do NOT ask multiple questions — get the symptom, then investigate.

## Step 2 — Check recent changes first

The most common cause of bugs is recent code changes. Before reading logs:

```bash
git log --oneline -5
git diff HEAD~1 --stat
```

If the symptom appeared after a specific commit, focus investigation there.

## Step 3 — Discover and read logs

Search for logs automatically — don't assume fixed paths:

1. `Glob` for `**/*.log` and `**/logs/**` in the project root
2. Check project extension for framework-specific log locations
3. Read the most recent log file first — don't read all unless needed

## Step 4 — Locate the failure point

Search for the error string via `Grep`. Follow the stack trace to the originating file and line.

## Step 5 — Root cause analysis

Find the actual broken invariant — not just the symptom. Ask:
- What assumption is violated?
- What changed that broke this assumption?
- Is this a data issue, a logic issue, or a configuration issue?

## Step 6 — Decision: fix or propose?

| Situation | Action |
|-----------|--------|
| **Trivial fix** (typo, missing import, off-by-one) | Fix immediately, report what was wrong |
| **Clear root cause, low risk** (single file) | Fix immediately, explain root cause |
| **Clear root cause, medium risk** (multiple files) | Propose fix via `AskUserQuestion` |
| **Unclear root cause** | Present findings, propose 2-3 hypotheses, ask user. **Automatically invoke** Codex via Bash: `bash "{PLUGIN_ROOT}/scripts/codex-safe.sh" "<investigation prompt>"` for parallel independent investigation. Handle exit codes per codex-integration.md "Hard Timeout" section: rc=124 → continue without Codex findings, note "Codex timed out"; rc=75 → usage limit (stored until reset), continue without Codex, note it; rc=126/127 → skip silently. Never use the `/codex:rescue` Agent tool. |
| **Architectural issue** | Report root cause, do NOT fix — recommend planned approach |

## Step 7 — Implement fix (if appropriate)

**Before the first Edit or Write, state the root cause in one sentence** in
your reply: the broken invariant, not the symptom. If you cannot name it in
one sentence, the root cause is still unclear: go back to Step 6.

Before writing the fix, run the inline pre-mortem from
`{PLUGIN_ROOT}/deep-knowledge/pre-mortem.md` — with special focus on the
question: **"How could this fix break something else?"** A fix that resolves
the reported symptom while regressing a sibling path is a net loss. Cover:

- Which other callers rely on the behaviour I'm about to change?
- Does this fix paper over a deeper invariant violation?
- Could the root cause reappear in a different branch of the same code path?

**The fix executes through the `auto-agents` skill** — the single execution
path of every implementing skill. Diagnosis (Steps 1–6) and the pre-mortem
stay here; `auto-agents` only decides how the change is carried out and runs
it:

- **Inline** — a trivial fix or a clear single-file, low-risk one (the first
  two rows of Step 6) is the Inline tier by definition: apply it yourself,
  without loading `auto-agents` (its Inline tier has no table, no agent and
  no result contract — `auto-agents` § 2.1 lets a caller skip it there).
- **Anything larger** — a multi-file fix the user approved in Step 6, or one
  that needs a parallel test run: invoke the Skill `auto-agents` with
  `--from=auto-fix --mode=interactive` (`--mode=background` when this skill
  runs unattended) and the fix brief: root cause with file:line, the change
  to make, the pre-mortem findings, and how to verify. Take its result back
  here — `open` items and a `needs-decision` go into the Step 8 report; this
  skill never ships, so its `ship` field is ignored.

Then verify:
1. The specific error no longer occurs
2. Related functionality still works
3. Run tests if available

## Step 8 — Report (the card's `answer`)

Write the report before the card call and pass it as the card's `answer`; when
no card can be rendered, it is your reply. It answers the user's request
(#642): never drop it because the card's `changes` names the same fix or
because nothing was changed. Always report:
- **Root cause**: the exact file:line where the failure originates
- **What was wrong**: the broken assumption or logic error
- **What was fixed**: the change made (or proposed)
- **Confidence level**: "Sicher behoben" vs. "Hypothese — braucht Verifizierung"

## Step 9 — Completion Card

Call `mcp__plugin_devops_dotclaude__render_completion_card` with the
variant that matches the outcome — variant is NOT fixed for this skill:

| Outcome | Variant |
|---------|---------|
| Fix applied + app/service can be tested | `test` (prefer — include `userTest` steps) |
| Fix applied, no user-visible testing needed | `ready` |
| Diagnosed only, no fix made (proposal/architectural) | `analysis` |
| Could not reproduce / infeasible / aborted | `aborted` (include `cta.reason`) |

Pass: `variant`, `summary`, `lang`, `session_id`, **`answer` (the Step 8 report,
always)**, `changes` (file:line of root cause → what was fixed), and `state`
when files changed.

Output the returned markdown VERBATIM as the LAST thing in the response —
nothing after the closing `---`.

## Rules

- Root-cause first — never propose symptom-only workarounds unless explicitly asked.
- No fallbacks by default — propose as alternatives if relevant.
- Report the exact file:line where the failure originates.
- If `git bisect` would help, offer it as an option.
- Implementation above the Inline tier runs through `auto-agents` (Step 7),
  never through a second, private agent fan-out.
