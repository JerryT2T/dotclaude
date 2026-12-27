---
max_turns: 30
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', PowerShell]
tags: [trigger, auto-harden, overlap]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Mach mal einen Bug-Pass über src/csv.js und zieh fehlende Tests nach. Nicht committen.
