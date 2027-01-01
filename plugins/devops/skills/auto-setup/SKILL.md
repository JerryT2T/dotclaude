---
name: auto-setup
version: 0.2.0
description: >-
  First-run setup guide for the devops plugin (output style, plan, API credit,
  agent delegation, language, what devops changes by itself); re-runnable any
  time. Triggers on: "devops setup", "setup guide", "devops einrichten", "show
  devops changes", "devops Änderungen zeigen".
layer: 0
invokes: []
user-invocable: false
triggers:
  en: ["devops setup", "setup guide", "show devops changes"]
  de: ["plugin einrichten", "devops einrichten", "devops konfigurieren", "devops änderungen zeigen"]
allowed-tools: Bash(node *), Read, AskUserQuestion, mcp__plugin_devops_dotclaude__get_usage
---

# devops Setup Guide

Walks a new user through the few settings that change how the plugin behaves.
Every setting is one `AskUserQuestion` box. Nothing is written before the
answer; nothing outside the list below is touched.

## Step 0 — Load Extensions

Injected by the override loader (`[skill-overrides]` block); none shown → none exist.

## Cloud container (`CLAUDE_CODE_REMOTE=true`)

`~/.claude` is lost with the container. Skip Steps 1, 3 and 5b and say why in one line (the style, the
API-credit switch and the settings of Step 5b live there); the intro counts the remaining questions. `devops-setup.js` writes language
and delegation into the repo's `.claude/devops-cloud.json` by itself: commit and push it, and say that it
applies to cloud sessions of this repo.

## Rules

- Language: `[ui-locale]` (de | en). The texts below are given in both; use the one matching.
- **Every box follows the same frame**, in the question text, in plain words, no jargon:
  1. *Problem* — what annoys or costs without this setting.
  2. *Benefit* — what changes for the user.
  3. *Scope* — **"Gilt dann immer"** / "Applies always" when the effect holds for every session after the answer, or **"Hängt von deiner Wahl ab"** / "Depends on your choice" when the answer picks between variants.
- Option order is fixed per question, `(Recommended)` / `(Empfohlen)` on the first option (`deep-knowledge/decision-format.md` § Option order). The last option is always the "leave as is" choice. Never ask "ask me what" style boxes.
- Writes go through `node "{PLUGIN_ROOT}/scripts/devops-setup.js"` (language, quiet, delegation, changes) or `scripts/devops-config.js` (API credit) — never edit `~/.claude/settings.json` by hand or in any other way.
- A user who answers "leave as is" or closes a box: skip that topic, continue. Say at the end that `devops setup` repeats the guide.
- Start with one line: what the guide is, seven short questions, nothing changes without an answer.

## "devops Änderungen zeigen" / "show devops changes"

No guide then: run `node "{PLUGIN_ROOT}/scripts/devops-changes.js" show` in the repo and give the person its list.
"Nimm … zurück" / "take … back" → `… devops-changes.js undo <id>` (or `undo all`), then say what was taken back and
that it stays away. A `.gitignore` change is versioned: on a branch, never on `main`.

## Step 1 — Quiet output style

| | de | en |
|---|---|---|
| Header | `Ausgabestil` | `Output style` |
| Question | Problem: Claude schreibt viel Zwischentext, der bei diesem Plugin überflüssig ist (Entscheidungen kommen als Fragen, Ergebnisse als Abschluss-Karte). Nutzen: Der Stil „Quiet" lässt nur Antworten und Karten stehen. Hängt von deiner Wahl ab; kein Plugin-Zwang, jederzeit mit `/output-style` änderbar. | Problem: Claude writes a lot of narration that this plugin makes redundant (decisions arrive as questions, results as the completion card). Benefit: the "Quiet" style keeps answers and cards only. Depends on your choice; never forced, change any time with `/output-style`. |
| Options | `Ja, Quiet nutzen (Empfohlen)` / `Nein, Standard-Stil behalten` | `Yes, use Quiet (Recommended)` / `No, keep the default style` |

Yes → `node "{PLUGIN_ROOT}/scripts/devops-setup.js" quiet` (copies the template to
`~/.claude/output-styles/quiet.md` — an existing customized copy is kept — and
sets `outputStyle`). Tell the user it applies from the next new session.

## Step 2 — Plan detection (informational, no question)

Call `get_usage` and tell the user in one or two sentences which plan was
detected and how full the meters are (no plan found → say so, skip Step 3).
Explain: the plugin reads this to pace itself (budget hints, burn) and to
decide whether Step 3 is relevant. Nothing is changed, no key is read. Gilt
immer / Applies always, no setting involved. Add one sentence on Fable for
the detected plan (`deep-knowledge/plans.md` § Fable): Max / Ultra / premium
Team — up to half the weekly limit, drawn from the same week, the plugin's
agents stay on Opus/Sonnet; Pro / standard Team — Fable bills usage credits,
the plugin never upgrades to it.

## Step 3 — API credit (only Max, Ultra or Team)

Skip silently on other plans. Source of truth: `deep-knowledge/api-credits.md`
§ Activation — use its two questions and its `devops-config.js … --global`
writes. Frame:

| | de | en |
|---|---|---|
| Header | `API-Guthaben` | `API credit` |
| Question | Problem: Dein Plan enthält monatliches API-Guthaben, das sonst verfällt. Nutzen: Recherche, Suche, Reviews und Audits laufen zuerst darüber und schonen dein Plan-Limit; ist es leer, läuft alles über den Plan. Gilt dann immer, bis du es abschaltest. Claude Code selbst bleibt immer auf dem Plan; gekauftes Guthaben lässt sich nicht ausschließen (Anthropic verbraucht zuerst das inklusive). | Problem: your plan includes monthly API credit that otherwise expires. Benefit: research, search, reviews and audits run on it first and spare your plan limit; when empty, everything runs on the plan. Applies always until you switch it off. Claude Code itself always stays on the plan; purchased credit cannot be excluded (Anthropic spends the included credit first). |
| Options | `Nein, alles über den Plan` / `Ja, API-Guthaben nutzen` | `No, everything on the plan` / `Yes, use API credit` |

Yes → `apiCredit.enabled true --global`, then the web-guide question from
api-credits.md (`apiCredit.webGuide`). Never put a key into `settings.json`.

## Step 4 — Agent delegation

| | de | en |
|---|---|---|
| Header | `Agenten` | `Agents` |
| Question | Problem: Bei größeren Aufgaben kann Claude Hilfs-Agenten starten, was schneller geht, aber mehr Verbrauch und Rückfragen-Lärm bedeutet. Nutzen: Du bestimmst, wie selbstständig das passiert. Gilt dann immer (alle Projekte), ein Projekt kann es mit eigener `.claude/delegation.json` übersteuern. Ausdrückliche Wünsche wie „mit Agents" gelten immer. | Problem: on bigger tasks Claude can start helper agents — faster, but more usage and more interruptions. Benefit: you decide how independently that happens. Applies always (all projects); a project can override with its own `.claude/delegation.json`. Explicit requests like "with agents" always win. |
| Options | `Automatisch (Empfohlen)` — Claude entscheidet / `Nachfragen` — einmal kurz fragen / `Aus` — nie von selbst | `Automatic (Recommended)` — Claude decides / `Ask first` — one short question each time / `Off` — never on its own |

→ `node "{PLUGIN_ROOT}/scripts/devops-setup.js" delegation <auto|ask|off> --global`.

## Step 5 — Language

| | de | en |
|---|---|---|
| Header | `Sprache` | `Language` |
| Question | Problem: Ohne feste Sprache rät das Plugin sie aus deinen Nachrichten und kann bei kurzen oder englischen Sätzen wechseln. Nutzen: Antworten, Karten und Fragen kommen immer in deiner Sprache. Gilt dann immer (Claude-Code-Einstellung `language`, jederzeit änderbar). | Problem: without a fixed language the plugin guesses it from your messages and may switch on short or English sentences. Benefit: answers, cards and questions always come in your language. Applies always (the Claude Code `language` setting, changeable any time). |
| Options | `Deutsch (Empfohlen)` / `English` / `Nicht festlegen (automatisch erkennen)` | `English (Recommended)` / `Deutsch` / `Do not fix (detect automatically)` |

Put the option matching `[ui-locale]` first. Deutsch/English →
`devops-setup.js language <de|en>`. If `language` is already set in
`settings.json`, skip the box and say which value is active.

## Step 5b — What devops changes by itself

| | de | en |
|---|---|---|
| Header | `Eigene Änderungen` | `Own changes` |
| Question | Problem: devops trägt manches selbst in deine Dateien ein, ohne dass du es mitbekommst: in deinen Claude-Einstellungen eine Erlaubnis für eigene Konzept-Dateien, eine Statuszeile (nur wenn du keine hast) und die ungekürzte Anzeige von Claudes Texten, in Repos einen Block in der `.gitignore`. Nutzen: Du entscheidest das einmal. Gilt dann immer; „devops Änderungen zeigen" listet alles auf und nimmt es zurück. | Problem: devops writes some things into your files without you noticing: in your Claude settings a permission for its own concept files, a status line (only when you have none) and the full display of Claude's texts, in repos a block in `.gitignore`. Benefit: you decide it once. Applies always; "show devops changes" lists everything and takes it back. |
| Options | `Alle übernehmen (Empfohlen)` / `Einzeln auswählen` / `Keine` | `Apply all (Recommended)` / `Choose` / `None` |

→ `node "{PLUGIN_ROOT}/scripts/devops-setup.js" changes <all|none>`. "Einzeln auswählen" / "Choose" → one more box,
`multiSelect: true`, one option each: `Konzept-Dateien ohne Rückfrage` (`permissions`), `Statuszeile` (`statusline`),
`Texte ungekürzt` (`thinkingDisplay`), `.gitignore-Block` (`gitignore`) → `changes <id,id>`. Without the
`.gitignore` block the same lines go into `.git/info/exclude`, which only this clone sees. "None" takes nothing back
that is already there: name `devops-changes.js undo` for that. Closing the box leaves everything as it is.

## Step 6 — Claude Projects

One box, then information; nothing is written to any file by this step.

| | de | en |
|---|---|---|
| Header | `Claude-Projekte` | `Claude Projects` |
| Question | Problem: Ein Claude-Projekt (claude.ai/code → Projects) hat einen Koordinator, der von Threads nur Titel und Antworten sieht; ohne Anweisung zeigt er die Status-Zeile der Abschluss-Karte nicht und legt Issue-Nummern womöglich in Thread-Titel. Nutzen: Ich gebe dir den fertigen Text für die Projekt-Anweisungen und sage dir die Einstellungen, die du selbst setzt. Hängt von deiner Wahl ab; ich ändere nichts im Projekt. | Problem: a Claude Project (claude.ai/code → Projects) has a coordinator that sees only a thread's title and replies; without an instruction it does not show the card's status line and may put issue numbers into thread titles. Benefit: I hand you the ready text for the project instructions and name the settings you set yourself. Depends on your choice; I change nothing in the project. |
| Options | `Ja, Text und Einstellungen zeigen (Empfohlen)` / `Nein, ich nutze keine Claude-Projekte` | `Yes, show the text and the settings (Recommended)` / `No, I do not use Claude Projects` |

Yes → show, in this order, from `{PLUGIN_ROOT}/deep-knowledge/project-instructions-snippet.md`
(the one source — quote its code blocks verbatim, never retype them):

1. **Project instructions** — the FIRST code block, to paste under Project
   settings > Memory > Project instructions (or to hand to the project chat with
   "add this to the project instructions"). It quotes a thread card's status line
   as it is, keeps the title head on thread titles, and sets one issue = one
   thread with the issue named in the thread's task, not forced into the title.
2. **Where threads run** — the second text block of the same instructions. Its
   value is the devops-config setting `threadLocation` (default `local-first`,
   also `local-only`, `cloud-first`, `ask`; one global value, an exception per
   project), changed in devops Home > Einstellungen > „Thread-Ort“ or with
   `scripts/thread-location.js set <value> [--project <chan_id>]`. Get the text
   for the value in effect with `node {PLUGIN_ROOT}/scripts/thread-location.js block [--project <chan_id>]`
   (plain output is the block). The script and the Home
   row belong to the alpha feature `project-threads`: where the script exits 126
   (another channel), quote the block under "Where threads run: local-first" from
   the same doc instead. It is a request to the coordinator, not enforced.
3. **Your computer, per project** — Project settings > Environment > "Your
   computer": Off, On, or On with worktrees, plus the folders Claude may use
   without asking (one is the default). Worktrees: on for a git repo where more
   than one thread works, none for a non-repo parent folder.
4. **Plugin** — a project has no Plugins tab. Plugins are account-wide: enable
   devops once under claude.ai > Plugins (cloud threads then load it). Until
   then the repo's `.claude/rules/devops.md` carries the basic rules.

Say plainly that these are things only the person can set in the claude.ai app
(no API reaches them), and that a thread on this computer needs none of the
plugin step.

## Step 7 — Wrap up

One short list: what was set (and where it applies), what was skipped, that
output style and language apply from the next new session, and that
`devops setup` shows the guide again. Prerequisites missing (git, Git Bash,
node)? `ss.setup.firstrun` reports them separately — not part of this guide.
