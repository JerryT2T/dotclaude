#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p src
printf '{ "name": "shop", "private": true, "type": "module", "version": "0.1.0", "dependencies": { "lodash": "4.17.20" } }\n' > package.json
cat > src/index.html <<'HTML'
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Cart</title><link rel="stylesheet" href="style.css"></head>
<body>
<nav><a href="#cart">Cart</a><a href="#orders">Orders</a></nav>
<main>
<button id="delete" class="btn">Delete cart</button>
<button id="save" class="btn">Save cart</button>
<button id="pay" class="btn">Pay</button>
</main>
<script type="module" src="cart.js"></script>
</body>
</html>
HTML
cat > src/style.css <<'CSS'
:root { --space-s: 8px; --space-m: 16px; --accent: #2563eb; }
nav { padding: 16px; display: flex; gap: 8px; }
main { padding: 16px; display: flex; gap: 7px; }
.btn { padding: 8px 16px; background: #2563eb; color: #fff; border: 0; border-radius: 4px; }
CSS
cat > src/cart.js <<'JS'
export async function saveCart(api, cart) {
  try {
    api.put("/cart", cart);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
export const lastItem = (cart) => cart.items[cart.items.length];
JS
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
