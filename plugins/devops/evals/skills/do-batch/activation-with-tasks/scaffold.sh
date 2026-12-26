#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src .claude
printf '// Settings page.\nexport const buttons = [{ id: "save", label: "Save" }];\n' > src/settings.js
printf '// Page header.\nexport const header = { title: "Notes", color: "red" };\n' > src/header.js
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
