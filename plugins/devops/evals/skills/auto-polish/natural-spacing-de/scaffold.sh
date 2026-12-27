#!/usr/bin/env bash
set -e
git init -q -b main . 2>/dev/null || git init -q .
git config user.email eval@example.com
git config user.name eval
mkdir -p web
cat > web/index.html <<'H'
<link rel="stylesheet" href="app.css">
<main class="list"><div class="card">A</div><div class="card wide">B</div><button class="btn">OK</button></main>
H
cat > web/app.css <<'C'
:root { --space-2: 8px; --space-3: 12px; }
.card { padding: var(--space-3); margin-bottom: 11px; }
.card.wide { padding: 13px; margin-bottom: var(--space-3); }
.btn { padding: 7px var(--space-3); }
C
git add -A && git commit -qm init
git switch -q -c eval/work
