---
name: do-run
version: 0.3.0
description: >-
  Door for every run of work bigger than one edit: one short question set,
  then implement the prompt, work off the GitHub backlog, run autonomously
  while the user is away or asleep, burn the 5-hour and weekly limits down
  (ONLY on the literal /do-run burn or /run-burn or the "Budget verbrennen"
  answer, never from wording such as burn, budget, limit or token), rethink a
  stuck area from scratch (decided alone, a concept page only for a real
  fork), or run a full audit with evidence per finding. Do NOT trigger for: a
  single known bug, a pure consistency or UI pass, a security-only review,
  repo/branch hygiene, shipping, or a quick edit.
when_to_use: >-
  Triggers: "backlog abarbeiten", "arbeite den backlog ab", "backlog runner",
  "run the backlog", "milestones abarbeiten", "arbeite die milestones ab",
  "arbeite den milestone ab", "autonomous", "run autonomous",
  "run this while I'm away", "afk mode", "autopilot", "/run-burn",
  "gute Nacht", "ich gehe ins Bett", "going to bed",
  "festgefahren", "stuck", "unstuck", "wir drehen uns im Kreis",
  "neu denken", "rethink", "frischer Ansatz", "fresh approach",
  "komplett neu denken", "das führt zu nichts", "audit", "full audit",
  "voller Audit", "auditiere", "auditieren", "prüf alles",
  "komplett durchchecken", "health check der App", "Qualitätsaudit".
layer: 1
invokes: [auto-concept, do-ship, auto-harden, auto-polish, auto-agents, auto-issue]
triggers:
  en: ["backlog runner", "run the backlog", "autonomous", "run autonomous", "run this while I'm away", "afk mode", "autopilot", "/run-burn", "going to bed", "good night", "calling it a night", "stuck", "unstuck", "rethink", "fresh approach", "audit", "full audit"]
  de: ["gute Nacht", "ich gehe ins Bett", "ich geh schlafen", "backlog abarbeiten", "arbeite den backlog ab", "milestones abarbeiten", "arbeite die milestones ab", "arbeite den milestone ab", "festgefahren", "wir drehen uns im Kreis", "neu denken", "frischer Ansatz", "komplett neu denken", "das führt zu nichts", "voller Audit", "auditiere", "auditieren", "prüf alles", "komplett durchchecken", "health check der App", "Qualitätsaudit"]
argument-hint: "[backlog | autonomous | burn | rethink | audit] [--from=do-batch] [task, filter or target]"
allowed-tools: >-
  Bash(*), Read, Write, Edit, Glob, Grep, Agent, SendMessage, Skill,
  AskUserQuestion, CronCreate, CronDelete, CronList,
  EnterWorktree, ExitWorktree, TodoWrite,
  WebFetch, WebSearch,
  mcp__computer-use__*, mcp__claude-in-chrome__*, mcp__Claude_in_Chrome__*,
  mcp__Claude_Preview__*, mcp__Claude_Browser__*,
  mcp__plugin_playwright_playwright__*,
  mcp__plugin_devops_dotclaude__*,
  mcp__ccd_session_mgmt__*
---

# Do Run

One door for every multi-step run. This file is the router: it asks one
question call, at most one follow-up, then runs the matching mode file. Each
mode file is the verbatim body of a former skill; where the router already
answered one of its questions, the mode file says so and reads the answer.

## Step 0 — Load Extensions

Injected by the override loader (`[skill-overrides]` block); none shown → none exist.

## Step 1 — Machine prompts and presets

**Machine prompts never see a question.** Route them straight into the mode
and skip Steps 2–5:

| Prompt starts with | Follow |
|---|---|
| `AUTONOMOUS_AUTOSTART:` | `modes/autonomous.md` Step 0.1 |
| `AUTONOMOUS_RESUME:` | `modes/autonomous.md` Step 0.2 |
| `RUN_BACKLOG_AUTOSTART:` | `modes/backlog.md` Step 0.1 |
| `BURN_RESUME:` | `modes/burn.md` Step 0.6 (the `prompt.burn.resume` hook names the policy) |
| `BURN_AUTOSTART:` | `modes/burn.md` Step 0.3 |
| `QUEUE_RESUME:` | `modes/burn.md` § Cloud, step 5 |
| `BURN_TICK:` | `modes/burn.md` Step 0.7 (the hook's `[burn-tick]` or `[burn-resume]` block names the call) |

The same holds while an AFK lockout is active
(`node "{PLUGIN_ROOT}/scripts/autonomous-lockout.js" check` →
`active: true`): take the click-through answers (every first option, Step 3)
without asking.

**Presets.** An unambiguous signal in `$ARGUMENTS` or the prompt answers a
question in advance. A preset drops the question (or the option) from the
call and is stated in one line before it ("Was: Backlog — aus dem Prompt").
It never reorders the options that remain.

| Signal | Effect |
|---|---|
| `--from=do-batch` | Q1 dropped — the merged batch plan is the prompt (Prompt umsetzen). |
| `backlog`, or a backlog trigger phrase | Q1 dropped → Backlog. |
| `audit`, or an audit trigger phrase | Q1 dropped → Audit. |
| `autonomous`, or an AFK phrase ("while I'm away", "afk", "autopilot") | Q2 shows only its two `Autonom · …` options, in table order. |
| `rethink`, or a stuck phrase (the rethink triggers above) | Q4 marks "Rethink vorher" as recommended. |
| `sleep`, or a first-person bedtime phrase ("gute Nacht", "ich gehe ins Bett", "geh schlafen", "going to bed") | Q2 only its ship half (the flow is Autonom), Q3 dropped (Flexibel), F6 always part of the round. **The round is text, never a dialog**: the user may be gone already, and only a turn that ended lets the 3-minute autostart fire. Nothing left to do → F6 alone, in text. Details: `deep-knowledge/questions.md` § Bedtime round. |
| a ship wish in the task ("inkl. ship", "und shippen", "ship it when green", "ship when done") | Q2 shows only its `… · Ship automatisch` options. |
| a shutdown, resume or desktop-takeover wish | F6 / F5 dropped → the named option; phrases: `deep-knowledge/questions.md` § Follow-up questions. |
| literal `burn` (`/do-run burn`, `/run-burn`) | The whole base call and the follow-up are dropped — the user is leaving: Prompt umsetzen · Autonom · Flexibel (Strikt when armed) · Budget verbrennen; Ship automatisch only with a ship wish in the task, else manuell. One line names it; no base call arms the run contract, so arm it (`node "{PLUGIN_ROOT}/hooks/lib/run-contract.js" arm --mode prompt --flow autonomous --ship <auto|manual> --passes harden,polish`, Step 5b). `modes/burn.md` Step 1 asks the one question that is left, with its one-minute autostart. This row wins over the `backlog` row: a backlog phrase is then the prompt, and the burn queues the open trusted issues itself (`modes/burn.md` Step 2). An open burn in this worktree is continued with the burn, without the Step 2 question. |
| strict already armed for this branch (`node "{PLUGIN_ROOT}/hooks/lib/strict-state.js" status` → `active: true, reason: "on"`) | Q3 dropped → Strikt (`strict off` lifts it, not this question). |

**Channel extras.** Where a channel feature adds to this router, a gated
helper decides in code, not you. Run it only when `$ARGUMENTS` carries a
`--from=<name>` other than `do-batch` (`node "{PLUGIN_ROOT}/scripts/run-extras.js"
from <name>`), and once before Step 3 (`… run-extras.js q4 --session <this session's id>`,
the id the plugin's hooks name in context, e.g. the completion card's
`session_id`). Exit 126, empty
output, `"known":false` or `"extra":null` → nothing changes and nothing is
said about it. `known:true` → read the `doc` § `section` it names before
anything else; that text replaces the presets and questions it names.
`extra` set → add it to Q4 as the last pass option (it counts as a pass: with
another pass Q4 is multi-select, alone it is the single pass beside "Normal
umsetzen"); if chosen it wins (the other ticks are dropped and named in one line) and its
doc says what runs.

The remaining tokens of `$ARGUMENTS` (or the prompt itself) are the task,
the backlog filter or the audit target. A preset reads its signal from the
user's own words, never from a constraint inside the task ("kein
audit-Code anfassen" presets nothing).

**The task stays verbatim.** Before the base call, ALWAYS write the
user's task — the whole prompt minus a bedtime phrase, word for word, never
a summary — to `.claude/run-task.md`, overwriting any earlier one; with no
task (a backlog run, "Rest machen wir morgen") delete the file instead, so a
leftover never becomes this run's task. Every mode reads its task from
there, the autostart and resume prompts point at it, and `ss.run.task`
re-injects it after a compaction. Constraints in it ("Y nicht anfassen",
"inkl. ship") bind the whole run; no answer, no one-sentence goal label and
no later summary overrides them. Under `sleep`, or once the user is away,
no clarifying question about it: decide, log the choice as an open point,
move on. Every mode deletes the file when the run closes (`node
"{PLUGIN_ROOT}/hooks/lib/run-contract.js" done` / `abort`) — except an INTERRUPTED autonomous run, whose resume
reads it again.

## Step 2 — Resume before anything else

`node "{PLUGIN_ROOT}/scripts/autonomous-resume-state.js" probe` — this call
only, never `ls` on the files: absent is the normal case, not an error. Both
`false` → straight to Step 3.

- `autonomous: true` → an interrupted autonomous run (`AUTONOMOUS-RESUME.json`).
- `burn: true` → an interrupted burn (`BURN-STATE.json`, still open).

Ask ONE `AskUserQuestion` (header `"Fortsetzen"`) — its question and the
options per resume state: `deep-knowledge/questions.md` § Resume question.

Every answer but "Run neu starten" skips Steps 3–5 and enters the mode's
resume path with it: `modes/autonomous.md` Step 0.5 "If resuming" or
`modes/burn.md` Step 0.5. The modes do not ask again.

## Step 3 — Base call: up to four questions, one `AskUserQuestion`

Before building this call, read `deep-knowledge/questions.md`: the question
rules, the conditions computed first, and how the answers are read. Under
`sleep` this call is never opened: its questions go out as text (Step 1).

```
Q1  header: "Was?"          multiSelect: false
    question: "Was soll dieser Run tun?"
    1. "Prompt umsetzen (Recommended)"  — Den Auftrag aus deinem Prompt implementieren.
    2. "Audit"                          — Voller Qualitätsaudit mit Belegen; Umsetzen oder Concept fragt die Nachfrage.
    3. "Backlog"                        — Offene Milestones / Issues abarbeiten.   [only when open issues exist]

Q2  header: "Ablauf?"       multiSelect: false
    question: "Bleibst du erreichbar, und wer shippt am Ende?"
    1. "Interaktiv · Ship manuell (Recommended)" — Du bleibst erreichbar und beantwortest Rückfragen. Am Ende zeigt die ready-Card das Ergebnis; PR, Merge und Release machst du selbst.
    2. "Interaktiv · Ship automatisch"           — Du bleibst erreichbar und beantwortest Rückfragen. Ist alles grün, läuft am Ende do-ship (PR, Merge, Alpha-Release) ohne weitere Frage.
    3. "Autonom · Ship manuell"                  — Du gehst weg: Claude fragt nichts mehr, entscheidet selbst und sammelt offene Punkte. Das Ergebnis bleibt auf dem Branch, du shippst danach selbst.
    4. "Autonom · Ship automatisch"              — Du gehst weg: Claude fragt nichts mehr, entscheidet selbst und sammelt offene Punkte. Ist alles grün, läuft am Ende do-ship.

Q3  header: "Umfang?"       multiSelect: false
    question: "Wie weit darf die Änderung greifen?"
    1. "Flexibel (Recommended)"         — Darf inhaltlich erweitern: Angrenzendes, Refactors, eigene Ideen.
    2. "Strikt"                         — Inhalt exakt wie gesagt, vollständig mit Tests, Doku, Aufrufern; offene Wahl wird berichtet.

Q4  header: "Durchgänge?"   multiSelect: false   [only when option 1 or 2 applies, else dropped; questions.md § Reading Q4. Exactly one pass (Rethink, Budget or a channel extra) applies → single-select as written. Two or more apply → multiSelect: true, "Normal umsetzen" dropped, "Nichts davon" last]
    question: "Was kommt dazu?"   [multi-select only: "Was kommt dazu? (Leer lassen = nichts)", with Rethink recommended "(Leer lassen = Rethink vorher)"]
    1. "Normal umsetzen (Recommended)"  — Ohne Zusatz-Durchgang; Harden/Polish laufen wie immer.   [single-select only; always first and the only marker, even when the prompt reads stuck]
    2. "Rethink vorher"                 — Erst frisch neu denken, dann umsetzen; Concept-Seite nur bei echter Weichenstellung.   [only for Prompt umsetzen; stuck prompt: single-select appends " · empfohlen" to this description, multi-select adds " (Recommended)" to the label]
    3. "Budget verbrennen"              — 5h-Fenster und Wochenlimit ausschöpfen: nach deinem Prompt arbeitet der Run in dieselbe Richtung weiter.   [only when burn-plan.js offer says so; never recommended]
    4. "Nichts davon"                   — Direkt umsetzen.   [multi-select only, always last — the Desktop app cannot submit a multi-select with nothing ticked (#635)]
```

## Step 4 — Follow-up: at most one more call

Carry only what the answers leave open, in one `AskUserQuestion` call (max
four questions). No follow-up when nothing is open.

| Answer | Follow-up question(s) |
|---|---|
| Q1 Audit | F1 Ergebnis + F2 Audit-Umfang |
| Q1 Backlog | F3 Milestones (and F4 Issues when loose issues exist) — run `modes/backlog.md` Step 1 fetch, trust gate and presence-cron arm first; they feed the options |
| Q2 Autonom (not Backlog, not Budget verbrennen) | F5 Desktop **only when a desktop takeover adds real value**, F6 PC danach **only when a resume is foreseeable** — a gated-out question is not asked and takes its default; both gates: `deep-knowledge/questions.md` § Follow-up questions. |
| Q2 Autonom with Backlog | F6 PC danach under the same gate (backlog never asks Desktop) |
| Budget verbrennen (not Backlog) | nothing from the router: F5 takes its default, and the PC question is burn mode's own (`modes/burn.md` Step 1 — asked once per burn activity on this PC, in text, with a one-minute autostart). How hard, which sources and what happens after a limit are decided by the burn, not asked. |
| Budget verbrennen with Backlog | F3 / F4 only — they choose where the burn starts. No F6: the run is burn mode's, with its own PC question. Once they are answered, `CronDelete` the presence cron that backlog Step 1 armed (the burn has its own autostart) and write the selection to `.claude/run-task.md` ("Backlog: <milestones / issue numbers>"). |

The follow-up questions F1–F6, and what each answer feeds:
`deep-knowledge/questions.md` § Follow-up questions.

## Step 5 — Umfang

- **Flexibel** → nothing to arm.
- **Strikt** → strict for this run, through the existing strict machinery
  (`{PLUGIN_ROOT}/deep-knowledge/strict.md`, `hooks/lib/strict-state.js`);
  how to arm it: `deep-knowledge/execution.md` § Strikt.

## Step 5b — Run contract

**Armed automatically — no action needed here.** A conscious deviation is
one CLI call, never a silent skip — the completion card shows it as ⚠.
Hooks, gates and CLI: `deep-knowledge/execution.md` § Run contract.

## Step 6 — Run the mode

Read the mode file completely before acting; it replaces this skill's flow
from the named step on. Mode files refer to themselves as "this skill" and to
siblings as "… mode": switching modes means reading the other file in the
same run — never a new Skill call to `do-run`. Every mode file and the skill
it was folded from: `deep-knowledge/execution.md` § Mode files.

**Answers → execution.** `$SHIP` = `auto` / `manual` from Q2, `$STRICT` from
Q3, `$PASSES` = `harden,polish` always (Polish applies only on UI changes,
Step 7). Implementation always goes through `auto-agents`,
the single execution path: `Skill("devops:auto-agents")` with args
`--from=do-run --mode=<interactive|background> --ship=<auto|manual> [--rethink] <task>`
(Interaktiv → `interactive`, Autonom → `background`; `--rethink` after `modes/rethink.md`). Inside a do-run run
`auto-agents` always decides the tier, Inline included — it reports Inline
in one line, never a shortcut around loading the skill (run-contract's
`auto-agents` obligation, Step 5b).

| Q1 | Ablauf | Runs | Mode questions answered here (the mode skips them) |
|---|---|---|---|
| Prompt umsetzen | Interaktiv | [Rethink vorher → `modes/rethink.md`] → `auto-agents` → Step 7 | — |
| Prompt umsetzen | Autonom | [Rethink vorher → `modes/rethink.md` — decides alone; a concept page it opens waits for the user's return] → `modes/autonomous.md` from Step 0.7 with the prompt as task, `$EXEC_MODE=implement`; its Step 6.5 hands back to Step 7 | autonomous Step 1 intake, Step 2 Q1–Q4 (Q1 → implement, Q2 ← F5, Q3+Q4 ← F6) |
| Prompt umsetzen + Budget verbrennen | either | `modes/burn.md` from Step 1 with the prompt as the first tasks → its Step 3 autonomous frame with the burn conveyor → Step 7 | the burn confirmation (the tick is the confirmation); autonomous Step 2 and its start gate (burn Step 1 is the gate). Burn asks its own one question; sources, hardness and the resume policy are never asked. |
| Audit | Interaktiv | `modes/audit.md` with `--scope=<F2> --mode=<F1>` → Step 7 when `implement` | audit Step 2 intake |
| Audit | Autonom | `modes/autonomous.md` frame; its Step 5 work unit is `modes/audit.md` with `--autonomous --scope=<F2> --mode=<F1>`; `$EXEC_MODE` = `implement` (umsetzen) or `analyze` (Concept — the page waits for the user's return) | autonomous Steps 1–2, audit Step 2 |
| Backlog | Interaktiv / Autonom | `modes/backlog.md` from Step 1.3 with F3/F4 as the selection; shutdown/resume ← F6 (Autonom) or `no`/`no` (Interaktiv); ship mandate ← `$SHIP`; passes run per issue | backlog Step 1.2 selection, Step 3.2 ship mandate, Step 3.3 shutdown/resume |
| Backlog + Budget verbrennen | either | `modes/burn.md` from Step 1 with the F3/F4 selection as the start queue (one task per selected issue, `modes/burn.md` Step 2) → its Step 3 autonomous frame with the burn conveyor → Step 7. The burn goes on after the last issue; everything lands on `burn/<slug>`, shipped once at the end when `$SHIP=auto`. | backlog Step 1.2 selection; the burn rows above |

Combinations without a meaning are dropped with one line, never asked:
Rethink vorher with Audit or Backlog; Budget verbrennen with Audit. "Audit
als Concept" runs no passes (the concept page owns what gets built).

## Step 7 — Passes and ship

Runs after implementation, in this order. Autonom runs reach it from
`modes/autonomous.md` Step 6.5 (before that mode's report and Step 8);
backlog runs apply items 1–2 per issue inside its loop and its own ship
step for item 3.

**Gated.** The run contract (Step 5b) refuses a `ship_release` call, and
refuses the final completion card, while a pass is still open for the
segment being closed — the block names the exact `Skill(...)` call that
satisfies it; Polish only when the diff holds UI files. Ship through
`Skill("devops:do-ship")` only, never the
`ship_*` MCP tools directly: `do-ship` is what runs the diff passes and the
Codex review, and the gate cannot see a ship it never ran.

1. **Harden, always** → `Skill("devops:auto-harden")`, args
   `--invoked-by=do-run` (Interaktiv) or `--invoked-by=autonomous` (Autonom), plus
   `--strict` under Strikt.
2. **Polish, on UI changes** → `Skill("devops:auto-polish")`, same args, when
   the change touched a UI file (`{PLUGIN_ROOT}/deep-knowledge/ui-defaults.md`
   § UI file detection, `hooks/lib/ui-files.js`); without one, no call.
3. **Ship.**
   - `$SHIP=auto`, Interaktiv → `Skill("devops:do-ship")`; it renders the card.
   - `$SHIP=auto`, Autonom → arm the lockout first so no ship gate can wedge the
     run on a modal, ship, clear it:
     `deep-knowledge/execution.md` § Autonom ship lockout.
   - `$SHIP=manual` → no ship. Interaktiv: render the `ready` card via
     `render_completion_card`; Autonom: `modes/autonomous.md` Step 7 renders it.

Acting on the auto-agents result block (`ship`, `needs-decision`, `open`)
before the ship: `deep-knowledge/execution.md` § auto-agents hand-off.

## Rules

- One base call, at most one follow-up — every other question a folded skill
  used to ask is answered by them and skipped in its mode file.
- Option order is fixed; the agnostic recommendation is first; click-through
  is a valid run; labels are parallel and never "Ja" / "Nein".
- Budget verbrennen is never recommended and only visible when
  `burn-plan.js offer` says budget would expire unused, or on the literal
  `burn` argument. A burn stopped by a limit is never burned on silently:
  a manual nudge is asked (`prompt.burn.resume`), an automatic resume
  follows the run's policy (continue, unless it was started with it off).
- A burn's job is the limits, not the prompt: it asks at most one question
  call in the first minute, starts by itself without an answer, and goes on
  after the prompt is done (`modes/burn.md`).
- Backlog runs land as ONE batch (one branch/PR/CI run) by default; the
  explicit argument `--per-item` selects one full ship per issue
  (`modes/backlog.md` § Landing lane).
- Ship authority lives in this router (Q2) and in backlog mode's loop. The autonomous engine itself still never ships.
- Harden always, Polish on every UI change — never asked, never silently
  dropped: a conscious skip goes through `node "{PLUGIN_ROOT}/hooks/lib/run-contract.js" skip <ob> --reason`
  and shows on the card (Step 5b, `{PLUGIN_ROOT}/deep-knowledge/run-contract.md`).
- When the request fits no mode and is not an implementation task, say so
  and stop.
- In the main checkout on `main`/`master`, `EnterWorktree` before the first edit and before spawning agents (`{PLUGIN_ROOT}/deep-knowledge/git-hygiene.md` § Main-branch protection).
