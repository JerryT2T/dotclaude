# Codex Integration

Cross-cutting reference for all points where Codex is integrated into devops
workflows. All integrations are **optional** — they activate when the `codex`
CLI is on PATH (`scripts/codex-safe.sh` checks it). The codex-plugin-cc
Claude Code plugin is NOT required: the gates never call `/codex:*` skills.

## Detection & Behavior

Availability = the `codex` CLI: `codex-safe.sh` exits 127 when it is missing
and skips while a stored usage limit is active. Do NOT block workflows if
Codex is unavailable.

## Hard Timeout & Failure-Tolerance (MANDATORY)

Codex calls **MUST** be wrapped so they cannot stall the main session. The
`/codex:rescue` subagent and `codex-companion.mjs task` helper have no built-in
wall-clock ceiling — when the user's Codex usage limit is exhausted, auth
expires, or the upstream service stalls, the Codex process hangs silently and
the calling devops workflow waits forever.

**Rule:** From every devops integration point (skills and agents), invoke
Codex via the plugin wrapper `{PLUGIN_ROOT}/scripts/codex-safe.sh` using the
Bash tool — NOT via `Agent(subagent_type: "codex:codex-rescue")` and NOT via
raw `node codex-companion.mjs` calls.

```bash
bash "{PLUGIN_ROOT}/scripts/codex-safe.sh" "<prompt text>"
# or with a custom ceiling / model:
CODEX_SAFE_TIMEOUT=180 bash "{PLUGIN_ROOT}/scripts/codex-safe.sh" \
  --model gpt-5.3-codex "<prompt text>"
```

The wrapper enforces a **5-minute** default ceiling
(`CODEX_SAFE_TIMEOUT`, seconds) and exits deterministically:

| rc   | Meaning                          | Required Action                                                 |
|------|----------------------------------|-----------------------------------------------------------------|
| 0    | Codex returned output            | Use stdout as advisory input                                    |
| 75   | Codex usage limit exhausted      | **Continue without Codex findings, no wait.** Stderr names the reset time — report "Codex → übersprungen — Limit bis <time>". Do NOT retry. |
| 124  | Timeout exceeded                 | **Continue without Codex findings.** Log "Codex timed out — proceeding without review." Do NOT retry. |
| 126  | `DEVOPS_DISABLE_CODEX=1`         | Skip silently                                                   |
| 127  | `codex` CLI missing              | Skip silently (graceful unavailability)                         |
| 69   | `codex` could not be executed (spawn/exec failure, not a disable) | Surface stderr, continue; Claude API fallback if enabled |
| *    | Codex error (auth, quota, etc.)  | Skip Codex findings, note stderr briefly, continue              |

### Usage limit memory (rc=75)

When Codex answers "You've hit your usage limit … try again at <time>", the
wrapper stores that reset time per user in `~/.claude/codex-limit.json`
(`scripts/codex-limit.js`) and kills Codex at once instead of waiting out the
ceiling. Every later call — any repo, any skill or agent — returns rc=75
immediately until the reset time has passed; the first call after it runs
Codex again and the entry is deleted. No reset time announced → one-hour
retry window.

Codex usable again before the stored reset (plan bought, limit raised) — the
user says so, e.g. "codex limit zurücksetzen", "ich hab jetzt ein Abo":

```bash
bash "{PLUGIN_ROOT}/scripts/codex-safe.sh" --reset-limit    # forget it once
bash "{PLUGIN_ROOT}/scripts/codex-safe.sh" --limit-status   # show it
```

**Hard constraints:**

- Never retry on rc=124 or rc=75. One shot, then move on.
- Never block the user on a Codex result — all findings are advisory.
- Do NOT call `/codex:rescue` via the Agent tool from inside any devops
  skill or agent. The Agent tool has no timeout; if Codex hangs, the whole
  session hangs.
- Users can preemptively disable Codex integration for a session by setting
  `DEVOPS_DISABLE_CODEX=1` in `.claude/settings.local.json` env.

**Pattern used across all integration points:**

```
If the codex CLI is available → run the Codex step AUTOMATICALLY via codex-safe.sh (no user prompt)
If not (rc 127, limit stored) → skip silently, proceed with normal workflow
```

### Claude API fallback (opt-in)

When the user turned on `apiCredit.enabled` (`api-credits.md`), a Codex call
that ends in rc **75**, **124**, **127** or **69** (or Codex not installed) is
followed by ONE call of the same prompt through
`node "{PLUGIN_ROOT}/scripts/claude-api-safe.js" -` (prompt on stdin). It
runs on the plan's monthly API credit, not on the plan's usage limits.
Same rc table, same rules: advisory only, never retried, never blocking;
rc 126 (switch off) is silent. This applies to every integration point
below. A review that has to read the repo itself (not just a diff on
stdin) goes through `claude-api-agent.js --root <repo>` instead — same rc
table, read-only tools (`api-credits.md` § The API agent).

**Key principle:** When Codex is available, it is used **proactively and
automatically** at defined integration points. Codex steps are not "offered" or
"suggested" — they are executed as part of the normal workflow. The user does
not need to opt in per invocation. Codex findings are always **advisory** (never
a hard gate), so automatic execution carries no risk of blocking workflows.

## Integration Points

### 1. /do-ship — Pre-PR Code Review (Step 2, Quality Gates)

**When:** After build + lint + tests pass, before commit/push/PR.
**Call:** `scripts/codex-safe.sh`
**Behavior:**
- **Automatically run** `codex-safe.sh` with the diff as context for independent code review
- Evaluate findings:
  - No findings / clean → continue pipeline
  - Auto-fixable (typos, missing imports, style) → fix inline, continue
  - Judgment required (design concerns, logic flaws, security) → AskUserQuestion with options
- This is a **MUST run** gate, not optional or suggested

**Value:** Only point in the pipeline where a second AI reviews the code
systematically. Tests verify behavior; Codex reviews design and logic.

### 2. /auto-fix — Rescue on Unclear Root Cause (Step 6, Decision)

**When:** Root cause analysis yields no clear result after investigation.
**Call:** `scripts/codex-safe.sh`
**Behavior:**
- After Step 5 (Root cause analysis), if root cause is unclear
- **Automatically invoke** `codex-safe.sh` — do not ask the user first
- Codex investigates independently with fresh context
- Results feed back into the decision matrix
- Continue with hypothesis approach in parallel while Codex works

**Value:** Fresh perspective when Claude is stuck in a debugging loop.

### 3. QA Agent — Codex Review

**When:** QA agent runs verification on changes.
**Call:** `scripts/codex-safe.sh`
**Behavior:**
- **Automatically run** `codex-safe.sh` when QA detects high-risk
  or complex changes (multi-file, architectural, security-sensitive)
- For simple changes (single file, trivial fix) → skip Codex, standard QA only
- Findings included in QA_RESULT output under `codex_review`

**Value:** Independent review from a second AI that challenges assumptions.

### 4. Research Agent — Parallel Delegation

**When:** Research topic has multiple independent angles.
**Call:** `scripts/codex-safe.sh`
**Behavior:**
- Research agent **automatically delegates** 1-2 sub-questions to Codex when
  the topic breaks into 3+ independent angles
- Results merged into the final research report
- Codex findings clearly attributed

**Value:** Parallel research capacity — two AIs investigating simultaneously.

## Token Cost

| Integration Point | Estimated Cost | Frequency |
|---|---|---|
| /do-ship review | ~20-40K tokens | Per ship (~2-5/week) |
| /auto-fix rescue | ~30-50K tokens | When stuck (~1-3/week) |
| QA review | ~20-40K tokens | Per QA run |
| Research delegation | ~20-40K tokens | Per research task |

Note: These tokens are consumed on the **Codex/OpenAI side**, not the Claude
session budget. The only Claude-side cost is the skill invocation overhead.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `/codex:rescue` not found | Plugin not installed | Install via Settings → Plugins |
| Codex auth error | Token expired | Run `codex auth` in terminal |
| Review returns empty | No diff to review | Ensure changes exist vs. main |
| Rescue hangs | Codex job stuck | Cancel and retry |
