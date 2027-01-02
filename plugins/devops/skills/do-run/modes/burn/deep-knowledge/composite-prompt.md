# Burn — Composite Prompt Template

Build the autonomous task prompt as follows, then pass it as `$ARGUMENTS`
to autonomous mode (`modes/autonomous.md`, same skill). Autonomous mode
handles permission priming, execution and reporting; under burn it opens no
start gate (burn Step 1 was the gate), arms no resume cron and no shutdown
timer of its own (`modes/burn.md` Step 3), and its Step 5 runs auto-agents
with `--burn=<project root>/BURN-STATE.json`.

The targets and the plan live in `BURN-STATE.json` (written by
`burn-plan.js init` in burn Step 2). The run never re-derives them and never
computes a lane, a keep or a fit by hand — `burn-plan.js gate` decides every
spawn and every refill round, and re-sizes the lanes at every call.

```
BURN MODE ACTIVE — die Limits sind der Auftrag, der Prompt ist die Richtung.
Jeder Task landet einzeln, das Skript entscheidet.

## Auftrag des Nutzers (wörtlich: .claude/run-task.md)
{user's prompt}

## Start-Queue (steht in BURN-STATE.json — nur zur Übersicht)
{P0 tasks from the prompt}   [size, profile]
Danach füllt das Gate nach (refill): erst was der Nutzer in dieselbe Richtung
als Nächstes wollen würde, dann Backlog, Audit, Härtung — bis die Limits
erreicht sind.

## Burn-Ziele (aus burn-plan.js init — nicht neu herleiten)
- {startLine}
- Profil: {profile} · Lanes: {lanes} (das Gate passt sie an)
- Integration-Branch: burn/{slug}
- Auto-Resume nach Limit: {continue | off}
- State: {project root}/BURN-STATE.json

## Ausführung
auto-agents mit --burn={project root}/BURN-STATE.json — Conveyor statt Waves
(skills/auto-agents/SKILL.md § Burn conveyor):
1. node burn-plan.js gate → spawn · refill · wait · hold · pause · finish · stop
   (nur `finish` beendet den Run; `stop` = war schon beendet, nichts tun)
2. spawn: Agent mit den models-Overrides aus dem Gate, danach
   burn-plan.js state agent <id> --agent-id=… --branch=… --worktree=…
3. Agent committet `wip(burn): …` nach jedem grünen Teilschritt (mind. alle ~10 Tool-Calls)
4. passes aus dem Gate (redteam) für substanzielle Diffs
5. gezielte Tests → Merge in burn/{slug} → Push nur, wenn das Repo ein Remote hat
   (`git remote` nicht leer): git push -u origin burn/{slug} (non-force, nie main,
   kein PR, kein Ship) → burn-plan.js state land <id> --sha=…
   Ohne Remote (oder Session auf main): Merge bleibt lokal, kein Push-Versuch →
   burn-plan.js state land <id> --sha=… --pushed=false
6. refill → eine Runde neuer Tasks finden (burn-refill.md, ein Hintergrund-Agent),
   mit burn-plan.js state enqueue --round=<round aus dem Gate> zurückgeben — auch eine leere Antwort;
   lastCall: true → die breite letzte Runde (burn-refill.md § Last call)
7. pause → beide Crons aus dem Gate armen (state resume-cron), Report „pausiert bis …", Turn beenden
8. wait/hold mit retryCron (nichts läuft: Runde steht aus, Usage unlesbar, andere Sessions
   gehen vor) → Cron aus retryCron mit „BURN_TICK: <reason>", Turn beenden
   wait „paused" → der Run wartet auf sein Fenster: Turn beenden, NIE state finish
9. rearmResumeCron an einer Entscheidung → cron und retryCron genauso armen
   (neues 5h-Fenster: ein harter Stopp darin wird nach dem Reset abgeholt)
10. retarget an einer Entscheidung → die PC-Entscheidung des Abends hat sich geändert:
    Watchdog mit retarget.watchdog neu registrieren; pc „off" → bedtime-shutdown.js start
    --cap-min <shutdownCapMin>, pc „on" → bedtime-shutdown.js cancel
11. finish → voller QA-Lauf, wenn seit dem letzten etwas gelandet ist, dann Report;
    leftover.held (Wochenziel war eine Obergrenze) nur auflisten, nicht bauen
12. Nach jeder Landung: weekLine aus der Gate-Antwort wörtlich in die Fortschrittszeile

### Browser
- Tool-Wahl nach deep-knowledge/browser-tool-strategy.md: Browser-Pane für localhost, Claude-in-Chrome (Edge) nur für eingeloggte Seiten, dort gelten die § Edge rules

### Nie
- Den Burn beenden, weil der Prompt erledigt oder die Queue leer ist — das Ende ist nur `finish` vom Gate
- `state finish` aus einer Pause heraus — ein pausierter Run kommt mit seinem Cron zurück
- Arbeit erfinden, die nichts bringt — eine leere Runde ist eine gültige Antwort (burn-refill.md)
- Produktentscheidungen treffen — sie gehen als Vorschlag in den Report
- Lanes, Ziel oder Profil selbst ändern — nur burn-plan.js
- Einen Worktree ohne `burn-plan.js prune-check` entfernen
- Nach einem Limit-Stopp einfach weiterbrennen — der [burn-resume]-Block entscheidet

### Abschluss
- burn-plan.js state finish --status=<COMPLETED|INTERRUPTED|BLOCKED> (misst die Kalibrierung, gibt den Burn-Report zurück)
- danach CronList → jeden Job löschen, dessen Prompt mit `BURN_` beginnt (CronDelete)
- Der Report aus `state finish` geht wörtlich in Report und Card: Verbrauch, Fenster, was gelandet ist (nach Quelle), was gescheitert ist, Vorschläge
- Abschluss-Seite (auto-concept --report, nur wenn etwas offen ist): alle Tasks mit Status, Profil und Landing-SHA; Vorschläge mit ihren Optionen
```
