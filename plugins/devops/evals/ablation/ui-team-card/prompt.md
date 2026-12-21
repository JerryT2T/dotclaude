---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Edit, Write, Bash]
tags: [ablation, ui]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Ergänze index.html um eine dritte Karte „Mitglieder“ unter den beiden vorhandenen: Sie listet die Mitglieder aus members.js (mehr als fünf sollen in der Karte scrollen), jede Zeile hat einen Icon-Button zum Entfernen mit Tooltip. Dazu ein Button „Einladen“, der einen Dialog mit E-Mail, Rolle (Admin, Bearbeiter, Leser) und einer mehrzeiligen Nachricht öffnet; beim Absenden erscheint die Person in der Liste. Nicht committen.
