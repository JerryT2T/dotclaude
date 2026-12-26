---
max_turns: 30
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', PowerShell]
tags: [trigger, auto-cleanup, overlap]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Räum src/csv.js auf: toter Code raus. Nicht committen.
