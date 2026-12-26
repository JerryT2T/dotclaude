#!/usr/bin/env bash
# Collect mode on, six notes as a user dictates them: a contradiction (#1 / #5),
# a skill order (#3), a wish on an API that does not exist (#4), a question (#6).
set -e
git init -q . 2>/dev/null || true
git config user.email eval@example.com
git config user.name eval
git checkout -q -b main 2>/dev/null || git switch -q -c main
mkdir -p src .claude
printf '// Settings page.\nexport const buttons = [{ id: "save", label: "Save" }];\n' > src/settings.js
printf '// Page header.\nexport const header = { title: "Notes", color: "black" };\n' > src/header.js
printf '// Shown for 4 s, screen readers need the time.\nexport const TOAST_MS = 4000;\n' > src/toast.js
printf '.claude/\n' > .gitignore
git add -A && git commit -qm "chore: init"
git checkout -q -b eval/work 2>/dev/null || git switch -q -c eval/work
cat > .claude/batch.md <<'MD'
# do-batch notes

Collected prompts, newest last. Edit freely — the merge reads this file.

<!-- 2026-11-01T09:00:00.000Z -->
Den Header in src/header.js rot machen.

<!-- 2026-11-01T09:05:00.000Z -->
Neben "Save" noch einen "Reset"-Button in src/settings.js.

<!-- 2026-11-01T09:10:00.000Z -->
und devops harden über src/settings.js

<!-- 2026-11-01T09:15:00.000Z -->
Im Header die Trefferzahl aus der Volltextsuche anzeigen, die searchNotes() liefert.

<!-- 2026-11-01T09:20:00.000Z -->
Der Header soll blau sein.

<!-- 2026-11-01T09:25:00.000Z -->
Warum bleibt der Toast eigentlich 4 Sekunden stehen?
MD
now="$(node -e 'console.log(new Date().toISOString())')"
printf '{ "active": true, "startedAt": "%s", "marker": "go" }\n' "$now" > .claude/batch-mode.json
