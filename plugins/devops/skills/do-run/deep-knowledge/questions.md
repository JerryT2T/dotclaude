# Router Questions — Rules, Conditions, Resume, Follow-up

How `/do-run` Steps 2–4 build their `AskUserQuestion` calls and read the
answers; which question is asked stays in `SKILL.md`. Step numbers and
`modes/…` paths refer to `SKILL.md` and its directory.

## Rules for every question

Apply to the base call, the resume and the follow-up questions alike:

- **Fixed option order.** The options below always appear in exactly this
  order. A condition may hide an option; nothing ever moves one.
- **The first option is the agnostic recommendation** and the only
  single-select option whose label carries `(Recommended)`. What the prompt
  or the user's history suggests never moves the marker or the order — it
  shows as a description suffix instead (Q3), or as a preset (Step 1).
- **Click-through is a valid run.** Accepting the first option of every
  single-select question (Q4 included when one pass applies) and submitting
  a multi-select Q4 empty runs: Prompt umsetzen · Interaktiv · Ship manuell · Flexibel — Harden
  after the implementation, Polish when it touched UI files.
- **Parallel labels.** Short, same shape, the verb in the same place — never
  "Ja" / "Nein".

## Conditions, computed before the call

- **Backlog option** — one cheap probe:
  `gh issue list --state open --limit 1 --json number --jq length`.
  Output `1` → show it. `0`, a non-zero exit, no `gh`, no remote, no auth →
  omit it silently (Q1 then has two options). Skipped when Q1 is preset.
- **Budget verbrennen** — call `mcp__plugin_devops_dotclaude__get_usage`
  once (it freshens `~/.claude/usage-live.json`), then
  `node "{PLUGIN_ROOT}/scripts/burn-plan.js" offer --no-refresh`.
  Show the option only when it prints `"offer": true`: at the user's own
  pace this week, at least 10 % above the reserve would expire unused. It is
  always the last option and never carries `(Recommended)`. In a Claude
  Project thread add `--thread`: the script then prints `"offer": false`
  (`reason: "project-thread"`) whatever the usage, and it does the same on
  its own from the session's thread marker — see "In a Claude Project
  thread" below.
- **Rethink marker** — "reads stuck" means a stuck phrase from Step 1 or an
  explicit `rethink` argument; nothing else.
- **Last choice for Q3.** Scan this conversation for the most recent answer
  to this router's `"Umfang?"` question (the `AskUserQuestion` result in
  your context). If one exists, append `" · zuletzt gewählt"` to the
  **description** of that option. Label, marker and order stay unchanged;
  the user's last choice is one keypress away and visibly flagged.

## Reading the answers

**Reading Q1.** A free-text Q1 answer that names several options by number
("1 und 2") runs them in order — first "Prompt umsetzen" (implement the
chat's own work), then "Audit" (over that work) — never just the first
number read and the rest dropped.

**Reading Q4.** Q4 carries only what changes the run's shape: Rethink
vorher (Prompt umsetzen only) and Budget verbrennen (only on a
`burn-plan.js` offer). Harden and Polish are no option — Harden always
runs after the implementation, Polish whenever the change touched UI files.
When none applies, Q4 is dropped.

- **One pass applies** (Rethink vorher, Budget verbrennen or a channel
  extra) → single-select: `Normal umsetzen (Recommended)` first, then the
  pass. A stuck prompt keeps "Normal umsetzen" first; Rethink carries
  `" · empfohlen"` in its description. No empty-answer wording, no "Nichts
  davon". "Normal umsetzen" → nothing extra; the pass → that pass.
- **Two or more apply** → multi-select, "Normal umsetzen" dropped,
  `"Nichts davon"` — Direkt umsetzen — last (#635: the Desktop app cannot
  submit a multi-select with nothing ticked).

`AskUserQuestion` has no pre-selection: an option can be marked, never
pre-ticked. The multi-select question text therefore names what an empty
answer runs. The rules below are the multi-select case.

- **Nothing ticked** → every option whose label carries `(Recommended)`
  (Rethink vorher when the prompt reads stuck), else nothing extra.
- **"Nichts davon"** → nothing extra; Harden and Polish run as always.
- **An empty Other** ("Sonstiges" / "Something else" without text) → the
  same as nothing ticked: the question text names the empty answer, so an
  empty Other is that answer. Never ask again (`post.ask.answers` says so;
  it also never asks when the same call answered Q2 with `Autonom · …` —
  the user is leaving).
- **Anything ticked** → exactly the ticked options, nothing added.
- **A pass that should not run** → not an answer here: a conscious skip goes
  through `run-contract.js skip harden|polish --reason "<why>"` and shows
  on the card as ⚠.

## Resume question

Ask ONE `AskUserQuestion` (header `"Fortsetzen"`, question names the task
and, for autonomous, the missing permission; for burn, `{done}` landed ·
`{queue}` open · `{inFlight}` unclear):

- **Autonomous:**
  1. `"Run fortsetzen (Recommended)"` — continue where it stopped.
  2. `"Run neu starten"` — drop the old run (the resume file is deleted), then Step 3.
- **Burn** — a stopped burn is never silently burned on; the default
  finishes the user's tasks without it:
  1. `"Ohne Burn fortsetzen (Recommended)"` — open core tasks at standard
     depth on one lane; filler dropped.
  2. `"Mit Burn fortsetzen"` — plan re-derived from the current usage.
  3. `"Run neu starten"` — archive to `BURN-STATE.prev.json`, then Step 3.

## Follow-up questions

```
F1  header: "Ergebnis"      multiSelect: false
    1. "Audit umsetzen (Recommended)"   — Sichere Fixes anwenden, vorher/nachher belegt.
    2. "Audit als Concept"              — Nichts ändern; Befunde + Roadmap als Concept-Seite.

F2  header: "Audit-Umfang"  multiSelect: false
    1. "Chat-Arbeit prüfen (Recommended)" — Was dieser Chat gebaut hat.   [only when this chat wrote files or commits]
    2. "Alles prüfen"                     — Ganze App, alle Dimensionen, plus 48h-Anforderungen.   [(Recommended) when option 1 is hidden]
    3. "48h-Anforderungen prüfen"         — Nur funktionale Anforderungen der letzten 48 h.

F3  header: "Milestones"    multiSelect: true
    options = milestone title + trusted open-issue count (modes/backlog.md Step 1.2)

F4  header: "Issues"        multiSelect: true
    options = loose trusted issues without milestone (modes/backlog.md Step 1.2)

    >4 options → split into further questions of the same call, headers exactly
    "Milestones 2", "Milestones 3" … / "Issues 2", "Issues 3" … (the run contract
    reads only these headers).

F5  header: "Desktop"       multiSelect: false   [only behind the desktop gate below]
    1. "Desktop frei lassen (Recommended)" — Kein Maus/Tastatur-Takeover; Browser-Tests laufen trotzdem.
    2. "Desktop übernehmen"                — Computer-Use für native Apps.

F6  header: "PC danach"     multiSelect: false   [only behind the resume gate below]
    1. "🟢 PC anlassen · ➕ Resume (Recommended)" — PC bleibt an; nach dem 5h-Reset werden hängende Worktrees mit »weiter« angestoßen.
    2. "🟢 PC anlassen · ➖ Resume"          — PC bleibt an; kein automatischer Anstoß.
    3. "🔴 PC ausmachen"                     — PC fährt nach Abschluss herunter; wartet auf andere laufende Sessions und fährt auch dann herunter, wenn das Nutzungslimit den Run abbricht.
    [no 5h window: options 1 and 2 become one, "🟢 PC anlassen (Recommended)" — PC bleibt an. — see "No 5h window" below]

F7  header: "Burn-Resume"   multiSelect: false   [only with Budget verbrennen, never without a 5h window, never in a Claude Project thread]
    question: "Stoppt das Limit den Burn und der Auto-Resume stößt nach dem Reset an: weiterbrennen? (Gilt nur mit »🟢 PC anlassen · ➕ Resume«.)"
    1. "Burn fortsetzen (Recommended)"     — Nach dem Reset läuft der Burn mit neu berechnetem Plan weiter.
    2. "Burn abschalten"                   — Nach dem Reset nur noch die offenen Hauptaufgaben, Standard-Tiefe; Füll-Tasks entfallen.

F8  header: "Zusatz-Tasks"  multiSelect: true    [only with Budget verbrennen, not with Backlog]
    question: "Welche Quellen sollen zusätzlich Tasks liefern? (Leer lassen = nur dein Prompt)"
    1. "Issues"                            — Offene, vertrauenswürdige Issues.   [only when open issues exist — the Backlog probe]
    2. "TODO/FIXME"                        — TODO/FIXME/HACK-Kommentare im Code.
    3. "Lint & Typen"                      — Lint- und Typfehler.
    4. "Coverage-Lücken"                   — Ungetestete Dateien und Funktionen.
```

**F5 and F6 are gated — do not bother the user with them by default.** A
gated-out question is simply not asked; its default holds and is named in
one line only when it matters ("Desktop bleibt frei · PC bleibt an").

- **Desktop gate (F5).** Ask only when a mouse/keyboard takeover adds real
  value: verifying the change needs a native, non-browser GUI — the project
  is a desktop, game or mobile-emulator app (Electron, Tauri, WPF/WinUI, Qt,
  Unity/Godot, Android/iOS emulator) **and** the task touches its UI, or
  the prompt names native-app interaction. Web apps, CLIs, libraries,
  backends, docs and plugin code never get it — browser tools cover web
  UIs without the desktop. Gated out → `Desktop frei lassen`.
- **Resume gate (F6).** Ask only when hitting the 5h limit is foreseeable,
  with buffer: estimate the run's share of the 5h window (short prompt run
  ~10–20 %; long run — a backlog of ≥ 3 issues or milestones, "Alles
  prüfen", parallel lanes — ≥ 50 %), add half of it again as buffer, and
  ask when that reaches the window's remaining headroom from the newest
  `[budget]` line (or parallel sessions draw on it). Budget verbrennen
  and the `sleep` preset always pass the gate — a user away overnight
  makes a limit stop foreseeable. Gated out → `🟢 PC anlassen · ➖ Resume`
  (no 5h window: `🟢 PC anlassen`).
- **In a Claude Project thread (Q4, F7).** A thread is never asked about
  the budget (`{PLUGIN_ROOT}/deep-knowledge/agent-proactivity-details.md`
  § Thread): Q4 never lists "Budget verbrennen" there, and F7 is not asked.
  Only the person's own literal `/do-run burn` starts a burn in a thread;
  its resume policy is then `off` without a question (`--resume-auto=off`),
  as for a run nobody attends — a limit stop is asked on the manual nudge
  (`prompt.burn.resume`). The Q4 half is enforced by `burn-plan.js offer`
  (#1261); the F7 half is this rule.
- **No 5h window (F6, F7).** The newest `[budget]` line carries a
  `week N%` segment and no `window` segment — `budgetLine()` in
  `hooks/lib/budget.js` drops it exactly when the plan has no 5h limit
  (a verified Ultra account, `{PLUGIN_ROOT}/deep-knowledge/plans.md` § The 5-hour
  limit). Nothing resets after 5 h, so a resume has nothing to wait for:
  F6 offers two options, `🟢 PC anlassen (Recommended)` — PC bleibt an —
  and `🔴 PC ausmachen` as above. `🟢 PC anlassen` → `$SHUTDOWN=no`,
  `$AUTO_RESUME=no`; no resume cron is armed and F7 is not asked (a limit
  stop of the burn is asked on the manual nudge, `prompt.burn.resume`).
  A resume phrase preset lands on `🟢 PC anlassen`. A `window` segment —
  an unverified Ultra account included — or unknown usage → the three
  options.
- **Bedtime (`sleep` preset, a skill trigger — no hook).** A first-person
  "ich gehe ins Bett", "geh schlafen", "gute Nacht", "going to bed" — not
  a message ABOUT bedtime or this trigger — → the user answers once and
  leaves: F6 (and F5 when its gate passes) move INTO the base call, Q3 is
  dropped (Flexibel), Q2 shows only its `Autonom · …` options — at most
  four questions, one `AskUserQuestion`. Nothing left to do ("Rest machen
  wir morgen") → ask F6 alone: `🔴` →
  `node "{PLUGIN_ROOT}/scripts/bedtime-shutdown.js" start` — the Home pane's
  "🛏 Ins Bett gehen": a detached watcher powers the PC off once no session
  works any more, the person is away and no busy job runs
  (`modes/autonomous.md` Step 8a/8a-bis/8b without a session staying awake;
  `… cancel` stops it); say in one line whom it waits for (the JSON's
  `active` names); `➕ Resume` → arm the
  `autonomous-resume-schedule.js` cron (`modes/autonomous.md` Step 4);
  `➖ Resume` or `🟢 PC anlassen` (no 5h window) → nothing.
  The rest of the bedtime prompt (tasks, constraints, content
  instructions, a named skill such as /do-ship or /do-learn) is the task:
  written verbatim to `.claude/run-task.md` before the base call (SKILL.md
  Step 1) and binding for the whole run — the base call never re-asks or
  shortens it. Known limit: an unanswered base call waits — the run
  starts only once the user answered it.
  **Mid-run comment.** Said as an aside while work already runs (agents
  spawned, a run or background task open) → no restart, no base call:
  every running agent and task keeps going; new tasks or constraints in
  the message are appended to `.claude/run-task.md` and the running work's
  task list, never dropped; ask F6 alone (plus the Q2
  `Autonom · Ship …` pair when the ship decision is still open) and fold
  the answer into the running work — from then on no more questions,
  `🔴` arms the fail-safe timer + watchdog (`modes/autonomous.md` Steps
  4d/5.0) and shuts down after the work through Step 8; `➕ Resume` arms
  the resume cron.
- **Phrase presets (Step 1).** "PC danach aus", "fahr den PC runter",
  "shutdown" → F6 = `🔴 PC ausmachen`; "resume nach dem Limit",
  "weitermachen nach dem Reset" → F6 = `🟢 PC anlassen · ➕ Resume`
  (no 5h window: `🟢 PC anlassen`);
  "übernimm den Desktop", "teste mit Maus/Tastatur" → F5 = `Desktop
  übernehmen`. A preset answers the question whether or not its gate
  passed — shutdown stays reachable without asking everyone.

F6's first option — the recommendation — is `➕ Resume`; the order never
changes. Without a 5h window it is `🟢 PC anlassen`, `🔴 PC ausmachen`
stays last.

F7 is the auto-resume answer for the burn: whatever the user types after a
limit is asked again by `prompt.burn.resume` (manual nudge, "Burn
abschalten" recommended there); only the unattended resume follows F7. A
week that has reset since the burn started switches it off regardless. F8
feeds `modes/burn.md` Step 5: issues assigned to the user are core work
(P2); lint and type fixes are mechanical (P1); TODOs, coverage gaps and
unassigned issues are filler (P3–P5). Mechanical and filler tasks always run
at standard depth.

No F6 option pairs shutdown with resume (`modes/autonomous.md` Step 2 HARD
GATE: `$SHUTDOWN=yes` ⇒ `$AUTO_RESUME=no`). F3/F4 labels are data, exempt from the label rules. When more
milestones and loose issues exist than the call has room for, the rest of
the selection continues in `modes/backlog.md` Step 1.2 — the tool's
four-question cap is the only reason for a second follow-up.
