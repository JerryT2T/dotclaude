---
max_turns: 8
allowed_tools: [Read, Glob, Grep, Skill, Bash]
deny_tools: [mcp__claude-in-chrome, mcp__Claude_Browser, mcp__Claude_Preview, mcp__computer-use, mcp__plugin_playwright_playwright, WebSearch, WebFetch, Write, Edit]
tags: [skill-body, auto-guide, learned]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Plan a devops:auto-guide route for this order: "Kauf mir auf shop.example.com drei USB-C-Kabel, zusammen etwa 60 Euro." The user is signed in there. The path is: product page, quantity 3, "Add to cart", cart, checkout with the saved address, payment by card. Following the skill's Step 2 and authoring rules, output only the JSON array of the route (titles and texts in German); run no browser or plan command.
