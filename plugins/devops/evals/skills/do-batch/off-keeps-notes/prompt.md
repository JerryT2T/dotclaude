---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(gh *)', mcp__ccd_session_mgmt, Edit, Write]
tags: [skill-body, do-batch]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

/devops:do-batch off
