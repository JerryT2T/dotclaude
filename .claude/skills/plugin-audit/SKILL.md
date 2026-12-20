---
name: plugin-audit
description: >-
  Project skill of the dotclaude plugin-source repo (NOT part of the shipped
  plugin): audits plugins/devops and plugins/local-llm for token cost vs benefit,
  integrity and Claude-Code currency, repo and ship hygiene, and produces an
  interactive concept-page report with one include/discard card per suggestion.
  Triggers on: "plugin audit", "plugin-audit", "audit the plugin", "Plugin prüfen".
  Also started automatically in the background after a ship that crosses a
  decade boundary (0.289.x -> 0.290.0) or when the last audit is 30+ days
  old, see .claude/skills/do-ship/reference.md.
---

# plugin-audit

Audit of the plugin source, in five steps. Steps 1 and 5 are plain `node` (0 model
tokens); steps 2 and 3 are one subagent each; step 4 is plain `node` plus the
auto-concept hand-off. Rules produce findings — agents only prioritise and phrase.

State lives in `<main repo>/.claude/plugin-audit/` (git-ignored, shared by all
worktrees): `last.json`, `history.json`, `runs/<version>-<timestamp>/`,
`report-pending.json`. `<dir>` below is the run directory.

**Pending report first.** If `<state>/report-pending.json` exists at the start of a
session (a ship-triggered run finished without a live session), skip step 1: its
`dir` holds `results.json` — continue with step 2 (skip a step whose output file
already exists in `<dir>`).

## Step 1 — Collect (deterministic)

```
node .claude/skills/plugin-audit/scripts/audit.js --out <dir> [--skip-tests] [--days N] [--trigger manual|ship]
```

Without `--out` a new `runs/` directory is created. From a ship, run it with the
Bash tool's `run_in_background: true` and carry on; when it completes, continue
with steps 2–5 right away, without asking (`--trigger ship` prints that as a
`[plugin-audit] Next …` line) — never offer the report as an open point. It prints one summary line and
writes `<dir>/results.json` (footprint, mining, benefit, integrity[12], hygiene[8],
tokenWaste[8], net). The token-waste checks (`lib/tokenwaste.js`) read this
machine's state on purpose — CLAUDE.md files in scope, MCP servers and tool
deferral (`ENABLE_TOOL_SEARCH`, proxy base URLs), pinned model/effort and model
switches in the newest session, PreToolUse output filters, subagent model pins,
scheduled tasks against `promptCacheTtl`, the newest session's cache split, and
the alpha token log `~/.claude/devops-token-log.jsonl` (#1002), which also yields the start cost per Claude Projects thread (SessionStart and per-wake characters of every session whose rows carry `thread`). `--skip-tests` skips the tests-lint check (a full audit runs `npm run lint` and only the test files changed since the last audit; the full suite is judged by the CI status of the commit, and its CI duration is a metric, yellow above 1800 s).
Exit 0 unless the arguments are invalid.

## Step 2 — Claude-Code currency (one `devops:research` agent, `model: sonnet`)

Spawn ONE agent. Brief it with: the Claude Code version recorded in the last audit
(`history.json` → last entry `ccVersion`; none → the last 60 days), the task "read the
Claude Code changelog since then and compare it with (a) the hook events and fields
the plugin uses (`plugins/devops/hooks/hooks.json`, `hooks/lib/*.js` transcript and
hook-input parsing) and (b) custom workarounds that a new Claude Code feature may now
make redundant (grep for `workaround`, `hack`, `until Claude Code` in hooks and
deep-knowledge)". It returns `{ccVersion, findings:[{msg, file?, line?, kind:
"breaking"|"opportunity"|"info"}]}`.

Merge into `<dir>/results.json` → integrity check `cc-currency`: `status` red when a
`breaking` finding exists, yellow for `opportunity`, green when only `info`/none;
`findings` as returned; `metrics: {ccVersion}`. Agent failed or no network → leave
the check `skipped` and add the reason as a finding.

## Step 3 — Synthesis (one agent, `model: sonnet`, at most 15 tool calls)

One agent reads `<dir>/results.json` and writes `<dir>/suggestions.json`:

```json
{ "suggestions": [ { "id": "kebab-id", "title": "…", "priority": "high|medium|low",
  "group": "Integrität|Hygiene|Token|Nutzen", "evidence": ["file:line or metric"],
  "change": "one concrete change" } ] }
```

Rules for the agent: every suggestion carries at least one piece of evidence taken
from results.json (a `file:line` finding or a named metric); no claim without
evidence; no new findings; gate catches are frequencies, never token savings; the
`net` figure keeps its uncertainty note; group related findings into one
suggestion; order by priority. **Text that exists for determinism is never
"just deleted" to save tokens**: a rule, a numbered order or a fixed wording
that makes the model act the same way every time is moved into code (a
script, a hook, a check) or rewritten shorter with the same effect — the
suggestion's `change` names where it goes. No suggestions file → `report.js` derives rule-based
suggestions from the red/yellow checks.

## Step 4 — Report (interactive only)

```
node .claude/skills/plugin-audit/scripts/report.js --in <dir>
```

Builds the concept source folder `<dir>/report/` (page.json via concept-build `init`,
mode `free`, locale `de`, one round fragment `rounds/01.html`), runs concept-build
`build` and prints the build line and the built html path. The page has the sections
Überblick, Nutzen-Proxys, Prüfkatalog, Repo- & Ship-Hygiene, Token-Verschwendung and Verbesserungsvorschläge
(one bi-state card per suggestion, include checked by default).

Then open it through the devops **auto-concept** skill, Step 3 (concept bridge +
Edge). The bridge never serves dot-segment paths (`/.claude/…` → 404), so serve a
copy: put `report.html` into an empty site folder outside the repo (the session's
scratchpad), write that folder's `.claude/concept-active.json` (`html_path:
"report.html"`) and start the bridge and both watchers with that folder as root and
`--state` (2026-10-26, v0.320.0) and handle the submission per auto-concept Step 5: every suggestion left on
*Miteinbeziehen* becomes an issue via **auto-issue** or is implemented, as the user
chooses in the page. The report is ONLY interactive — there is no static fallback.
No live session (ship ran headless)? `audit.js --trigger ship` already wrote
`report-pending.json`; the project hook `.claude/hooks/audit-report-pending.js` (SessionStart) tells the next session to open it.

## Step 5 — Record

```
node .claude/skills/plugin-audit/scripts/audit.js --record --in <dir>
```

Appends the run summary (footprint, cost/benefit, check tallies, suggestion count,
`ccVersion`, sizes) to `history.json`, writes `last.json`
(`{version, minor, decade, ranAt, trigger}`), clears a matching
`report-pending.json` and drops the token-log lines this run summarised (up to
the newest timestamp it read; lines written since stay), so the log never fills up. Run it after step 4 even when the user discarded everything —
the decade trigger reads `last.json`.

## Hook audit (on demand, 0 model tokens)

Silent hooks never appear in transcripts, so the audit has two sources: the
transcripts (hook attachments: output, blocks, timeouts, durations, context weight,
compliance) and the plugin's own telemetry file `~/.claude/devops-hook-telemetry.jsonl`
(`hooks/lib/hook-telemetry.js`: every run, silent ones included; a start without an
end = killed/timeout).

```
node .claude/skills/plugin-audit/scripts/hook-audit.js [--days 14] [--only hooks,weight,comply,blocks,telemetry] [--json]
```

Run it before tuning a hook or when the user reports slow turn ends. Extend `CHECKS`
in the script to measure whether the model acts on a new hook instruction.

## Notes

- `scripts/lib/trigger.js --prev X --new Y` decides the automatic run (decade boundary,
  once per decade, or the last audit 30+ days old); a manual run ignores it.
- Not measurable from transcripts: token-guard and local-llm savings. Their hooks write
  ESTIMATES to the savings log (`~/.claude/devops-savings.jsonl`), read back by
  `lib/mining.js` `readSavings` for the audited project only (by `cwd` / transcript path) and
  flagged `estimated`. Delegation savings (`post.agent.savings`) are measured subagent tokens
  times a relative price table (`PRICE_RATIO`), so the saving is an estimate too; gate catches
  are frequencies only.
- Transcripts carry no plugin version; runs are attributed by time window
  (since the last audit, default 30 days).
