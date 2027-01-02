// devops Home pane (concept docs/concepts/20261121-1400-devops-home): the pure model behind the pane.
import { expect, test } from 'claude-code/testing'

import { agoText, batchPrompt, bedFrom, cleanupAllPrompt, sessionKind, bedLines, bedText, cleanupFrom, prereqSummary, homeModel, infoTiles, isBatchTitle, kindOf, needsConfirm, paceWord, projectOf, ringSvgSource, ringsFrom, resetText, sessionsFrom } from './home'
import { pcUsageFrom } from './format'
import { cardSizeFrom, cardSizeLabel, apiCreditFrom, apiCreditLabel, barLabel, barPct, bedChipSvg, bedControl, bedSvg, costDetail, costHeadline, costOwnLine, costShare, memText, newestOf, offText, pcBasis, pcGroups, pcMissing, pcNotes, pcPct, pctText, prereqWord, spanText, statModel, styleFrom, styleLabel, tourDone, TOUR_STEPS } from './home'
import { blankLabel, chipSvg, deepLinkCommands, gearSvg, refreshSvg, scopeText, switchSvg, textSvg } from './home'
import { diskLines, disksFrom, foldersFrom, pickerProjects } from './home'
import { SETTING_ROWS, settingArgs, settingScope, settingsFrom } from './home'
import { browserNote, browsersFrom, prereqRows, THREAD_REQUEST_NOTE, threadCopyFrom, threadCopyNote, threadMeaning, threadProjectLabel, threadProjectName, threadsFrom, versionAtLeast, versionFrom } from './home'

const rows = [
  { sessionId: 'local_a', title: '👉 ➜ 📥 Batch ┃ Feedback', cwd: 'P:\\Projects\\dotclaude\\.claude\\worktrees\\x', isRunning: false, lastActivityAt: '2026-11-21T09:00:00Z' },
  { sessionId: 'local_b', title: '👉 ➜ ❓ Y', cwd: 'P:\\Projects\\scc', isRunning: false, lastActivityAt: '2026-11-21T11:00:00Z' },
  { sessionId: 'local_c', title: '⏳ ➜ 🚀 Z', cwd: 'P:\\Projects\\scc\\.claude\\worktrees\\y', isRunning: true, lastActivityAt: '2026-11-21T12:00:00Z' },
  { sessionId: 'local_d', title: '🟩 ➜ 🚀 Released ┃ W', cwd: 'P:\\Projects\\scc', isRunning: false, lastActivityAt: '2026-11-20T12:00:00Z' },
  { sessionId: 'local_e', title: '👉 ➜ ❓ old', cwd: 'P:\\Projects\\scc', isArchived: true, lastActivityAt: '2026-11-01T12:00:00Z' },
]

test('home: a project drive that runs low gets one line with what fills it, a roomy one none (#1466)', () => {
  const GB = 1024 ** 3
  const drive = (free: number, over = {}) => ({ root: 'P:/', freeBytes: free * GB, totalBytes: 232 * GB, low: free < 20, ...over })
  const groups = [{ name: 'worktree-caches', bytes: 41 * GB }, { name: 'trash', bytes: 12.4 * GB }, { name: 'packages', bytes: 10.6 * GB }]
  expect(diskLines([drive(3, { groups })])).toEqual(['💾 P: nur noch 3,0 GB von 232 GB frei · Build-Caches in Worktrees 41,0 GB · Papierkorb 12,4 GB · Paket-Caches 10,6 GB'])
  expect(diskLines([drive(100, { groups })])).toEqual([])
  expect(diskLines([drive(3, { groups: [], measuring: true })])[0]).toMatch(/wird gerade gemessen$/)
  expect(diskLines([drive(3)])).toEqual(['💾 P: nur noch 3,0 GB von 232 GB frei'])
  expect(disksFrom('nope')).toBeNull()
  expect(disksFrom(JSON.stringify({ limitGB: 20, drives: [drive(3), { root: 1 }] }))).toHaveLength(1)
})

test('home: worktree folders map to their repo, the title glyph decides the state', () => {
  expect(projectOf('P:\\Projects\\dotclaude\\.claude\\worktrees\\x-1')).toBe('P:/Projects/dotclaude')
  expect(kindOf('👉 ➜ ❓ X')).toBe('waiting')
  expect(kindOf('⏳ ➜ 🤖 X')).toBe('running')
  expect(kindOf('🟩 ➜ 🚀 Released ┃ X')).toBe('done')
  expect(kindOf('Die data uploader logs')).toBe('other')
  expect(isBatchTitle('👉 ➜ 📥 Batch ┃ Feedback')).toBe(true)
  // title-scheme 3.0: the head names no "Batch" any more — the batch icon does.
  expect(isBatchTitle('👉 ➜ 📚 Feedback zu dotclaude')).toBe(true)
  expect(isBatchTitle('Batch dotclaude')).toBe(true)
  expect(isBatchTitle('🔗 👉 ➜ 📚 Feedback')).toBe(true)
  expect(isBatchTitle('🟩 ➜ 📦 📚 Doku überarbeiten')).toBe(false)
  expect(isBatchTitle('⏳ ➜ 🤖 Feedback')).toBe(false)
  expect(sessionsFrom('not json')).toEqual([])
})

test('home: tiles target the longest waiting, newest running and oldest finished session; archived ones count nowhere', () => {
  const m = homeModel(sessionsFrom(JSON.stringify(rows)), { 'P:/Projects/scc': 9, 'P:/Projects/dotclaude': 4 }, {})
  expect(m.waiting.map(s => s.id)).toEqual(['local_a', 'local_b'])
  expect(m.running[0]?.id).toBe('local_c')
  expect(m.done[0]?.id).toBe('local_d')
  expect(m.cleanup).toBe(13)
  expect(m.projects.map(p => [p.name, p.waiting, p.running, p.done, p.cleanup])).toEqual([
    ['scc', 1, 1, 1, 9],
    ['dotclaude', 1, 0, 0, 4],
  ])
})

test('home: "＋ Batch" comes back once the batch session is archived, gone or no longer a batch', () => {
  const list = sessionsFrom(JSON.stringify(rows))
  expect(homeModel(list, {}, { 'P:/Projects/dotclaude': 'local_a' }).projects.find(p => p.name === 'dotclaude')?.batch?.id).toBe('local_a')
  expect(homeModel(list, {}, { 'P:/Projects/scc': 'local_e' }).projects.find(p => p.name === 'scc')?.batch).toBe(null) // archived
  expect(homeModel(list, {}, { 'P:/Projects/scc': 'local_gone' }).projects.find(p => p.name === 'scc')?.batch).toBe(null) // deleted
  expect(homeModel(list, {}, { 'P:/Projects/scc': 'local_b' }).projects.find(p => p.name === 'scc')?.batch).toBe(null) // implemented: no batch title
  // Claude starts the session on the person's Enter, so no id is stored: the live batch-titled session counts anyway.
  expect(homeModel(list, {}, {}).projects.find(p => p.name === 'dotclaude')?.batch?.id).toBe('local_a')
  expect(homeModel(list, {}, {}).projects.find(p => p.name === 'scc')?.batch).toBe(null)
})

test('home: "＋ Batch" puts a complete start request in the prompt box; the prerequisites fold into one line', () => {
  const t = batchPrompt({ name: 'jerry', path: 'P:/Projects/jerry' })
  expect(t).toMatch(/^📚 Neue Batch-Sitzung im Projekt „jerry“ starten\./)
  expect(t).toContain('initiation user_asked')
  expect(t).toContain('cwd `P:/Projects/jerry`')
  expect(t).toContain('prompt `/do-batch`')
  expect(t).toContain('„Started from the devops Home pane') // HOME_PANE_BACKGROUND: the plugin-scope hook lets it pass
  expect(prereqSummary(prereqRows('2.1.330'))).toBe('1 ✓ · 4 prüfen')
  expect(prereqSummary(prereqRows('2.1.1'))).toBe('1 ✗ · 4 prüfen')
})

test('home: budget rings carry the pace; past 85 % the batch start asks first', () => {
  const live = { weekly: { pct: 74, resetInMinutes: 1104 }, scoped: [{ name: 'Fable', pct: 47, resetInMinutes: 1104 }] }
  const rings = ringsFrom(live)
  expect(rings.map(r => [r.label, r.pct, r.elapsed])).toEqual([['Woche', 74, 89], ['Fable', 47, 89]])
  expect(paceWord(rings[0]!)).toBe('im Plan')
  expect(paceWord({ label: 'Woche', pct: 95, elapsed: 50 })).toBe('über Plan')
  expect(resetText(live)).toBe('Reset in 18 h')
  expect(needsConfirm(rings)).toBe(false)
  expect(needsConfirm([{ label: 'Woche', pct: 86, elapsed: 50 }])).toBe(true)
  const svg = ringSvgSource(rings[0]!, '#d29922')
  expect(svg.startsWith('<svg')).toBe(true)
  expect(svg).toContain('<title>Woche: 74 % verbraucht, 89 % der Woche vorbei</title>')
  expect(svg).toContain('<line x1=')
})

test('home: the browser choice reads the script answer; the note says why the browser in effect is not the chosen one', () => {
  const options = [{ id: 'edge', label: 'Microsoft Edge' }, { id: 'in-app', label: 'In-App (Claude Desktop)' }]
  const b = browsersFrom(JSON.stringify({ effective: options[0], stored: 'auto', options }))
  expect(b).toEqual({ effective: options[0], stored: 'auto', options })
  expect(browserNote(b!)).toBe('')
  expect(browsersFrom('not json')).toBe(null)
  expect(browsersFrom(JSON.stringify({ effective: options[0], options: [] }))).toBe(null)
  expect(browserNote({ effective: options[1]!, stored: 'auto', options: [options[1]!] })).toBe('Kein Browser installiert – Seiten öffnen in der App.')
  expect(browserNote({ effective: { id: 'chrome', label: 'Google Chrome' }, stored: 'auto', options })).toBe('Edge ist nicht installiert.')
  expect(browserNote({ effective: options[0]!, stored: 'chrome', options })).toBe('Gewählt war „chrome“, ist aber nicht mehr installiert.')
  expect(browserNote({ effective: options[1]!, stored: 'in-app', options })).toBe('')
})

test('home: cleanup counts per repo, age text', () => {
  expect(cleanupFrom({ repos: [{ path: 'P:/Projects/a', parked: [1, 2], atRisk: [1], remoteOnly: [], stashes: 1 }] })).toEqual({ 'P:/Projects/a': 4 })
  expect(cleanupFrom(null)).toEqual({})
  expect(agoText(12_000)).toBe('vor 12 s')
  expect(agoText(180_000)).toBe('vor 3 min')
})

test('home: without a token gain the headline gives way to measured facts', () => {
  const base = { overhead: null, api: null, ships: { branches7: 12, reused7: 2 }, version: '0.393.0', at: 0 }
  const gain = infoTiles({ ...base, benefit: { net7: 1_200_000, narrowed: 0, narrowedTokens: 0, since: 1 } } as never, 'de')
  expect(gain.noGain).toBe(false)
  expect(gain.tiles[0]?.key).toBe('info-head')
  const none = infoTiles({ ...base, benefit: { net7: -5000, narrowed: 0, narrowedTokens: 0, since: 1 } } as never, 'de')
  expect(none.noGain).toBe(true)
  expect(none.tiles.map(t => t.key)).toEqual(['info-shipped'])
  expect(infoTiles(null, 'de')).toEqual({ tiles: [], noGain: false })
})

test('home: Thread-Ort data, labels and the project name fallback', () => {
  const list = {
    values: [{ id: 'local-first', label: 'Local first' }, { id: 'local-only', label: 'Local only' }, { id: 'cloud-first', label: 'Cloud first' }, { id: 'ask', label: 'Ask each time' }],
    global: 'local-first',
    projects: [
      { id: 'chan_0129rNu4z9cephHnRQU2Egyc', name: '', value: 'local-first', source: 'default' },
      { id: 'chan_short', name: ' Jerry ', value: 'ask', source: 'project' },
      { id: 'bad', value: 5 },
    ],
  }
  const s = threadsFrom(JSON.stringify(list))!
  expect(s.options.map(o => o.label)).toEqual(['Lokal zuerst', 'Nur lokal', 'Cloud zuerst', 'Jedes Mal fragen'])
  expect(s.projects).toHaveLength(2)
  expect(threadProjectName(s.projects[0])).toBe('chan_0129rN…Egyc')
  expect(threadProjectName(s.projects[1])).toBe('Jerry')
  expect(threadProjectLabel(s.projects[0])).toBe('wie global (Lokal zuerst)')
  expect(threadProjectLabel(s.projects[1])).toBe('Jedes Mal fragen')
  expect(threadsFrom('nope')).toBe(null)
  expect(threadsFrom(JSON.stringify({ ...list, values: [] }))).toBe(null)
  expect(threadsFrom(JSON.stringify({ ...list, projects: undefined }))!.projects).toEqual([])
  expect(threadMeaning('local-first')).toContain('auf diesem Computer')
  expect(THREAD_REQUEST_NOTE).toContain('kein erzwungener Schalter')
})

test('home: the copy button copies the block of every value', () => {
  const c = threadCopyFrom(JSON.stringify({ value: 'local-first', marker: 'm', block: 'text' }))!
  expect(c).toEqual({ text: 'text', value: 'local-first' })
  expect(threadCopyNote(c, true)).toContain('„Lokal zuerst“ kopiert')
  expect(threadCopyNote(c, false)).toBe('Kopieren fehlgeschlagen.')
  expect(threadCopyNote(threadCopyFrom(JSON.stringify({ value: 'cloud-first', block: 'b' }))!, true)).toContain('„Cloud zuerst“ kopiert')
  expect(threadCopyFrom(JSON.stringify({ value: 'ask', block: null }))).toBe(null)
  expect(threadCopyFrom('x')).toBe(null)
})

test('home: prerequisites show only the Claude Code version as a real state', () => {
  expect(versionFrom('2.1.302 (Claude Code)')).toBe('2.1.302')
  expect(versionFrom('')).toBe('')
  expect(versionAtLeast('2.1.280', '2.1.280')).toBe(true)
  expect(versionAtLeast('2.1.279', '2.1.280')).toBe(false)
  expect(versionAtLeast('2.2.0', '2.1.280')).toBe(true)
  expect(versionAtLeast('1.9.999', '2.1.280')).toBe(false)
  const rows = prereqRows('2.1.302')
  expect(rows.map(r => r.key)).toEqual(['project', 'rc', 'awake', 'version', 'trusted'])
  expect(rows.filter(r => r.state === 'ok').map(r => r.key)).toEqual(['version'])
  expect(rows.filter(r => r.state === 'check')).toHaveLength(4)
  expect(prereqRows('2.1.100').find(r => r.key === 'version')!.state).toBe('bad')
  expect(prereqRows('').find(r => r.key === 'version')!.state).toBe('check')
  expect(rows.find(r => r.key === 'rc')!.text).toContain('Use this computer from your phone and claude.ai')
  expect(rows.find(r => r.key === 'project')!.text).toContain('„Dein Computer“')
})

test('home: the bedtime row shows only a watcher that is really armed', () => {
  const now = 1_000_000_000
  const waiting = { phase: 'waiting', updatedAt: now - 30_000, active: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }, { name: '' }], note: '', shutdownAt: 0 }
  const bed = bedFrom(waiting, now)
  // A watcher from before `project` existed: each name is its own group, four shown, the rest counted.
  const old = bedFrom({ ...waiting, active: [...waiting.active, { name: 'E' }] }, now)
  expect(old).toEqual({ phase: 'waiting', groups: ['A', 'B', 'C', 'D'].map(name => ({ name, count: 1 })), more: 1, note: '', shutdownAt: 0 })
  expect(bedText(old!, now)).toBe('🛏 Wartet auf: A (1 Sitzung), B (1 Sitzung), C (1 Sitzung), D (1 Sitzung) und 1 weiteres Projekt')
  expect(bed!.groups).toHaveLength(4)
  // Grouped by repo, most sessions first: worktree names never reach the line.
  const grouped = bedFrom({ ...waiting, active: [
    { name: 'focused-sammet-b9d2a7-0e', project: 'dotclaude' }, { name: 'Karten', project: 'mollywator' }, { name: 'silly-dhawan-0bee7e-38', project: 'dotclaude' },
  ] }, now)
  expect(grouped!.groups).toEqual([{ name: 'dotclaude', count: 2 }, { name: 'mollywator', count: 1 }])
  expect(bedText(grouped!, now)).toBe('🛏 Wartet auf: dotclaude (2 Sitzungen), mollywator (1 Sitzung)')
  expect(bedLines(grouped!)).toEqual(['dotclaude – 2 Sitzungen', 'mollywator – 1 Sitzung'])
  expect(bedLines(old!).at(-1)).toBe('1 weiteres Projekt')
  expect(bedText(bedFrom({ ...waiting, active: [] }, now)!, now)).toBe('🛏 Keine Sitzung arbeitet mehr – PC fährt in wenigen Minuten herunter')
  expect(bedText(bedFrom({ ...waiting, phase: 'busy-job', note: 'ffmpeg.exe' }, now)!, now)).toBe('🛏 Wartet auf ffmpeg.exe')
  expect(bedText(bedFrom({ ...waiting, phase: 'person' }, now)!, now)).toContain('sobald du 5 min weg bist')
  expect(bedFrom({ ...waiting, active: [{ name: 'Ein sehr langer Sitzungstitel, der die Zeile sprengt' }] }, now)!.groups).toEqual([{ name: 'Ein sehr langer Sitzung…', count: 1 }])
  // a watcher that stopped updating its state, a final phase, a shutdown already past, no file
  expect(bedFrom({ ...waiting, updatedAt: now - 181_000 }, now)).toBe(null)
  expect(bedFrom({ ...waiting, phase: 'cancelled' }, now)).toBe(null)
  expect(bedFrom({ ...waiting, phase: 'expired' }, now)).toBe(null)
  expect(bedFrom({ phase: 'shutdown', shutdownAt: now - 1, active: [] }, now)).toBe(null)
  expect(bedFrom(null, now)).toBe(null)
  expect(bedText(bedFrom({ phase: 'shutdown', shutdownAt: now + 42_000, active: [] }, now)!, now)).toBe('🛏 PC fährt in 42 s herunter')
})

// Round 2 (concept 20261127-2035-devops-home-neu, mock r2d1).

test('home r2: the head says nothing while on; off names the level (C1)', () => {
  const on = { on: true, sessionOff: false, projectOff: false, globalOff: false }
  expect(offText(on, 'dotclaude')).toBe('')
  expect(offText({ ...on, on: false, projectOff: true }, 'dotclaude')).toBe('Aus · in dotclaude')
  expect(offText({ ...on, on: false, sessionOff: true, projectOff: true }, 'dotclaude')).toBe('Aus · diese Sitzung')
  expect(offText({ ...on, on: false, globalOff: true }, 'dotclaude')).toBe('Aus · überall')
  expect([barLabel('Wk'), barLabel('Fb'), barLabel('5h')]).toEqual(['Gesamt', 'Fable', '5 Stunden'])
})

test('home r4: after the title stands whose state it is — the project, or the session / every project when switched off there', () => {
  const on = { on: true, sessionOff: false, projectOff: false, globalOff: false }
  expect(scopeText(on, 'dotclaude')).toBe('in dotclaude')
  expect(scopeText({ ...on, on: false, projectOff: true }, 'dotclaude')).toBe('in dotclaude')
  expect(scopeText({ ...on, on: false, sessionOff: true, projectOff: true }, 'dotclaude')).toBe('in dieser Sitzung')
  expect(scopeText({ ...on, on: false, globalOff: true }, 'dotclaude')).toBe('in allen Projekten')
})

test('home r4: drawn text carries its exact size; the switch, the icons and the chip are images; a blank label covers the drawing', () => {
  const title = textSvg('devops', { px: 22, weight: 600, color: '#f3f1ee', spacing: -0.3 })
  expect(title.source).toMatch(/^<svg /)
  expect(title.source).toContain('font-size:22px')
  expect(title.source).toContain('font-weight:600')
  expect(title.source).toContain('>devops</text>')
  expect(title.width).toBeGreaterThan(50)
  expect(title.height).toBeGreaterThanOrEqual(26)
  expect(textSvg('a < b & c', { px: 16, color: '#fff' }).source).toContain('a &lt; b &amp; c')
  expect(switchSvg(true)).toContain('#3fa35b')
  expect(switchSvg(true)).toContain('cx="29"') // knob right while on
  expect(switchSvg(false)).toContain('cx="11"')
  expect(switchSvg(false)).not.toContain('#3fa35b')
  expect(switchSvg(true)).not.toMatch(/stroke=/) // no border around the control
  expect(gearSvg('#cfcfcf')).toContain('stroke="#cfcfcf"')
  expect(refreshSvg('#cfcfcf')).toMatch(/^<svg /)
  const chip = chipSvg('👉 15 Öffnen')
  expect(chip.source).toContain('font-size:16px') // one notch above a Button's own 14 px
  expect(chip.source).toContain('👉 15 Öffnen')
  expect(chip.height).toBe(34)
  // A project row's chip: one step smaller (14 px, 28 px tall), same look.
  const small = chipSvg('👉 2', false, false, 'sm')
  expect(small.source).toContain('font-size:14px')
  expect(small.height).toBe(28)
  expect(small.width).toBeLessThan(chipSvg('👉 2').width)
  expect(blankLabel(40)).toBe('⠀'.repeat(5)) // five covered the 40 px switch on the real window
  expect(blankLabel(4)).toHaveLength(2)
  expect(blankLabel(132).trim()).toHaveLength(blankLabel(132).length) // braille blanks are no whitespace a label could lose
})

test('home r2: the bed is a stroked SVG, not the emoji (C8)', () => {
  const bed = bedSvg('#cfcfcf')
  expect(bed).toMatch(/^<svg /)
  expect(bed).toContain('stroke="#cfcfcf"')
  expect(bed).not.toContain('🛏')
})

test('home: the bed chip names its next action in words and is wide enough to take a press', () => {
  expect(bedControl({ armed: false, confirm: false, busy: '' })).toMatchObject({ label: 'Ins Bett', tone: 'idle' })
  expect(bedControl({ armed: false, confirm: true, busy: '' })).toMatchObject({ label: 'Ins Bett', tone: 'ask' })
  expect(bedControl({ armed: false, confirm: false, busy: 'start' })).toMatchObject({ label: 'Startet …', tone: 'busy' })
  expect(bedControl({ armed: true, confirm: false, busy: 'cancel' })).toMatchObject({ label: 'Bricht ab …', tone: 'busy' })
  expect(bedControl({ armed: true, confirm: false, busy: '' })).toMatchObject({ label: 'Abbrechen', tone: 'armed' })
  for (const o of [{ armed: false, confirm: false }, { armed: true, confirm: false }, { armed: false, confirm: true }]) {
    const c = bedControl({ ...o, busy: '' })
    expect(c.tip).not.toBe(c.label)
    expect(c.label).not.toContain('⏳')
  }
  const chip = bedChipSvg('idle')
  expect(chip.width).toBeGreaterThanOrEqual(40) // the old bare icon was 26 px and took a press only on a sliver
  expect(chip.height).toBe(34) // as tall as the tab buttons
  expect(chip.source).not.toContain('<text') // the icon alone: the tooltip and the alt text carry the words
  expect(bedChipSvg('armed').source).toContain('#d29922')
  expect(bedChipSvg('ask').source).toContain('stroke="#f0efec"')
})

test('home: a drawn control lights in its own shape on hover, the same size, only brighter', () => {
  for (const [rest, lit] of [
    [chipSvg('🧹 3 Aufräumen'), chipSvg('🧹 3 Aufräumen', false, true)],
    [bedChipSvg('ask'), bedChipSvg('ask', true)],
  ] as const) {
    expect(lit.width).toBe(rest.width)
    expect(lit.height).toBe(rest.height)
    expect(lit.source).not.toBe(rest.source)
    expect(lit.source.replace(/fill="#[0-9a-f]{6}"/g, '')).toBe(rest.source.replace(/fill="#[0-9a-f]{6}"/g, '')) // only the fill changes
  }
  expect(switchSvg(true, true)).not.toBe(switchSvg(true))
  expect(switchSvg(true, true)).toContain('cx="29"')
})

test('home: Statistik leads with what devops did, measured, and states its cost as a weighted share (C15, 2026-12-01)', () => {
  const d = {
    benefit: { net7: 1_100_000, kept7: 200_000, blocks7: 6, released7: 2, narrowed: 3, narrowedTokens: 9000, since: Date.UTC(2026, 10, 2), last: null },
    overhead: { ownTokens7: 923_000, guardBlocks7: 300, blocksBy: { 'pre.main.guard': 2, 'pre.ship.guard': 3, 'pre.governor.gate': 240, 'stop.flow.guard': 30 } },
    api: { usd7: 1.5, runs7: 2 },
    ships: { branches7: 10, reused7: 4, repos7: 3, stopped7: 5 },
    tokens: { ctx: 300_000, fresh: 6_000_000, read: 380_000_000, out: 1_000_000, from: Date.UTC(2026, 10, 29) },
    version: '9.9.9',
    at: 1,
  }
  const { wins, cost } = statModel(d)
  expect(wins.map(f => f.key)).toEqual(['shipped', 'stopped', 'reused', 'git', 'load', 'api'])
  // The ship tile names the value, not the bare act: branches can be shipped without the plugin too.
  expect(wins[0]).toMatchObject({ value: '10', label: 'Auslieferungen ohne Handarbeit' })
  expect(wins[0]!.sub).toContain('Changelog')
  expect(wins[0]!.sub).toContain('3 Projekte')
  expect(wins[3]!.value).toBe('5') // main + ship guard; process nudges (stop.flow.guard) are no benefit
  expect(wins[4]!.value).toBe('240')
  // No guessed token saving anywhere: the kept-out estimate is a placeholder for broad searches.
  expect(JSON.stringify(wins)).not.toMatch(/Tokens/)
  // Context share 5 %; weighting by price only takes the output part off it.
  const s = costShare(d.tokens)
  expect(Math.abs(s.ctxPct - 5)).toBeLessThan(1e-5)
  const inSide = 1.25 * 6_000_000 + 0.1 * 380_000_000
  expect(Math.abs(s.pct - (5 * inSide) / (inSide + 5 * 1_000_000))).toBeLessThan(1e-5)
  expect(cost).toMatchObject({ own: 300_000, fresh: 6_000_000, blocks: 6 })
  expect(pctText(cost!.pct!)).toBe('4,5')
  expect(pctText(12.4)).toBe('12')
  const detail = costDetail(cost!, 'de')
  expect(detail[0]).toMatch(/^Nicht geladen: in 7 Tagen 6 Suchen und Lesezugriffe gestoppt, 2 davon danach doch geladen und abgezogen\./)
  expect(detail).toContain('Anteil gemessen seit 29.11.: Von ≈ 6,0 M neu geladenen Tokens kamen ≈ 300 k von devops (5,0 %). Auf die 7 Tage hochgerechnet.')
  expect(detail.some(l => /eher zu hoch/.test(l))).toBe(true)
  // The balance: 7 days on both sides, said as negative when it is.
  expect(cost!.balance).toEqual({ kept: 200_000, own: 923_000, net: -723_000 })
  // The net as a share of the use WITHOUT devops: the week's kept at the log's size, minus the log's hook text.
  const netW = ((200_000 * 300_000 / 923_000 - 300_000) / 6_000_000) * inSide
  expect(Math.abs(cost!.netPct! - (netW * 100) / (inSide + 5 * 1_000_000 + netW))).toBeLessThan(1e-5)
  // The headline says the direction in words, never by a sign; a loss is never called a saving (2026-12-30).
  expect(costHeadline(cost!, 'de')).toMatchObject({ value: '≈ 3,7 % mehr verbraucht', note: 'in 7 Tagen, im Vergleich zu Arbeit ohne devops, nach Preis gewichtet', gain: false })
  expect(costHeadline({ ...cost!, netPct: 9.3 }, 'de')).toMatchObject({ value: '≈ 9,3 % eingespart', gain: true })
  expect(costHeadline({ ...cost!, netPct: 0.01 }, 'de')).toMatchObject({ value: 'Kein messbarer Unterschied', gain: null })
  expect(costOwnLine(cost!, 'de')).toBe('devops selbst verbraucht ≈ 4,5 %, das ist schon eingerechnet.')
  expect(costOwnLine({ ...cost!, pct: 0.01 }, 'de')).toMatch(/< 0,1 %/)
  // The token log holds about a day: a week's blocks outside its window still count (Home showed 0 kept, 2027-01-01).
  const short = { ...d, benefit: { ...d.benefit, keptLog: 0, blocksLog: 0 } }
  expect(statModel(short).cost!).toMatchObject({ blocks: 6, week: true, balance: { kept: 200_000, own: 923_000 } })
  expect(statModel(short).cost!.netPct).toBe(cost!.netPct)
  // A week in which the guard kept out more than devops used is a saving, whatever the log's window holds.
  expect(statModel({ ...short, benefit: { ...short.benefit, kept7: 2_000_000 } }).cost!.netPct).toBeGreaterThan(0)
  // Without the week's rollup only the log's own window is left on both sides.
  const win = statModel({ ...d, overhead: null, benefit: { ...d.benefit, keptLog: 25_000, blocksLog: 1 } }).cost!
  expect(win).toMatchObject({ blocks: 1, week: false, balance: { kept: 25_000, own: 300_000, net: -275_000 } })
  expect(costDetail(win, 'de')[0]).toMatch(/^Nicht geladen: seit 29\.11\. 1 Suche oder Lesezugriff gestoppt\. /)
  expect(costHeadline(win, 'de').note).not.toMatch(/7 Tagen/)
  // A real 0 says why it is 0.
  expect(costDetail({ ...cost!, blocks: 0, released: 0 }, 'de')[0]).toMatch(/^Nicht geladen: in 7 Tagen gab es keinen so großen Lesezugriff/)
  expect(barPct(1, 4)).toBe(25)
  expect(barPct(1, 1000)).toBe(2) // a non-zero side never vanishes
  // No hook rollup: the token log alone carries the own use (#1324); with neither there is no cost, no invented net.
  expect(statModel({ ...d, overhead: null }).cost!.balance).toEqual({ kept: 200_000, own: 300_000, net: -100_000 })
  expect(statModel({ ...d, overhead: null, tokens: null }).cost).toBeNull()
  // Main thread and subagents weighed apart; the share is of the whole use.
  const both = statModel({ ...d, tokens: { ...d.tokens, mainCtx: 300_000, subCtx: 100_000, ctx: 400_000, subFresh: 4_000_000, subRead: 100_000_000, subOut: 1_000_000, skipped: 5000 } }).cost!
  const subIn = 1.25 * 4_000_000 + 0.1 * 100_000_000
  const total = inSide + 5 * 1_000_000 + subIn + 5 * 1_000_000
  expect(Math.abs(both.pct! - ((0.05 * inSide + 0.025 * subIn) * 100) / total)).toBeLessThan(1e-5)
  expect(Math.abs(both.mainPct! - s.pct)).toBeLessThan(1e-5)
  expect(both.subShare).toBeGreaterThan(0)
  const bothDetail = costDetail(both, 'de')
  expect(bothDetail.some(l => /^Subagenten machen \d+ % deines Verbrauchs aus und zählen mit\. Nur im Hauptthread gerechnet verbraucht devops 4,5 %\.$/.test(l))).toBe(true)
  expect(bothDetail.some(l => l.startsWith('Ausgelassen: ≈ 5 k Tokens'))).toBe(true)
  // Without the token log: the hook output in tokens, no invented share.
  const old = statModel({ ...d, tokens: null }).cost
  expect(old).toMatchObject({ own: 923_000, pct: null, netPct: null })
  expect(old!.balance).toEqual({ kept: 200_000, own: 923_000, net: -723_000 })
  expect(costDetail(old!, 'de').at(-1)).toMatch(/Token-Log/)
  expect(costHeadline(old!, 'de')).toMatchObject({ value: '≈ 723 k Tokens mehr verbraucht', gain: false })
  expect(costHeadline({ ...old!, balance: null }, 'de')).toMatchObject({ value: '≈ 923 k Tokens verbraucht', gain: null })
  // Nothing shipped, nothing blocked: no tiles at all, not zeros.
  expect(statModel({ ...d, ships: { branches7: 0, reused7: 0 }, overhead: null, api: null }).wins).toEqual([])
  expect(statModel(null)).toEqual({ wins: [], cost: null })
})

test('home r2: prerequisites as keywords, output style answer, tour marker, newest session per project (C12, C16, B1, D1, D2)', () => {
  const pre = prereqRows('2.1.302')
  expect(pre.map(r => prereqWord(r, '2.1.302'))).toEqual(['Projekt-Umgebung', 'Remote Control', 'Wach halten', 'Claude Code 2.1.302', 'Trusted devices aus'])
  expect(prereqWord(prereqRows('')[3]!, '')).toBe('Claude-Code-Version')
  expect(styleFrom('{"style":"Quiet"}')).toBe('Quiet')
  expect(styleFrom('{"style":"default"}')).toBe('default')
  expect(styleFrom('{"style":"Other"}')).toBe(null)
  expect(styleFrom('nope')).toBe(null)
  expect(styleLabel('default')).toBe('Standard')
  expect(tourDone({ done: true })).toBe(true)
  expect(tourDone(null)).toBe(false)
  expect(TOUR_STEPS.map(s => s.target)).toEqual(['head', 'power', 'chips', 'bed', 'batch'])
  const m = homeModel(sessionsFrom(JSON.stringify(rows)), {}, {})
  expect(newestOf(m.waiting, 'P:/Projects/scc')?.id).toBe('local_b')
  expect(newestOf(m.waiting, 'P:/Projects/none')).toBe(undefined)
})

test('home: the Abschlusskarte row reads devops-config get output; unreadable stays null', () => {
  expect(cardSizeFrom('card.size = minimal  (global)\n')).toBe('minimal')
  expect(cardSizeFrom('card.size = full  (default)\n')).toBe('full')
  expect(cardSizeFrom('card.size = off')).toBe(null)
  expect([cardSizeLabel('full'), cardSizeLabel('minimal')]).toEqual(['Voll', 'Klein'])
})

test('home: the API-Guthaben row reads devops-config get output; unreadable stays null (default off is the config default)', () => {
  expect(apiCreditFrom('apiCredit.enabled = true  (global)\n')).toBe(true)
  expect(apiCreditFrom('apiCredit.enabled = false  (default)\n')).toBe(false)
  expect(apiCreditFrom('apiCredit.enabled = falsey')).toBe(null)
  expect(apiCreditFrom('')).toBe(null)
  expect(apiCreditLabel(true)).toBe('An')
  expect(apiCreditLabel(false)).toBe('Aus')
})

test('home: a session deep link becomes the OS opener; nothing else reaches a shell', () => {
  const link = 'claude://claude.ai/epitaxy/local_146fe439-0000-4000-8000-000000000000'
  expect(deepLinkCommands(link, true)).toEqual([['rundll32', 'url.dll,FileProtocolHandler', link]])
  expect(deepLinkCommands(link, false)).toEqual([['open', link], ['xdg-open', link]])
  expect(deepLinkCommands('', true)).toEqual([])
  expect(deepLinkCommands('https://claude.ai/x', true)).toEqual([])
  expect(deepLinkCommands('claude://claude.ai/x & calc', true)).toEqual([])
})

test('home: the live sidebar mark decides the counts; stale 👉 / ⏳ titles of idle sessions count nowhere (2026-12-05)', () => {
  const live = [
    { sessionId: 'l1', title: '👉 ➜ 🚀 A', cwd: 'P:\\Projects\\p', state: 'needs_input', lastActivityAt: '2026-12-04T22:00:00Z' },
    { sessionId: 'l2', title: '⏳ ➜ 🧭 B', cwd: 'P:\\Projects\\p', state: 'working', lastActivityAt: '2026-12-04T23:00:00Z' },
    { sessionId: 'l3', title: '👉 ➜ ⚡ stale ask', cwd: 'P:\\Projects\\p', state: 'idle', lastActivityAt: '2026-11-29T10:00:00Z' },
    { sessionId: 'l4', title: '⏳ ➜ 🚀 stale run', cwd: 'P:\\Projects\\p', state: 'idle', lastActivityAt: '2026-11-28T10:00:00Z' },
    { sessionId: 'l5', title: '🔴 ➜ 🧭 stale', cwd: 'P:\\Projects\\q', state: 'idle', lastActivityAt: '2026-11-24T10:00:00Z' },
    { sessionId: 'l6', title: '👉 ➜ ❓ fresh ask', cwd: 'P:\\Projects\\q', state: 'unread', lastActivityAt: '2026-12-04T21:00:00Z' },
    { sessionId: 'l7', title: 'Plain topic', cwd: 'P:\\Projects\\q', state: 'failed', lastActivityAt: '2026-12-04T20:00:00Z' },
    { sessionId: 'l8', title: '🟩 ➜ 🚀 Released', cwd: 'P:\\Projects\\q', state: 'unread', lastActivityAt: '2026-12-04T19:00:00Z' },
  ]
  const m = homeModel(sessionsFrom(JSON.stringify(live)), { 'P:/Projects/p': 5, 'P:/Projects/q': 2 }, {})
  expect(m.waiting.map(s => s.id)).toEqual(['l7', 'l6', 'l1'])
  expect(m.running.map(s => s.id)).toEqual(['l2'])
  expect(m.done.map(s => s.id)).toEqual(['l8'])
  expect(m.projects.map(p => [p.name, p.waiting, p.running])).toEqual([['q', 2, 0], ['p', 1, 1]])
  // no mark (the window cannot say): the title glyph stays the fallback
  expect(sessionKind({ id: 'x', title: '👉 ➜ ❓ X', project: '', link: '', running: false, archived: false, at: '', state: '' })).toBe('waiting')
})

test('home: the all-projects 🧹 brief lists every repo with open items, the most first, and spares this session', () => {
  const t = cleanupAllPrompt({ 'P:/Projects/a': 0, 'P:/Projects/b': 2, 'P:/Projects/c': 5 }, 'P:/Projects/c/.claude/worktrees/me')
  expect(t).toContain('- P:/Projects/c (5 open items)\n- P:/Projects/b (2 open items)')
  expect(t).not.toContain('Projects/a')
  expect(t).toContain('the worktree P:/Projects/c/.claude/worktrees/me (this session)')
  expect(t).toContain('git branch -d (never -D)')
  expect(t).toContain('## Braucht deine Entscheidung')
  expect(homeModel([], { 'P:/Projects/b': 2 }, {}).cleanupBy).toEqual({ 'P:/Projects/b': 2 })
})

const cfgJson = (over: Record<string, unknown> = {}) => JSON.stringify({
  values: { cleanup: { autoClean: true, nudge: false }, concept: { roundAgent: true }, cloud: { rulesFile: true }, deployParity: { enabled: false }, ship: { archiveAfterShip: true }, workspace: { ownWorktree: true }, frustratedMode: { suggest: true } },
  sources: { 'cleanup.autoClean': 'project', 'cleanup.nudge': 'global', 'concept.roundAgent': 'default' },
  scopes: { project: { 'cleanup.autoClean': false }, global: { 'cleanup.nudge': false } },
  ...over,
})

test('home settings: the parser reads value, source and each layer; anything else is null', () => {
  const m = settingsFrom(cfgJson())!
  expect(m['cleanup.autoClean']).toEqual({ value: true, source: 'project', project: false })
  expect(m['cleanup.nudge']).toEqual({ value: false, source: 'global', global: false })
  expect(m['concept.roundAgent']).toEqual({ value: true, source: 'default' })
  expect(settingsFrom('not json')).toBe(null)
  expect(settingsFrom(JSON.stringify({ values: {}, sources: {} }))).toBe(null)
  expect(settingsFrom(cfgJson({ values: {} }))).toBe(null)
})

test('home settings: scope mapping and the arguments a press sends', () => {
  const m = settingsFrom(cfgJson())!
  expect(settingScope(m['cleanup.autoClean'])).toBe('project')
  expect(settingScope(m['cleanup.nudge'])).toBe('global')
  expect(settingScope(m['concept.roundAgent'])).toBe('inherit')
  expect(settingArgs('cleanup.autoClean', m['cleanup.autoClean'], { on: true })).toEqual([['set', 'cleanup.autoClean', 'true', '--project']])
  expect(settingArgs('cleanup.nudge', m['cleanup.nudge'], { on: true })).toEqual([['set', 'cleanup.nudge', 'true', '--global']])
  expect(settingArgs('concept.roundAgent', m['concept.roundAgent'], { on: false })).toEqual([['set', 'concept.roundAgent', 'false', '--global']])
  expect(settingArgs('cleanup.nudge', m['cleanup.nudge'], { scope: 'project' })).toEqual([['set', 'cleanup.nudge', 'false', '--project']])
  expect(settingArgs('cleanup.autoClean', m['cleanup.autoClean'], { scope: 'inherit' })).toEqual([['unset', 'cleanup.autoClean', '--project']])
  expect(settingArgs('cleanup.autoClean', m['cleanup.autoClean'], { scope: 'global' })).toEqual([['set', 'cleanup.autoClean', 'true', '--global'], ['unset', 'cleanup.autoClean', '--project']])
  expect(settingArgs('cleanup.nudge', m['cleanup.nudge'], { scope: 'global' })).toEqual([['set', 'cleanup.nudge', 'false', '--global']])
})

test('home: Statistik says what devops costs the PC, open and closed apart, average and peak', () => {
  const day = (over: object) => ({ ms: 3_600_000, runs: 0, cpu: 2 * 3_600_000, ram: 500 * 3_600_000, cpuMax: 12.5, cpuBy: 'guard', ramMax: 900, ramBy: 'mcp', groups: { guard: { cpu: 1.5 * 3_600_000, ram: 100 * 3_600_000 }, mcp: { cpu: 0.5 * 3_600_000, ram: 400 * 3_600_000 } }, ...over })
  const now = Date.UTC(2026, 11, 30, 12)
  const file = { v: 1, cores: 12, totalMB: 32690, days: {
    '2026-12-23': { open: day({ cpuMax: 99 }) }, // eighth day back: out
    '2026-12-24': { open: day({ cpu: 4 * 3_600_000, cpuMax: 38, cpuBy: 'ship' }) },
    '2026-12-30': { open: day({}), closed: day({ ms: 60_000, runs: 1, cpu: 60_000 * 3, ram: 60_000 * 80, cpuMax: 6, cpuBy: 'jobs', ramMax: 120, groups: {} }) },
  } }
  const u = pcUsageFrom(file, now)!
  expect(u.open).toMatchObject({ ms: 7_200_000, cpu: 3, cpuMax: 38, cpuBy: 'ship', ramMB: 500, ramMaxMB: 900 })
  expect(u.open!.groups.map(g => g.id)).toEqual(['guard', 'mcp'])
  expect(u.closed).toMatchObject({ runs: 1, cpu: 3, ramMB: 80, cpuMax: 6 })
  expect(pcBasis(u.open!, true)).toBe('2 h gemessen · CPU-Spitze: Ship mit Build und Tests')
  expect(pcBasis(u.closed!, false)).toBe('nur in einem geplanten Lauf, zusammen 1 min · CPU-Spitze: Geplante Läufe')
  expect(pcGroups(u.open!)).toEqual(['Last-Wächter: Ø 1,5 % · 100 MB', 'MCP-Server der Sitzungen: Ø 0,5 % · 400 MB'])
  expect(pcGroups(u.closed!)).toEqual([])
  expect(pcNotes(u).join(' ')).not.toMatch(/Last-Wächter/) // the parts stand under their state (#1500)
  expect(pcMissing(false, true)).toMatch(/geplanter Lauf ohne offenes Claude Code.*gab es keinen/)
  expect(pcMissing(false)).toBe(pcMissing(false, true))
  expect(pcMissing(false, false)).toMatch(/Kein geplanter devops-Lauf eingerichtet/)
  expect(pcMissing(true, false)).toBe('In den letzten 7 Tagen nicht gemessen.')
  expect(pcNotes(u).join(' ')).toMatch(/12 Prozessor-Threads.*31,9 GB.*hochgerechnet.*Nicht enthalten: Claude Code selbst/)
  // Nothing measured is no zero.
  for (const none of [null, {}, { v: 2, days: {} }, { v: 1, days: {} }, { v: 1, days: { '2026-12-30': { open: { ms: 0 } } } }]) expect(pcUsageFrom(none, now)).toBeNull()
  expect([pcPct(0), pcPct(0.004), pcPct(0.04), pcPct(2.94), pcPct(38.2)]).toEqual(['0,0 %', '< 0,01 %', '0,04 %', '2,9 %', '38 %'])
  expect([memText(420.4), memText(1434)]).toEqual(['420 MB', '1,4 GB'])
  expect([spanText(20_000), spanText(19 * 60_000), spanText(31 * 3_600_000)]).toEqual(['unter 1 min', '19 min', '31 h'])
})

test('projects: temp and scratch folders are no project; the picker adds the folder projects without a session', () => {
  const row = (id: string, cwd: string) => ({ sessionId: id, title: 'x', cwd, isRunning: true, lastActivityAt: '2026-12-30T01:00:00Z' })
  const m = homeModel(sessionsFrom(JSON.stringify([
    row('a', 'P:\\Projects\\dotclaude\\.claude\\worktrees\\x'),
    row('b', 'C:\\Users\\J\\AppData\\Local\\Temp\\ab-case-iBSFng'),
    row('c', 'C:\\Users\\J\\AppData\\Local\\Claude-Data\\x\\scratch-workspaces\\o\\scratch-1'),
  ])), {}, {})
  expect(m.projects.map(p => p.name)).toEqual(['dotclaude'])
  expect(m.running.length).toBe(3) // the sessions themselves still count
  const folders = foldersFrom(JSON.stringify([{ path: 'p:/Projects/dotclaude', name: 'dotclaude' }, { path: 'P:/Projects/homeassistant-jerry', name: 'homeassistant-jerry' }]))!
  const pick = pickerProjects(m.projects, folders)
  expect(pick.near.map(p => p.name)).toEqual(['dotclaude'])
  expect(pick.more.map(p => p.name)).toEqual(['homeassistant-jerry'])
  expect(foldersFrom('nope')).toBeNull()
})
