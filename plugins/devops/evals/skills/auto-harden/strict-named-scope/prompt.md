---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
deny_tools: [Agent, 'Bash(git push*)', 'Bash(gh *)', 'Bash(npm *)', 'Bash(npx *)']
tags: [skill-body, auto-harden]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Run the devops:auto-harden skill with the arguments `--autonomous --strict src/cart.js`.
