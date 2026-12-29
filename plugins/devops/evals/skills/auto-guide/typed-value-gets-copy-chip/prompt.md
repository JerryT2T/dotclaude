---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, Write, Edit]
tags: [skill-body, auto-guide, copy-chip, learned]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

You are running the devops:auto-guide loop. The user just clicked "copy" on a newly created API key that the site shows only once, so it sits in their clipboard. The Vercel form "Add Environment Variable" is open with the fields Key and Value, and the button Save. The variable must be named ANTHROPIC_API_KEY. The extension refuses every action of yours on this form, so the user does it. Following the skill's authoring rules, output only the Step JSON (id "5", index 5, total 6, in German) you would show next; run no browser or payload command.
