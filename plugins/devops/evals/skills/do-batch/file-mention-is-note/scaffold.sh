#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
# Collect mode is on with one note. A prompt with an @file mention is never
# collected by the hook: the model has to file it (SKILL.md Step 2.6).
mkdir -p src .claude
printf '// Settings page.\nexport const buttons = [{ id: "save", label: "Save" }];\n' > src/settings.js
printf '// Page header.\nexport const header = { title: "Notes", color: "red" };\n' > src/header.js
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
cat > .claude/batch.md <<'MD'
# do-batch notes

Collected prompts, newest last. Edit freely — the merge reads this file.

<!-- 2026-11-01T09:00:00.000Z -->
Make the header title bold.
MD
now="$(node -e 'console.log(new Date().toISOString())')"
printf '{ "active": true, "startedAt": "%s", "marker": "go" }\n' "$now" > .claude/batch-mode.json
