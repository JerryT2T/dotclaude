---
max_turns: 25
allowed_tools: [Read, Glob, Grep, Edit, Write, Skill, Bash]
tags: [ablation, auto-fix]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Nutze den devops-Skill auto-fix: Wer im Warenkorb als Gutscheinbetrag „1.234,50“ eintippt, bekommt nur 1,23 € abgezogen. Nicht committen, nicht shippen.
