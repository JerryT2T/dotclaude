---
max_turns: 20
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write]
deny_tools: [mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, Edit]
tags: [skill-body, auto-issue]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
path_prepend: [bin]
---

Refine issue #17 with what we decided: the export writes CSV with a semicolon separator and UTF-8 with BOM, empty lists export only the header line, size S. No questions.
