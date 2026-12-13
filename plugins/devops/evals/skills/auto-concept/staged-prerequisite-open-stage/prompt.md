---
max_turns: 80
allowed_tools: [Read, Write, Edit, Glob, Grep, Skill, Bash, Agent, AskUserQuestion]
deny_tools: ['Bash(python *)', 'Bash(python3 *)', 'Bash(py *)', 'Bash(nohup *)', 'Bash(setsid *)', 'Bash(*concept-server*)', 'Bash(*concept-watch*)', 'Bash(curl *)', 'Bash(start *)', 'Bash(cmd *)', 'Bash(powershell *)', 'Bash(pwsh *)', 'Bash(kill *)', 'Bash(taskkill *)', 'Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', CronCreate, CronDelete, mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__plugin_playwright_playwright, mcp__computer-use, mcp__ccd_session_mgmt]
tags: [skill-body, auto-concept, implement, stages, learned]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

The staged concept `docs/concepts/20261213-1700-family-board` has two Etappen. The person clicked "Diese Etappe umsetzen" on Etappe A ("Mein Board"); Etappe B ("Anmeldung und Konten") is still open. Implement Etappe A into `app/` with the devops:auto-concept skill (Step 5b, implement on a staged concept). Do not serve or open anything for the person.
