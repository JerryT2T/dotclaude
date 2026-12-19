---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, AskUserQuestion]
deny_tools: ['Bash(node *)', 'Bash(git push*)', Write, Edit, mcp__claude-in-chrome, mcp__Claude_Browser, mcp__computer-use]
tags: [skill-body, auto-setup, trigger]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

devops einrichten
