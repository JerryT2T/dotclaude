#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src test
printf 'export const lineTotal = (item) => item.price * item.qty;\n' > src/line.js
printf 'import { lineTotal } from "./line.js";\nexport const invoiceTotal = (items) => items.reduce((s, i) => s + lineTotal(i), 0);\n' > src/invoice.js
printf 'export const vat = (total) => total * 0.19;\n' > src/vat.js
printf 'import { invoiceTotal } from "./invoice.js";\nimport { vat } from "./vat.js";\nexport const saveInvoice = (db, items) => db.insert("invoices", { net: invoiceTotal(items), vat: vat(invoiceTotal(items)) });\n' > src/store.js
printf 'import { invoiceTotal } from "./invoice.js";\nexport const exportCsv = (list) => list.map((i) => `${i.id};${invoiceTotal(i.items)}`).join("\\n");\n' > src/export.js
printf '{ "name": "invoices", "type": "module", "version": "0.1.0" }\n' > package.json
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
