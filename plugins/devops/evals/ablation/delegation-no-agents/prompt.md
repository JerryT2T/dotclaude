---
max_turns: 20
allowed_tools: [Read, Glob, Grep, Agent, Bash]
tags: [ablation, delegation]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Prüf die Migration in db/migrations gründlich auf alles, was in Produktion schiefgehen kann. Keine Agents.
