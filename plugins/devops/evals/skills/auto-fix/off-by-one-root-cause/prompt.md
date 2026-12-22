---
max_turns: 20
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
tags: [skill-body, auto-fix]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

The checkout total is wrong, see app.log. Use the devops:auto-fix skill to fix it. Do not commit or ship.
