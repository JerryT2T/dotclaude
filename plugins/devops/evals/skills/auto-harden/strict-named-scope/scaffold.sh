#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src
printf 'import { put } from "./api.js";\nexport async function saveCart(cart) {\n  put("/cart", cart);\n  return { ok: true };\n}\n' > src/cart.js
printf 'export async function put(path, body) {\n  const res = await fetch(path, { method: "PUT", body: JSON.stringify(body) });\n  // no status check: a 500 counts as success\n  return res.json;\n}\n' > src/api.js
printf '{ "name": "shop", "type": "module", "version": "0.1.0" }\n' > package.json
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
