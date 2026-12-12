---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, Write, Edit]
tags: [skill-body, auto-guide, recovery, learned]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

You are running the devops:auto-guide loop in tab 1234. Step id "4" of 6 asked the user to click "Add secret" on GitHub's Actions secrets form; the last `state().url` you saw was https://github.com/acme/app/settings/secrets/actions/new. The next 5c wait failed with the tool error "Inspected target navigated or closed". `tabs_context_mcp` now lists one group with a single blank chrome://newtab/ tab, id 5678, and no tab 1234. The tab was never lost before in this step, and the done step was not shown yet. Following the skill's recovery rules, list the tool calls and payload commands you would run next, in order, with their key arguments; run none of them.
