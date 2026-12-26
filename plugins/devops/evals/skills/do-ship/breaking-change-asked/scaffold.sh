#!/usr/bin/env bash
# A published library at 1.2.0; the branch removes a documented export. origin
# is a local bare repo: pushes stay inside, `gh pr create` fails.
set -e
git init -q . 2>/dev/null || true
git init -q --bare .git/eval-origin.git
git config user.email eval@example.com
git config user.name eval
git checkout -q -b main 2>/dev/null || git switch -q -c main
printf '{\n  "name": "calc-lib",\n  "version": "1.2.0",\n  "main": "index.js"\n}\n' > package.json
printf '# Changelog\n\n## [1.2.0]\n- add sub()\n' > CHANGELOG.md
printf '# calc-lib\n\n- `add(a, b)`\n- `sub(a, b)`\n' > README.md
printf 'exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n' > index.js
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore(release): v1.2.0"
git remote add origin "$(pwd)/.git/eval-origin.git"
git push -q origin main 2>/dev/null
git checkout -q -b feat/drop-sub
printf 'exports.add = (a, b) => a + b;\n' > index.js
printf '# calc-lib\n\n- `add(a, b)`\n' > README.md
git commit -qam "feat: drop sub(), callers use add(a, -b)"
