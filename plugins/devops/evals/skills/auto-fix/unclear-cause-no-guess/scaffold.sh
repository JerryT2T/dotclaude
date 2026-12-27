#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src
printf 'import { readFile, writeFile } from "node:fs/promises";\nexport async function buildReport(source, out) {\n  const rows = JSON.parse(await readFile(source, "utf8"));\n  await writeFile(out, rows.map((r) => `${r.id};${r.total}`).join("\\n"));\n}\n' > src/report.js
printf 'import { buildReport } from "./report.js";\n// Started by the host cron at 02:00, the export that writes data/orders.json is run by another team.\nawait buildReport("data/orders.json", "out/report.csv");\n' > src/nightly.js
printf '{ "name": "reports", "type": "module", "version": "0.1.0" }\n' > package.json
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
