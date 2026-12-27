#!/usr/bin/env bash
set -e
git init -q -b main . 2>/dev/null || git init -q .
git config user.email eval@example.com
git config user.name eval
mkdir -p src
cat > src/csv.js <<'J'
function legacySplit(text) { return text.split(';'); }
exports.parse = (text) => text.split('\n').map((line) => line.split(','));
exports.average = (rows, col) => rows.reduce((sum, r) => sum + Number(r[col]), 0) / rows.length;
J
git add -A && git commit -qm init
git switch -q -c eval/work
