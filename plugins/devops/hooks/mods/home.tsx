/**
 * devops Home (concept docs/concepts/20261121-1400-devops-home): the pane the status element's "devops" opens.
 * The Desktop app's own New page runs no session, so no mod can draw there; this pane is the substitute.
 *
 * Layout = mock r2d1 "Budget-Kopf" (concept docs/concepts/20261127-2035-devops-home-neu, round 2). A head card: "devops"
 * with its state dot (no text while on; "Aus · …" names the off level), the band's budget bars for EVERY window the
 * account has (bandBars), and the on/off switch, whose menu (Diese Sitzung · Projekt · Überall · Einschalten) is an absolute
 * overlay that never pushes content; a press on the head or anywhere outside closes it. Tabs Übersicht · Einstellungen ·
 * Statistik, with the bed chip (the icon alone, which opens a confirm banner; see bedControl) and ↻ on the right.
 * While scripts/bedtime-shutdown.js is armed the chip gives way to an amber banner under the tabs, on every tab: whom
 * it waits for, and its own "Abbrechen". Übersicht has two sections, each head naming what it counts (2026-12-03):
 * SITZUNGEN · alle Projekte, chips with count and state word (0 = dim info), counted from the live sidebar mark (see
 * sessionKind): 👉 opens the session waiting longest, ⏳ the newest running one, 🟩 archives the finished ones (confirm;
 * falls back to opening the oldest), 🧹 puts the cleanup request for every repo with open items into the prompt box; and
 * PROJEKTE · je Projekt, one row per project (this session's first, the only one whose 🧹 runs the band's branch
 * cleanup), each state chip opening that project's newest session of the state, and "＋ Batch" (fills the prompt box,
 * see batchPrompt) or "→ Batch". Einstellungen is a grouped list under the same section heads (label left, value
 * right, › opens the choice): Allgemein (Browser, Ausgabestil = scripts/output-style.js, user level), Claude-Projekte
 * behind the `project-threads` feature (Threads starten, Ausnahmen, Voraussetzungen as keywords with ⓘ, the copy
 * button for the project-instructions block), Hilfe (restart the tour). Statistik leads with the token
 * balance (kept out by the token guard vs written in by the hooks, one sum), then activity tiles, from InfoData only.
 * A five-step first-run tour overlays the pane once per machine (`~/.claude/devops-home-tour.json`).
 *
 * Pure helpers are exported for the tests; the engine side reaches the rest of the mod only through `HomeDeps`.
 */
import type { EngineInterface } from 'claude-code'

import type { Budget, InfoData, PcSide, PcUsage, TokenShare } from '../../types/index'
import { bandBars, barName, budgetBarAlt, budgetBarSvg, CARD_FONT, compactTokens, estimateTextWidth, HOME_BAR_SIZE, infoHeadline, infoIsEmpty, infoRows, marked, resetText as barResetText, TIME_COLOR } from './format'
import { featureAllowed, homeDir } from './gate'
import type { BudgetBar, InfoRow, Locale } from './format'

export const HOME_PANE = 'devops-home'
const STORE_BATCH = 'homeBatch'
const STALE_MS = 20_000
/**
 * How old the usage figures may be before Home starts a login-free scrape (scripts/usage-refresh.js): on opening the
 * pane (also the first draw after the app was reopened, the mod reloads then), on ↻, and while it stays open. The
 * engine reports no app focus or window visibility, so these are the moments Home can see (2026-12-12).
 */
export const USAGE_MAX_AGE_MIN = { open: 2, press: 1, open_tick: 10 } as const
/** One usage-refresh call from the pane per minute at most; the scrape's own machine-wide cooldown still holds. */
const USAGE_KICK_MS = 60_000
/** A started scrape takes ~10–60 s: Home reloads after these delays to show its result. */
const USAGE_RELOAD_MS = [30_000, 75_000]
const WEEK_MIN = 7 * 24 * 60
const CONFIRM_PCT = 85
/** Twin of scripts/bedtime-shutdown.js STALE_MS: a waiting state not updated this long has no watcher behind it. */
const BED_STALE_MS = 3 * 60_000
const BED_NAMES = 4
const BED_NAME_MAX = 24

// ── pure ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `state` = the sidebar mark list_sessions reports (needs_input, failed, working, unread, idle); '' when the app cannot say. */
export type HomeSession = { id: string; title: string; project: string; link: string; running: boolean; archived: boolean; at: string; state: string }
export type HomeKind = 'waiting' | 'running' | 'done' | 'other'
export type HomeProject = { path: string; name: string; waiting: number; running: number; done: number; cleanup: number; batch: HomeSession | null; last: string }
export type HomeRing = { label: string; pct: number; elapsed: number | null }
/** The bedtime watcher as the pane shows it; `names` = the sessions it still waits for. */
/** `groups`: the repos still working, each with its count of active sessions, most first; `more` repos past those. */
export type HomeBed = { phase: 'waiting' | 'person' | 'busy-job' | 'shutdown'; groups: { name: string; count: number }[]; more: number; note: string; shutdownAt: number }
export type HomeModel = {
  waiting: HomeSession[]
  running: HomeSession[]
  done: HomeSession[]
  cleanup: number
  /** Open hygiene items per repo root (orphan-report.json), the base of the all-projects cleanup request. */
  cleanupBy: Record<string, number>
  projects: HomeProject[]
}

/** The repo root of a session folder: the part before `/.claude/worktrees/`. */
export function projectOf(cwd: string): string {
  const p = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const i = p.indexOf('/.claude/worktrees/')
  return i >= 0 ? p.slice(0, i) : p
}

/** Test and eval runs in a temp folder and the app's scratch workspaces are sessions, never projects (scripts/project-folders.js has the same rule). */
export function isThrowaway(path: string): boolean {
  return /\/appdata\/local\/temp\/|^(?:\/private)?\/tmp\/|^(?:\/private)?\/var\/folders\/|\/scratch[-/]workspaces\//i.test(`${path}/`)
}

export type FolderProject = { path: string; name: string }

/** `scripts/project-folders.js --json` → the git projects of this machine. */
export function foldersFrom(text: string): FolderProject[] | null {
  try {
    const v = JSON.parse(text)
    if (!Array.isArray(v)) return null
    return v.filter(p => p && typeof p.path === 'string' && p.path).map(p => ({ path: projectOf(p.path), name: typeof p.name === 'string' && p.name ? p.name : nameOf(p.path) }))
  } catch {
    return null
  }
}

type DiskGroup = { name: string; bytes: number }
type DiskDrive = { root: string; freeBytes: number; totalBytes: number; low: boolean; groups?: DiskGroup[]; measuring?: boolean }
const DISK_GROUP: Record<string, string> = { 'worktree-caches': 'Build-Caches in Worktrees', packages: 'Paket-Caches', trash: 'Papierkorb' }

/** The answer of scripts/disk-space.js, or null. */
export function disksFrom(text: string): DiskDrive[] | null {
  try {
    const v = JSON.parse(text)
    return v && Array.isArray(v.drives) ? v.drives.filter((d: DiskDrive) => d && typeof d.root === 'string' && Number.isFinite(d.freeBytes) && Number.isFinite(d.totalBytes)) : null
  } catch {
    return null
  }
}

/** One line per drive that runs low (#1466): free space, then what fills it. Enough space → no line. */
export function diskLines(drives: DiskDrive[]): string[] {
  const gb = (n: number) => {
    const v = n / 1024 ** 3
    return `${v < 100 ? v.toFixed(1).replace('.', ',') : Math.round(v)} GB`
  }
  return drives
    .filter(d => d.low)
    .map(d => {
      const groups = (d.groups ?? []).slice(0, 3).map(g => `${DISK_GROUP[g.name] ?? g.name} ${gb(g.bytes)}`)
      if (!groups.length && d.measuring) groups.push('was ihn füllt, wird gerade gemessen')
      return [`💾 ${d.root.replace(/\/$/, '') || '/'} nur noch ${gb(d.freeBytes)} von ${Math.round(d.totalBytes / 1024 ** 3)} GB frei`, ...groups].join(' · ')
    })
}

/** The project picker: `near` = projects with a listed session, `more` = the machine's other folder projects. */
export function pickerProjects(withSession: FolderProject[], folders: FolderProject[]): { near: FolderProject[]; more: FolderProject[] } {
  const have = new Set(withSession.map(p => p.path.toLowerCase()))
  return { near: withSession.map(p => ({ path: p.path, name: p.name })), more: folders.filter(p => !have.has(p.path.toLowerCase())) }
}

export function nameOf(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] || path
}

/** The title scheme's state glyph comes first: 👉 / ❓ / 🟥 / 🔴 wait for the person, ⏳ runs (🧘 too: it waits for the load, not for the person; 🔥 is ⏳ inside a burn), 🟩 is done. */
export function kindOf(title: string): HomeKind {
  const t = String(title || '').trim()
  if (/^(👉|❓|🟥|🔴)/u.test(t)) return 'waiting'
  if (/^(⏳|🧘|🔥)/u.test(t)) return 'running'
  if (/^🟩/u.test(t)) return 'done'
  return 'other'
}

/**
 * A session's state for the counts. The live sidebar mark decides when the app reports one: a title keeps its last glyph
 * after the turn ended or the process stopped, so days-old 👉 / ⏳ titles counted as waiting and running (2026-12-05).
 * needs_input / failed wait, working runs; a turn that ended unread with a 👉 head still waits until it is read; any other
 * idle or unread session counts only as done (🟩) or not at all. Without a mark the title glyph stays the fallback.
 */
export function sessionKind(s: HomeSession): HomeKind {
  const k = kindOf(s.title)
  if (!s.state) return s.running && k === 'other' ? 'running' : k
  if (s.state === 'needs_input' || s.state === 'failed') return 'waiting'
  if (s.state === 'working' || s.running) return 'running'
  if (k === 'done') return 'done'
  if (k === 'waiting' && s.state === 'unread') return 'waiting'
  return 'other'
}

/**
 * A batch session stays a batch while its title still names the collect mode (the implement step renames it):
 * the batch icon of its head (`👉 ➜ 📚 `, older 📥), or the word — the start title and the worded heads before 3.0.
 */
export function isBatchTitle(title: string): boolean {
  const t = String(title || '')
  // The icon counts only as the head's activity — a 📚 in the topic of another session is no batch.
  return /\bBatch\b/u.test(t) || /^(?:🔗\s*)?\S+\s*➜\s*(?:📚|📥)/u.test(t)
}

export function sessionsFrom(text: string): HomeSession[] {
  let rows: unknown
  try {
    rows = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map(r => ({
      id: String(r.sessionId || ''),
      title: String(r.title || ''),
      project: projectOf(String(r.cwd || '')),
      link: String(r.link || ''),
      running: r.isRunning === true,
      archived: r.isArchived === true,
      at: String(r.lastActivityAt || ''),
      state: typeof r.state === 'string' ? r.state : '',
    }))
    .filter(s => s.id)
}

/** Open branch-hygiene items per repo in orphan-report.json: parked, at risk, remote-only, stashes. */
export function cleanupFrom(report: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  const repos = report && typeof report === 'object' ? (report as { repos?: unknown }).repos : null
  if (!Array.isArray(repos)) return out
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0)
  for (const r of repos) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    out[projectOf(String(o.path || ''))] = len(o.parked) + len(o.atRisk) + len(o.remoteOnly) + (typeof o.stashes === 'number' ? o.stashes : 0)
  }
  return out
}

/** Week and the first scoped model from usage-live.json; `elapsed` = share of the week gone (the pace tick). */
export function ringsFrom(live: unknown): HomeRing[] {
  if (!live || typeof live !== 'object') return []
  const l = live as { weekly?: { pct?: unknown; resetInMinutes?: unknown }; scoped?: unknown }
  const elapsedOf = (m: unknown) => (typeof m === 'number' && m >= 0 && m <= WEEK_MIN ? Math.round(100 - (m / WEEK_MIN) * 100) : null)
  const rings: HomeRing[] = []
  if (typeof l.weekly?.pct === 'number') rings.push({ label: 'Woche', pct: l.weekly.pct, elapsed: elapsedOf(l.weekly.resetInMinutes) })
  const s = Array.isArray(l.scoped) ? (l.scoped[0] as { name?: unknown; pct?: unknown; resetInMinutes?: unknown } | undefined) : undefined
  if (s && typeof s.name === 'string' && typeof s.pct === 'number') rings.push({ label: s.name, pct: s.pct, elapsed: elapsedOf(s.resetInMinutes) })
  return rings
}

export function resetText(live: unknown): string {
  const m = live && typeof live === 'object' ? (live as { weekly?: { resetInMinutes?: unknown } }).weekly?.resetInMinutes : null
  if (typeof m !== 'number') return ''
  return m >= 120 ? `Reset in ${Math.round(m / 60)} h` : `Reset in ${Math.max(0, Math.round(m))} min`
}

/** The ring as SVG: the arc is the share used, the white tick the share of the week gone. */
export function ringSvgSource(r: HomeRing, color: string): string {
  const c = 2 * Math.PI * 26
  const pct = Math.max(0, Math.min(100, r.pct))
  let tick = ''
  if (r.elapsed !== null) {
    const a = (r.elapsed / 100) * 2 * Math.PI - Math.PI / 2
    const x = (rad: number) => (32 + rad * Math.cos(a)).toFixed(1)
    const y = (rad: number) => (32 + rad * Math.sin(a)).toFixed(1)
    tick = `<line x1="${x(21)}" y1="${y(21)}" x2="${x(31)}" y2="${y(31)}" stroke="#e8e6e3" stroke-width="2"/>`
  }
  const title = r.elapsed === null ? `${r.label}: ${pct} % verbraucht` : `${r.label}: ${pct} % verbraucht, ${r.elapsed} % der Woche vorbei`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><title>${title}</title>` +
    `<circle cx="32" cy="32" r="26" fill="none" stroke="#3a3a3a" stroke-width="7"/>` +
    `<circle cx="32" cy="32" r="26" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${((c * pct) / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 32 32)"/>` +
    tick +
    `<text x="32" y="36" text-anchor="middle" font-family="system-ui,sans-serif" font-size="13" font-weight="600" fill="#e8e6e3">${pct}%</text></svg>`
  )
}

export function paceWord(r: HomeRing): string {
  if (r.elapsed === null) return ''
  return r.pct <= r.elapsed ? 'im Plan' : 'über Plan'
}

const byAtAsc = (a: HomeSession, b: HomeSession) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)

/**
 * The whole pane's model. `batches` maps a project to the batch session this pane started there; it counts only while
 * that session is listed, not archived and still titled a batch, so "＋ Batch" comes back once it was archived,
 * deleted or its notes went to implementation.
 */
export function homeModel(sessions: HomeSession[], cleanup: Record<string, number>, batches: Record<string, string>): HomeModel {
  const live = sessions.filter(s => !s.archived)
  const waiting = live.filter(s => sessionKind(s) === 'waiting').sort(byAtAsc)
  const running = live.filter(s => sessionKind(s) === 'running').sort(byAtAsc).reverse()
  const done = live.filter(s => sessionKind(s) === 'done').sort(byAtAsc)
  const map = new Map<string, HomeProject>()
  for (const s of live) {
    if (!s.project || isThrowaway(s.project)) continue
    let p = map.get(s.project)
    if (!p) {
      p = { path: s.project, name: nameOf(s.project), waiting: 0, running: 0, done: 0, cleanup: cleanup[s.project] || 0, batch: null, last: '' }
      map.set(s.project, p)
    }
    const k = sessionKind(s)
    if (k === 'waiting') p.waiting++
    else if (k === 'running') p.running++
    else if (k === 'done') p.done++
    if (s.at > p.last) p.last = s.at
  }
  for (const p of map.values()) {
    const id = batches[p.path]
    const s = id ? live.find(x => x.id === id) : undefined
    // The press no longer learns the new session's id (Claude starts it on the person's Enter): the newest live
    // session of the project that still carries a batch title is the batch, whoever started it.
    const titled = live.filter(x => x.project === p.path && isBatchTitle(x.title)).sort(byAtAsc).pop() ?? null
    p.batch = s && isBatchTitle(s.title) ? s : titled
  }
  const projects = [...map.values()].sort((a, b) => b.waiting - a.waiting || (b.last > a.last ? 1 : b.last < a.last ? -1 : 0))
  const total = Object.values(cleanup).reduce((n, v) => n + v, 0)
  return { waiting, running, done, cleanup: total, cleanupBy: cleanup, projects }
}

/** "＋ Batch" asks once before it spends budget past this mark. */
export function needsConfirm(rings: HomeRing[]): boolean {
  const week = rings.find(r => r.label === 'Woche')
  return !!week && week.pct >= CONFIRM_PCT
}

/**
 * What "＋ Batch" puts in the prompt box. The Desktop app starts a session only on a turn the person typed in it
 * (`assertCanStartSideSession`: a mod's own `start_session` call and a plugin's `prompt.submit` are refused, the
 * fallback proposal card cannot carry a folder), so the press fills the box and the person's Enter is the ask. The
 * line names every argument so the turn needs no further question; `background` opens with HOME_PANE_BACKGROUND
 * (hooks/lib/home-pane.js), which keeps the plugin-scope and title hooks out of a press.
 */
export function batchPrompt(p: { name: string; path: string }): string {
  return (
    `📚 Neue Batch-Sitzung im Projekt „${p.name}“ starten. ` +
    `start_session: initiation user_asked, context fresh, cwd \`${p.path}\`, title „Batch ${p.name}“, prompt \`/do-batch\`, ` +
    'background „Started from the devops Home pane by the person pressing its ＋ Batch button; the new session only collects notes with /do-batch.“ ' +
    'Danach nur eine Zeile, dass sie läuft.'
  )
}

/**
 * "🧹 aufräumen" in SITZUNGEN · alle Projekte: the brief of the background subagent the press spawns ($.agent.spawn,
 * like the band's own cleanup). No prompt box and no side session: the Desktop app starts a session only on a turn the
 * person typed (see batchPrompt), and a filled box made the person press Enter for work that needs no question. The
 * subagent removes only what provably landed, repo by repo (the most open items first), and lists the rest; its answer
 * reaches this session as the task notification, where Claude puts the open decisions in front of the person.
 */
export function cleanupAllPrompt(cleanup: Record<string, number>, cwd: string): string {
  const list = Object.entries(cleanup)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `- ${p} (${n} open items)`)
  return [
    'You clean up branches and worktrees of these git repositories, one after another, in this order:',
    ...list,
    'Per repo, remove ONLY what provably landed: a local branch or worktree whose work is in the default branch (merged,',
    'or the same tree / patch-equal per git cherry) and that has no uncommitted or unpushed changes; a local branch whose',
    'upstream is gone AND whose commits are in the default branch; a worktree entry whose directory no longer exists',
    '(git worktree prune). Use git branch -d (never -D), git worktree remove (never --force), git worktree prune.',
    'Never touch: the worktree ' + (cwd || '(this session)') + ' (this session), a worktree another running Claude session uses',
    '(its folder has a recent .claude/ session marker or is the cwd of a running claude process), the default branch, a',
    'branch with an open pull request, any stash, any remote branch. Never discard uncommitted changes, never push, never',
    'commit, never change a file. Run every command in the foreground: never run_in_background, never poll.',
    'Everything that is not provably landed stays and goes into the report with its evidence (unmerged commits,',
    'uncommitted files, open PR) and one recommendation: Integrieren, Neu umsetzen, Entfernen or Behalten.',
    'Answer in German markdown, no preamble:',
    '## Aufgeräumt — one line per repo: what was removed (or "nichts Belegtes").',
    '## Braucht deine Entscheidung — one list item per kept item: repo, branch/worktree, evidence, recommendation.',
    'If nothing needs a decision, say so in one line under that heading.',
  ].join('\n')
}

export const CLEANUP_ALL_DESC = 'Branch cleanup (all projects)'

/** The info card's figures as tiles; no token gain → measured facts take the headline's place. */
export function infoTiles(d: InfoData | null, loc: Locale): { tiles: InfoRow[]; noGain: boolean } {
  if (!d || infoIsEmpty(d)) return { tiles: [], noGain: false }
  const noGain = !((d.benefit.kept7 ?? d.benefit.net7) > 0)
  const rows = infoRows(d, loc)
  return { tiles: noGain ? rows : [infoHeadline(d, loc), ...rows], noGain }
}

export type BrowserOption = { id: string; label: string }
export type BrowserState = { effective: BrowserOption; stored: string; options: BrowserOption[] }

/** `scripts/browser-choice.js list --json`: the browser in effect, the stored choice, installed browsers plus In-App. */
export function browsersFrom(text: string): BrowserState | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const o = v && typeof v === 'object' ? (v as { effective?: unknown; stored?: unknown; options?: unknown }) : null
  const opt = (x: unknown): BrowserOption | null => {
    const r = x && typeof x === 'object' ? (x as { id?: unknown; label?: unknown }) : null
    return r && typeof r.id === 'string' && r.id && typeof r.label === 'string' ? { id: r.id, label: r.label || r.id } : null
  }
  const effective = o ? opt(o.effective) : null
  if (!o || !effective || !Array.isArray(o.options)) return null
  const options = o.options.map(opt).filter((x): x is BrowserOption => !!x)
  return options.length ? { effective, stored: typeof o.stored === 'string' ? o.stored : 'auto', options } : null
}

/** Why the browser in effect is not the stored choice; '' while it is (or nothing was chosen and Edge is there). */
export function browserNote(b: BrowserState): string {
  if (b.stored === b.effective.id) return ''
  if (b.stored === 'auto') return b.effective.id === 'edge' ? '' : b.effective.id === 'in-app' ? 'Kein Browser installiert – Seiten öffnen in der App.' : 'Edge ist nicht installiert.'
  return `Gewählt war „${b.stored}“, ist aber nicht mehr installiert.`
}

// Thread-Ort (scripts/thread-location.js): where Claude Project threads start.

export const INHERIT = 'inherit'
const THREAD_LABELS: Record<string, string> = { 'local-first': 'Lokal zuerst', 'local-only': 'Nur lokal', 'cloud-first': 'Cloud zuerst', ask: 'Jedes Mal fragen' }
const THREAD_MEANING: Record<string, string> = {
  'local-first': 'Threads starten auf diesem Computer. Lohnt sich die Cloud oder ist er offline, kommt eine Rückfrage. Ohne Antwort geht es nach 3 Minuten von selbst los.',
  'local-only': 'Threads starten nur auf diesem Computer. Ist er nicht erreichbar, startet nichts in der Cloud.',
  'cloud-first': 'Threads starten in der Cloud. Was diesen Computer braucht, startet hier, mit Begründung.',
  ask: 'Der Koordinator fragt bei jedem neuen Thread, wo er laufen soll. Ohne Antwort startet er nach 3 Minuten auf diesem Computer.',
}
export const THREAD_REQUEST_NOTE = 'Das ist eine Bitte an den Koordinator des Projekts (der Textblock in den Projektanweisungen), kein erzwungener Schalter. Allein die Einstellung ändert auf claude.ai nichts, solange der Block nicht in den Projektanweisungen steht.'

export const THREAD_SCOPE_NOTE = 'Hier stehen Claude-Projekte, denn nur sie starten Threads. Ein neues erscheint, sobald dort ein Thread auf diesem Computer lief. Ordner-Projekte stellst du oben unter „devops-Einstellungen“ ein.'
export const THREAD_WHEN_NOTE = 'Gilt, sobald der Block in den Projektanweisungen steht. Der nächste Thread, der hier auf dem Computer läuft, lässt ihn dort eintragen. Sofort geht es mit dem Kopieren.'

export type ThreadValueOption = { id: string; label: string }
export type ThreadProject = { id: string; name: string; value: string; source: 'project' | 'global' | 'default' }
export type ThreadState = { options: ThreadValueOption[]; global: string; projects: ThreadProject[] }

/** German label of a thread-location value; an unknown id is shown as it is. */
export function threadLabel(id: string): string {
  return THREAD_LABELS[id] || id
}

/** One plain sentence saying what a value means. */
export function threadMeaning(id: string): string {
  return THREAD_MEANING[id] || ''
}

/** `scripts/thread-location.js list|set --json` → the global value and the projects devops has seen. */
export function threadsFrom(text: string): ThreadState | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const o = v && typeof v === 'object' ? (v as { values?: unknown; global?: unknown; projects?: unknown }) : null
  if (!o || typeof o.global !== 'string' || !o.global || !Array.isArray(o.values)) return null
  const options = o.values
    .map((x): ThreadValueOption | null => (x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' && (x as { id: string }).id ? { id: (x as { id: string }).id, label: threadLabel((x as { id: string }).id) } : null))
    .filter((x): x is ThreadValueOption => !!x)
  if (!options.length) return null
  const projects = (Array.isArray(o.projects) ? o.projects : [])
    .map((x): ThreadProject | null => {
      const p = x && typeof x === 'object' ? (x as Record<string, unknown>) : null
      if (!p || typeof p.id !== 'string' || !p.id || typeof p.value !== 'string') return null
      const source = p.source === 'project' || p.source === 'global' ? p.source : 'default'
      return { id: p.id, name: typeof p.name === 'string' ? p.name : '', value: p.value, source }
    })
    .filter((x): x is ThreadProject => !!x)
  return { options, global: o.global, projects }
}

/** The project's name, or its id shortened so a line stays readable (`chan_0129rN…Egyc`). */
export function threadProjectName(p: { id: string; name: string }): string {
  if (p.name.trim()) return p.name.trim()
  return p.id.length > 16 ? `${p.id.slice(0, 11)}…${p.id.slice(-4)}` : p.id
}

/** What a project's dropdown shows: its own value, or that it follows the global one. */
export function threadProjectLabel(p: ThreadProject): string {
  return p.source === 'project' ? threadLabel(p.value) : `wie global (${threadLabel(p.value)})`
}

/** `scripts/thread-location.js block --json` → what the copy button does. */
export type ThreadCopy = { text: string; value: string }
export function threadCopyFrom(text: string): ThreadCopy | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const o = v && typeof v === 'object' ? (v as { value?: unknown; block?: unknown }) : null
  if (!o || typeof o.value !== 'string') return null
  return typeof o.block === 'string' && o.block.trim() ? { text: o.block, value: o.value } : null
}

/** The toast after the copy button ran. */
export function threadCopyNote(c: ThreadCopy, copied: boolean): string {
  return copied ? `Textblock „${threadLabel(c.value)}“ kopiert. Füge ihn in die Projektanweisungen ein.` : 'Kopieren fehlgeschlagen.'
}

/** First `major.minor.patch` in `claude --version` output, or ''. */
export function versionFrom(text: string): string {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text)
  return m ? `${m[1]}.${m[2]}.${m[3]}` : ''
}

export function versionAtLeast(v: string, min: string): boolean {
  const a = v.split('.').map(Number)
  const b = min.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return true
}

export const MIN_CLAUDE_CODE = '2.1.280'

/**
 * The five prerequisites for a thread on this computer. Only the Claude Code version can be read honestly (the
 * command line's `claude --version`); the Desktop app keeps no setting for the rest that is readable without
 * guessing its meaning, so those are checks the user does. devops changes none of them.
 */
export type Prereq = { key: string; state: 'ok' | 'bad' | 'check'; text: string }
export function prereqRows(version: string): Prereq[] {
  const code: Prereq = !version
    ? { key: 'version', state: 'check', text: `Claude Code ab Version ${MIN_CLAUDE_CODE} auf diesem Computer (die Version war nicht lesbar).` }
    : versionAtLeast(version, MIN_CLAUDE_CODE)
      ? { key: 'version', state: 'ok', text: `Claude Code ${version} (Befehl claude), nötig ist ab ${MIN_CLAUDE_CODE}.` }
      : { key: 'version', state: 'bad', text: `Claude Code ${version} (Befehl claude) ist zu alt, nötig ist ab ${MIN_CLAUDE_CODE}.` }
  return [
    { key: 'project', state: 'check', text: 'Im Claude-Projekt „Dein Computer“ auf An, mit einem Standardordner (Projekteinstellungen, Umgebung).' },
    { key: 'rc', state: 'check', text: 'Remote Control für diesen Computer an: in den Einstellungen der Desktop-App unter Code der Schalter „Use this computer from your phone and claude.ai“, der Ordner steht in der Liste darunter.' },
    { key: 'awake', state: 'check', text: 'Computer wach halten: in denselben Einstellungen der Schalter „Keep this computer awake for Remote Control“.' },
    code,
    { key: 'trusted', state: 'check', text: 'In den Kontoeinstellungen „Require trusted devices“ aus. Ist es an, kann ein Projekt keinen Thread auf diesem Computer ausführen.' },
  ]
}

/**
 * `~/.claude/bedtime-shutdown.json` → what is armed right now, or null: a final phase (cancelled, expired, failed),
 * a waiting state whose watcher stopped updating it, and a shutdown whose time has passed all show the button again.
 */
export function bedFrom(state: unknown, now: number): HomeBed | null {
  if (!state || typeof state !== 'object') return null
  const o = state as Record<string, unknown>
  const phase = o.phase
  const shutdownAt = typeof o.shutdownAt === 'number' ? o.shutdownAt : 0
  if (phase === 'shutdown') {
    if (shutdownAt <= now) return null
  } else if (phase === 'waiting' || phase === 'person' || phase === 'busy-job') {
    if (typeof o.updatedAt !== 'number' || now - o.updatedAt > BED_STALE_MS) return null
  } else return null
  // Grouped by repo: worktree and session names ("focused-sammet-b9d2a7-0e") say nothing at a glance (2026-12-06).
  // A watcher from before `project` existed writes names only: each name then stands as its own group.
  const counts = new Map<string, number>()
  for (const a of Array.isArray(o.active) ? o.active : []) {
    if (!a || typeof a !== 'object') continue
    const r = a as { name?: unknown; project?: unknown }
    let n = String(r.project || r.name || '').trim()
    if (!n) continue
    // R8: long names would push the row's button out of a narrow pane.
    if (n.length > BED_NAME_MAX) n = `${n.slice(0, BED_NAME_MAX - 1)}…`
    counts.set(n, (counts.get(n) || 0) + 1)
  }
  const all = [...counts].map(([name, count]) => ({ name, count })).sort((x, y) => y.count - x.count)
  return { phase, groups: all.slice(0, BED_NAMES), more: Math.max(0, all.length - BED_NAMES), note: typeof o.note === 'string' ? o.note : '', shutdownAt }
}

/** The banner's list: "dotclaude – 2 Sitzungen" per repo, the repos past the cap as one closing line. */
export function bedLines(b: HomeBed): string[] {
  const lines = b.groups.map(g => `${g.name} – ${g.count} ${g.count === 1 ? 'Sitzung' : 'Sitzungen'}`)
  if (b.more) lines.push(`${b.more} ${b.more === 1 ? 'weiteres Projekt' : 'weitere Projekte'}`)
  return lines
}

export function bedText(b: HomeBed, now: number): string {
  if (b.phase === 'shutdown') return `🛏 PC fährt in ${Math.max(0, Math.round((b.shutdownAt - now) / 1000))} s herunter`
  if (b.phase === 'person') return '🛏 Alles fertig – PC fährt herunter, sobald du 5 min weg bist'
  if (b.phase === 'busy-job') return `🛏 Wartet auf ${b.note || 'einen laufenden Job'}`
  if (!b.groups.length) return '🛏 Keine Sitzung arbeitet mehr – PC fährt in wenigen Minuten herunter'
  const list = b.groups.map(g => `${g.name} (${g.count} ${g.count === 1 ? 'Sitzung' : 'Sitzungen'})`).join(', ')
  return `🛏 Wartet auf: ${list}${b.more ? ` und ${b.more} ${b.more === 1 ? 'weiteres Projekt' : 'weitere Projekte'}` : ''}`
}

export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `vor ${s} s` : `vor ${Math.round(s / 60)} min`
}

// ── engine ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What the pane needs from the rest of the mod, resolved by index.tsx per call (no $ crosses a function value). */
export type HomeCtx = {
  loc: Locale
  /** devops on/off for this session and which levels are off (read live, the same files the hooks' resolver reads). */
  opt: HomeOpt
  /** The band's budget (stored + usage-live.json): the head draws bandBars of it. */
  budget: Budget | null
  /** The repo root of this session: the cleanup session starts there. */
  root: string
  /** This session's folder: the all-projects cleanup never touches it. */
  cwd: string
  loadInfo: () => Promise<InfoData>
  /** ⏻ menu: switch one level off or on; `on` without a level lifts every level that is off. */
  switchOpt: (mode: 'off' | 'on', scope?: 'session' | 'project' | 'global') => Promise<void>
  /**
   * The branch cleanup of this repo: the same run as the band's 🧹 button (an Opus subagent plans, the band shows the
   * plan with Apply). No session start: docs/dev/mods.md § Branch cleanup button, no mod API starts a session reliably.
   */
  startCleanup: () => Promise<void>
}

type Snap = { at: number; model: HomeModel; rings: HomeRing[]; reset: string; info: InfoData | null; error: string; bed: HomeBed | null }

let snap: Snap | null = null
let loading = false
let tab: 'overview' | 'settings' | 'stats' = 'overview'
/** The ⏻ menu is open (an overlay; any press outside it closes it). */
let menuOpen = false
/** The tour step on screen, -1 = none; `tourSeen` null = the machine-wide marker was not read yet. */
let tourStep = -1
let tourSeen: boolean | null = null
let archiveConfirm = false
let archiving = false
let style: OutputStyle | null = null
let styleAt = 0
let styleLoading = false
let styleSaving = ''
let styleChanged = false
let apiCredit: boolean | null = null
let apiCreditAt = 0
let apiCreditLoading = false
let apiCreditSaving = ''
let cardSize: CardSize | null = null
let cardSizeAt = 0
let cardSizeLoading = false
let cardSizeSaving = ''
/** The devops on/off level a press in Einstellungen is writing ('' = none). */
let optSaving = ''
let cfgProject = ''
/** The machine's git projects for the project picker (scripts/project-folders.js). */
let folders: FolderProject[] = []
let foldersAt = 0
let foldersLoading = false
let disks: DiskDrive[] = []
let disksAt = 0
let disksLoading = false
let cfgData: Record<string, SettingEntry> | null = null
let cfgFor = ''
let cfgAt = 0
let cfgLoading = false
let cfgSaving = ''
let cfgFrustrated: Promise<boolean> | null = null
let openInfo = ''
let confirmFor = ''
const CLEANUP_KEY = '__cleanup__'
const CLEANUP_ALL_KEY = '__cleanup_all__'
const busy = new Map<string, 'starting' | 'started' | 'failed'>()
/** The all-projects cleanup subagent while it runs ('' = none). */
let cleanAllAgent = ''
let paneOpen = false
let browsers: BrowserState | null = null
let browsersAt = 0
let browsersLoading = false
/** Disclosures of the Einstellungen tab that are open (per process): exceptions, prerequisites, notes, all figures. */
const shown = new Set<string>()
let browserSaving = ''
const BROWSER_TIMEOUT_MS = 8000
const BROWSER_FRESH_MS = 300_000
let threads: ThreadState | null = null
let threadsAt = 0
let threadsLoading = false
let threadsFailed = false
let threadsVersion = ''
let threadsOpen = '' // '' or a project id: the exception picker that is open
let threadsSaving = ''
let threadsPick = '' // the value being written, for its ⏳
let threadsGate: Promise<boolean> | null = null
let bedConfirm = false
/** Which bedtime-shutdown.js call is running ('' = none). */
let bedBusy: '' | 'start' | 'cancel' = ''
/** Bumped on every open of the confirm row, so an older auto-close timer cannot close a newer row. */
let bedAsk = 0

async function readJson($: EngineInterface, path: string): Promise<unknown> {
  try {
    const t = await $.fs.read(path)
    return typeof t === 'string' ? JSON.parse(t) : null
  } catch {
    return null
  }
}

function textOf(res: { content: unknown[] }): string {
  return res.content.map(b => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('')
}

async function batches($: EngineInterface): Promise<Record<string, string>> {
  try {
    const v = await $.store.get(STORE_BATCH)
    return v && typeof v === 'object' ? (v as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** A load step that never answers must not keep the pane on "Lädt …" for good: it gives up after this long. */
const LOAD_STEP_TIMEOUT_MS = 20_000

class StepTimeout extends Error {}

/** `p`, or a StepTimeout after `ms` (the engine clock, so a busy machine cannot strand the snapshot). */
function within<T>($: EngineInterface, p: Promise<T>, ms = LOAD_STEP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    try {
      $.clock.after(ms, () => {
        if (!done) {
          done = true
          reject(new StepTimeout())
        }
      })
    } catch {
      /* no timer: the step decides alone */
    }
    p.then(
      v => {
        if (!done) {
          done = true
          resolve(v)
        }
      },
      e => {
        if (!done) {
          done = true
          reject(e)
        }
      },
    )
  })
}

async function load($: EngineInterface, ctx: HomeCtx): Promise<void> {
  const home = await homeDir($)
  let sessions: HomeSession[] = []
  let error = ''
  try {
    const res = await within($, $.mcp.call('ccd_session_mgmt', 'list_sessions', { limit: 80 }))
    if (res.isError) error = textOf(res).slice(0, 160) || 'list_sessions fehlgeschlagen'
    else sessions = sessionsFrom(textOf(res))
  } catch (err) {
    error = err instanceof StepTimeout ? 'Sitzungsliste antwortet nicht. ↻ versucht es noch einmal.' : 'Sitzungsliste nicht erreichbar (nur in der Desktop-App)'
  }
  const cleanup = home ? cleanupFrom(await readJson($, `${home}/.claude/orphan-report.json`)) : {}
  const live = home ? await readJson($, `${home}/.claude/usage-live.json`) : null
  const info = await within($, ctx.loadInfo()).catch(() => null)
  const at = await $.clock.now()
  const bed = bedFrom(home ? await readJson($, `${home}/.claude/bedtime-shutdown.json`) : null, at)
  // D1: the tour comes on the first open of this machine, until it was finished or skipped once.
  if (tourSeen === null) {
    tourSeen = !home || tourDone(await readJson($, `${home}${TOUR_FILE}`))
    if (!tourSeen && tourStep < 0) tourStep = 0
  }
  snap = { at, model: homeModel(sessions, cleanup, await batches($)), rings: ringsFrom(live), reset: resetText(live), info, error, bed }
}

/** Installed browsers and the choice, from the plugin's own script (the engine has no way to look for executables). */
async function browserScript($: EngineInterface, args: string[]): Promise<BrowserState | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/browser-choice.js`, ...args, '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? browsersFrom(String(r.stdout || '')) : null
  } catch {
    return null
  }
}

/** The Einstellungen tab is the only reader: a good answer holds 5 min, a failed one is retried after 20 s, ↻ asks now. */
function loadBrowsers($: EngineInterface, now: number, force = false): void {
  if (browsersLoading || (!force && browsersAt && now - browsersAt < (browsers ? BROWSER_FRESH_MS : STALE_MS))) return
  browsersLoading = true
  browsersAt = now || 1
  void (async () => {
    const b = await browserScript($, ['list'])
    if (b) browsers = b
    browsersLoading = false
    $.ui.invalidate('ui.render')
  })()
}

/** Same cache as the browser list. */
function loadFolders($: EngineInterface, now: number, force = false): void {
  if (foldersLoading || (!force && foldersAt && now - foldersAt < (folders.length ? BROWSER_FRESH_MS : STALE_MS))) return
  foldersLoading = true
  foldersAt = now || 1
  void (async () => {
    try {
      const r = await $.process.run(['node', `${$.plugin.root}/scripts/project-folders.js`, '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
      folders = (r.exitCode === 0 ? foldersFrom(String(r.stdout || '')) : null) ?? folders
    } catch {
      // the projects with a session stay pickable
    }
    foldersLoading = false
    $.ui.invalidate('ui.render')
  })()
}

/** Free space of the project drives. Same cache as the browser list. */
function loadDisks($: EngineInterface, now: number, force = false): void {
  if (disksLoading || (!force && disksAt && now - disksAt < BROWSER_FRESH_MS)) return
  disksLoading = true
  disksAt = now || 1
  void (async () => {
    try {
      const r = await $.process.run(['node', `${$.plugin.root}/scripts/disk-space.js`, '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
      disks = (r.exitCode === 0 ? disksFrom(String(r.stdout || '')) : null) ?? disks
    } catch {
      // no reading, no line
    }
    disksLoading = false
    $.ui.invalidate('ui.render')
  })()
}

/** A press answers inside its budget: the write runs on, its outcome redraws the row. */
function pickBrowser($: EngineInterface, id: string): void {
  if (!browsers || browserSaving || id === browsers.stored) {
    $.ui.invalidate('ui.render')
    return
  }
  browserSaving = id
  $.ui.invalidate('ui.render')
  void (async () => {
    const b = await browserScript($, ['set', id])
    if (b) browsers = b
    else $.ui.toast(marked('Browser konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    browserSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

/** The `project-threads` channel feature: the Thread-Ort row exists only where it is offered (asked once). */
function threadsOn($: EngineInterface): Promise<boolean> {
  if (!threadsGate) threadsGate = featureAllowed($, 'project-threads').catch(() => false)
  return threadsGate
}

async function threadScript($: EngineInterface, args: string[]): Promise<string | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/thread-location.js`, ...args, '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? String(r.stdout || '') : null
  } catch {
    return null
  }
}

/** Same cache as the browser: a good answer holds 5 min, a failed one is retried after 20 s, ↻ asks now. */
function loadThreads($: EngineInterface, now: number, force = false): void {
  if (threadsLoading || (!force && threadsAt && now - threadsAt < (threads ? BROWSER_FRESH_MS : STALE_MS))) return
  threadsLoading = true
  threadsAt = now || 1
  void (async () => {
    const t = await threadScript($, ['list'])
    const s = t === null ? null : threadsFrom(t)
    if (s) threads = s
    threadsFailed = !s
    try {
      const r = await $.process.run(['claude', '--version'], { timeoutMs: BROWSER_TIMEOUT_MS })
      threadsVersion = r.exitCode === 0 ? versionFrom(String(r.stdout || '')) : ''
    } catch {
      threadsVersion = ''
    }
    threadsLoading = false
    $.ui.invalidate('ui.render')
  })()
}

/** `value` is a global value, or for a project a value or `inherit`. */
function pickThread($: EngineInterface, value: string, project?: string): void {
  threadsOpen = ''
  const cur = threads ? (project ? threads.projects.find(p => p.id === project) : null) : null
  const same = project ? !!cur && (value === INHERIT ? cur.source !== 'project' : cur.source === 'project' && cur.value === value) : !!threads && threads.global === value
  if (!threads || threadsSaving || same) {
    $.ui.invalidate('ui.render')
    return
  }
  threadsSaving = project || 'global'
  threadsPick = value
  $.ui.invalidate('ui.render')
  void (async () => {
    const t = await threadScript($, project ? ['set', value, '--project', project] : ['set', value])
    const s = t === null ? null : threadsFrom(t)
    if (s) threads = s
    else $.ui.toast(marked('Thread-Ort konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    threadsSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

/**
 * The engine typings offer no clipboard call, so the platform's own command gets the text on stdin: Windows `clip`,
 * macOS `pbcopy`, Linux `wl-copy`, then `xclip`. First one that exits 0 wins.
 */
async function copyText($: EngineInterface, text: string): Promise<boolean> {
  let win = false
  try {
    win = (await $.env.get('OS')) === 'Windows_NT'
  } catch {
    win = false
  }
  const cmds = win ? [['clip']] : [['pbcopy'], ['wl-copy'], ['xclip', '-selection', 'clipboard']]
  for (const cmd of cmds) {
    try {
      const r = await $.process.run(cmd, { stdin: text, timeoutMs: BROWSER_TIMEOUT_MS })
      if (r.exitCode === 0) return true
    } catch {
      // command not there: try the next one
    }
  }
  return false
}

/** The copy button: the block for the value in effect (global, or a project with its own exception). */
function copyThreadBlock($: EngineInterface, project?: string): void {
  void (async () => {
    const t = await threadScript($, project ? ['block', '--project', project] : ['block'])
    const c = t === null ? null : threadCopyFrom(t)
    if (!c) {
      $.ui.toast(marked('Textblock konnte nicht gelesen werden.'), { timeoutMs: 8000 })
      return
    }
    const ok = await copyText($, c.text)
    $.ui.toast(marked(threadCopyNote(c, ok)), { timeoutMs: 8000 })
  })()
}

/**
 * Loads a fresh snapshot when it is due and redraws ONLY then. The pane's own draw calls this, so a redraw on every
 * call was a render loop: draw → refresh → invalidate → draw …, dozens of times a second, which reset every hover
 * state and made the pane flicker under the pointer. A fresh snapshot is all that warrants a redraw here.
 */
export function refreshHome($: EngineInterface, ctx: HomeCtx, force = false): void {
  if (loading) return
  loading = true
  void (async () => {
    let loaded = false
    try {
      await within($, cleanAllCheck($)).catch(() => undefined)
      const now = await $.clock.now()
      if (force || !snap || now - snap.at >= STALE_MS) {
        // No snapshot yet = the pane's first draw since the mod loaded (also after the app was reopened).
        if (paneOpen) kickUsage($, ctx, snap ? USAGE_MAX_AGE_MIN.open_tick : USAGE_MAX_AGE_MIN.open, now)
        loaded = true
        await load($, ctx)
      }
    } catch {
      /* the last snapshot stands */
    } finally {
      loading = false
    }
    if (loaded) $.ui.invalidate('ui.render')
  })()
}

let usageKickAt = 0

/** Starts a scrape when the figures are older than `maxAgeMin`, then reloads the pane twice to pick its result up. */
export function kickUsage($: EngineInterface, ctx: HomeCtx, maxAgeMin: number, now: number): void {
  if (usageKickAt && now - usageKickAt < USAGE_KICK_MS && now >= usageKickAt) return
  usageKickAt = now || 1
  void (async () => {
    let started = false
    try {
      const r = await $.process.run(['node', `${$.plugin.root}/scripts/usage-refresh.js`, '--max-age-min', String(maxAgeMin), '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
      started = r.exitCode === 0 && /"started"\s*:\s*true/.test(String(r.stdout || ''))
    } catch {
      started = false
    }
    if (!started) return
    for (const ms of USAGE_RELOAD_MS) {
      try {
        $.clock.after(ms, () => {
          if (paneOpen) refreshHome($, ctx, true)
        })
      } catch {
        /* the next tick reloads */
      }
    }
  })()
}

let tickArmed = false

/** While the pane is open, one timer at a time brings the figures (and the "vor … s") up to date every STALE_MS. */
function armTick($: EngineInterface, ctx: HomeCtx): void {
  if (tickArmed || !paneOpen) return
  tickArmed = true
  try {
    $.clock.after(STALE_MS, () => {
      tickArmed = false
      if (paneOpen) refreshHome($, ctx)
    })
  } catch {
    tickArmed = false
  }
}

/** The status element's press: open the pane (fresh figures), or close it when it is open. */
export async function toggleHome($: EngineInterface, ctx: HomeCtx): Promise<boolean> {
  if (paneOpen) {
    paneOpen = false
    await $.ui.close({ id: HOME_PANE }).catch(() => undefined)
    return false
  }
  paneOpen = true
  await $.ui.open({ id: HOME_PANE, title: '🏠 devops Home', focus: true })
  kickUsage($, ctx, USAGE_MAX_AGE_MIN.open, await $.clock.now())
  refreshHome($, ctx, true)
  return true
}
/** Shows a passing state on a row for `ms`, then gives the row back (a lost timer leaves it for the next press). */
function holdBusy($: EngineInterface, key: string, state: 'starting' | 'started' | 'failed', ms: number): void {
  busy.set(key, state)
  $.ui.invalidate('ui.render')
  try {
    $.clock.after(ms, () => {
      if (busy.get(key) === state) busy.delete(key)
      $.ui.invalidate('ui.render')
    })
  } catch {
    /* the next press or refresh answers it */
  }
}

/**
 * "＋ Batch": the start request goes into the prompt box (batchPrompt says why no mod call can start the session);
 * the person's Enter sends it as a turn they typed, and Claude starts the session there. A draft already in the box
 * is never overwritten. Past 85 % of the week the first press only asks, for 8 s.
 */
function pressBatch($: EngineInterface, p: HomeProject): void {
  if (snap && needsConfirm(snap.rings) && confirmFor !== p.path) {
    confirmFor = p.path
    $.ui.invalidate('ui.render')
    try {
      $.clock.after(8000, () => {
        if (confirmFor === p.path) confirmFor = ''
        $.ui.invalidate('ui.render')
      })
    } catch {
      /* the next press answers it */
    }
    return
  }
  confirmFor = ''
  if (busy.get(p.path) === 'starting') return
  busy.set(p.path, 'starting')
  $.ui.invalidate('ui.render')
  void (async () => {
    const text = batchPrompt(p)
    try {
      const box = await $.prompt.read().catch(() => null)
      const draft = box && typeof box.text === 'string' ? box.text.trim() : ''
      if (draft && draft !== text) throw new Error('draft')
      const r = await $.prompt.fill({ text })
      if (!r.isFilled) throw new Error(r.refusal || 'refused')
      holdBusy($, p.path, 'started', 30_000)
      $.ui.toast(marked(`Enter drücken: Claude startet die Batch-Sitzung in ${p.name}`), { timeoutMs: 8000 })
    } catch (err) {
      holdBusy($, p.path, 'failed', 8000)
      const why = err instanceof Error ? err.message : ''
      $.ui.toast(
        marked(why === 'draft'
          ? 'In der Eingabe steht schon Text. Leere sie oder schick sie ab, dann noch einmal ＋ Batch.'
          : `Eingabe nicht erreichbar. Schreib Claude: „Starte eine Batch-Sitzung in ${p.path}“.`),
        { timeoutMs: 10_000 },
      )
    }
  })()
}

/**
 * "🧹 N aufräumen" (alle Projekte): one press starts the cleanup at once as a background subagent (cleanupAllPrompt),
 * no prompt box, no Enter. The chip reads "räumt auf …" and takes no press until the subagent ends (cleanAllCheck).
 */
function pressCleanupAll($: EngineInterface, ctx: HomeCtx, cleanup: Record<string, number>): void {
  if (busy.has(CLEANUP_ALL_KEY) && busy.get(CLEANUP_ALL_KEY) !== 'failed') return
  busy.set(CLEANUP_ALL_KEY, 'starting')
  $.ui.invalidate('ui.render')
  void (async () => {
    try {
      const r = await $.agent.spawn({
        prompt: cleanupAllPrompt(cleanup, ctx.cwd),
        description: CLEANUP_ALL_DESC,
        subagentType: 'general-purpose',
        model: 'opus',
      })
      if (r.deny !== undefined) throw new Error(String(r.deny))
      let id = r.agentId
      if (!id) {
        const listed = (await $.agent.list()).filter(a => a.description === CLEANUP_ALL_DESC)
        id = listed.length ? listed[listed.length - 1].id : undefined
      }
      if (!id) throw new Error('kein Agent gestartet')
      cleanAllAgent = id
      busy.set(CLEANUP_ALL_KEY, 'started')
      $.ui.invalidate('ui.render')
      $.ui.toast(marked('🧹 Aufräumen aller Projekte läuft im Hintergrund – das Ergebnis kommt in den Chat'), { timeoutMs: 6000 })
    } catch (err) {
      holdBusy($, CLEANUP_ALL_KEY, 'failed', 8000)
      $.ui.toast(marked(`🧹 Aufräumen nicht gestartet: ${err instanceof Error ? err.message : 'unbekannt'}`), { timeoutMs: 10_000 })
    }
  })()
}

/** Gives the all-projects 🧹 back once its subagent is no longer running (checked on every refresh of the pane). */
async function cleanAllCheck($: EngineInterface): Promise<void> {
  if (!cleanAllAgent || busy.get(CLEANUP_ALL_KEY) !== 'started') return
  const a = (await $.agent.list().catch(() => [])).find(x => x.id === cleanAllAgent)
  if (a && a.status === 'running') return
  cleanAllAgent = ''
  busy.delete(CLEANUP_ALL_KEY)
  $.ui.invalidate('ui.render')
}

function pressCleanup($: EngineInterface, ctx: HomeCtx): void {
  if (busy.get(CLEANUP_KEY) === 'starting') return
  busy.set(CLEANUP_KEY, 'starting')
  $.ui.invalidate('ui.render')
  void (async () => {
    try {
      await ctx.startCleanup()
      busy.set(CLEANUP_KEY, 'started')
      $.ui.toast(marked('🧹 Aufräumen gestartet – Plan und Fortschritt stehen über der Eingabe'), { timeoutMs: 6000 })
    } catch (err) {
      busy.set(CLEANUP_KEY, 'failed')
      $.ui.toast(marked(`🧹 Aufräumen fehlgeschlagen: ${err instanceof Error ? err.message : 'unbekannt'}`), { timeoutMs: 8000 })
    }
    $.ui.invalidate('ui.render')
    try {
      $.clock.after(6000, () => {
        busy.delete(CLEANUP_KEY)
        $.ui.invalidate('ui.render')
      })
    } catch {
      busy.delete(CLEANUP_KEY)
    }
  })()
}

/**
 * The OS command that hands a session's app deep link (`claude://claude.ai/…`, from list_sessions' `link`) to the
 * Claude app, which then shows that session in its main pane. Only that exact shape passes, so nothing a title or
 * a row could carry reaches a shell; anything else answers null.
 */
export function deepLinkCommands(link: string, win: boolean): string[][] {
  if (!/^claude:\/\/claude\.ai\/[A-Za-z0-9_/-]+$/.test(String(link || ''))) return []
  // Windows: the URL protocol handler directly (no cmd quoting); macOS `open`, then Linux `xdg-open`.
  return win ? [['rundll32', 'url.dll,FileProtocolHandler', link]] : [['open', link], ['xdg-open', link]]
}

/**
 * A state tile: bring that session to the front. `open_session_in` only arranges this session and the sessions it
 * started ("was not started from this session" for every other one, and refused while the cursor sits in a text
 * field), so a refusal falls back to the session's deep link, which the app opens for any session.
 */
function pressOpen($: EngineInterface, s: HomeSession): void {
  void (async () => {
    let why = 'unbekannt'
    try {
      const res = await $.mcp.call('ccd_window', 'open_session_in', { session_id: s.id, target: 'focus' })
      if (!res.isError) return
      why = textOf(res).slice(0, 160)
    } catch (err) {
      why = err instanceof Error ? err.message : why
    }
    let win = false
    try {
      win = (await $.env.get('OS')) === 'Windows_NT'
    } catch {
      win = false
    }
    for (const cmd of deepLinkCommands(s.link, win)) {
      try {
        const r = await $.process.run(cmd, { timeoutMs: BROWSER_TIMEOUT_MS })
        if (r.exitCode === 0) return
      } catch {
        // command not there: try the next one
      }
    }
    if (!s.link) why = `${why} (kein App-Link für diese Sitzung)`
    $.ui.toast(marked(`Sitzung „${s.title.replace(/^\S+\s+➜\s+/u, '').slice(0, 40)}“ lässt sich nicht öffnen: ${why}`), { timeoutMs: 8000 })
  })()
}

/** How long the confirm row stays open without an answer. */
const BED_ASK_MS = 20_000

/**
 * The bed chip's press. Idle: opens the confirm row (arming ends in a power-off, so it is asked once, in words, with
 * Ja / Nein); open: closes it again; armed: cancels; while a call runs: nothing.
 */
function pressBedChip($: EngineInterface, ctx: HomeCtx, armed: boolean): void {
  if (bedBusy) return
  if (armed) return runBed($, ctx, 'cancel')
  bedConfirm = !bedConfirm
  $.ui.invalidate('ui.render')
  if (!bedConfirm) return
  const mine = ++bedAsk
  try {
    $.clock.after(BED_ASK_MS, () => {
      if (mine !== bedAsk || !bedConfirm) return
      bedConfirm = false
      $.ui.invalidate('ui.render')
    })
  } catch {
    /* the Nein button closes it */
  }
}

function closeBedAsk($: EngineInterface): void {
  bedConfirm = false
  $.ui.invalidate('ui.render')
}

/**
 * Starts the detached watcher or cancels it (a shutdown already counting down included) through the same script.
 * The watcher's own first look fills the row at once.
 */
function runBed($: EngineInterface, ctx: HomeCtx, cmd: 'start' | 'cancel'): void {
  if (bedBusy) return
  bedConfirm = false
  bedBusy = cmd
  $.ui.invalidate('ui.render')
  void (async () => {
    try {
      const r = await $.process.run(['node', `${$.plugin.root}/scripts/bedtime-shutdown.js`, cmd], { timeoutMs: 20_000 })
      const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() || ''
      const j = JSON.parse(line) as { ok?: unknown; skipped?: unknown; error?: unknown }
      if (j.ok !== true) throw new Error(j.skipped === true ? 'nur unter Windows' : typeof j.error === 'string' ? j.error.slice(0, 120) : 'unbekannt')
      if (snap) snap = { ...snap, bed: cmd === 'start' ? bedFrom(j, await $.clock.now()) : null }
      if (cmd === 'cancel') $.ui.toast(marked('🛏 Abgebrochen – der PC bleibt an'), { timeoutMs: 5000 })
    } catch (err) {
      $.ui.toast(marked(`🛏 ${cmd === 'start' ? 'Start' : 'Abbrechen'} fehlgeschlagen: ${err instanceof Error ? err.message : 'unbekannt'}`), { timeoutMs: 8000 })
    }
    bedBusy = ''
    $.ui.invalidate('ui.render')
  })()
}

export type BedTone = 'idle' | 'ask' | 'busy' | 'armed'

/**
 * What the bed chip says and does, one word per state, so no state is told by an icon colour alone:
 * "Ins Bett" (opens / closes the confirm row), "Startet …" / "Bricht ab …" (a call runs), "Abbrechen" (armed).
 */
export function bedControl(o: { armed: boolean; confirm: boolean; busy: '' | 'start' | 'cancel' }): { label: string; tone: BedTone; tip: string } {
  if (o.busy === 'start') return { label: 'Startet …', tone: 'busy', tip: 'Ins-Bett-Modus wird gestartet' }
  if (o.busy === 'cancel') return { label: 'Bricht ab …', tone: 'busy', tip: 'Ins-Bett-Modus wird abgebrochen' }
  if (o.armed) return { label: 'Abbrechen', tone: 'armed', tip: 'Ins-Bett-Modus läuft. Klick bricht ab, der PC bleibt an' }
  if (o.confirm) return { label: 'Ins Bett', tone: 'ask', tip: 'Unten mit „Ja, ins Bett“ bestätigen. Klick hier schließt die Frage' }
  return { label: 'Ins Bett', tone: 'idle', tip: 'PC ausschalten, sobald keine Sitzung mehr arbeitet. Du bestätigst vorher' }
}

const STATE_COLOR = { waiting: '#d29922', done: '#3fb950' } as const
/** The head card's two looks (mock r2d1 `.r2-head` / `.r2-head.r2-off`). */
const HEAD = {
  on: { bg: '#1f2b22', border: '#2f3d33', dot: '#7ee787' },
} as const
/**
 * The head card: a neutral ground in both states, a thin edge on its left says whether devops runs in this project (green)
 * or not (grey). Owner, 2026-12-22: the green ground was too loud beside the usage bars.
 */
const HEAD_CARD = { bg: '#242424', border: '#2f2f2f', on: '#3fb950', off: '#4a4a4a' } as const
/** The edge as a drawing: taller than any head, cut by the clip Box around it (a Box has no one-sided border). */
export function edgeSvg(on: boolean): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="3" height="600" viewBox="0 0 3 600"><rect width="3" height="600" fill="${on ? HEAD_CARD.on : HEAD_CARD.off}"/></svg>`
}
/** The ring of the element a tour step points at (`.r2-spot`). */
const SPOT = '#f0efec'
const POPOVER_BG = '#2a2a2a'
const POPOVER_BORDER = '#3a3a3a'
const GROUP_BG = '#242424'
const GROUP_BORDER = '#2f2f2f'
const ICON_COLOR = '#cfcfcf'
/** A drawn icon under the pointer: brighter, in its own outline (`pressImg`). */
export const ICON_LIT = '#ffffff'
/** The fill of a drawn chip, and that fill under the pointer: the hover lights the chip's own rounded shape. */
const CHIP_BG = '#2f2f2f'
const CHIP_BG_LIT = '#3d3d3d'
/**
 * The hover group linking a tip's anchor to its card, from the anchor's key. Keys can hold paths (long, any
 * character) and a scope takes 1–64 characters, so the key is hashed, not cut: a cut would merge two projects' tips.
 */
export function tipScope(key: string): string {
  let h = 5381
  for (const c of key) h = ((h * 33) ^ c.codePointAt(0)!) >>> 0
  return `home-tip-${h.toString(36)}`
}
/** C9: the pane's icons a step larger than the text glyphs they replaced. */
const ICON = 22
/** The icons of the tab row (bed, ↻): one notch larger than `ICON`, drawn, pressed through `pressImg`. */
const ICON_TOP = 26
/** The gear after the title. */
const ICON_GEAR = 18
/** Text above the project list, drawn one notch larger than the 14 px of a pane's body text. */
const HEAD_PX = 16
/** A project row's name and chips: the list's one text size, a step below the summary chips. */
const ROW_PX = 14
/** Section heads ("SITZUNGEN", "PROJEKTE", "ALLGEMEIN" …): small caps, one look on every tab. */
const SECTION_PX = 12
const SECTION_COLOR = '#9a978f'
const TITLE_PX = 22
/** The armed bed banner (amber, the waiting state's colour family). */
const BED_BANNER = { bg: '#2b2416', border: '#5c4a1e' } as const
const HEAD_TEXT = { on: '#f3f1ee', label: '#cfccc7', off: '#8b8a87', offDim: '#77746e' } as const
/** Statistik: the two sides of the circa balance and the bar track. */
const KEPT_COLOR = '#3fb950'
const OWN_COLOR = '#d29922'
const TRACK_COLOR = '#2f2f2f'
const BAR_LABEL_W = 18
const BAR_VALUE_W = 9
const PC_VALUE_W = 10
/** No figures yet: said, never shown as 0. */
const PC_NONE = 'Noch nicht gemessen. Die ersten Werte kommen nach etwa einer Minute mit offenem Claude Code. Gemessen wird nur unter Windows und solange der Last-Wächter an ist.'

// ── pure (round 2) ───────────────────────────────────────────────────────────────────────────────────────────────────

export type HomeOpt = { on: boolean; sessionOff: boolean; projectOff: boolean; globalOff: boolean }

export type OptLevel = 'session' | 'project' | 'global'

/**
 * The levels devops can switch itself off on, narrowest first, as Einstellungen lists them. "Überall" is the
 * devops-own flag in the user folder: it holds for this user in every project and keeps Home, so one press brings
 * devops back (hooks/lib/devops-optout.js). Claude Code's own level above it, the plugin disabled in /plugin, is no
 * press here: it unloads Home with the rest (OPT_CLAUDE_CODE_NOTE).
 */
export const OPT_LEVELS: readonly { id: OptLevel; label: string; hint: string }[] = [
  { id: 'session', label: 'Diese Sitzung', hint: 'Nur hier, bis die Sitzung endet.' },
  { id: 'project', label: 'Projekt', hint: 'Nur für dich in diesem Projekt (.claude/settings.local.json).' },
  { id: 'global', label: 'Überall', hint: 'Für deinen Benutzer in allen Projekten. Home bleibt, ein Klick schaltet zurück.' },
]

export const OPT_CLAUDE_CODE_NOTE = 'Ganz aus in Claude Code: /plugin → devops deaktivieren. Dann verschwindet auch Home; zurück geht es nur über /plugin.'

/** C1: nothing while devops is on (the green dot says it); off names the level that switched it off. */
export function offText(o: HomeOpt, project: string): string {
  if (o.on) return ''
  if (o.sessionOff) return 'Aus · diese Sitzung'
  if (o.globalOff) return 'Aus · überall'
  return `Aus · in ${project}`
}

/**
 * Whose state the head shows, written small after the title: the project the pane stands in, or the session /
 * every project when devops is switched off at that level (same precedence as `offText`).
 */
export function scopeText(o: HomeOpt, project: string): string {
  if (!o.on && o.sessionOff) return 'in dieser Sitzung'
  if (!o.on && o.globalOff) return 'in allen Projekten'
  return `in ${project}`
}

function xmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * One line of text as a drawn image at an exact pixel size. A pane's `Text` knows five size steps (the largest is
 * about 20 px) and text inside a `Button` takes none of them, nor bold, dim or underline (verified on a real Desktop
 * 2026-11-29): a heading at 22 px or a label at 16 px exists only as a drawing.
 */
export function textSvg(text: string, o: { px: number; color: string; weight?: number; tabular?: boolean; spacing?: number }): { source: string; width: number; height: number } {
  const width = estimateTextWidth(text, o.px, o.tabular === true)
  const height = Math.round(o.px * 1.3)
  const style = `fill:${o.color};font-family:${CARD_FONT};font-size:${o.px}px;font-weight:${o.weight ?? 400};` +
    (o.spacing ? `letter-spacing:${o.spacing}px;` : '') + (o.tabular ? 'font-variant-numeric:tabular-nums;' : '')
  return {
    source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<style>text{${style}}</style><text x="0" y="${Math.round(o.px * 1.02)}">${xmlText(text)}</text></svg>`,
    width,
    height,
  }
}

/**
 * An action chip above the project list ("👉 15 Öffnen") as a drawing at HEAD_PX: the app's own Button draws its
 * text at one size only. `faint` = devops is off, `lit` = its hover state. Pressed through a blank Button over it (`blankLabel`).
 */
export function chipSvg(text: string, faint = false, lit = false, size: 'md' | 'sm' = 'md'): { source: string; width: number; height: number } {
  // `sm`: the chips of a project row, one step below the summary chips (14 px text, 28 px tall).
  const px = size === 'sm' ? ROW_PX : HEAD_PX
  const pad = size === 'sm' ? 10 : 12
  const width = estimateTextWidth(text, px, true) + 2 * pad
  const height = size === 'sm' ? 28 : 34
  const style = `fill:${faint ? HEAD_TEXT.off : '#e8e6e3'};font-family:${CARD_FONT};font-size:${px}px;font-weight:500;font-variant-numeric:tabular-nums;`
  return {
    source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<style>text{${style}}</style><rect x="0" y="0" width="${width}" height="${height}" rx="${size === 'sm' ? 7 : 8}" fill="${lit ? CHIP_BG_LIT : CHIP_BG}"/>` +
      `<text x="${pad}" y="${Math.round(height / 2 + px * 0.36)}">${xmlText(text)}</text></svg>`,
    width,
    height,
  }
}

/** The on/off switch of the head (mock r4 `schalter`): a 40 × 22 pill, green with the knob right while on; `lit` = hovered. */
export function switchSvg(on: boolean, lit = false): string {
  const track = on ? (lit ? '#4cb468' : '#3fa35b') : (lit ? '#65625e' : '#55524f')
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="22" viewBox="0 0 40 22">' +
    `<rect x="0" y="0" width="40" height="22" rx="11" fill="${track}"/>` +
    `<circle cx="${on ? 29 : 11}" cy="11" r="9" fill="${on ? '#ffffff' : '#d9d6d1'}"/></svg>`
  )
}
export const SWITCH_SIZE = { width: 40, height: 22 } as const

const strokeIcon = (color: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`

/** The settings gear after the title: a ring with eight teeth and a hub, stroked like the bed. */
export function gearSvg(color: string): string {
  return strokeIcon(color, '<circle cx="12" cy="12" r="6.4"/><circle cx="12" cy="12" r="2.4"/><path d="M12 2.6v3M12 18.4v3M2.6 12h3M18.4 12h3M5.4 5.4l2.1 2.1M16.5 16.5l2.1 2.1M5.4 18.6l2.1-2.1M16.5 7.5l2.1-2.1"/>')
}

/** ↻ as a stroked icon. */
export function refreshSvg(color: string): string {
  return strokeIcon(color, '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/>')
}

/**
 * The label of the Button that lies over a drawing and takes its press: braille blanks, drawn empty yet no whitespace
 * a label could lose, about 8 px each (five cover the 40 px switch; verified on a real Desktop 2026-11-29, where a
 * Button of plain spaces took no press and a Button under the image took none either).
 */
export function blankLabel(px: number): string {
  return '⠀'.repeat(Math.max(2, Math.round(px / 8)))
}

/** The bar's name in the head. */
export function barLabel(l: BudgetBar['label']): string {
  return l === '5h' ? '5 Stunden' : barName(l, 'de')
}

/** C8: a plain bed silhouette (headboard, mattress, a sleeper's head), stroked like the other line icons. */
export function bedSvg(color: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    '<path d="M3 5v14"/><path d="M3 15h18v4"/><path d="M21 15v-2.5a2.5 2.5 0 0 0-2.5-2.5H11v5"/><circle cx="7" cy="12" r="1.8"/></svg>'
  )
}

/**
 * The bed control of the tab row: the bed icon alone on a chip as tall as the tab buttons (2026-12-12: the chip with
 * the words "Ins Bett" was shrunk by the narrow pane's tab row to an unreadable sliver; the tooltip and the alt text
 * carry the words). Wide enough that its blank Button takes a press over the whole chip. `ask` rings it, `armed`
 * draws it amber, `busy` dims it. `lit` = its hover state.
 */
export function bedChipSvg(tone: BedTone, lit = false): { source: string; width: number; height: number } {
  const ink = tone === 'armed' ? STATE_COLOR.waiting : tone === 'busy' ? HEAD_TEXT.off : '#e8e6e3'
  const width = 46
  const height = 34
  const ring = tone === 'ask' ? `stroke="${SPOT}" stroke-width="1.5"` : tone === 'armed' ? `stroke="${STATE_COLOR.waiting}" stroke-width="1"` : 'stroke="none"'
  return {
    source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="8" fill="${lit ? CHIP_BG_LIT : CHIP_BG}" ${ring}/>` +
      `<svg x="11" y="5" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${ink}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
      '<path d="M3 5v14"/><path d="M3 15h18v4"/><path d="M21 15v-2.5a2.5 2.5 0 0 0-2.5-2.5H11v5"/><circle cx="7" cy="12" r="1.8"/></svg></svg>',
    width,
    height,
  }
}

/**
 * The Statistik tab, reworked again (2026-12-01). The former token balance ("kept out − own output") was
 * arithmetically right but its kept side was no estimate: a blocked broad Grep/Glob logs the guard's THRESHOLD as
 * its cost, a placeholder, and the Grep/Glob tools cap their own output far below it. So the tab no longer nets a
 * placeholder saving against a measured cost. It leads with what devops did (each tile a measured count with the
 * benefit in words) and states the cost as devops' share of the real token use, weighted by price. The balance is
 * back as a circa line in the cost card: each held-back call capped at what its tool can return (CALL_CAP_TOKENS).
 * Since 2026-12-30 the net leads the card in words ("eingespart" / "mehr verbraucht"), devops' own use is the small line.
 */
/** One measured benefit of the week: big value, what it gave, and its basis as a visible line. */
export type StatFact = { key: string; value: string; label: string; sub: string }
/**
 * What devops costs. `own` = tokens of hook text that reached the model (token log) or, without it, the hook
 * output of the telemetry rollup. `pct` = price-weighted share of the whole token use (main thread and
 * subagents), `mainPct` = the same for the main thread alone, `ctxPct` = share of the new context, `fresh` = that
 * new context; `netPct` = (kept out − own) as a weighted share of the use without devops, negative when devops
 * costs more than it keeps out. All null without the token log. `subShare` = the subagents' part of the use (null without their usage),
 * `skipped` = hook text of sessions without a measured use. `blocks` = searches and reads the token guard held back.
 */
export type StatCost = {
  own: number
  pct: number | null
  mainPct: number | null
  ctxPct: number | null
  netPct: number | null
  subShare: number | null
  skipped: number
  fresh: number | null
  from: number | null
  blocks: number
  /** Held-back calls that went ahead unchanged afterwards; `week` = `blocks` and `balance` cover 7 days, not the token log's window. */
  released: number
  week: boolean
  balance: StatBalance | null
}
/**
 * The circa token balance of 7 days: `kept` = what the token guard held back (a held-back broad search at its
 * measured average result, a read at its size, at most one Read page); `own` = the hook text of the same 7 days (the
 * telemetry rollup; without it both sides cover the token log's window); net = kept − own.
 */
export type StatBalance = { kept: number; own: number; net: number }

/** A bar's share of the larger side, in whole percent; a non-zero value never vanishes below 2 %. */
export function barPct(v: number, max: number): number {
  if (!(v > 0) || !(max > 0)) return 0
  return Math.max(2, Math.min(100, Math.round((v / max) * 100)))
}

/**
 * Price weights relative to plain input (Anthropic API list prices; the subscription limits weigh alike): cache
 * writes 1,25×, cache reads 0,1×, output 5×.
 */
export const PRICE = { write: 1.25, read: 0.1, out: 5 } as const

/**
 * devops' share of the token use. Its text is input: it enters the context once (a cache write) and is read on
 * every later call (cache reads), like any other context, so its share of the input side equals its share of the
 * new context; output never comes from devops. Weighting therefore only shrinks the context share by the output part.
 * Main thread and subagents are weighed apart, each hook text against its own side's new context, and summed over
 * the whole use. `kept` (tokens the guard kept out of the main context) gives the net: (kept − own) ÷ (use + kept − own),
 * signed, so the base is the use the same work would have had without devops. `kept` must be sized to the log's window.
 */
export function costShare(t: TokenShare, kept = 0): { ctxPct: number; pct: number; mainPct: number; netPct: number; subShare: number | null } {
  const mainCtx = t.mainCtx ?? t.ctx
  const subCtx = t.subCtx ?? 0
  const subFresh = t.subFresh ?? 0
  const mainIn = PRICE.write * t.fresh + PRICE.read * t.read
  const mainTotal = mainIn + PRICE.out * t.out
  const subIn = PRICE.write * subFresh + PRICE.read * (t.subRead ?? 0)
  const subTotal = subFresh > 0 ? subIn + PRICE.out * (t.subOut ?? 0) : 0
  const total = mainTotal + subTotal
  const mainOwn = Math.min(1, mainCtx / t.fresh) * mainIn
  const own = mainOwn + (subFresh > 0 ? Math.min(1, subCtx / subFresh) * subIn : 0)
  const net = (Math.max(0, kept) / t.fresh) * mainIn - own
  const of = (v: number, base: number) => (base > 0 ? (v * 100) / base : 0)
  return {
    ctxPct: of(mainCtx + subCtx, t.fresh + subFresh),
    pct: of(own, total),
    mainPct: of(mainOwn, mainTotal),
    netPct: of(net, total + net),
    subShare: subFresh > 0 ? of(subTotal, total) : null,
  }
}

/** "4,3" below 10, "12" above: a share without false precision. */
export function pctText(p: number): string {
  return p < 10 ? p.toFixed(1).replace('.', ',') : String(Math.round(p))
}

/** Guards whose blocks protect the repo, and those that protect the machine; the rest are process nudges. */
export const GIT_GUARDS = ['pre.main.guard', 'pre.merge.guard', 'pre.ship.guard', 'pre.cleanup.gate'] as const
export const LOAD_GUARDS = ['pre.governor.gate', 'pre.waitloop.guard'] as const

function dayMonthDe(t: number): string {
  const d = new Date(t)
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.`
}

function sumOf(by: Record<string, number> | undefined, keys: readonly string[]): number {
  return by ? keys.reduce((n, k) => n + (by[k] || 0), 0) : 0
}

/** The Statistik tab from InfoData only: nothing drawn that was not measured. */
export function statModel(d: InfoData | null): { wins: StatFact[]; cost: StatCost | null } {
  if (!d || infoIsEmpty(d)) return { wins: [], cost: null }
  const wins: StatFact[] = []
  const sh = d.ships
  if (sh && sh.branches7 > 0) {
    const repos = sh.repos7 || 0
    wins.push({
      key: 'shipped',
      value: String(sh.branches7),
      label: sh.branches7 === 1 ? 'Auslieferung ohne Handarbeit' : 'Auslieferungen ohne Handarbeit',
      sub: `Build, Tests, Changelog, Release in einem Lauf${repos > 1 ? ` · ${repos} Projekte` : ''}`,
    })
  }
  if (sh && (sh.stopped7 || 0) > 0) {
    wins.push({ key: 'stopped', value: String(sh.stopped7), label: 'Rote Builds aufgehalten', sub: 'Build, Lint oder Tests rot: nichts ging raus' })
  }
  if (sh && sh.reused7 > 0) {
    wins.push({ key: 'reused', value: String(sh.reused7), label: sh.reused7 === 1 ? 'Testlauf gespart' : 'Testläufe gespart', sub: 'Stand war schon grün getestet' })
  }
  const by = d.overhead ? d.overhead.blocksBy : undefined
  const git = sumOf(by, GIT_GUARDS)
  if (git > 0) {
    wins.push({ key: 'git', value: String(git), label: git === 1 ? 'Riskanter Git-Schritt abgefangen' : 'Riskante Git-Schritte abgefangen', sub: 'Commit auf main, Merge am Ship vorbei, ungefragtes Löschen' })
  }
  const load = sumOf(by, LOAD_GUARDS)
  if (load > 0) {
    wins.push({ key: 'load', value: String(load), label: 'PC vor Überlast geschützt', sub: 'schwere Läufe warteten, Endlosschleifen gestoppt' })
  }
  if (d.api && d.api.runs7 > 0) {
    const usd = d.api.usd7.toFixed(2).replace('.', ',')
    wins.push({ key: 'api', value: `${usd} $`, label: 'Nebenarbeit aufs API-Guthaben', sub: `${d.api.runs7} ${d.api.runs7 === 1 ? 'Lauf' : 'Läufe'} ohne Last auf dein Abo-Limit` })
  }
  const t = d.tokens || null
  const b = d.benefit
  // Both sides of the balance cover the same 7 days: the savings log and the hook rollup hold them, the token log does
  // not (capped by size, about a day under heavy use). Counting only the blocks inside the log's window showed 0 kept
  // on most days, because blocks are rare (2027-01-01). Without the rollup the log's own window is all there is.
  const own7 = d.overhead && d.overhead.ownTokens7 > 0 ? d.overhead.ownTokens7 : null
  const logOnly = t !== null && own7 === null
  const kept = (logOnly ? b.keptLog : undefined) ?? b.kept7 ?? b.net7
  const blocks = (logOnly ? b.blocksLog : undefined) ?? b.blocks7
  const own = own7 ?? (t ? t.ctx : d.overhead ? d.overhead.ownTokens7 : null)
  const balance: StatBalance | null = own !== null && (t || b.blocks7 + b.released7 > 0 || kept > 0)
    ? { kept, own, net: kept - own }
    : null
  let cost: StatCost | null = null
  if (t) {
    // The token log gives the price of one devops token as a share of the use; the week's kept tokens are brought to
    // the log's size by the own use of both windows, so the net keeps the week's ratio of kept to own.
    const s = costShare(t, own7 === null ? kept : (kept * t.ctx) / own7)
    cost = {
      own: t.ctx, pct: s.pct, mainPct: s.mainPct, ctxPct: s.ctxPct, netPct: s.netPct, subShare: s.subShare, skipped: t.skipped ?? 0,
      fresh: t.fresh + (t.subFresh ?? 0), from: t.from, blocks, released: logOnly ? 0 : b.released7, week: !logOnly, balance,
    }
  } else if (d.overhead) {
    cost = { own: d.overhead.ownTokens7, pct: null, mainPct: null, ctxPct: null, netPct: null, subShare: null, skipped: 0, fresh: null, from: null, blocks, released: b.released7, week: true, balance }
  }
  return { wins, cost }
}

/** "0,04 %" / "2,9 %" / "38 %": small shares keep a digit that says something. */
export function pcPct(p: number): string {
  if (p > 0 && p < 0.1) return p < 0.01 ? '< 0,01 %' : `${p.toFixed(2).replace('.', ',')} %`
  return `${pctText(p)} %`
}

/** "420 MB" / "1,4 GB". */
export function memText(mb: number): string {
  return mb < 1000 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1).replace('.', ',')} GB`
}

/** "19 min" / "31 h". */
export function spanText(ms: number): string {
  const min = ms / 60_000
  if (min < 1) return 'unter 1 min'
  return min < 120 ? `${Math.round(min)} min` : `${Math.round(min / 60)} h`
}

const PC_GROUPS: Record<string, string> = {
  guard: 'Last-Wächter', mcp: 'MCP-Server der Sitzungen', ship: 'Ship mit Build und Tests', hooks: 'Hooks', jobs: 'Geplante Läufe', other: 'Übrige Skripte',
}
export function pcGroup(id: string): string {
  return PC_GROUPS[id] || id
}

/** One state's basis as a visible line: how long it was measured and what was ahead at the CPU peak. */
export function pcBasis(s: PcSide, open: boolean): string {
  const time = open ? `${spanText(s.ms)} gemessen` : `nur in ${s.runs === 1 ? 'einem geplanten Lauf' : `${s.runs} geplanten Läufen`}, zusammen ${spanText(s.ms)}`
  return s.cpuBy ? `${time} · CPU-Spitze: ${pcGroup(s.cpuBy)}` : time
}

/** One state's parts behind „mehr“, drawn under that state. */
export function pcGroups(s: PcSide): string[] {
  return s.groups.map(g => `${pcGroup(g.id)}: Ø ${pcPct(g.cpu)} · ${memText(g.ramMB)}`)
}

/** Why a state has no number. `jobs` false = no scheduled devops run is set up; undefined = not known. */
export function pcMissing(open: boolean, jobs?: boolean): string {
  if (open) return 'In den letzten 7 Tagen nicht gemessen.'
  if (jobs === false) return 'Kein geplanter devops-Lauf eingerichtet, deshalb wird hier nichts gemessen.'
  return 'Wird nur gemessen, wenn ein geplanter Lauf ohne offenes Claude Code läuft; in den letzten 7 Tagen gab es keinen.'
}

/** The notes on the whole card behind „mehr“: how it is measured and what is not in it. */
export function pcNotes(u: PcUsage): string[] {
  const lines: string[] = []
  if (u.cores > 0 && u.totalMB > 0) lines.push(`100 % = alle ${u.cores} Prozessor-Threads. Eingebaut sind ${memText(u.totalMB)} Arbeitsspeicher.`)
  lines.push('Gemessen alle 15 bis 40 Sekunden. Hooks und Git-Aufrufe leben kürzer und sind hochgerechnet: der Ø stimmt über Stunden, eine Spitze von wenigen Sekunden kann fehlen.')
  lines.push('Nicht enthalten: Claude Code selbst, die Befehle, die Claude ausführt, Grafikkarte, Festplatte und der Virenscanner, der neue Prozesse prüft.')
  lines.push('Bei geschlossenem Claude Code zählen Backup, WIP-Wächter und Sitzungs-Bewertung. Ein anderes devops-Skript, das danach noch läuft, wird nicht gemessen.')
  return lines
}

/**
 * The cost card's headline: what is left after devops' own use, in words instead of a sign ("+9,3 %" was read as
 * extra use, 2026-12-30). `gain` null = no difference worth a number, or nothing to compare with.
 */
export function costHeadline(c: StatCost, loc: Locale): { value: string; note: string; gain: boolean | null } {
  const word = (gain: boolean) => (gain ? 'eingespart' : 'mehr verbraucht')
  if (c.netPct !== null) {
    const note = `${c.week ? 'in 7 Tagen, ' : ''}im Vergleich zu Arbeit ohne devops, nach Preis gewichtet`
    if (Math.abs(c.netPct) < 0.05) return { value: 'Kein messbarer Unterschied', note, gain: null }
    return { value: `≈ ${pctText(Math.abs(c.netPct))} % ${word(c.netPct > 0)}`, note, gain: c.netPct > 0 }
  }
  if (c.balance && Math.round(c.balance.net) !== 0) {
    const gain = c.balance.net > 0
    return { value: `≈ ${compactTokens(Math.abs(c.balance.net), loc)} Tokens ${word(gain)}`, note: 'in 7 Tagen, im Vergleich zu Arbeit ohne devops', gain }
  }
  return { value: `≈ ${compactTokens(c.own, loc)} Tokens verbraucht`, note: 'von devops selbst in 7 Tagen', gain: null }
}

/** The small line under the headline: devops' own use, and that the headline already contains it. */
export function costOwnLine(c: StatCost, loc: Locale): string | null {
  if (c.pct !== null) return `devops selbst verbraucht ${c.pct > 0 && c.pct < 0.05 ? '< 0,1' : `≈ ${pctText(c.pct)}`} %, das ist schon eingerechnet.`
  if (c.balance && Math.round(c.balance.net) !== 0) return `devops selbst verbraucht ≈ ${compactTokens(c.own, loc)} Tokens, das ist schon eingerechnet.`
  return null
}

/** The cost card's detail behind „mehr“: each line one basis, plain. */
export function costDetail(c: StatCost, loc: Locale): string[] {
  const lines: string[] = []
  if (c.balance) {
    const span = c.week ? 'in 7 Tagen' : c.from !== null ? `seit ${dayMonthDe(c.from)}` : 'im gemessenen Zeitraum'
    if (c.blocks === 0) lines.push(`Nicht geladen: ${span} gab es keinen so großen Lesezugriff, dass devops ihn stoppen musste. Die 0 ist gemessen.`)
    else lines.push(`Nicht geladen: ${span} ${c.blocks} ${c.blocks === 1 ? 'Suche oder Lesezugriff' : 'Suchen und Lesezugriffe'} gestoppt${c.released > 0 ? `, ${c.released} davon danach doch geladen und abgezogen` : ''}. Ein Lesezugriff zählt mit höchstens 25 k Tokens, denn mehr lädt er nie auf einmal. Als doch geladen zählt nur derselbe Aufruf.`)
    lines.push('Selbst verbraucht: die Hinweise und Regeln, die devops an Claude schickt.')
    lines.push('Nicht mitgezählt: eingegrenzte Suchen und Aufgaben, die an günstigere Modelle gingen.')
  }
  if (c.pct !== null && c.fresh !== null && c.ctxPct !== null) {
    lines.push(`Anteil gemessen${c.from !== null ? ` seit ${dayMonthDe(c.from)}` : ''}: Von ≈ ${compactTokens(c.fresh, loc)} neu geladenen Tokens kamen ≈ ${compactTokens(c.own, loc)} von devops (${pctText(c.ctxPct)} %).${c.week ? ' Auf die 7 Tage hochgerechnet.' : ''}`)
    if (c.subShare !== null && c.mainPct !== null) {
      lines.push(`Subagenten machen ${pctText(c.subShare)} % deines Verbrauchs aus und zählen mit. Nur im Hauptthread gerechnet verbraucht devops ${pctText(c.mainPct)} %.`)
    } else {
      lines.push('devops’ Anteil ist eher zu hoch: seine Hinweise in Subagenten zählen mit, deren Verbrauch noch nicht (erst ab Token-Log 0.2.0 gemessen).')
    }
    lines.push('Nach Preis gewichtet heißt, wie bei Abo und API: Lesen aus dem Cache zählt 0,1×, Schreiben in den Cache 1,25×, Ausgabe 5×.')
    if (c.skipped > 0) lines.push(`Ausgelassen: ≈ ${compactTokens(c.skipped, loc)} Tokens von devops aus Sitzungen, deren Verbrauch nicht gemessen wurde.`)
  } else {
    lines.push('Geschätzt aus der Textmenge der letzten 7 Tage (4 Zeichen = 1 Token). Den Anteil am Verbrauch misst erst das Token-Log (Alpha).')
  }
  return lines
}
/** C16: one keyword per prerequisite; the full sentence (the path) sits behind its ⓘ. */
const PREREQ_WORD: Record<string, string> = { project: 'Projekt-Umgebung', rc: 'Remote Control', awake: 'Wach halten', trusted: 'Trusted devices aus' }
export function prereqWord(r: Prereq, version: string): string {
  if (r.key === 'version') return version ? `Claude Code ${version}` : 'Claude-Code-Version'
  return PREREQ_WORD[r.key] || r.key
}

/** C14: what the copy button is for, one sentence behind its ⓘ. */
export const COPY_BLOCK_NOTE = 'claude.ai liest den Thread-Ort nur aus den Projektanweisungen: dieser Block gehört dort hinein.'

export type OutputStyle = 'Quiet' | 'default'
/** `scripts/output-style.js get|set --json` → `{ "style": "Quiet" | "default" }`. */
export function styleFrom(text: string): OutputStyle | null {
  try {
    const v = JSON.parse(text) as { style?: unknown }
    return v && (v.style === 'Quiet' || v.style === 'default') ? v.style : null
  } catch {
    return null
  }
}
/** `scripts/devops-config.js get apiCredit.enabled` → "apiCredit.enabled = true  (global)"; null when unreadable. */
export function apiCreditFrom(text: string): boolean | null {
  const m = /apiCredit\.enabled\s*=\s*(true|false)\b/.exec(text)
  return m ? m[1] === 'true' : null
}
export function apiCreditLabel(on: boolean): string {
  return on ? 'An' : 'Aus'
}
export type CardSize = 'full' | 'minimal'
/** `scripts/devops-config.js get card.size` → "card.size = minimal  (global)"; null when unreadable. */
export function cardSizeFrom(text: string): CardSize | null {
  const m = /card\.size\s*=\s*(full|minimal)\b/.exec(text)
  return m ? (m[1] as CardSize) : null
}
export function cardSizeLabel(s: CardSize): string {
  return s === 'minimal' ? 'Klein' : 'Voll'
}
export const CARD_SIZE_INFO = 'Klein: Titel, was auf dich wartet und die Knöpfe; das Ergebnis steht als Text darüber und lässt sich vorlesen. Standard: Voll. Wirkt auf alle Projekte.'
export const API_CREDIT_INFO = 'Nur lesende Nebenarbeit (Recherche, Reviews) läuft zuerst auf dem API-Guthaben deiner Console-Organisation, der Plan ist der Fallback. Standard: Aus. Wirkt auf alle Projekte.'

/** One boolean devops setting as the Einstellungen tab shows it: the effective value and what each layer's file holds by itself. */
export type SettingEntry = { value: boolean; source: 'project' | 'global' | 'default'; project?: boolean; global?: boolean }
/** The segment a setting stands on: its own project value, else the global one, else inherited (nothing set in either file). */
export type SettingScope = 'project' | 'global' | 'inherit'
/** The boolean keys the pane exposes (never a globalOnly key, never `apiCredit.contextEditing`, a tuning knob). German label and ⓘ text per key. */
export const SETTING_ROWS: { key: string; label: string; info: string }[] = [
  { key: 'cleanup.autoClean', label: 'Automatisch aufräumen', info: 'Räumt Branches und Worktrees, die nachweislich gelandet sind, am Sitzungsende von selbst auf.' },
  { key: 'cleanup.nudge', label: 'Aufräum-Hinweis', info: 'Weist darauf hin, wenn sich viel Aufräumbares angesammelt hat.' },
  { key: 'concept.roundAgent', label: 'Konzept-Runden per Agent', info: 'Lässt Konzept-Runden von einem Hintergrund-Agenten vorbereiten statt im Chat.' },
  { key: 'cloud.rulesFile', label: 'Regeln für Cloud-Sitzungen', info: 'Schreibt die devops-Arbeitsregeln in .claude/rules, damit auch Cloud-Sitzungen sie lesen.' },
  { key: 'deployParity.enabled', label: 'Deploy-Abgleich', info: 'Prüft vor dem Ship, ob das Deploy dem Stand im Repo entspricht.' },
  { key: 'ship.archiveAfterShip', label: 'Nach dem Ship archivieren', info: 'Archiviert die Sitzung, sobald der Ship durch ist.' },
  { key: 'workspace.ownWorktree', label: 'Eigener Worktree je Sitzung', info: 'Jede Sitzung arbeitet in einem eigenen Worktree statt im Hauptordner.' },
  { key: 'frustratedMode.suggest', label: 'Hilfe bei festgefahrenen Sitzungen', info: 'Bietet eine Analyse an, wenn eine Sitzung festzuhängen scheint (nur im Alpha-Kanal).' },
]
/** `devops-config.js list --json --scopes` → the exposed keys' entries; null when it is not that output. */
export function settingsFrom(text: string): Record<string, SettingEntry> | null {
  try {
    const j = JSON.parse(text) as { values?: any; sources?: any; scopes?: { project?: any; global?: any } }
    if (!j || typeof j !== 'object' || !j.values || !j.sources || !j.scopes) return null
    const out: Record<string, SettingEntry> = {}
    for (const { key } of SETTING_ROWS) {
      const [sec, k] = key.split('.')
      const value = j.values[sec]?.[k]
      if (typeof value !== 'boolean') return null
      const src = j.sources[key]
      const e: SettingEntry = { value, source: src === 'project' || src === 'global' ? src : 'default' }
      if (typeof j.scopes.project?.[key] === 'boolean') e.project = j.scopes.project[key]
      if (typeof j.scopes.global?.[key] === 'boolean') e.global = j.scopes.global[key]
      out[key] = e
    }
    return out
  } catch {
    return null
  }
}
export function settingScope(e: SettingEntry): SettingScope {
  return e.project !== undefined ? 'project' : e.source === 'global' ? 'global' : 'inherit'
}
/**
 * The `devops-config.js` calls for a press, in order: the An/Aus switch writes where the value lives (project, else
 * global); a scope button moves it. Moving a project value to Global also removes the project override, or it would
 * keep winning and the press would change nothing on screen.
 */
export function settingArgs(key: string, e: SettingEntry, press: { on: boolean } | { scope: SettingScope }): string[][] {
  if ('scope' in press) {
    if (press.scope === 'inherit') return [['unset', key, '--project']]
    if (press.scope === 'project') return [['set', key, String(e.value), '--project']]
    const g = ['set', key, String(e.value), '--global']
    return e.project !== undefined ? [g, ['unset', key, '--project']] : [g]
  }
  return [['set', key, String(press.on), settingScope(e) === 'project' ? '--project' : '--global']]
}

async function cfgScript($: EngineInterface, args: string[], project: string): Promise<string | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/devops-config.js`, ...args, '--cwd', project], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? String(r.stdout || '') : null
  } catch {
    return null
  }
}

/** The devops-config rows for the chosen project; same cache rule as the other rows, a project change or ↻ asks now. */
function loadSettings($: EngineInterface, project: string, now: number, force = false): void {
  if (!project || cfgLoading) return
  if (!force && cfgFor === project && cfgAt && now - cfgAt < (cfgData ? BROWSER_FRESH_MS : STALE_MS)) return
  cfgLoading = true
  cfgFor = project
  cfgAt = now || 1
  void (async () => {
    const out = await cfgScript($, ['list', '--json', '--scopes'], project)
    const d = out === null ? null : settingsFrom(out)
    if (cfgFor === project) cfgData = d
    cfgLoading = false
    $.ui.invalidate('ui.render')
  })()
}

function pickSetting($: EngineInterface, project: string, key: string, press: { on: boolean } | { scope: SettingScope }): void {
  const e = cfgData?.[key]
  if (!e || cfgSaving) return
  cfgSaving = key
  $.ui.invalidate('ui.render')
  void (async () => {
    let ok = true
    for (const args of settingArgs(key, e, press)) if (ok) ok = (await cfgScript($, args, project)) !== null
    const out = ok ? await cfgScript($, ['list', '--json', '--scopes'], project) : null
    const d = out === null ? null : settingsFrom(out)
    if (d && cfgFor === project) cfgData = d
    if (!ok || !d) $.ui.toast(marked('Einstellung konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    cfgSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

function frustratedOn($: EngineInterface): Promise<boolean> {
  if (!cfgFrustrated) cfgFrustrated = featureAllowed($, 'frustrated-mode').catch(() => false)
  return cfgFrustrated
}

export function styleLabel(s: OutputStyle): string {
  return s === 'Quiet' ? 'Quiet' : 'Standard'
}

/** D2: the five tour steps in the order of decision r2-d-tut-points; `target` names the element it rings. */
export const TOUR_STEPS = [
  { target: 'head', title: 'Wozu devops Home?', text: 'Dein Startpunkt für devops: was auf dich wartet, wie viel Budget bleibt, und alle devops-Einstellungen an einem Ort.' },
  { target: 'power', title: 'An und aus', text: 'Der Schalter schaltet devops aus: für diese Sitzung, für dieses Projekt oder überall. Home bleibt da, ein Klick schaltet zurück. Alle Ebenen auch unter Einstellungen.' },
  { target: 'chips', title: 'Ein Klick springt hinein', text: '„Sitzungen“ zählt über alle Projekte: 👉 öffnet die Sitzung, die am längsten wartet, ⏳ die neueste laufende, 🟩 archiviert die fertigen, 🧹 räumt alle Projekte auf. Graue Zahlen sind nur Info.' },
  { target: 'bed', title: 'Ins Bett', text: '„Ins Bett“ schaltet den PC aus, sobald keine Sitzung mehr arbeitet. Du bestätigst vorher mit „Ja, ins Bett“; solange er wartet, zeigt ein Kasten unter den Tabs, worauf, mit „Abbrechen“.' },
  { target: 'batch', title: 'Je Projekt', text: '„Projekte“ zeigt jedes Projekt einzeln, deins zuerst mit 🧹 zum Aufräumen. ＋ Batch startet dort eine Sitzung, die nur Notizen sammelt; umgesetzt wird später in einem Rutsch.' },
] as const
export const TOUR_FILE = '/.claude/devops-home-tour.json'

/** The machine-wide marker: finished or skipped once = never again on its own. */
export function tourDone(v: unknown): boolean {
  return !!v && typeof v === 'object' && (v as { done?: unknown }).done === true
}

/** C12: the project's newest session of one state. */
export function newestOf(list: HomeSession[], project: string): HomeSession | undefined {
  return list.filter(x => x.project === project).sort(byAtAsc).pop()
}

// ── engine (round 2) ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The person closed the pane (its ✕): the next status press opens it again. */
export function homeClosed(): void {
  paneOpen = false
  menuOpen = false
}

/** "1 ✓ · 4 prüfen": the prerequisites' state in one line, for the closed disclosure. */
export function prereqSummary(rows: Prereq[]): string {
  const ok = rows.filter(r => r.state === 'ok').length
  const bad = rows.filter(r => r.state === 'bad').length
  const check = rows.filter(r => r.state === 'check').length
  return [ok ? `${ok} ✓` : '', bad ? `${bad} ✗` : '', check ? `${check} prüfen` : ''].filter(Boolean).join(' · ')
}

/** D1/D3: end the tour and remember it for this machine; a failed write only means it may come once more. */
function endTour($: EngineInterface, how: 'finished' | 'skipped'): void {
  tourStep = -1
  tourSeen = true
  $.ui.invalidate('ui.render')
  void (async () => {
    try {
      const home = await homeDir($)
      if (home) await $.fs.write(`${home}${TOUR_FILE}`, `${JSON.stringify({ done: true, how, at: new Date(await $.clock.now()).toISOString() }, null, 2)}\n`)
    } catch {
      /* not remembered: the next process shows it once more */
    }
  })()
}

async function styleScript($: EngineInterface, args: string[]): Promise<OutputStyle | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/output-style.js`, ...args, '--json'], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? styleFrom(String(r.stdout || '')) : null
  } catch {
    return null
  }
}

async function apiCreditScript($: EngineInterface, args: string[]): Promise<boolean | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/devops-config.js`, ...args], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? apiCreditFrom(String(r.stdout || '')) : null
  } catch {
    return null
  }
}

/** API-Guthaben: the global apiCredit.enabled switch (default off); same cache rule as the style row. */
function loadApiCredit($: EngineInterface, now: number, force = false): void {
  if (apiCreditLoading || (!force && apiCreditAt && now - apiCreditAt < (apiCredit !== null ? BROWSER_FRESH_MS : STALE_MS))) return
  apiCreditLoading = true
  apiCreditAt = now || 1
  void (async () => {
    const v = await apiCreditScript($, ['get', 'apiCredit.enabled'])
    if (v !== null) apiCredit = v
    apiCreditLoading = false
    $.ui.invalidate('ui.render')
  })()
}

function pickApiCredit($: EngineInterface, on: boolean): void {
  if (apiCreditSaving || on === apiCredit) return
  apiCreditSaving = on ? 'on' : 'off'
  $.ui.invalidate('ui.render')
  void (async () => {
    const v = await apiCreditScript($, ['set', 'apiCredit.enabled', String(on), '--global'])
    if (v !== null) apiCredit = v
    else $.ui.toast(marked('API-Guthaben konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    apiCreditSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

async function cardSizeScript($: EngineInterface, args: string[]): Promise<CardSize | null> {
  try {
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/devops-config.js`, ...args], { timeoutMs: BROWSER_TIMEOUT_MS })
    return r.exitCode === 0 ? cardSizeFrom(String(r.stdout || '')) : null
  } catch {
    return null
  }
}

/** Abschlusskarte: the user-wide card.size (#1443); same cache rule as the style row. */
function loadCardSize($: EngineInterface, now: number, force = false): void {
  if (cardSizeLoading || (!force && cardSizeAt && now - cardSizeAt < (cardSize !== null ? BROWSER_FRESH_MS : STALE_MS))) return
  cardSizeLoading = true
  cardSizeAt = now || 1
  void (async () => {
    const v = await cardSizeScript($, ['get', 'card.size'])
    if (v !== null) cardSize = v
    cardSizeLoading = false
    $.ui.invalidate('ui.render')
  })()
}

function pickCardSize($: EngineInterface, size: CardSize): void {
  if (cardSizeSaving || size === cardSize) return
  cardSizeSaving = size
  $.ui.invalidate('ui.render')
  void (async () => {
    const v = await cardSizeScript($, ['set', 'card.size', size, '--global'])
    if (v !== null) cardSize = v
    else $.ui.toast(marked('Kartengröße konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    cardSizeSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

/** Ausgabestil: same cache rule as the browser row (5 min good, 20 s after a failure, ↻ asks now). */
function loadStyle($: EngineInterface, now: number, force = false): void {
  if (styleLoading || (!force && styleAt && now - styleAt < (style ? BROWSER_FRESH_MS : STALE_MS))) return
  styleLoading = true
  styleAt = now || 1
  void (async () => {
    const v = await styleScript($, ['get'])
    if (v) style = v
    styleLoading = false
    $.ui.invalidate('ui.render')
  })()
}

/** B1: the user-level output style; it takes effect in a new session, said only once it changed. */
function pickStyle($: EngineInterface, id: string): void {
  if (styleSaving || id === style) return
  styleSaving = id
  $.ui.invalidate('ui.render')
  void (async () => {
    const v = await styleScript($, ['set', id === 'Quiet' ? 'quiet' : 'default'])
    if (v) {
      styleChanged = styleChanged || v !== style
      style = v
    } else $.ui.toast(marked('Ausgabestil konnte nicht gespeichert werden.'), { timeoutMs: 8000 })
    styleSaving = ''
    $.ui.invalidate('ui.render')
  })()
}

/**
 * 🟩 Archivieren: the first press asks for 8 s, the second archives every finished session through the app's
 * `ccd_session_mgmt` `archive_session`. If the app refuses the first one, the chip opens the oldest finished session
 * instead, so the press still leads somewhere.
 */
function pressArchive($: EngineInterface, ctx: HomeCtx, done: HomeSession[]): void {
  if (archiving || !done.length) return
  if (!archiveConfirm) {
    archiveConfirm = true
    $.ui.invalidate('ui.render')
    try {
      $.clock.after(8000, () => {
        archiveConfirm = false
        $.ui.invalidate('ui.render')
      })
    } catch {
      /* the next press answers it */
    }
    return
  }
  archiveConfirm = false
  archiving = true
  $.ui.invalidate('ui.render')
  void (async () => {
    let n = 0
    for (const x of done) {
      try {
        const r = await $.mcp.call('ccd_session_mgmt', 'archive_session', { session_id: x.id })
        if (r.isError) throw new Error(textOf(r).slice(0, 120))
        n++
      } catch (err) {
        if (n === 0) {
          $.ui.toast(marked(`Archivieren nicht erreichbar (${err instanceof Error ? err.message : 'unbekannt'}) – öffne die älteste fertige Sitzung.`), { timeoutMs: 8000 })
          pressOpen($, x)
        }
        break
      }
    }
    if (n) $.ui.toast(marked(`🟩 ${n} ${n === 1 ? 'Sitzung' : 'Sitzungen'} archiviert`), { timeoutMs: 5000 })
    archiving = false
    refreshHome($, ctx, true)
    $.ui.invalidate('ui.render')
  })()
}

/** The pane's tree; index.tsx hooks `ui.render` for `{ component: 'Pane', requestId: HOME_PANE }` and calls this. */
export async function renderHome($: EngineInterface, e: any, ctx: HomeCtx): Promise<any> {
  paneOpen = true
  const { Box, Button, Svg, Text } = $.ui.resolve(e)
  refreshHome($, ctx)
  armTick($, ctx)
  const loc = ctx.loc
  const now = await $.clock.now()
  const s = snap
  const redraw = () => $.ui.invalidate('ui.render')
  const opt = ctx.opt
  const off = !opt.on
  const here = projectOf(ctx.root)
  const hereName = nameOf(here) || 'diesem Projekt'
  const step = tourStep >= 0 && tab === 'overview' ? TOUR_STEPS[tourStep] : undefined
  /** The tour's ring on the element its step explains. */
  const spot = (t: string) => (step && step.target === t ? { borderStyle: 'round', borderColor: SPOT } : {})

  /**
   * R1: the app-styled hover tooltip (the band's pattern), never a native title. Split in two, linked by a hover
   * scope: `tip` wraps the anchor, `tipCard` is drawn by the ROW that holds it, as that row's last child.
   *
   * Why (2026-12-01, all tips at once): the card used to hang off the anchor itself, `width` 40, right-aligned to an
   * ⓘ that sits next to a short word, so it ran out of the pane's left edge and was clipped; and opening downwards it
   * lay under every row drawn after it (an absolute Box paints over what is drawn BEFORE it only). The engine cannot
   * measure, so no runtime flip exists. Instead:
   * - horizontally the card is placed in the row, which spans the pane, by `left: 0` or `right: 0` and no width: it
   *   is never wider than the row and wraps inside it;
   * - vertically it hangs off a zero-height rail at the row's top edge (`up`) or bottom edge, so it touches the row
   *   whatever the row's height. `up` is the default: everything above was drawn first and lies under the card. Only
   *   the head's own row opens downwards (above it is the pane's top) and stays within the head card.
   */
  const tip = (key: string, child: any, fixed = false) => (
    <Box key={key} position="relative" flexDirection="row" alignItems="center" {...(fixed ? { flexShrink: 0 } : {})} hover={{ scope: tipScope(key) }}>
      {child}
    </Box>
  )
  const tipCard = (key: string, text: string, o: { down?: boolean; right?: boolean } = {}) => (
    <Box position="absolute" left={0} right={0} height={0} {...(o.down ? { bottom: 0 } : { top: 0 })}>
      <Box position="absolute" {...(o.down ? { top: 0 } : { bottom: 0 })} {...(o.right ? { right: 0 } : { left: 0 })} display="none" hover={{ scope: tipScope(key), display: 'flex' }} paddingX={1} borderStyle="round" borderColor={POPOVER_BORDER} backgroundColor={POPOVER_BG}>
        <Text size="caption">{text}</Text>
      </Box>
    </Box>
  )
  /** ⓘ: the detail on hover (its card via `iCard`, in the ⓘ's row), and on a press (the touch path) as a footnote via `iNote`. */
  const iBtn = (id: string) =>
    tip(`home-i-${id}-wrap`, <Button key={`home-i-${id}`} plain label="ⓘ" onPress={() => { openInfo = openInfo === id ? '' : id; redraw() }} />)
  const iCard = (id: string, text: string) => tipCard(`home-i-${id}-wrap`, text)
  const iNote = (id: string, text: string) => (openInfo === id ? <Text key={`home-i-${id}-note`} dimColor size="footnote">{text}</Text> : null)
  const toggle = (id: string) => { if (shown.has(id)) shown.delete(id); else shown.add(id); redraw() }
  /** A one-of-several choice as a row of buttons: every option visible, the chosen one filled and ticked. */
  const seg = (key: string, opts: { id: string; label: string }[], cur: string, saving: string, pick: (id: string) => void) => (
    <Box key={key} flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={1}>
      {opts.map(o => (
        <Button key={`${key}-${o.id}`} variant={o.id === cur ? 'primary' : undefined} label={saving === o.id ? `⏳ ${o.label}` : o.id === cur ? `✓ ${o.label}` : o.label} onPress={() => pick(o.id)} />
      ))}
    </Box>
  )

  // ── head card (C1, C2, C4–C6) ──
  const bars = bandBars(ctx.budget, now)
  /**
   * A drawing that takes a press. The engine's Button holds strings and Text only (no Box, no Svg), and its text
   * takes no size or colour, so the image is drawn and a Button with a blank label lies over it (`blankLabel`).
   * The Button keeps the key: a press is addressed as before.
   *
   * The hover is the drawing's own: `lit`, the same shape drawn brighter, is revealed over it while the pointer is
   * on it. The blank Button's own hover fill (a plain Button's ghost fill: one line tall, its own padding and radius,
   * pinned top-left) lit a box offset from and shaped unlike the drawing, so it is turned transparent, and the
   * Button is stretched to the drawing's height and cut at its edges, which makes the press area the drawing too.
   */
  type Img = { source: string; width: number; height: number }
  const pressImg = (key: string, img: Img, lit: Img, alt: string, onPress: () => void) => {
    const scope = tipScope(`press:${key}`)
    return (
      <Box position="relative" flexDirection="row" alignItems="center" hover={{ scope }}>
        <Svg key={`${key}-img`} source={img.source} alt={alt} width={img.width} height={img.height} />
        <Box position="absolute" top={0} left={0} display="none" hover={{ scope, display: 'flex' }}>
          <Svg key={`${key}-lit`} source={lit.source} alt={alt} width={lit.width} height={lit.height} />
        </Box>
        <Box position="absolute" top={0} left={0} right={0} bottom={0} overflow="hidden" flexDirection="row" alignItems="stretch">
          {/* The Button must not shrink to the drawing: a native button squeezed below its label's width cuts the
              label with a visible "…", which sat on every drawn chip ("14 Öffnen …", "Abbrechen …", 2026-12-03).
              Kept at its own width it overfills, and the clip above cuts it without a mark. */}
          <Box flexShrink={0} flexDirection="row" alignItems="stretch">
            <Button key={key} plain label={blankLabel(img.width + 16)} hover={{ scope, backgroundColor: 'transparent' }} onPress={onPress} />
          </Box>
        </Box>
      </Box>
    )
  }
  const icon = (source: string, size: number) => ({ source, width: size, height: size })
  const drawn = (key: string, text: string, o: Parameters<typeof textSvg>[1]) => {
    const img = textSvg(text, o)
    return <Svg key={key} source={img.source} alt={text} width={img.width} height={img.height} />
  }
  /**
   * A section's head, one look on every tab: its name in small caps and, after it, what it refers to ("alle
   * Projekte", "je Projekt"), so no block leaves open whether it counts globally or for one project.
   */
  const sectionHead = (key: string, title: string, note?: string) => (
    <Box key={`${key}-head`} flexDirection="row" alignItems="center" columnGap={1}>
      {drawn(`${key}-title`, title.toUpperCase(), { px: SECTION_PX, weight: 600, spacing: 0.8, color: SECTION_COLOR })}
      {note ? drawn(`${key}-note`, `· ${note}`, { px: SECTION_PX, color: HEAD_TEXT.offDim }) : null}
    </Box>
  )
  /** A section: its head, then one card holding its rows (the Einstellungen groups and the Übersicht blocks alike). */
  const section = (key: string, title: string, note: string | undefined, rows: any[], extra: Record<string, unknown> = {}) => (
    <Box key={key} flexDirection="column" rowGap={0}>
      {sectionHead(key, title, note)}
      <Box flexDirection="column" rowGap={1} borderStyle="round" borderColor={GROUP_BORDER} backgroundColor={GROUP_BG} paddingX={1} paddingY={1} {...extra}>{rows}</Box>
    </Box>
  )
  const head = (
    <Box key="home-head" position="relative" flexDirection="column" rowGap={1} borderStyle="round" borderColor={HEAD_CARD.border} backgroundColor={HEAD_CARD.bg} paddingX={2} paddingY={1} {...spot('head')}>
      <Box key="home-head-edge" position="absolute" top={0} left={0} bottom={0} width={1} overflow="hidden">
        <Svg source={edgeSvg(!off)} alt="" width={3} height={600} />
      </Box>
      <Box key="home-head-top" position="relative" flexDirection="row" alignItems="center" columnGap={1}>
        {/* The title is a drawing, not a Text: the largest Text step still reads like body text. No dot: the switch says on / off. */}
        {drawn('home-title', 'devops', { px: TITLE_PX, weight: 600, spacing: -0.3, color: off ? HEAD_TEXT.off : HEAD_TEXT.on })}
        <Text key="home-scope" dimColor size="footnote">{scopeText(opt, hereName)}</Text>
        {tip('home-gear-wrap', pressImg('home-gear', icon(gearSvg(ICON_COLOR), ICON_GEAR), icon(gearSvg(ICON_LIT), ICON_GEAR), 'Einstellungen', () => { tab = 'settings'; menuOpen = false; redraw() }))}
        <Box flexGrow={1} />
        {off ? <Text key="home-state" dimColor>aus</Text> : null}
        {tip('home-power-wrap', (
          <Box {...spot('power')}>
            {pressImg('home-power', { source: switchSvg(!off), ...SWITCH_SIZE }, { source: switchSvg(!off, true), ...SWITCH_SIZE }, off ? offText(opt, hereName) : 'devops ist an', () => { menuOpen = !menuOpen; redraw() })}
          </Box>
        ))}
        {tipCard('home-gear-wrap', 'Einstellungen öffnen', { down: true })}
        {tipCard('home-power-wrap', 'devops ein- oder ausschalten', { down: true, right: true })}
      </Box>
      {bars.length > 0 ? (
        <Box key="home-bars" flexDirection="column" rowGap={1}>
          {bars.map(bar => (
            <Box key={`home-bar-${bar.label}`} flexDirection="row" alignItems="center" columnGap={1}>
              <Box width={10}>{drawn(`home-bar-${bar.label}-name`, barLabel(bar.label), { px: HEAD_PX, color: off ? HEAD_TEXT.offDim : HEAD_TEXT.label })}</Box>
              <Svg source={budgetBarSvg(bar, { thick: true, off })} alt={budgetBarAlt(bar, loc)} width={HOME_BAR_SIZE.width} height={HOME_BAR_SIZE.height} isInteractive />
              {drawn(`home-bar-${bar.label}-left`, barResetText(bar, 'de'), { px: SECTION_PX, tabular: true, color: off ? HEAD_TEXT.offDim : TIME_COLOR })}
            </Box>
          ))}
        </Box>
      ) : null}
    </Box>
  )
  const levels = [
    { id: 'session' as const, label: 'Diese Sitzung', isOff: opt.sessionOff },
    { id: 'project' as const, label: `Projekt ${hereName}`, isOff: opt.projectOff },
    { id: 'global' as const, label: 'Überall', isOff: opt.globalOff },
  ]
  // C4/C5: an overlay above the content (absolute, nothing moves). A Button cannot hold a Box, so no full-pane click
  // catcher exists: the gear, the switch again, the tabs, the bed, ↻ and every action chip close it.
  const menu = !menuOpen ? null : [
    <Box key="home-menu" position="absolute" top={4} right={1} width={30} flexDirection="column" rowGap={0} paddingX={1} paddingY={1} borderStyle="round" borderColor={POPOVER_BORDER} backgroundColor={POPOVER_BG}>
      <Text dimColor size="footnote">Ausschalten für</Text>
      {levels.map(l => (
        <Button key={`home-menu-${l.id}`} plain onPress={() => { menuOpen = false; void ctx.switchOpt(l.isOff ? 'on' : 'off', l.id) }}>
          <Text>{l.label}</Text>
          {l.isOff ? <Text key={`home-menu-${l.id}-tick`}>  ✓</Text> : null}
        </Button>
      ))}
      {off ? <Text key="home-menu-sep" color={POPOVER_BORDER}>{'─'.repeat(24)}</Text> : null}
      {off ? <Button key="home-menu-on" plain onPress={() => { menuOpen = false; void ctx.switchOpt('on') }}><Text bold>Einschalten</Text></Button> : null}
    </Box>,
  ]

  // ── tab row (C7, C8) ──
  // The app's own buttons, the active one filled: a Button's text takes neither size, bold nor dim, so a plain
  // text tab cannot show which one is open, nor set the row off from the head (chosen on the real window, 2026-11-29).
  const tabBtn = (id: typeof tab, label: string) => (
    <Button key={`home-tab-${id}`} variant={tab === id ? 'primary' : undefined} label={label} onPress={() => { tab = id; menuOpen = false; redraw() }} />
  )
  const armed = !!s?.bed
  const bedCtl = bedControl({ armed, confirm: bedConfirm, busy: bedBusy })
  // The banner under the tabs, on every tab: the confirm question with Nein / Ja, a running call in words, or, while
  // armed, an amber card saying whom the watcher still waits for, with its own "Abbrechen". The tab row then shows no
  // bed chip: one control per state, never the chip and the line telling the same thing twice (2026-12-03).
  const bedIcon = (color: string) => <Svg key="home-bed-icon" source={bedSvg(color)} alt="" width={20} height={20} />
  const banner = (look: { bg: string; border: string }, ...children: any[]) => (
    <Box key="home-bed" flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1} rowGap={1} borderStyle="round" borderColor={look.border} backgroundColor={look.bg} paddingX={1} paddingY={1}>
      {children}
    </Box>
  )
  const neutral = { bg: GROUP_BG, border: GROUP_BORDER }
  const bedRow = bedBusy && !s?.bed ? banner(neutral, bedIcon(HEAD_TEXT.off), <Text key="home-bed-text" dimColor>{bedBusy === 'start' ? 'Ins-Bett-Modus wird gestartet …' : 'Ins-Bett-Modus wird abgebrochen …'}</Text>)
    : s?.bed ? banner(BED_BANNER,
      bedIcon(STATE_COLOR.waiting),
      <Box key="home-bed-words" flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text key="home-bed-title" bold color={STATE_COLOR.waiting}>{bedBusy === 'cancel' ? 'Ins-Bett-Modus wird abgebrochen …' : 'Ins-Bett-Modus läuft'}</Text>
        {/* While sessions still work: one line per repo, so the list reads at a glance (2026-12-06). */}
        {s.bed.phase === 'waiting' && s.bed.groups.length
          ? [<Text key="home-bed-text" dimColor>Wartet auf:</Text>,
            ...bedLines(s.bed).map((l, i) => <Text key={`home-bed-line-${i}`}>{`• ${l}`}</Text>)]
          : <Text key="home-bed-text" dimColor>{bedText(s.bed, now).replace(/^🛏\s*/u, '')}</Text>}
      </Box>,
      bedBusy ? null : <Button key="home-bed-cancel" label="Abbrechen" onPress={() => { menuOpen = false; runBed($, ctx, 'cancel') }} />)
    : bedConfirm ? banner(neutral,
      bedIcon('#e8e6e3'),
      <Text key="home-bed-text">PC herunterfahren, sobald keine Sitzung mehr arbeitet?</Text>,
      <Box key="home-bed-gap" flexGrow={1} />,
      <Button key="home-bed-no" label="Nein" onPress={() => closeBedAsk($)} />,
      <Button key="home-bed-yes" variant="primary" label="Ja, ins Bett" onPress={() => runBed($, ctx, 'start')} />)
    : null
  const tabs = (
    <Box key="home-top" position="relative" flexDirection="row" alignItems="center" columnGap={1}>
      {tabBtn('overview', 'Übersicht')}
      {tabBtn('settings', 'Einstellungen')}
      {tabBtn('stats', 'Statistik')}
      <Box flexGrow={1} />
      {armed ? null : tip('home-bed-wrap', (
        <Box flexShrink={0} {...spot('bed')}>
          {pressImg('home-bed-btn', bedChipSvg(bedCtl.tone), bedChipSvg(bedCtl.tone, true), bedCtl.label, () => { menuOpen = false; pressBedChip($, ctx, armed) })}
        </Box>
      ), true)}
      {tip('home-refresh-wrap', (
        pressImg('home-refresh', icon(refreshSvg(ICON_COLOR), ICON_TOP), icon(refreshSvg(ICON_LIT), ICON_TOP), 'Aktualisieren', () => { menuOpen = false; usageKickAt = 0; kickUsage($, ctx, USAGE_MAX_AGE_MIN.press, now); if (tab === 'settings') { loadBrowsers($, now, true); loadStyle($, now, true); loadApiCredit($, now, true); loadCardSize($, now, true); loadFolders($, now, true); if (cfgProject) loadSettings($, cfgProject, now, true); void threadsOn($).then(on => { if (on) loadThreads($, now, true) }) } refreshHome($, ctx, true) })
      ))}
      {armed ? null : tipCard('home-bed-wrap', bedCtl.tip, { right: true })}
      {tipCard('home-refresh-wrap', s ? `${agoText(now - s.at)} aktualisiert` : 'Lädt …', { right: true })}
    </Box>
  )
  const frame = (...children: any[]) => (
    <Box flexDirection="column" rowGap={1} position="relative">
      {head}
      {tabs}
      {bedRow}
      {children}
      {menu}
    </Box>
  )
  if (!s) return frame(<Text key="home-loading" dimColor>Lädt …</Text>)
  const version = s.info ? s.info.version : ''
  const foot = version ? <Text key="home-version" dimColor size="footnote">{`devops ${version}`}</Text> : null

  // ── Statistik (C15, reworked 2026-12-01) ──
  if (tab === 'stats') {
    // Every basis is a visible line, not a hover tooltip: the ⓘ overlays were clipped at the pane's edge.
    const { wins, cost } = statModel(s.info)
    const more = shown.has('stat-more')
    const bar = (key: string, label: string, v: number, max: number, color: string, value: string) => (
      <Box key={key} flexDirection="row" alignItems="center" columnGap={1}>
        <Box width={BAR_LABEL_W}><Text>{label}</Text></Box>
        <Box flexGrow={1} height={1} backgroundColor={TRACK_COLOR} flexDirection="row">
          {barPct(v, max) > 0 ? <Box width={`${barPct(v, max)}%`} height={1} backgroundColor={color} /> : null}
        </Box>
        <Box width={BAR_VALUE_W} justifyContent="flex-end"><Text tabular>{value}</Text></Box>
      </Box>
    )
    const winsCard = wins.length ? (
      // One list row per fact (value and label on one line, the basis under it), no boxed tile each: the six
      // tiles alone filled a Full HD side pane, so the tab scrolled before "Was es kostet" (2026-12-12).
      <Box key="home-stat-wins" flexDirection="column" rowGap={1} borderStyle="round" borderColor={HEAD.on.border} backgroundColor={HEAD.on.bg} paddingX={2} paddingY={1}>
        <Box flexDirection="row" alignItems="center">
          <Text bold>Was devops dir abgenommen hat</Text>
          <Box flexGrow={1} />
          <Text dimColor size="footnote">letzte 7 Tage</Text>
        </Box>
        <Box key="home-stat-grid" flexDirection="column" rowGap={1}>
          {wins.map(f => (
            <Box key={`tile-${f.key}`} flexDirection="column">
              <Box flexDirection="row" alignItems="center" columnGap={1}>
                <Text bold tabular color={HEAD.on.dot}>{f.value}</Text>
                <Text>{f.label}</Text>
              </Box>
              {f.sub ? <Text dimColor size="footnote">{f.sub}</Text> : null}
            </Box>
          ))}
        </Box>
      </Box>
    ) : null
    const costHead = cost ? costHeadline(cost, loc) : null
    const costOwn = cost ? costOwnLine(cost, loc) : null
    const costCard = cost && costHead ? (
      <Box key="home-stat-cost" flexDirection="column" rowGap={1} borderStyle="round" borderColor={GROUP_BORDER} backgroundColor={GROUP_BG} paddingX={2} paddingY={1}>
        <Box flexDirection="row" alignItems="center">
          <Text bold>Dein Token-Verbrauch mit devops</Text>
          <Box flexGrow={1} />
          <Button key="home-stat-more" plain onPress={() => toggle('stat-more')}>
            <Text dimColor size="footnote">{more ? 'weniger ⌄' : 'mehr ›'}</Text>
          </Button>
        </Box>
        <Box flexDirection="column">
          <Text key="home-stat-net" bold size="title" tabular {...(costHead.gain === null ? {} : { color: costHead.gain ? HEAD.on.dot : OWN_COLOR })}>{costHead.value}</Text>
          <Text key="home-stat-net-note" dimColor>{costHead.note}</Text>
        </Box>
        {costOwn ? <Text key="home-stat-own-share" dimColor size="footnote">{costOwn}</Text> : null}
        {more && cost.balance ? (
          <Box key="home-stat-bars" flexDirection="column" rowGap={1}>
            {bar('home-stat-kept', 'Nicht geladen', cost.balance.kept, Math.max(cost.balance.kept, cost.balance.own), KEPT_COLOR, `≈ ${compactTokens(cost.balance.kept, loc)}`)}
            {bar('home-stat-own', 'Selbst verbraucht', cost.balance.own, Math.max(cost.balance.kept, cost.balance.own), OWN_COLOR, `≈ ${compactTokens(cost.balance.own, loc)}`)}
          </Box>
        ) : null}
        {more ? (
          <Box key="home-stat-detail" flexDirection="column">
            {costDetail(cost, loc).map((l, i) => <Text key={`home-stat-detail-${i}`} dimColor size="footnote">{l}</Text>)}
          </Box>
        ) : null}
      </Box>
    ) : null
    const pc = s.info ? s.info.pc ?? null : null
    const pcMore = shown.has('stat-pc')
    const pcRow = (key: string, label: string, avg: string, max: string, head = false) => (
      <Box key={key} flexDirection="row" alignItems="center">
        <Text bold={head}>{label}</Text>
        <Box flexGrow={1} />
        <Box width={PC_VALUE_W} justifyContent="flex-end"><Text tabular dimColor={head}>{avg}</Text></Box>
        <Box width={PC_VALUE_W} justifyContent="flex-end"><Text tabular dimColor={head}>{max}</Text></Box>
      </Box>
    )
    const pcSide = (id: 'open' | 'closed', title: string, side: PcSide | null) => (
      <Box key={`home-stat-pc-${id}`} flexDirection="column">
        {pcRow(`home-stat-pc-${id}-head`, title, side ? 'Ø' : '', side ? 'Spitze' : '', true)}
        {side ? pcRow(`home-stat-pc-${id}-cpu`, 'Prozessor', pcPct(side.cpu), pcPct(side.cpuMax)) : null}
        {side ? pcRow(`home-stat-pc-${id}-ram`, 'Arbeitsspeicher', memText(side.ramMB), memText(side.ramMaxMB)) : null}
        <Text dimColor size="footnote">{side ? pcBasis(side, id === 'open') : pcMissing(id === 'open', s.info?.pcJobs)}</Text>
        {side && pcMore ? pcGroups(side).map((l, i) => <Text key={`home-stat-pc-${id}-group-${i}`} dimColor size="footnote">{l}</Text>) : null}
      </Box>
    )
    // The PC side of the cost, always drawn: without a measurement the card says so instead of a missing zero.
    const pcCard = (
      <Box key="home-stat-pc" flexDirection="column" rowGap={1} borderStyle="round" borderColor={GROUP_BORDER} backgroundColor={GROUP_BG} paddingX={2} paddingY={1}>
        <Box flexDirection="row" alignItems="center">
          <Text bold>Was devops deinen PC kostet</Text>
          <Box flexGrow={1} />
          {pc ? (
            <Button key="home-stat-pc-more" plain onPress={() => toggle('stat-pc')}>
              <Text dimColor size="footnote">{pcMore ? 'weniger ⌄' : 'mehr ›'}</Text>
            </Button>
          ) : null}
        </Box>
        {pc ? pcSide('open', 'Claude Code offen', pc.open) : null}
        {pc ? pcSide('closed', 'Claude Code geschlossen', pc.closed) : null}
        {pc ? null : <Text key="home-stat-pc-none" dimColor>{PC_NONE}</Text>}
        {pc && pcMore ? (
          <Box key="home-stat-pc-detail" flexDirection="column">
            <Text bold size="footnote">Wie gemessen wird</Text>
            {pcNotes(pc).map((l, i) => <Text key={`home-stat-pc-detail-${i}`} dimColor size="footnote">{l}</Text>)}
          </Box>
        ) : null}
      </Box>
    )
    return frame(
      <Box key="home-stats" flexDirection="column" rowGap={1}>
        {winsCard}
        {costCard}
        {pcCard}
        {!winsCard && !costCard ? <Text key="home-info-empty" dimColor>Noch keine devops-Messwerte.</Text> : null}
        {foot}
      </Box>,
    )
  }

  // ── Einstellungen (C13, C14, C16, C17, D3) ──
  if (tab === 'settings') {
    loadBrowsers($, now)
    loadStyle($, now)
    loadApiCredit($, now)
    loadCardSize($, now)
    loadFolders($, now)
    const { near, more } = pickerProjects(s ? s.model.projects : [], folders)
    const known = [...near, ...more]
    if (!cfgProject || !known.some(p => p.path === cfgProject)) cfgProject = (known.find(p => p.path === here) ?? known[0])?.path ?? ''
    loadSettings($, cfgProject, now)
    const frustratedShown = await frustratedOn($)
    const br = browsers
    const note = br ? browserNote(br) : ''
    const threadsShown = await threadsOn($)
    if (threadsShown) loadThreads($, now)
    const th = threadsShown ? threads : null
    const group = (key: string, title: string, ...rows: any[]) => section(key, title, undefined, rows)
    /** One list row: label left, value right; the value with › is the press that opens the choice below. */
    const row = (id: string, label: string, value: string, info?: { id: string; text: string }) => (
      <Box key={`home-row-${id}-line`} position="relative" flexDirection="row" alignItems="center" columnGap={1}>
        <Text size="heading">{label}</Text>
        {info ? iBtn(info.id) : null}
        <Box flexGrow={1} />
        <Button key={`home-row-${id}`} plain onPress={() => toggle(id)}>
          <Text size="heading" dimColor>{`${value} ${shown.has(id) ? '⌄' : '›'}`}</Text>
        </Button>
        {info ? iCard(info.id, info.text) : null}
      </Box>
    )
    // devops on/off per level: the same three levels as the head's switch, each with its own Aus / An, and the one level
    // devops cannot offer itself (unloading the plugin in Claude Code, which takes Home away too) as a note.
    const pickOpt = (id: OptLevel, mode: 'on' | 'off') => {
      if (optSaving) return
      optSaving = id
      redraw()
      void ctx.switchOpt(mode, id).finally(() => { optSaving = ''; redraw() })
    }
    const general = group(
      'home-general', 'Allgemein',
      row('optout', 'devops', opt.on ? 'An' : offText(opt, hereName)),
      shown.has('optout') ? (
        <Box key="home-optlevels" flexDirection="column" rowGap={1} paddingLeft={2}>
          {OPT_LEVELS.map(l => {
            const isOff = l.id === 'session' ? opt.sessionOff : l.id === 'project' ? opt.projectOff : opt.globalOff
            return (
              <Box key={`home-opt-${l.id}`} flexDirection="column" rowGap={0}>
                <Box flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
                  <Text>{l.id === 'project' ? `${l.label} ${hereName}` : l.label}</Text>
                  <Box flexGrow={1} />
                  {seg(`home-opt-${l.id}-v`, [{ id: 'off', label: 'Aus' }, { id: 'on', label: 'An' }], isOff ? 'off' : 'on', optSaving === l.id ? (isOff ? 'on' : 'off') : '', v => { if ((v === 'off') !== isOff) pickOpt(l.id, v as 'on' | 'off') })}
                </Box>
                <Text key={`home-opt-${l.id}-hint`} dimColor size="footnote">{l.hint}</Text>
              </Box>
            )
          })}
          <Text key="home-opt-cc" dimColor size="footnote">{OPT_CLAUDE_CODE_NOTE}</Text>
        </Box>
      ) : null,
      row('browser', 'Browser', br ? br.effective.label : '…'),
      shown.has('browser') ? (
        br ? (
          <Box key="home-browser" flexDirection="column" rowGap={1} paddingLeft={2}>
            {seg('home-browser', br.options, br.effective.id, browserSaving, id => pickBrowser($, id))}
            {note ? <Text key="home-browser-note" dimColor>{note}</Text> : null}
          </Box>
        ) : <Text key="home-browser-loading" dimColor>Browser-Liste lädt …</Text>
      ) : null,
      row('style', 'Ausgabestil', style ? styleLabel(style) : styleLoading ? '…' : '–'),
      shown.has('style') ? (
        <Box key="home-style" flexDirection="column" rowGap={1} paddingLeft={2}>
          {style ? seg('home-style', [{ id: 'Quiet', label: 'Quiet' }, { id: 'default', label: 'Standard' }], style, styleSaving, id => pickStyle($, id))
            : <Text key="home-style-none" dimColor>{styleLoading ? 'Lädt …' : 'Ausgabestil nicht lesbar. ↻ versucht es noch einmal.'}</Text>}
          {styleChanged ? <Text key="home-style-note" dimColor size="footnote">Gilt ab der nächsten Sitzung.</Text> : null}
        </Box>
      ) : null,
      row('cardsize', 'Abschlusskarte', cardSize ? cardSizeLabel(cardSize) : cardSizeLoading ? '…' : '–', { id: 'cardsize', text: CARD_SIZE_INFO }),
      iNote('cardsize', CARD_SIZE_INFO),
      shown.has('cardsize') ? (
        <Box key="home-cardsize" flexDirection="column" rowGap={1} paddingLeft={2}>
          {cardSize ? seg('home-cardsize', [{ id: 'full', label: 'Voll' }, { id: 'minimal', label: 'Klein' }], cardSize, cardSizeSaving, id => pickCardSize($, id as CardSize))
            : <Text key="home-cardsize-none" dimColor>{cardSizeLoading ? 'Lädt …' : 'Einstellung nicht lesbar. ↻ versucht es noch einmal.'}</Text>}
        </Box>
      ) : null,
      row('apicredit', 'API-Guthaben', apiCredit !== null ? apiCreditLabel(apiCredit) : apiCreditLoading ? '…' : '–', { id: 'apicredit', text: API_CREDIT_INFO }),
      iNote('apicredit', API_CREDIT_INFO),
      shown.has('apicredit') ? (
        <Box key="home-apicredit" flexDirection="column" rowGap={1} paddingLeft={2}>
          {apiCredit !== null ? seg('home-apicredit', [{ id: 'off', label: 'Aus' }, { id: 'on', label: 'An' }], apiCredit ? 'on' : 'off', apiCreditSaving, id => pickApiCredit($, id === 'on'))
            : <Text key="home-apicredit-none" dimColor>{apiCreditLoading ? 'Lädt …' : 'Einstellung nicht lesbar. ↻ versucht es noch einmal.'}</Text>}
        </Box>
      ) : null,
    )

    const cfgRows = SETTING_ROWS.filter(r => r.key !== 'frustratedMode.suggest' || frustratedShown).map(r => {
      const e = cfgData?.[r.key]
      const id = `cfg-${r.key}`
      const cur = e ? settingScope(e) : 'inherit'
      return (
        <Box key={`home-${id}`} flexDirection="column" rowGap={1}>
          <Box key={`home-${id}-line`} position="relative" flexDirection="row" alignItems="center" columnGap={1}>
            <Text size="heading">{r.label}</Text>
            {iBtn(id)}
            <Box flexGrow={1} />
            <Text size="heading" dimColor>{e ? apiCreditLabel(e.value) : cfgLoading ? '…' : '–'}</Text>
            {iCard(id, r.info)}
          </Box>
          {iNote(id, r.info)}
          {e ? (
            <Box key={`home-${id}-seg`} flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={1} paddingLeft={2}>
              {seg(`home-${id}-v`, [{ id: 'off', label: 'Aus' }, { id: 'on', label: 'An' }], e.value ? 'on' : 'off', cfgSaving === r.key ? (e.value ? 'off' : 'on') : '', v => pickSetting($, cfgProject, r.key, { on: v === 'on' }))}
              {seg(`home-${id}-s`, [{ id: 'inherit', label: 'Erbt' }, { id: 'project', label: 'Projekt' }, { id: 'global', label: 'Global' }], cur, '', sc => pickSetting($, cfgProject, r.key, { scope: sc as SettingScope }))}
            </Box>
          ) : null}
        </Box>
      )
    })
    const cfgGroup = group(
      'home-cfg', 'devops-Einstellungen',
      known.length === 0 ? <Text key="home-cfg-none" dimColor>Keine Projekte bekannt.</Text> : (
        <Box key="home-cfg-project" flexDirection="column" rowGap={1}>
          <Text dimColor size="footnote">Projekt</Text>
          {seg('home-cfg-project', (shown.has('more-projects') ? known : [...near, ...more.filter(p => p.path === cfgProject)]).map(p => ({ id: p.path, label: p.name })), cfgProject, '', id => { cfgProject = id; cfgData = null; openInfo = ''; loadSettings($, id, now, true); redraw() })}
          {more.length ? <Button key="home-cfg-more" plain label={shown.has('more-projects') ? 'Weniger ⌄' : `${more.length} weitere Projekte ›`} onPress={() => toggle('more-projects')} /> : null}
        </Box>
      ),
      cfgData || known.length === 0 ? null : <Text key="home-cfg-loading" dimColor>{cfgLoading ? 'Lädt …' : 'Einstellungen nicht lesbar. ↻ versucht es noch einmal.'}</Text>,
      ...cfgRows,
    )

    let projects: any = null
    if (threadsShown && !th) {
      projects = group('home-threads', 'Claude-Projekte',
        <Text key="home-threads-loading" dimColor>{threadsFailed && !threadsLoading ? 'Thread-Ort nicht lesbar. ↻ versucht es noch einmal.' : 'Thread-Ort lädt …'}</Text>)
    } else if (th) {
      const own = th.projects.filter(p => p.source === 'project').length
      const pre = prereqRows(threadsVersion)
      projects = group(
        'home-threads', 'Claude-Projekte',
        row('threads', 'Threads starten', threadsSaving === 'global' ? `⏳ ${threadLabel(threadsPick)}` : threadLabel(th.global)),
        shown.has('threads') ? (
          <Box key="home-threads-global" flexDirection="column" rowGap={1} paddingLeft={2}>
            {seg('home-threads', th.options, th.global, threadsSaving === 'global' ? threadsPick : '', id => pickThread($, id))}
            <Text key="home-threads-meaning" dimColor size="footnote">{threadMeaning(th.global)}</Text>
          </Box>
        ) : null,
        row('exceptions', 'Ausnahmen', th.projects.length ? `${own} von ${th.projects.length}` : 'keine'),
        shown.has('exceptions') ? (
          <Box key="home-threads-list" flexDirection="column" rowGap={1} paddingLeft={2}>
            {th.projects.length === 0 && <Text key="home-threads-none" dimColor>Noch kein Projekt gesehen.</Text>}
            <Text key="home-threads-scope" dimColor size="footnote">{THREAD_SCOPE_NOTE}</Text>
            {th.projects.map(p => (
              <Box key={`home-threads-p-${p.id}`} flexDirection="column" rowGap={1}>
                <Box flexDirection="row" alignItems="center" columnGap={1}>
                  <Text>{threadProjectName(p)}</Text>
                  <Text dimColor>{threadProjectLabel(p)}</Text>
                  <Box flexGrow={1} />
                  <Button key={`home-threads-toggle-${p.id}`} plain label={threadsSaving === p.id ? '⏳ speichert …' : threadsOpen === p.id ? 'Fertig' : 'Ändern'} onPress={() => { threadsOpen = threadsOpen === p.id ? '' : p.id; redraw() }} />
                </Box>
                {threadsOpen === p.id && seg(`home-threads-${p.id}`, [{ id: INHERIT, label: 'Wie global' }, ...th.options], p.source === 'project' ? p.value : INHERIT, '', id => pickThread($, id, p.id))}
                {threadsOpen === p.id && p.source === 'project' && <Text key={`home-threads-when-${p.id}`} dimColor size="footnote">{THREAD_WHEN_NOTE}</Text>}
                {threadsOpen === p.id && p.source === 'project' && <Button key={`home-threads-copy-${p.id}`} plain label="⧉ Block dieses Projekts kopieren" onPress={() => copyThreadBlock($, p.id)} />}
              </Box>
            ))}
          </Box>
        ) : null,
        row('prereq', 'Voraussetzungen', prereqSummary(pre)),
        shown.has('prereq') ? (
          <Box key="home-prereq" flexDirection="column" rowGap={0} paddingLeft={2}>
            {pre.map(r => (
              <Box key={`home-prereq-${r.key}`} flexDirection="column">
                <Box position="relative" flexDirection="row" alignItems="center" columnGap={1}>
                  <Text dimColor={r.state === 'check'} color={r.state === 'bad' ? STATE_COLOR.waiting : r.state === 'ok' ? STATE_COLOR.done : undefined}>{`${r.state === 'ok' ? '✓' : r.state === 'bad' ? '✗' : '○'} ${prereqWord(r, threadsVersion)}`}</Text>
                  {iBtn(`prereq-${r.key}`)}
                  <Box flexGrow={1} />
                  {iCard(`prereq-${r.key}`, r.text)}
                </Box>
                {iNote(`prereq-${r.key}`, r.text)}
              </Box>
            ))}
          </Box>
        ) : null,
        <Box key="home-threads-copy-line" position="relative" flexDirection="row" alignItems="center" columnGap={1}>
          <Button key="home-threads-copy" plain label="⧉ Block für Projektanweisungen kopieren" onPress={() => copyThreadBlock($)} />
          {iBtn('copy')}
          <Box flexGrow={1} />
          {iCard('copy', COPY_BLOCK_NOTE)}
        </Box>,
        iNote('copy', COPY_BLOCK_NOTE),
      )
    }
    const help = group(
      'home-help', 'Hilfe',
      <Button key="home-tour-restart" plain onPress={() => { tourStep = 0; tab = 'overview'; redraw() }}>
        <Text>Einführung erneut zeigen </Text>
        <Text dimColor>›</Text>
      </Button>,
    )
    return frame(general, cfgGroup, projects, help, foot)
  }

  // ── Übersicht (C10–C12, D1/D2; regrouped 2026-12-03) ──
  // Two sections, each naming what it counts: SITZUNGEN · alle Projekte (three summary chips) and PROJEKTE · je
  // Projekt (one row per project, this session's project first and the only one whose 🧹 is a press). One text size
  // per level: 16 px summary chips, 14 px project rows, 12 px section heads.
  loadDisks($, now)
  const m = s.model
  const cleanBusy = busy.get(CLEANUP_KEY)
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)
  /** A count that leads nowhere (0, or another project's cleanup): the same words, drawn dim, no chip behind them. */
  const infoChip = (key: string, text: string, size: 'md' | 'sm') => (
    <Box key={`${key}-info`} flexDirection="row" alignItems="center" paddingX={1}>
      {drawn(`${key}-zero`, text, { px: size === 'sm' ? ROW_PX : HEAD_PX, tabular: true, color: HEAD_TEXT.offDim })}
    </Box>
  )
  /** C10: a count with its state word; a drawn chip that takes the press, or dim info without an action. */
  const chip = (key: string, text: string, action: (() => void) | null, size: 'md' | 'sm' = 'md') =>
    action
      ? tip(`${key}-wrap`, pressImg(`${key}-btn`, chipSvg(text, off, false, size), chipSvg(text, off, true, size), text, () => { menuOpen = false; action() }))
      : infoChip(key, text, size)
  const open1 = (x: HomeSession | undefined) => (x ? () => pressOpen($, x) : null)
  const nW = m.waiting.length
  const nR = m.running.length
  const nD = m.done.length
  const nC = m.cleanup
  const doneText = archiving ? `🟩 ${nD} archivieren …` : archiveConfirm ? `🟩 Sicher? ${nD} archivieren` : `🟩 ${nD} fertig`
  const sumTips: [string, number, string][] = [
    ['t-wait', nW, 'Öffnet die Sitzung, die am längsten wartet'],
    ['t-run', nR, 'Öffnet die zuletzt gestartete laufende Sitzung'],
    ['t-done', nD, 'Archiviert alle fertigen Sitzungen, nach einer Rückfrage'],
    ['t-clean-all', nC, 'Räumt Belegtes in allen Projekten im Hintergrund auf; Unklares kommt als Liste in den Chat'],
  ]
  const cleanAllBusy = busy.get(CLEANUP_ALL_KEY)
  const cleanAllRuns = cleanAllBusy === 'starting' || cleanAllBusy === 'started'
  // Says it covers every project (the row of this project below cleans only here), so the two never read as duplicates.
  const cleanAllText = cleanAllRuns ? '🧹 räumt alle auf …' : nC ? `🧹 Alle Projekte aufräumen (${nC})` : '🧹 nichts aufzuräumen'
  const sessions = section('home-sessions', 'Sitzungen', 'alle Projekte', [
    <Box key="home-acts" position="relative" flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1} rowGap={1} {...spot('chips')}>
      {chip('t-wait', `👉 ${nW} ${plural(nW, 'wartet', 'warten')}`, nW ? open1(m.waiting[0]) : null)}
      {chip('t-run', `⏳ ${nR} ${plural(nR, 'läuft', 'laufen')}`, nR ? open1(m.running[0]) : null)}
      {chip('t-done', doneText, nD ? () => pressArchive($, ctx, m.done) : null)}
      {chip('t-clean-all', cleanAllText, nC && !cleanAllRuns ? () => pressCleanupAll($, ctx, m.cleanupBy) : null)}
      {sumTips.map(([key, n, text]) => (n && !(key === 't-clean-all' && cleanAllRuns) ? tipCard(`${key}-wrap`, text) : null))}
    </Box>,
  ])

  // This session's project first: its row carries the cleanup press (the band's run cleans THIS repo only).
  const ordered = [...m.projects.filter(p => p.path === here), ...m.projects.filter(p => p.path !== here)]
  const projectRow = (p: HomeProject) => {
    const b = busy.get(p.path)
    const isHere = p.path === here
    const cleanText = isHere && cleanBusy === 'starting' ? '🧹 startet …' : isHere && cleanBusy === 'started' ? '🧹 Plan läuft' : isHere ? `🧹 ${p.cleanup} hier aufräumen` : `🧹 ${p.cleanup}`
    // [key, count, chip text, tip, press]; a 0 is left out of a row, it would only repeat the summary's dim zeros.
    const parts: [string, number, string, string, (() => void) | null][] = [
      [`pc-wait-${p.path}`, p.waiting, `👉 ${p.waiting}`, 'Neueste wartende Sitzung öffnen', open1(newestOf(m.waiting, p.path))],
      [`pc-run-${p.path}`, p.running, `⏳ ${p.running}`, 'Neueste laufende Sitzung öffnen', open1(newestOf(m.running, p.path))],
      [`pc-done-${p.path}`, p.done, `🟩 ${p.done}`, 'Neueste fertige Sitzung öffnen', open1(newestOf(m.done, p.path))],
      [isHere ? 't-clean' : `pc-clean-${p.path}`, p.cleanup, cleanText, `Räumt erledigte Branches und Worktrees in ${p.name} auf`, isHere ? () => pressCleanup($, ctx) : null],
    ]
    return (
      <Box key={`p-${p.path}`} position="relative" flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1} rowGap={1}>
        {drawn(`p-${p.path}-name`, p.name, { px: ROW_PX, weight: isHere ? 600 : 500, color: off ? HEAD_TEXT.off : HEAD_TEXT.on })}
        {isHere ? drawn(`p-${p.path}-here`, 'hier', { px: SECTION_PX, color: HEAD_TEXT.offDim }) : null}
        {parts.map(([key, n, text, , action]) => (n ? chip(key, text, action, 'sm') : null))}
        <Box flexGrow={1} />
        {b === 'starting' ? <Text key={`pb-${p.path}`} dimColor>⏳ …</Text>
          : b === 'started' ? <Text key={`pb-${p.path}`} color={STATE_COLOR.done}>↵ Enter drücken</Text>
          : p.batch ? <Button key={`pb-${p.path}`} label="→ Batch" onPress={() => pressOpen($, p.batch as HomeSession)} />
          : <Button key={`pb-${p.path}`} variant="primary" label={confirmFor === p.path ? `Woche ${s.rings[0]?.pct ?? ''} % – trotzdem?` : '＋ Batch'} onPress={() => pressBatch($, p)} />}
        {parts.map(([key, n, , text, action]) => (n && action ? tipCard(`${key}-wrap`, text) : null))}
      </Box>
    )
  }
  const projects = section(
    'home-projects', 'Projekte', 'je Projekt',
    m.projects.length === 0 ? [<Text key="home-projects-empty" dimColor>Keine Sitzungen gefunden.</Text>] : ordered.map(projectRow),
    spot('batch'),
  )
  const last = tourStep === TOUR_STEPS.length - 1
  // oq-scrim: `Color` admits any string ("a raw color, a name or hex"), so an 8-digit hex carries alpha on a surface that
  // reads it as CSS (Desktop); the typings promise nothing for alpha, and the terminal cannot blend (it draws what it knows).
  // ASSUMPTION (typings: an absolute Box is "painted over those before it", "the pointer on it is on its parent"): the
  // scrim is drawn after every in-flow child, so it dims the whole pane, the ringed element included (its SPOT ring stays
  // light enough to read), and it takes no click. The tour card is the later sibling, so it paints above the scrim.
  // A Box has no onPress: the scrim cannot close the tour, the card's buttons do.
  const scrim = !step ? null : <Box key="home-tour-scrim" position="absolute" top={0} left={0} right={0} bottom={0} backgroundColor="#0000008c" />
  const tour = !step ? null : (
    <Box key="home-tour" position="absolute" left={1} right={1} bottom={1} flexDirection="column" rowGap={1} paddingX={2} paddingY={1} borderStyle="round" borderColor="#474747" backgroundColor={POPOVER_BG}>
      <Text dimColor size="footnote">{`${tourStep + 1} von ${TOUR_STEPS.length}`}</Text>
      <Text bold size="heading">{step.title}</Text>
      <Text>{step.text}</Text>
      <Box flexDirection="row" alignItems="center" columnGap={1}>
        <Text key="home-tour-dots" dimColor>{TOUR_STEPS.map((_, i) => (i === tourStep ? '●' : '○')).join(' ')}</Text>
        <Box flexGrow={1} />
        <Button key="home-tour-skip" plain label="Überspringen" onPress={() => endTour($, 'skipped')} />
        <Button key="home-tour-next" variant="primary" label={last ? 'Fertig' : 'Weiter'} onPress={() => { if (last) endTour($, 'finished'); else { tourStep++; redraw() } }} />
      </Box>
    </Box>
  )
  return frame(
    s.error ? <Text key="home-error" color="#f85149">{s.error}</Text> : null,
    ...diskLines(disks).map((t, i) => <Text key={`home-disk-${i}`} color={STATE_COLOR.waiting}>{t}</Text>),
    sessions,
    projects,
    scrim,
    tour,
  )
}
