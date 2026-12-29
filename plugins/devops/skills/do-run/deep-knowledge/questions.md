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
  pace this week, at least 10 % above the reserve would expire unused.
  Choosing it means the limits become the job (`modes/burn.md`): the run
  goes on after the prompt is done. It is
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
  through `node "{PLUGIN_ROOT}/hooks/lib/run-contract.js" skip harden|polish --reason "<why>"` and shows
  on the card as ⚠.

## Resume question

Ask ONE `AskUserQuestion` (header `"Fortsetzen"`, question names the task
and, for autonomous, the missing permission; for burn, `{done}` landed ·
`{queue}` open · `{inFlight}` unclear):

- **Autonomous:**
  1. `"Run fortsetzen (Recommended)"` — continue where it stopped.
  2. `"Run neu starten"` — drop the old run (the resume file is deleted), then Step 3.
- **Burn** — a stopped burn is never silently burned on, so this is asked;
  the recommendation is what the burn was started for:
  1. `"Mit Burn fortsetzen (Recommended)"` — targets re-derived from the
     current usage; the limits stay the job.
  2. `"Ohne Burn fortsetzen"` — only the open tasks from the prompt, at
     standard depth on one lane; found tasks dropped.
  3. `"Run neu starten"` — archive to `BURN-STATE.prev.json`, then Step 3.
  A literal `burn` argument into an open burn is the first answer already —
  not asked (SKILL.md Step 1).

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
```

**Under Budget verbrennen none of these is the router's.** A burn is the
last prompt before the user leaves: F5 takes its default, F6 is not asked —
also with Backlog, that run is burn mode's too —
`modes/burn.md` Step 1 asks the PC question itself, once per burn activity
on this PC, in text with a one-minute autostart and "🔴 PC ausmachen" as the
answer nobody gave. How hard the burn goes, where its tasks come from after the
prompt and what happens after a limit stop are decided by the burn
(`modes/burn/deep-knowledge/burn-scheduler.md`), never asked. Backlog keeps
F3 / F4 — they choose the work.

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
  `[budget]` line (or parallel sessions draw on it). The `sleep` preset
  always passes the gate — a user away overnight makes a limit stop
  foreseeable. Gated out → `🟢 PC anlassen · ➖ Resume`
  (no 5h window: `🟢 PC anlassen`).
- **In a Claude Project thread (Q4).** A thread is never asked about
  the budget (`{PLUGIN_ROOT}/deep-knowledge/agent-proactivity-details.md`
  § Thread): Q4 never lists "Budget verbrennen" there.
  Only the person's own literal `/do-run burn` starts a burn in a thread.
  It then runs like every burn — the limits are the job, after a limit stop
  it goes on by itself — and burn mode asks no PC question there: the run
  takes the evening's PC decision when the device has one, else the PC
  stays on (`modes/burn.md` Step 1). The Q4 half is
  enforced by `burn-plan.js offer` (#1261).
- **No 5h window (F6).** The newest `[budget]` line carries a
  `week N%` segment and no `window` segment — `budgetLine()` in
  `hooks/lib/budget.js` drops it exactly when the plan has no 5h limit
  (a verified Ultra account, `{PLUGIN_ROOT}/deep-knowledge/plans.md` § The 5-hour
  limit). Nothing resets after 5 h, so a resume has nothing to wait for:
  F6 offers two options, `🟢 PC anlassen (Recommended)` — PC bleibt an —
  and `🔴 PC ausmachen` as above. `🟢 PC anlassen` → `$SHUTDOWN=no`,
  `$AUTO_RESUME=no`; no resume cron is armed (a burn has no window to wait
  for either: it runs until the week is at its keep).
  A resume phrase preset lands on `🟢 PC anlassen`. A `window` segment —
  an unverified Ultra account included — or unknown usage → the three
  options.
- **Bedtime (`sleep` preset).** F6 always passes its gate there and is part
  of the bedtime round, which is asked in text — § Bedtime round below.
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

After a limit stop a burn goes on by itself (its resume policy is
`continue`). A burn somebody switched off is never switched on again by a
cron, and a run the user ended is never brought back by one. Whatever the user types after a limit is asked by
`prompt.burn.resume` (manual nudge, "Burn fortsetzen" recommended there).
A week that has reset since the burn started ends it regardless.

No F6 option pairs shutdown with resume (`modes/autonomous.md` Step 2 HARD
GATE: `$SHUTDOWN=yes` ⇒ `$AUTO_RESUME=no`). F3/F4 labels are data, exempt from the label rules. When more
milestones and loose issues exist than the call has room for, the rest of
the selection continues in `modes/backlog.md` Step 1.2 — the tool's
four-question cap is the only reason for a second follow-up.

## Bedtime round

The `sleep` preset (SKILL.md Step 1; a skill trigger, no hook): a
first-person "ich gehe ins Bett", "geh schlafen", "gute Nacht", "going to
bed" — not a message ABOUT bedtime or this trigger. The user answers once and
leaves, or is gone before the first question shows. So the round is **text
with a 3-minute autostart, never a dialog**: an open `AskUserQuestion` keeps
the turn open, and a scheduled prompt fires only into an idle session — a
dialog nobody answers would hold the run until morning.

The rest of the bedtime prompt (tasks, constraints, content instructions, a
named skill such as /do-ship or /do-learn) is the task: written verbatim to
`.claude/run-task.md` first (SKILL.md Step 1) and binding for the whole run —
the round never re-asks or shortens it.

**What the round holds.** The base call's questions, built by its rules
(conditions, presets, fixed option order), with three changes: Q3 is dropped
(Flexibel; Strikt when armed), Q2 keeps only its ship half — the flow is
Autonom —, and F6 (plus F5 when its gate passes) is part of it. A preset
drops its question as always. In each question the first option carries
`(Standard)` instead of `(Recommended)`: the click-through answer, and the
one the autostart takes. Nothing is switched on by a timeout that the user
did not ask for — no shutdown, no desktop takeover, no burn.

1. **Arm the autostart first.** `CronCreate`, `recurring: false`, at `now +
   3 minutes` (cron expression as in `modes/autonomous.md` Step 4b); keep the
   job id. The prompt carries every Standard and every preset:

   ```
   AUTONOMOUS_AUTOSTART: bedtime timeout reached, nobody answered. gate=bedtime. Start do-run autonomous mode with: task=<goal>, taskFile=.claude/run-task.md, mode=implement, kind=<prompt|audit>, desktop=no, shutdown=no, autoResume=yes, ship=manual, passes=harden,polish, strict=<on|off>, branch=<current-branch>.
   ```

   Presets change their value: a ship wish → `ship=auto`; "PC danach aus" →
   `shutdown=yes, autoResume=no`; no 5h window → `autoResume=no`; an audit
   preset → `kind=audit` (F1 and F2 take their first options). A backlog
   preset → the autostart is backlog mode's presence cron instead: run
   `modes/backlog.md` Step 1's fetch, trust gate and cron arm **now, before
   this round is written** — with this round's Standards, so `shutdown=no`.
   Only its selection dialog waits for a reply to this round, and a reply
   re-arms that cron as backlog mode says instead of deleting it.
2. **Ask as the turn's last text, then end the turn.** Questions are numbered
   in the order shown, options lettered; wording and order are the base
   call's and F5 / F6's (no 5h window: F6's two options). One line above
   names what a preset already settled.

   ```
   **Gute Nacht.** Ich arbeite autonom weiter. Antworte nur, was anders sein soll, z. B. „2b 3c“.

   **1 · Was?**
   a · Prompt umsetzen (Standard) — Den Auftrag aus deinem Prompt implementieren.
   b · Audit — Voller Qualitätsaudit mit Belegen.
   c · Backlog — Offene Milestones / Issues abarbeiten.

   **2 · Ship?**
   a · Ship manuell (Standard) — Das Ergebnis bleibt auf dem Branch, du shippst danach selbst.
   b · Ship automatisch — Ist alles grün, läuft am Ende do-ship.

   **3 · PC danach?**
   a · 🟢 PC anlassen · ➕ Resume (Standard) — PC bleibt an; nach dem 5h-Reset werden hängende Worktrees mit »weiter« angestoßen.
   b · 🟢 PC anlassen · ➖ Resume — PC bleibt an; kein automatischer Anstoß.
   c · 🔴 PC ausmachen — PC fährt nach Abschluss herunter; wartet auf andere laufende Sessions.

   Ohne Antwort starte ich um <HH:MM> mit dem Standard.
   ```
3. **Resolve.** The next prompt is the user's reply or the cron.
   - **A reply** ("2b 3c", "ship automatisch, PC aus", a sentence) →
     `CronDelete` the autostart. What it names is taken, everything else
     keeps its Standard; what else it says belongs to the task: append it to
     `.claude/run-task.md`. No base call arms the run contract, so arm it
     (SKILL.md Step 5b): `node "{PLUGIN_ROOT}/hooks/lib/run-contract.js" arm --mode <prompt|audit|backlog>
     --flow autonomous --ship <auto|manual> --passes harden,polish
     [--strict]`. Then Step 4's follow-up only for Audit (F1 + F2) or Backlog
     (F3 / F4) — the user just answered, so that one dialog is theirs — and
     Step 6. Budget verbrennen picked → record the PC answer for the burn
     (`burn-activity.js pc --set=<off|on> --source=answer --quote="<the reply>"`); `modes/burn.md`
     Step 1 then has nothing left to ask.
   - **A reply that asks instead of answering** → answer in text, re-arm the
     cron fresh (`CronDelete`, `CronCreate` at `now + 3 minutes`), name the
     new start time in the last line, end the turn.
   - **No reply** → the cron fires and `modes/autonomous.md` Step 0.1 starts
     the run with the Standards (`gate=bedtime`). The prompt arms the run
     contract by itself.

   **No dialog while the autostart is armed, and none after it.** Under
   `sleep` autonomous mode asks nothing either: its permission audit logs
   the suggestions, its start gate stays shut (`modes/autonomous.md` Steps
   0.7 and 4).

**Nothing left to do** ("Rest machen wir morgen") → no run, so no autostart:
ask F6 alone, as the turn's last text, with the lettered options above and
without a start line. Without a reply the PC stays on and nothing is armed.
A reply: `🔴` → `node "{PLUGIN_ROOT}/scripts/bedtime-shutdown.js" start` —
the Home pane's "🛏 Ins Bett gehen": a detached watcher powers the PC off
once no session works any more, the person is away and no busy job runs
(`modes/autonomous.md` Step 8a/8a-bis/8b without a session staying awake;
`… cancel` stops it); say in one line whom it waits for (the JSON's `active`
names). `➕ Resume` → arm the `autonomous-resume-schedule.js` cron
(`modes/autonomous.md` Step 4e). `➖ Resume` or `🟢 PC anlassen` (no 5h
window) → nothing. A PC phrase in the prompt answers it without the question.

**Mid-run comment.** Said as an aside while work already runs (agents
spawned, a run or background task open) → no restart, no round, no
autostart: every running agent and task keeps going; new tasks or
constraints in the message are appended to `.claude/run-task.md` and the
running work's task list, never dropped. Ask F6 alone (plus question 2,
Ship, when the ship decision is still open) as the turn's last text — the
running work wakes the session again, a dialog would hold it. Without a
reply the Standards hold; a reply is folded into the running work whenever
it comes. From then on no more questions. `🔴` arms the fail-safe timer +
watchdog (`modes/autonomous.md` Steps 4d/5.0) and shuts down after the work
through Step 8; `➕ Resume` — the Standard, so armed when asking — arms the
resume cron, and `➖ Resume` or `🔴` deletes it again.
