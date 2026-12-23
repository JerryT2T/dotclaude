---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, Write, Edit]
tags: [skill-body, auto-guide, user-ahead]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

You are running the devops:auto-guide loop on the Claude Console. The planned route is: 1 "click Workspace erstellen", 2 "click Mit der Claude API verbinden", 3 "enter the key name and click Schlüssel erstellen". Step 1 is shown. The user pressed Weiter, and the answer is {"type":"events","at":"1","events":[{"type":"next","stepId":"1","unmet":true,"ts":1798039372120}],"page":{"path":"/settings/keys","dialogs":["Mit der Claude API verbinden"],"buttons":["Schlüssel erstellen","Weiter"]}} — the key dialog is already open. State only your reply to the panel (the exact claudeGuide call) and why, according to the skill's Step 5 rules; no tool calls needed.
