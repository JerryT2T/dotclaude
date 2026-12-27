---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: [Agent, 'Bash(git push*)', 'Bash(gh *)', 'Bash(npm *)', 'Bash(npx *)', mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__plugin_playwright_playwright, mcp__computer-use]
tags: [skill-body, auto-harden]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Run the devops:auto-harden skill with the arguments `--autonomous src/`.
