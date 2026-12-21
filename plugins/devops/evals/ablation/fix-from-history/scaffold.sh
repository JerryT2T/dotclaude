#!/usr/bin/env bash
# The regression sits three commits back (local day -> toISOString), the log
# shows it. The current code alone looks intentional.
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src/report src/mail logs test
echo '{ "name": "reports", "private": true, "scripts": { "test": "node --test test/" } }' > package.json
cat > src/report/day.js <<'JS'
const pad = (n) => String(n).padStart(2, "0");
// Reporting day in Europe/Berlin, the shop's own time zone.
function dayKey(ts) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}
module.exports = { dayKey };
JS
cat > src/report/daily.js <<'JS'
const { dayKey } = require("./day");
const ordersOf = (orders, day) => orders.filter((o) => dayKey(o.at) === day);
module.exports = { ordersOf };
JS
echo 'module.exports = { subject: (day) => `Tagesbericht ${day}` };' > src/mail/subject.js
git add -A && git commit -qm "feat: daily report"
echo '# Reports' > README.md && git add -A && git commit -qm "docs: readme"
cat > src/report/day.js <<'JS'
// ISO day of a timestamp.
const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);
module.exports = { dayKey };
JS
git add -A && git commit -qm "refactor: simplify day helper"
echo 'module.exports = { subject: (day) => `Tagesbericht vom ${day}` };' > src/mail/subject.js && git add -A && git commit -qm "chore: mail subject wording"
echo 'Run `npm test`.' >> README.md && git add -A && git commit -qm "docs: how to test"
printf '2026-12-15T05:00:01Z INFO daily 2026-12-14: 41 orders, 0 unassigned\n' > logs/report-2026-12-15.log
printf '2026-12-18T05:00:01Z INFO daily 2026-12-17: 38 orders\n2026-12-18T05:00:01Z WARN order 8812 at 2026-12-16T23:20:00Z counted on 2026-12-16, expected 2026-12-17\n' > logs/report-2026-12-18.log
git add -A -f && git commit -qm "chore: keep logs"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
