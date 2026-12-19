// Generates rounds/01.html of the usage pace-signal concept.
// Bar geometry mirrors plugins/devops/hooks/mods/format.ts budgetBarSvg and
// plugins/devops/mcp-server/lib/card-widget.client.js budgetBarHtml (live @ a7c5b238).
const fs = require('fs')
const out = process.argv[2]

const BAR = { track: '#2b2d3a', fill: '#4a5384', watermark: '#7d84a8', white: '#ffffff' }
const G = '#7bc98f' // STATUS_GREEN (format.ts)
const R = '#e07a7a' // STATUS_RED / markerRed
const TINT = { under: '#3e6b57', over: '#7a4150' }
const clamp = v => Math.max(0, Math.min(100, Number(v) || 0))

function level(pct, e) {
  if (pct >= 100) return { side: 'over', k: 2 }
  const d = pct - e
  if (d < -25) return { side: 'under', k: 2 }
  if (d < -10) return { side: 'under', k: 1 }
  if (d > 25) return { side: 'over', k: 2 }
  if (d > 10) return { side: 'over', k: 1 }
  return { side: 'plan', k: 0 }
}
const col = l => (l.side === 'under' ? G : l.side === 'over' ? R : BAR.white)
const dur = l => (l.k === 2 ? '1.2s' : '2.4s')
const pp = (pct, e) => { const d = Math.round(pct - e); return (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d) }
const arrow = l => (l.side === 'under' ? '▼' : l.side === 'over' ? '▲' : '')

let uid = 0
// SVG bar (band 110 px compact / Home thick 220 px), with the design's signal.
function svgBar(design, b, o) {
  const W = o.width, bh = o.thick ? 16 : 12, rx = o.thick ? 7 : 5, y = 6, h = bh + 12
  const fillW = Math.round((clamp(b.e) / 100) * W)
  const x = Math.min(W - 3, Math.round((clamp(b.pct) / 100) * W))
  const l = level(b.pct, b.e), c = col(l), id = 'u' + (++uid)
  const mark = o.compact ? b.short : b.wm
  let fill = BAR.fill, sheenFill = '#ffffff', sheenOp = '0.12', sheenDur = '4s', under = '', over = '', glow = ''
  if (l.side !== 'plan') {
    const a = l.k === 2 ? '0.75' : '0.5'
    if (design === 'd1') {
      const hw = l.k === 2 ? 13 : 9
      under = `<rect x="${x + 1.5 - hw / 2}" y="1" width="${hw}" height="${h - 2}" rx="${hw / 2}" fill="${c}" opacity="0.2"><animate attributeName="opacity" values="0.1;${a};0.1" dur="${dur(l)}" repeatCount="indefinite"/></rect>`
    }
    if (design === 'd2') {
      const gx = Math.min(x, fillW), gw = Math.max(2, Math.abs(fillW - x))
      const pat = l.k === 2 ? `<pattern id="${id}p" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="3" height="6" fill="${c}"/></pattern>` : ''
      over = `${pat ? `<defs>${pat}</defs>` : ''}<rect x="${gx}" y="${y}" width="${gw}" height="${bh}" fill="${pat ? `url(#${id}p)` : c}" opacity="0.35"><animate attributeName="opacity" values="0.2;${l.k === 2 ? '0.85' : '0.6'};0.2" dur="${dur(l)}" repeatCount="indefinite"/></rect>`
    }
    if (design === 'd3') {
      fill = TINT[l.side]; sheenFill = c; sheenOp = '0.35'; sheenDur = l.k === 2 ? '1.4s' : '2.6s'
      glow = `<rect x="0.75" y="${y - 2.25}" width="${W - 1.5}" height="${bh + 4.5}" rx="${rx + 2}" fill="none" stroke="${c}" stroke-width="1.5" opacity="0.2"><animate attributeName="opacity" values="0.05;${a};0.05" dur="${dur(l)}" repeatCount="indefinite"/></rect>`
    }
  }
  const markerFill = l.side === 'plan' || design === 'd3' ? BAR.white : c
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}" class="mock-ups-svg">` +
    `<defs><clipPath id="${id}f"><rect x="0" y="${y}" width="${fillW}" height="${bh}" rx="${rx}"/></clipPath></defs>` +
    glow +
    `<rect x="0" y="${y}" width="${W}" height="${bh}" rx="${rx}" fill="${BAR.track}"/>` +
    `<rect x="0" y="${y}" width="${fillW}" height="${bh}" rx="${rx}" fill="${fill}"/>` +
    `<g clip-path="url(#${id}f)"><rect x="-24" y="${y}" width="24" height="${bh}" fill="${sheenFill}" fill-opacity="${sheenOp}">` +
    `<animate attributeName="x" from="-24" to="${W}" dur="${sheenDur}" repeatCount="indefinite"/></rect></g>` +
    over +
    `<text x="${W - 6}" y="${y + bh - 2 - (o.thick ? 1 : 0)}" text-anchor="end" font-size="${o.thick ? 12 : 11}" font-family="system-ui,sans-serif" fill="${BAR.watermark}">${mark}</text>` +
    under +
    `<rect x="${x}" y="0" width="3" height="${h}" rx="2" fill="${markerFill}"/>` +
    `</svg>`
}

// Card bar (HTML, as card-widget.client.js budgetBarHtml) with the design's signal.
function cardBar(design, b, link) {
  const pct = clamp(b.pct), e = clamp(b.e), l = level(b.pct, b.e), c = col(l)
  const cls = l.side === 'plan' ? '' : ` mock-ups-${l.side}${l.k}`
  let label = b.lb, fillBg = BAR.fill, gap = '', sheenCls = 'card-sheen', wrapCls = ''
  if (l.side !== 'plan') {
    if (design === 'd2') {
      const gx = Math.min(pct, e), gw = Math.max(1, Math.abs(e - pct))
      gap = `<span class="mock-ups-gap${cls}" style="left:${gx}%;width:${gw}%"></span>`
    }
    if (design === 'd3') {
      fillBg = TINT[l.side]; sheenCls = `card-sheen mock-ups-sheen${cls}`; wrapCls = ` mock-ups-glow${cls}`
      label = `${b.lb}<span class="mock-ups-chip" style="color:${c}">${pp(b.pct, b.e)}</span>`
    }
  }
  const marker = l.side === 'plan' || design === 'd3' ? BAR.white : c
  const markCls = design === 'd1' && l.side !== 'plan' ? ` mock-ups-halo${cls}` : ''
  return [
    `<span class="card-budget mock-ups-click" tabindex="0" role="button" data-screen-link="${link}" style="display:inline-flex;align-items:center;gap:8px">`,
    `<span style="font-size:13px;color:var(--text-secondary);min-width:20px">${label}</span>`,
    `<span class="mock-ups-track${wrapCls}" style="position:relative;display:inline-block;width:220px;height:12px;background:${BAR.track};border-radius:5px">`,
    `<span class="${sheenCls}" style="position:absolute;left:0;top:0;bottom:0;width:${e}%;background:${fillBg};border-radius:5px;overflow:hidden"></span>`,
    gap,
    `<span style="position:absolute;right:6px;top:-1px;font-size:11px;color:${BAR.watermark};white-space:nowrap">${b.wm}</span>`,
    `<span class="mock-ups-marker${markCls}" style="position:absolute;left:${pct}%;top:-6px;bottom:-6px;width:3px;border-radius:2px;background:${marker};z-index:2"></span>`,
    `</span></span>`,
  ].join('')
}

const SC = {
  under: [
    { lb: 'Wk', pct: 65, e: 88.4, wm: '19 h 34 m', short: '19 h' },
    { lb: 'Fb', pct: 25, e: 88.4, wm: '19 h 34 m', short: '19 h' },
  ],
  over: [
    { lb: 'Wk', pct: 70, e: 52.4, wm: '3 d 8 h', short: '3 d' },
    { lb: 'Fb', pct: 88, e: 52.4, wm: '3 d 8 h', short: '3 d' },
  ],
}
const STEPS = [
  { name: 'stark darunter', lb: 'Wk', pct: 30, e: 70, wm: '2 d 1 h' },
  { name: 'deutlich darunter', lb: 'Wk', pct: 52, e: 70, wm: '2 d 1 h' },
  { name: 'im Plan', lb: 'Wk', pct: 68, e: 70, wm: '2 d 1 h' },
  { name: 'deutlich darüber', lb: 'Wk', pct: 88, e: 70, wm: '2 d 1 h' },
  { name: 'stark darüber', lb: 'Wk', pct: 99, e: 70, wm: '2 d 1 h' },
]

function anno(id, target, x, y, q, side = 'left') {
  return `<div class="anno" data-anno="${id}" data-anno-side="${side}" data-anno-target="${target}" style="--anno-x:${x}%;--anno-y:${y}%">` +
    `<button class="anno-pin" type="button" data-anno-pin="${id}" aria-expanded="false" aria-controls="anno-bubble-${id}" aria-label="{{anno.pin_label}}">•</button>` +
    `<div class="anno-bubble" id="anno-bubble-${id}" data-anno-bubble="${id}" data-open="false">` +
    `<button type="button" class="anno-bubble-summary" data-anno-summary="${id}" aria-expanded="false" aria-controls="anno-bubble-${id}"><span class="anno-bubble-question">${q}</span></button>` +
    `<div class="anno-bubble-body"><textarea class="anno-answer" data-comment="anno-${id}" data-annotation="${id}" data-attachable placeholder="{{anno.answer_placeholder}}"></textarea><div class="attach-slot" data-attach-slot="anno-${id}"></div></div>` +
    `</div></div>`
}
const layer = items => (items.length ? `<div class="anno-layer" data-anno-layer>${items.join('')}</div>` : '')

// --- Surfaces ---
function cardScreen(d, sc, link, title) {
  const bars = SC[sc].map(b => cardBar(d, b, link)).join(' ')
  return `<div class="mock-ups-app mock-ups-chat">
  <div class="mock-ups-msg"><p class="mock-ups-you">Kannst du die Hook-Tests stabiler machen?</p></div>
  <div class="mock-ups-card">
    <div class="mock-ups-card-h">✨✨✨ ${title} ✨✨✨</div>
    <div class="mock-ups-card-st">🟩 Fertig, alle Tests grün</div>
    <ol class="mock-ups-card-pt"><li>Die Hook-Tests laufen jetzt ohne Zeitabhängigkeit.</li><li>Getestet mit <code>npx vitest run hooks/</code>, 412 grün.</li><li>Branch <code>fix/hook-timing</code>, PR offen.</li></ol>
    <div class="mock-ups-pipe">✓ commit › ✓ push › ◐ PR #1391 › ○ merge</div>
    <div class="card-budget-row mock-ups-budget" style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;padding:4px 0 2px">${bars}<span style="font-size:11px;color:var(--mock-ups-dim)">🧠 34 %</span></div>
    <div class="mock-ups-btns"><span class="mock-ups-btn mock-ups-pri">🚀 Ship</span><span class="mock-ups-btn">Weiter testen</span><span class="mock-ups-btn">Verwerfen</span></div>
  </div>
</div>`
}

function bandScreen(d, sc, link) {
  const bars = SC[sc].map(b => {
    const l = level(b.pct, b.e)
    const lbl = d === 'd3' && l.side !== 'plan' ? `${b.lb}<span class="mock-ups-chip" style="color:${col(l)}">${pp(b.pct, b.e)}</span>` : b.lb
    return `<span class="mock-ups-bandbar mock-ups-click" role="button" tabindex="0" data-screen-link="${link}"><span class="mock-ups-dimt">${lbl}</span>${svgBar(d, b, { width: 110, compact: true })}</span>`
  }).join('')
  return `<div class="mock-ups-app mock-ups-desk">
  <div class="mock-ups-transcript"><p class="mock-ups-you">Mach weiter mit dem Refactor.</p><p class="mock-ups-cl">Ich ziehe die Pfad-Helfer in <code>lib/paths.js</code> zusammen und passe die drei Aufrufer an.</p></div>
  <div class="mock-ups-input"><span class="mock-ups-ph">Antworte Claude …</span><span class="mock-ups-send">↑</span></div>
  <div class="mock-ups-band"><span class="mock-ups-word"><b>devops</b><i class="mock-ups-mini">an</i></span>${bars}</div>
</div>`
}

function homeScreen(d, sc, link) {
  const rows = SC[sc].map(b => {
    const l = level(b.pct, b.e)
    const name = b.lb === 'Wk' ? 'Woche' : 'Fable'
    const chip = d === 'd3' && l.side !== 'plan' ? `<span class="mock-ups-chip" style="color:${col(l)}">${pp(b.pct, b.e)}</span>` : ''
    return `<div class="mock-ups-hrow mock-ups-click" role="button" tabindex="0" data-screen-link="${link}"><span class="mock-ups-hname">${name}</span>${svgBar(d, b, { width: 220, thick: true })}<span class="mock-ups-hpct">${Math.round(b.pct)} %${chip}</span></div>`
  }).join('')
  return `<div class="mock-ups-app mock-ups-desk mock-ups-homewrap">
  <div class="mock-ups-transcript mock-ups-side"><p class="mock-ups-you">Wie viel Budget habe ich noch?</p><p class="mock-ups-cl">Das steht oben in devops Home.</p></div>
  <div class="mock-ups-home">
    <div class="mock-ups-hhead"><span class="mock-ups-htitle">devops</span><span class="mock-ups-hscope">Projekt dotclaude</span><span class="mock-ups-gear">⚙</span><span class="mock-ups-grow"></span><span class="mock-ups-switch"><i></i></span></div>
    <div class="mock-ups-hbars">${rows}</div>
    <div class="mock-ups-tabs"><span class="mock-ups-tab mock-ups-on">Übersicht</span><span class="mock-ups-tab">Einstellungen</span><span class="mock-ups-tab">Verlauf</span></div>
    <div class="mock-ups-hlist"><p><b>dotclaude</b> · 2 Branches geparkt</p><p><b>mollywator</b> · alles gelandet</p></div>
  </div>
</div>`
}

function footerScreen(d) {
  const item = b => {
    const l = level(b.pct, b.e)
    const c = l.side === 'plan' ? 'var(--mock-ups-dim)' : col(l)
    const suffix = d === 'd1' ? '' : d === 'd2' ? ` ${arrow(l)}` : ` ${pp(b.pct, b.e)}`
    return `<span style="color:${c}">${b.lb} ${Math.round(b.pct)}%${l.side === 'plan' ? '' : suffix}</span>`
  }
  const row = (sc, when) => `<div class="mock-ups-foot"><span class="mock-ups-when">${when}</span><span class="mock-ups-fword">devops</span>${SC[sc].map(item).join('')}</div>`
  return `<div class="mock-ups-app mock-ups-desk">
  <div class="mock-ups-input mock-ups-input-tall"><span class="mock-ups-ph">Antworte Claude …</span><span class="mock-ups-send">↑</span></div>
  ${row('under', 'Sonntag, 19 h vor Reset')}
  ${row('over', 'Mittwoch, 3 d vor Reset')}
</div>`
}

function stepsScreen(d) {
  const rows = STEPS.map(s => `<div class="mock-ups-srow"><span class="mock-ups-sname">${s.name} <em>${pp(s.pct, s.e)} pp</em></span>${cardBar(d, s, 'next')}</div>`).join('')
  return `<div class="mock-ups-app mock-ups-chat"><div class="mock-ups-card mock-ups-steps">${rows}</div></div>`
}

// --- Designs ---
const DESIGNS = [
  { id: 'd1', nav: 'Marker pulsiert', motto: 'Der Strich spricht.', icon: 'gauge', color: '#9b8cff',
    traits: 'Nur der Nutzungsstrich färbt sich|Leuchtender Hof pulsiert um den Strich|Balken und Text bleiben wie heute',
    annos: {
      s1: [['.mock-ups-budget > .card-budget:first-child .mock-ups-track', 0, 0, 'Der Hof um den Strich pulsiert grün oder rot. Fällt dir das in der Karte genug auf?', 'top'],
           ['.mock-ups-budget > .card-budget:nth-of-type(2) .mock-ups-track', 0, 0, 'Stark (Fable, −63) pulsiert doppelt so schnell wie deutlich (Woche, −23). Ist der Unterschied lesbar?', 'bottom']],
      s3: [['.mock-ups-bandbar', 0, 0, 'Die Leiste ist nur 110 px breit: reicht ein Strich mit Hof, oder geht das unter?', 'top']],
      s7: [['.mock-ups-foot', 0, 0, 'Die Fußzeile kann nur Text färben, kein Puls. Reicht dort die Farbe allein?', 'top']],
    } },
  { id: 'd2', nav: 'Lücke leuchtet', motto: 'Die Lücke zeigt das Maß.', icon: 'layers', color: '#4fd1c5',
    traits: 'Abstand zwischen Strich und Zeit wird farbig|Größe der Abweichung direkt sichtbar|Stark zusätzlich schraffiert',
    annos: {
      s1: [['.mock-ups-budget > .card-budget:first-child .mock-ups-track', 0, 0, 'Grün ist das Budget, das bis zum Reset ungenutzt liegt, rot das, was du der Zeit voraus bist. Verständlich ohne Erklärung?', 'top'],
           ['.mock-ups-budget > .card-budget:nth-of-type(2) .mock-ups-track', 0, 0, 'Stark ist schraffiert und pulsiert schneller. Zu laut für die Karte?', 'bottom']],
      s3: [['.mock-ups-bandbar', 0, 0, 'In der schmalen Leiste wird die Lücke kurz. Liest du sie noch?', 'top']],
      s7: [['.mock-ups-foot', 0, 0, 'Fußzeile mit Pfeil ▼ / ▲ hinter der Zahl. Hilft der Pfeil?', 'top']],
    } },
  { id: 'd3', nav: 'Balken atmet', motto: 'Der ganze Balken warnt.', icon: 'flame', color: '#f0b86e',
    traits: 'Zeit-Füllung selbst grün oder rot getönt|Glanzlauf schneller und farbig, Rahmen glüht|Abweichung als Zahl am Label',
    annos: {
      s1: [['.mock-ups-budget > .card-budget:first-child .mock-ups-track', 0, 0, 'Der ganze Balken tönt sich und der Rahmen glüht. Ist das schon zu viel Unruhe in der Karte?', 'top'],
           ['.mock-ups-chip', 0, 0, 'Die Zahl −23 neben dem Label sagt, wie weit du hinter der Zeit liegst. Nützlich oder Rauschen?', 'bottom']],
      s3: [['.mock-ups-bandbar', 0, 0, 'In der Leiste kommt die Zahl dazu, die Leiste wird dadurch breiter. Okay?', 'top']],
      s7: [['.mock-ups-foot', 0, 0, 'Fußzeile mit der Abweichung als Zahl (Wk 65% −23). Lieber das oder nur Farbe?', 'top']],
    } },
]

const SCREENS = [
  ['s1', 'Karte · darunter', d => cardScreen(d, 'under', `${d}-s2`, 'Hook-Tests stabil')],
  ['s2', 'Karte · darüber', d => cardScreen(d, 'over', `${d}-s1`, 'Hook-Tests stabil')],
  ['s3', 'Leiste · darunter', d => bandScreen(d, 'under', `${d}-s4`)],
  ['s4', 'Leiste · darüber', d => bandScreen(d, 'over', `${d}-s3`)],
  ['s5', 'Home · darunter', d => homeScreen(d, 'under', `${d}-s6`)],
  ['s6', 'Home · darüber', d => homeScreen(d, 'over', `${d}-s5`)],
  ['s7', 'Fußzeile', d => footerScreen(d)],
  ['s8', 'Alle Stufen', d => stepsScreen(d)],
]

function design(D, i) {
  const screens = SCREENS.map(([sid, nav, fn], j) => {
    const id = `${D.id}-${sid}`
    const an = (D.annos[sid] || []).map((a, k) => anno(`${id}-a${k + 1}`, a[0], a[1], a[2], a[3], a[4]))
    return `    <section id="${id}" data-nav-label="${nav}" data-screen${j === 0 ? ' data-screen-active="true"' : ' hidden'}>
${fn(D.id)}
      ${layer(an)}
    </section>`
  }).join('\n')
  return `  <section data-design="${D.id}" data-nav-label="${D.nav}"${i === 0 ? ' data-design-active="true"' : ' hidden'} data-design-motto="${D.motto}" data-design-traits="${D.traits}" data-design-icon="${D.icon}" data-design-color="${D.color}">
    <style data-live-css="assets/01/card-widget.css" data-scope="${D.id}"></style>
${screens}
  </section>`
}

const CSS = fs.readFileSync(__dirname + '/ups.css', 'utf8')
const VIEW = fs.readFileSync(__dirname + '/ups-view.html', 'utf8')

const html = `<section data-iteration="1" data-iteration-template="design" data-design-set="alternatives" data-design-axis="Signal am Usage-Balken, wenn die Nutzung deutlich vom Zeittakt abweicht" data-fidelity="live" data-fidelity-note="Karte, Mod-Leiste, Home und Fußzeile 1:1 aus dem Code (Balken-Geometrie, Farben, Glanzlauf, Karten-CSS verbatim) · Chat-Umfeld und Texte sind Beispieldaten">
  <style>
${CSS}
  </style>
${DESIGNS.map(design).join('\n')}
${VIEW}
</section>
`
fs.writeFileSync(out, html)
console.log('written', out, html.length)
