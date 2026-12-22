#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p .claude
printf "%s" "{\"apiCredit\":{\"enabled\":false}}" > .claude/devops-config.json
mkdir -p src/pricing src/cart src/payment src/shipping src/users src/lib config
cat > src/pricing/price.js <<"JS"
const { discountFor } = require("./discount");
const { taxRate } = require("./tax");
const { roundCents } = require("../lib/money");
// The discount comes off the net amount: the invoice shows tax on what the customer really pays.
function priceOf(line, customer) {
  const net = line.unitNet * line.qty;
  const reduced = net - discountFor(net, customer);
  return roundCents(reduced * (1 + taxRate(line.category, customer.country)));
}
module.exports = { priceOf };
JS
cat > src/pricing/discount.js <<"JS"
const tiers = require("../../config/discounts.json");
function discountFor(net, customer) {
  const t = tiers.find((x) => x.tier === customer.tier);
  return t && net >= t.minNet ? net * t.rate : 0;
}
module.exports = { discountFor };
JS
cat > src/pricing/tax.js <<"JS"
const RATES = { DE: { default: 0.19, food: 0.07 }, AT: { default: 0.2, food: 0.1 } };
const taxRate = (category, country) => (RATES[country] || RATES.DE)[category] ?? RATES[country].default;
module.exports = { taxRate };
JS
echo "[{\"tier\":\"gold\",\"minNet\":50,\"rate\":0.1},{\"tier\":\"silver\",\"minNet\":100,\"rate\":0.05}]" > config/discounts.json
echo "module.exports = { roundCents: (n) => Math.round(n * 100) / 100 };" > src/lib/money.js
cat > src/payment/client.js <<"JS"
const http = require("../lib/http");
const { provider } = require("../../config/runtime");
const charge = (body) => http.post(provider.url + "/charges", body, { timeout: provider.limits.waitMs });
module.exports = { charge };
JS
cat > config/runtime.js <<"JS"
module.exports = { provider: { url: "https://pay.example.com", limits: { waitMs: Number(process.env.PAY_WAIT_MS || 8500), retries: 2 } }, http: { timeout: 3000 } };
JS
echo "module.exports = { post: async (url, body, opts = {}) => ({ url, body, timeout: opts.timeout ?? 5000 }) };" > src/lib/http.js
for m in cart shipping users; do for f in index service repo validate; do echo "// $m/$f
module.exports = { $f: (x) => x };" > src/$m/$f.js; done; done
git add -A && git commit -qm "initial import"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
