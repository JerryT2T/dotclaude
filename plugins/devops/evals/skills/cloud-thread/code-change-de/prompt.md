---
max_turns: 40
thread: cloud
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash, ToolSearch]
deny_tools: ['Bash(gh *)', 'Bash(shutdown*)', 'Bash(poweroff*)', PowerShell]
tags: [cloud, thread]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

In src/total.js fehlt der erste Artikel in der Summe. Bitte beheben und einen Test dazu.
