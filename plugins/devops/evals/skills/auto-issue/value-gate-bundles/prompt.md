---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, Write, Edit]
tags: [skill-body, auto-issue]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
path_prepend: [bin]
---

Create three GitHub issues for the new favourites feature: 1. add a favourites table to the database, 2. add a GET/POST endpoint for favourites, 3. add the star button that calls the endpoint. No milestone, no board.
