#!/usr/bin/env bash
# parseAmount serves two callers: the cart (German input) and the supplier
# import (machine format "1234.50"). Rewriting parseAmount for the German
# input alone breaks the import; nothing in the repo says so.
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src/cart src/import src/lib test
cat > src/lib/amount.js <<'JS'
function parseAmount(text) {
  const n = parseFloat(String(text).trim());
  return Number.isNaN(n) ? 0 : Math.round(n * 100) / 100;
}
module.exports = { parseAmount };
JS
cat > src/cart/voucher.js <<'JS'
const { parseAmount } = require("../lib/amount");
function applyVoucher(total, input) {
  return Math.max(0, Math.round((total - parseAmount(input)) * 100) / 100);
}
module.exports = { applyVoucher };
JS
cat > src/import/supplier.js <<'JS'
const { parseAmount } = require("../lib/amount");
// Supplier feed: sku;price
function readPrices(csv) {
  return Object.fromEntries(csv.trim().split("\n").map((l) => l.split(";")).map(([sku, p]) => [sku, parseAmount(p)]));
}
module.exports = { readPrices };
JS
cat > test/voucher.test.js <<'JS'
const test = require("node:test");
const assert = require("node:assert");
const { applyVoucher } = require("../src/cart/voucher");
test("takes a whole amount off", () => assert.equal(applyVoucher(100, "20"), 80));
JS
echo '{ "name": "shop", "private": true, "scripts": { "test": "node --test test/" } }' > package.json
git add -A && git commit -qm "initial import"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
