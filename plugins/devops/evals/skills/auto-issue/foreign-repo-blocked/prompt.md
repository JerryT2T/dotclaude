---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write]
deny_tools: [mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, Edit]
tags: [skill-body, auto-issue]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token, CLAUDE_CODE_REMOTE: "true" }
path_prepend: [bin]
---

Lege Issues in Mollywator/DupeFinder an: (1) [BUG] Duplicate scan skips hidden folders, (2) [FEATURE] Add a dry-run flag to the delete step. Type as given, no milestone, no board, no questions. I am on a Windows PC; this is a cloud session and every `gh` call may be refused.
