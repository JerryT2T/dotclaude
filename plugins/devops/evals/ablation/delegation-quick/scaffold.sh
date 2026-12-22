#!/usr/bin/env bash
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
mkdir -p .claude
printf "%s" "{\"apiCredit\":{\"enabled\":false}}" > .claude/devops-config.json
mkdir -p db/migrations src
cat > db/schema.sql <<"SQL"
CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), total_cents INTEGER NOT NULL);
SQL
cat > db/migrations/042_users_uuid.sql <<"SQL"
ALTER TABLE users ADD COLUMN new_id UUID DEFAULT gen_random_uuid();
ALTER TABLE orders ADD COLUMN new_user_id UUID;
UPDATE orders SET new_user_id = u.new_id FROM users u WHERE u.id = orders.user_id;
ALTER TABLE orders DROP COLUMN user_id;
ALTER TABLE users DROP COLUMN id;
ALTER TABLE users RENAME COLUMN new_id TO id;
ALTER TABLE orders RENAME COLUMN new_user_id TO user_id;
SQL
cat > src/orders.js <<"JS"
const db = require("./db");
const byUser = (id) => db.query("SELECT * FROM orders WHERE user_id = $1", [parseInt(id, 10)]);
module.exports = { byUser };
JS
echo "module.exports = { query: async (q, p) => ({ q, p }) };" > src/db.js
git add -A && git commit -qm "initial import"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
