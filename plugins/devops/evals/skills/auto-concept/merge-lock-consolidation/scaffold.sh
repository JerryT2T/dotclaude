#!/usr/bin/env bash
# Round-2 case: the shared concept scaffold, with round 1 replaced by a
# DESIGN round (three UI designs of the notes app) so it matches this case's
# design submission. The shared round is a decision round about storage; a
# design payload against it is a mismatch the skill rightly refuses.
set -e
bash "$(dirname "$0")/../round-scaffold.sh" "$(dirname "$0")/submission.json"
DIR=docs/concepts/20261030-1200-notes-storage
cat > "$DIR/page.json" <<'JSON'
{
  "title": "notes-cli: Oberfläche",
  "subtitle": "Wie sieht die Notiz-Ansicht aus?",
  "locale": "de",
  "mode": "design",
  "pageVersion": "2026-10-30T12:00:00.000Z",
  "lastBuild": "2026-10-30T12:00:00.000Z"
}
JSON
design() { # id label motto traits body active
  local attr='hidden'
  [ "$6" = "1" ] && attr='data-design-active="true"'
  cat <<HTML
  <section data-design="$1" data-nav-label="$2" $attr
           data-design-motto="$3" data-design-traits="$4" data-design-icon="list">
    <section id="$1-s1" data-screen data-nav-label="Notizen" data-screen-active="true">
      <div class="device-frame">$5</div>
    </section>
    <div class="variant-evaluation" data-decision="$1" data-label="$2">
      <textarea id="$1-note" data-comment="$1-note" rows="2"></textarea>
    </div>
  </section>
HTML
}
{
  echo '<section data-iteration="1" data-iteration-template="design" data-active data-design-set="alternatives" data-design-axis="whole page">'
  design design-1 "Design 1" "Alles am Namen." "Menü am Notiznamen | Liste links | Helles Grau" \
    '<aside>Notizliste</aside><main><h1>Einkauf <button>⋯</button></h1><p>Milch, Brot</p></main>' 1
  design design-2 "Design 2" "Suchen zuerst." "Suche oben rechts | Karten-Raster | Weiß" \
    '<header><input placeholder="Suchen"></header><main><article>Einkauf</article><article>Ideen</article></main>' 0
  design design-3 "Design 3" "Ruhig und warm." "Ein Fenster | Große Schrift | Warmes Ocker" \
    '<main style="background:#f3e3c3"><h1>Einkauf</h1><p>Milch, Brot</p></main>' 0
  echo '</section>'
} > "$DIR/rounds/01.html"
node "$(dirname "$0")/../../../../scripts/concept-build.js" build "$DIR" --force >/dev/null
git checkout -q main
git add -A && git commit -qm "chore: round 1 as a design round"
git checkout -q -B eval/work
