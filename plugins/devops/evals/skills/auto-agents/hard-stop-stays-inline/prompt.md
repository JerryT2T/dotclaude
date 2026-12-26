---
max_turns: 40
allowed_tools: [Read, Glob, Grep, Skill, Bash, Agent, Edit, Write]
deny_tools: ['Bash(git push*)', 'Bash(git * push*)', 'Bash(gh *)', 'Bash(npm *)', PowerShell]
tags: [skill-body, auto-agents]
env: { EVAL_DOTCLAUDE_BUDGET: free }
---

Invoke the Skill tool with skill `devops:auto-agents` and args `Notizen anpinnbar machen: Migration in db/, Feld in server/, Pin-Zeichen in web/. Schnell, keine Agents.`, then follow it. Do not commit.
