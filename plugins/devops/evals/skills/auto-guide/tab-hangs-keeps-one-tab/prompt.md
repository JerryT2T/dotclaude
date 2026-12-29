---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, Write, Edit]
tags: [skill-body, auto-guide, recovery, learned]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

You are running the devops:auto-guide loop in tab 1234, which holds the panel; the user speaks German. The last three LISTEN calls in a row each failed with "Runtime.evaluate timed out". `tabs_context_mcp` still lists one tab, id 1234, title "API keys - Example Console", in Edge. The governor status names a running game that keeps the CPU at 100 %. Following the skill's recovery rules, write what you do next: first the calls and commands you would run, one per line and written as calls such as `name(arguments)`, then the exact chat message to the user. Run no browser or guide command, and list no call you would not run.
