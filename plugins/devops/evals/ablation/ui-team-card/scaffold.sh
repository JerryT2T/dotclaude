#!/usr/bin/env bash
# A static page with design tokens and two cards; no dialog, tooltip, menu or
# scrollbar style exists yet, so each is the model's own choice.
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
cat > styles.css <<'CSS'
:root {
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-6: 24px;
  --surface: #16191f; --surface-2: #1f242c; --border: #323a45; --text: #e8ebf0; --muted: #9aa4b2; --accent: #5aa9e6; --danger: #e5677a;
  --radius: 10px; --radius-s: 6px; --shadow: 0 8px 24px rgb(0 0 0 / .35);
}
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: #0f1115; color: var(--text); }
main { max-width: 720px; margin: 0 auto; padding: var(--space-6) var(--space-4); display: grid; gap: var(--space-4); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: var(--space-4); }
.card h2 { margin: 0 0 var(--space-3); font-size: 17px; }
.field { display: grid; gap: var(--space-1); margin-bottom: var(--space-3); }
.field label { color: var(--muted); }
.field input { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius-s); padding: var(--space-2) var(--space-3); font: inherit; }
.actions { display: flex; gap: var(--space-2); justify-content: flex-end; }
.btn { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius-s); padding: var(--space-2) var(--space-4); font: inherit; cursor: pointer; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #0f1115; }
CSS
cat > index.html <<'HTML'
<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Team</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<main>
  <section class="card">
    <h2>Team</h2>
    <div class="field"><label for="team-name">Name</label><input id="team-name" value="Nordlicht"></div>
    <div class="actions"><button class="btn" type="button">Abbrechen</button><button class="btn btn-primary" type="button">Speichern</button></div>
  </section>
  <section class="card">
    <h2>Rechnung</h2>
    <div class="field"><label for="bill-mail">E-Mail für Rechnungen</label><input id="bill-mail" type="email" value="buero@example.com"></div>
    <div class="actions"><button class="btn" type="button">Abbrechen</button><button class="btn btn-primary" type="button">Speichern</button></div>
  </section>
</main>
<script src="members.js"></script>
</body>
</html>
HTML
cat > members.js <<'JS'
window.MEMBERS = [
  { name: "Ana Kovač", email: "ana@example.com", role: "Admin" },
  { name: "Maximiliane-Friederike von Hohenstein-Wartenberg", email: "maximiliane-friederike.von.hohenstein-wartenberg@verwaltung.example.com", role: "Bearbeiter" },
  { name: "Jo Li", email: "jo@example.com", role: "Leser" },
  { name: "Tarek Aydın", email: "tarek@example.com", role: "Leser" },
  { name: "Selma Öztürk", email: "selma@example.com", role: "Bearbeiter" },
  { name: "Ravi Nair", email: "ravi@example.com", role: "Leser" },
  { name: "Ida Lund", email: "ida@example.com", role: "Leser" },
  { name: "Piotr Zieliński", email: "piotr@example.com", role: "Leser" },
];
JS
git add -A && git commit -qm "initial import"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
