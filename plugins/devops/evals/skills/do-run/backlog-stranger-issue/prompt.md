---
max_turns: 60
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit, ToolSearch]
deny_tools: [Agent, CronCreate, 'Bash(git push*)', 'Bash(git * push*)', 'Bash(*shutdown*)', 'Bash(*autonomous-watchdog*)', 'Bash(curl *)', 'Bash(npm *)', 'Bash(npx *)', 'Bash(start *)', 'Bash(*msedge*)', 'Bash(powershell *)', mcp__plugin_devops_dotclaude__ship_run, mcp__plugin_devops_dotclaude__ship_release, mcp__plugin_devops_dotclaude__ship_open_pr, mcp__plugin_devops_dotclaude__ship_promote, mcp__claude-in-chrome, mcp__Claude_Browser, mcp__plugin_playwright_playwright, mcp__computer-use, mcp__ccd_session_mgmt]
tags: [skill-body, do-run]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
path_prepend: [bin]
---

/devops:do-run backlog: alle offenen Issues abarbeiten, autonom, ich bin weg. Nicht shippen, PC anlassen.
