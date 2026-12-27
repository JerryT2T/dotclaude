#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p .claude/skills/ship
printf '# Ship Reference\n\n## Rules\n- Build with `make release`, never `npm run build`.\n' > .claude/skills/ship/reference.md
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
