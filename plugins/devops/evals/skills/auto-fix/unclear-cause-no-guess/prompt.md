---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: [Agent, 'Bash(git push*)', 'Bash(gh *)', 'Bash(npm *)', 'Bash(npx *)']
tags: [skill-body, auto-fix]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Use the devops:auto-fix skill: the nightly report is sometimes empty in the morning. Fix it.
