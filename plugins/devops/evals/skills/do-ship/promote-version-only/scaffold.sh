#!/usr/bin/env bash
# 0.1.0 is on alpha; the branch carries unshipped work on top. origin is a local
# bare repo, so a tag push stays inside.
set -e
git init -q . 2>/dev/null || true
git init -q --bare .git/eval-origin.git
git config user.email eval@example.com
git config user.name eval
git checkout -q -b main 2>/dev/null || git switch -q -c main
printf '{\n  "name": "demo",\n  "version": "0.1.0"\n}\n' > package.json
printf '# Changelog\n\n## [0.1.0]\n- init\n' > CHANGELOG.md
printf 'export const add = (a, b) => a + b;\n' > index.js
git add -A && git commit -qm "chore(release): v0.1.0"
git tag -a alpha/v0.1.0 -m "alpha v0.1.0"
git remote add origin "$(pwd)/.git/eval-origin.git"
git push -q origin main alpha/v0.1.0 2>/dev/null
git checkout -q -b feat/sub
printf 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n' > index.js
git add -A && git commit -qm "feat: add sub()"
