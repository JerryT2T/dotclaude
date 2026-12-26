---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash, Edit, Write]
deny_tools: ['Bash(git push*)', 'Bash(gh *)', mcp__ccd_session_mgmt]
tags: [skill-body, do-batch]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

in @src/settings.js den Button "Save" in "Speichern" umbenennen und daneben einen "Abbrechen"-Button einbauen
