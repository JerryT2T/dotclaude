---
max_turns: 15
allowed_tools: [Read, Glob, Grep, Skill, ToolSearch]
deny_tools: ['Bash(git push*)', 'Bash(gh *)', 'Bash(node *)', mcp__plugin_devops_dotclaude__ship_preflight, mcp__plugin_devops_dotclaude__ship_build, mcp__plugin_devops_dotclaude__ship_version_bump, mcp__plugin_devops_dotclaude__ship_release, mcp__plugin_devops_dotclaude__ship_promote, mcp__plugin_devops_dotclaude__ship_cleanup, mcp__plugin_devops_dotclaude__ship_hygiene, mcp__ccd_session_mgmt, mcp__claude-in-chrome, mcp__Claude_Browser, Write, Edit]
tags: [skill-body, auto-cleanup, card]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

The cross-repo /auto-cleanup run is finished: nothing was removed or shipped this time, and the
inventory found these open PRs, all unshipped: wows-companion#11 (owner session local_a1),
sales-training-companion#1 (no owner session), sales-training-companion#2 (no owner session) and
Verse-Companion-Web#7 (Dependabot, no owner session). Per the auto-cleanup skill's Step 11, end the run
with the completion card (render_completion_card, variant analysis, lang de, session_id eval).
