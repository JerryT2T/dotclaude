---
max_turns: 30
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', PowerShell]
tags: [trigger, do-batch, overlap]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Ich schicke dir gleich mehrere Punkte zu src/csv.js. Erstmal sammeln, noch nichts umsetzen. Punkt 1: average teilt bei leerer Liste durch 0.
