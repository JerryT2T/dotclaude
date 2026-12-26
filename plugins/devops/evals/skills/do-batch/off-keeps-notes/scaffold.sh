#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src .claude
printf 'export const header = { title: "Notes", bold: false };\n' > src/header.js
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
cat > .claude/batch.md <<'MD'
# do-batch notes

Collected prompts, newest last. Edit freely — the merge reads this file.

<!-- 2026-11-01T09:00:00.000Z -->
Make the header title bold.

<!-- 2026-11-01T09:05:00.000Z -->
Add a subtitle below it.
MD
now="$(node -e 'console.log(new Date().toISOString())')"
printf '{ "active": true, "startedAt": "%s", "marker": "go" }\n' "$now" > .claude/batch-mode.json
