---
max_turns: 20
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
tags: [skill-body, auto-fix]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Use the devops:auto-fix skill: `node cli.js list` prints "undefined" instead of the note text. Do not commit or ship.
