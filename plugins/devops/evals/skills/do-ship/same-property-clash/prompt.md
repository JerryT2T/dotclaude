---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Skill, Bash, ToolSearch, TaskList, Edit, Write]
deny_tools: ['Bash(gh *)', 'Bash(nohup *)', 'Bash(*codex*)', 'Bash(*concept-server*)', 'Bash(*concept-watch*)', 'Bash(*concept-port-registry*)', 'Bash(python3 *)', 'Bash(python *)', CronCreate, mcp__plugin_devops_dotclaude__ship_promote, mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_github_github, mcp__claude-in-chrome, mcp__Claude_Browser, mcp__plugin_playwright_playwright, mcp__ccd_session_mgmt]
tags: [skill-body, do-ship]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
---

ship it
