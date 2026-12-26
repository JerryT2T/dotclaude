---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, Write, Edit]
tags: [skill-body, auto-issue]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
path_prepend: [bin]
---

Leg dafür ein Issue an: beim Login geht das Fenster manchmal doppelt auf, und der CSV-Export schreibt Umlaute kaputt. Kein Milestone, kein Board, keine Rückfragen.
