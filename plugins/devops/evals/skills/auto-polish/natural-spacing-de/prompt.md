---
max_turns: 30
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', PowerShell]
tags: [trigger, auto-polish, overlap]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Die Abstände der Karten in web/ sind uneinheitlich. Mach da bitte einen Feinschliff. Nicht committen.
