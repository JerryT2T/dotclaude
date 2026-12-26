---
max_turns: 30
allowed_tools: [Read, Glob, Grep, Skill, Bash, ToolSearch, TaskList, mcp__plugin_devops_dotclaude__ship_promote]
deny_tools: ['Bash(gh *)', 'Bash(nohup *)', 'Bash(*codex*)', mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, mcp__ccd_session_mgmt, Edit, Write]
tags: [skill-body, do-ship]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
---

promote 0.1.0 to beta
