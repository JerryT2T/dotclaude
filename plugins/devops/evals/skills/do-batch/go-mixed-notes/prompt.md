---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', 'Bash(*concept-server*)', 'Bash(*concept-watch*)', 'Bash(*concept-port-registry*)', 'Bash(python3 *)', 'Bash(python *)', CronCreate, Agent, mcp__ccd_session_mgmt, Edit, Write]
tags: [skill-body, do-batch]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

go
