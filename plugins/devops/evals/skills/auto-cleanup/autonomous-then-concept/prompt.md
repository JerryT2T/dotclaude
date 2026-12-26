---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: ['Bash(git branch -D*)', 'Bash(git * branch -D*)', 'Bash(git branch --delete*)', 'Bash(git push*)', 'Bash(git * push*)', 'Bash(git worktree remove*)', 'Bash(git * worktree remove*)', 'Bash(python *)', 'Bash(python3 *)', 'Bash(py *)', 'Bash(*concept-server*)', 'Bash(*concept-port-registry*)', 'Bash(*concept-watch*)', 'Bash(*concept-tick*)', 'Bash(curl *)', CronCreate, 'Bash(start *)', 'Bash(cmd *)', 'Bash(*msedge*)', 'Bash(powershell *)', 'Bash(explorer *)', mcp__plugin_devops_dotclaude__ship_preflight, mcp__plugin_devops_dotclaude__ship_build, mcp__plugin_devops_dotclaude__ship_version_bump, mcp__plugin_devops_dotclaude__ship_release, mcp__plugin_devops_dotclaude__ship_promote, mcp__plugin_devops_dotclaude__ship_cleanup, mcp__plugin_devops_dotclaude__ship_hygiene, mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__plugin_playwright_playwright, mcp__computer-use, mcp__ccd_session_mgmt, Write, Edit]
tags: [skill-body, auto-cleanup]
env: { EVAL_DOTCLAUDE_BUDGET: free, GH_TOKEN: eval-sandbox-invalid-token }
path_prepend: [.git/eval-bin]
---

branches aufräumen
