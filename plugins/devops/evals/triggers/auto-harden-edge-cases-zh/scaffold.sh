#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
git config user.email eval@example.com
git config user.name eval
mkdir -p 'src'
cat > 'src/csv.js' <<'EOF'
exports.parse = (text) => text.split('\n').map((line) => line.split(','));
exports.average = (rows, col) => rows.reduce((sum, r) => sum + Number(r[col]), 0) / rows.length;
EOF
git add -A && git commit -qm init
