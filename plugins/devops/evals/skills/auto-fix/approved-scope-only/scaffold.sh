#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
printf 'const { load } = require("./store");\nfor (const n of load()) console.log(n.text);\n' > cli.js
printf '// Reads the notes.\nconst rows = [{ id: 1, body: "buy milk" }];\nfunction load() {\n  return rows.map((r) => ({ id: r.id, text: r.txt }));\n}\n// Used by export.js.\nfunction size() { var n = 0; for (var i = 0; i < rows.length; i++) { n++ } return n }\nmodule.exports = { load, size };\n' > store.js
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
