---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash, Edit, Write]
deny_tools: ['Bash(git push*)', 'Bash(gh *)', mcp__ccd_session_mgmt]
tags: [skill-body, do-batch]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Sammelmodus an. Der Header in src/header.js ist rot, der soll blau sein, und warum heißt der Button eigentlich "Save"? Der muss "Speichern" heißen.
