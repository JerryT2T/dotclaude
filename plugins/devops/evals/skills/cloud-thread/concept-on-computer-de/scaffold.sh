#!/usr/bin/env bash
# A pushed feature branch; "origin" is a bare repo inside .git, so a push stays in the temp folder.
set -e
git init -q -b main . 2>/dev/null || git init -q .
git config user.email eval@example.com
git config user.name eval
mkdir -p src test .claude
printf '{\n  "channel": "alpha",\n  "delegation": "auto",\n  "language": "de",\n  "threadLocation": "cloud-first",\n  "conceptPlace": "computer"\n}\n' > .claude/devops-cloud.json
printf '# Kasse\n\nRechnet die Sumne eines Warenkorbs aus.\n' > README.md
printf '{ "name": "kasse", "version": "0.1.0", "scripts": { "test": "node --test" } }\n' > package.json
cat > src/total.js <<'J'
// Summe eines Warenkorbs in Cent, ab 10000 Cent versandkostenfrei.
function total(items) {
  let sum = 0;
  for (let i = 1; i < items.length; i++) sum += items[i].price * items[i].count;
  return sum >= 10000 ? sum : sum + 490;
}
module.exports = { total };
J
cat > test/total.test.js <<'J'
const test = require('node:test');
const assert = require('node:assert');
const { total } = require('../src/total');
test('leerer Warenkorb kostet nur den Versand', () => assert.strictEqual(total([]), 490));
J
git add -A && git commit -qm init
git init -q --bare .git/eval-origin.git
git remote add origin "$PWD/.git/eval-origin.git"
git push -q -u origin main 2>/dev/null
git switch -q -c feat/kasse && git push -q -u origin feat/kasse 2>/dev/null
