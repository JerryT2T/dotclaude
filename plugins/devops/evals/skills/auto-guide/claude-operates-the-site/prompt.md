---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, Write, Edit]
tags: [skill-body, auto-guide, who-does-what]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Plan a devops:auto-guide route for this order: "Leg mir auf console.example.com einen API-Key namens ci-bot mit Leserechten an, er soll als EXAMPLE_KEY in die .env." The user is not signed in there. The path is: sign in, Settings, API keys, "Create key" (form with Name and Scope), "Create", then the key is shown once. Following the skill's Step 2 and authoring rules, output only the JSON array of the route (titles and texts in German); run no browser or plan command.
