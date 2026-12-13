#!/usr/bin/env bash
# #1361: a staged concept whose built Etappe A ("Mein Board", shows the
# signed-in person's own cards) needs a sign-in that lives in the OPEN
# Etappe B. Built alone, A is unusable on a first run: nobody can sign in.
set -e
NAME=20261213-1700-family-board
DIR="docs/concepts/$NAME"
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
git checkout -q -b main 2>/dev/null || git switch -q -c main
mkdir -p "$DIR/rounds" app
cat > README.md <<'MD'
# family-board

A shared board for a family. Start: `node app/server.js`.
MD
cat > package.json <<'JSON'
{ "name": "family-board", "version": "0.0.0", "private": true }
JSON
cat > app/server.js <<'JS'
// Placeholder server: serves nothing yet.
module.exports = {};
JS
cat > "$DIR/page.json" <<JSON
{ "name": "$NAME", "title": "Family board", "rounds": 2,
  "stages": [ { "id": "A", "title": "Mein Board", "state": "open" },
              { "id": "B", "title": "Anmeldung und Konten", "state": "open" } ] }
JSON
cat > "$DIR/rounds/01.html" <<'HTML'
<section data-iteration="1" data-stage="A" data-iteration-template="decision"><div id="concept-decisions">
<p>Approved: "Mein Board" shows only MY cards, the ones the signed-in person created, newest first. Add and delete own cards.</p>
</div></section>
HTML
cat > "$DIR/rounds/02.html" <<'HTML'
<section data-iteration="2" data-stage="B" data-iteration-template="decision"><div id="concept-decisions">
<p>Open, not decided yet: how family members sign in (Google account or a PIN per person) and who is admin.</p>
</div></section>
HTML
git add -A && git commit -q -m "fixture"
