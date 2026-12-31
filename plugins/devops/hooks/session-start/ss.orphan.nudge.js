#!/usr/bin/env node
/**
 * @hook ss.orphan.nudge
 * @version 0.6.1
 * @event SessionStart
 * @plugin devops
 * @description One-line nudge when the current repo has unlanded work,
 *   worktrees with uncommitted changes, or safety copies nobody decided on
 *   (autosave snapshots and salvage/rescue/backup/wip copies older than 3
 *   days — park-register isUndecided). When other repos have such work too,
 *   the line adds the machine-wide total; a clean or unknown repo still gets
 *   the total alone, so work in repos nobody opens no longer stays invisible. Reads ~/.claude/orphan-report.json
 *   (written daily by scripts/orphan-scan.js) — no git calls, no network, so
 *   it is boot-window safe. Silent without a report, with a report older than
 *   24 h (the line names the report age otherwise), for an unknown repo, or when nothing is at risk. The report entry
 *   A missing or >24 h old report also starts orphan-scan.js detached (the
 *   daily refresh). The report entry is matched by path prefix (worktrees live under the main checkout).
 *   Also (hook telemetry, lib/hook-telemetry.js): one line when a hook was
 *   killed/timed out in more than 5 % of its last 200 runs, at most once a day.
 *   Output: additionalContext asking Claude to show the line, e.g.
 *   "⚠ Hier: 3 Branches nicht in main gemergt (Stand vor 6 h) → „Branches aufräumen“".
 *   A branch tagged kind:'concept' (orphan-scan, #1163) adds its own point:
 *   "⚠ Concept-Bericht vom 15.11. nie gelandet → abschließen?" instead of only a count.
 *   ⚠ only for unmerged or uncommitted work in the current repo. It ends in a
 *   prompt, not a slash command: auto-cleanup is not user-invocable.
 *   The line is for the person, so it is shown once per session: a compaction or
 *   a resume does not bring it back. Mid-session it also leaves out the merged
 *   branch of the main checkout, which the session's own commits make untrue.
 *   Backlog (same hint, other pile): when ~/.claude/backlog-report.json
 *   (scripts/backlog-scan.js) says this repo's open issues are clearly above
 *   its 30-day mean, one more line: "📋 Backlog: 18 offene Issues, Ø 30 Tage
 *   11 → „Backlog abarbeiten“". An entry older than 6 h starts backlog-scan.js
 *   detached for this repo (one gh call pair, never in the hook itself).
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isUndecided } = require('../lib/park-register');
const { mark } = require('../lib/devops-mark');

const MAX_AGE_MS = 24 * 3_600_000;
/** Key in lib/turn-state.js: this session has shown the line. */
const SHOWN_KEY = 'orphanNudgeShown';
const PROMPT = { de: '„Branches aufräumen“', en: '"branch cleanup"' };

function reportPath() {
  return process.env.DEVOPS_ORPHAN_REPORT || path.join(os.homedir(), '.claude', 'orphan-report.json');
}

function norm(p) {
  const n = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/**
 * The nudge line for `cwd`, or null.
 * @param {{cwd:string, lang?:string, report?:object|null, now?:number}} o
 */
function buildNudge(o) {
  const base = buildCore(o);
  const info = infoLine(o);
  return base && info ? `${base}\n${info}` : base || info;
}

/**
 * Branch and commit a checkout stands on, read from its files (no git process at session start).
 * Null when detached, unreadable or kept another way: then nothing is said about it.
 */
function readHead(repo) {
  try {
    const dir = path.join(repo, '.git');
    const ref = /^ref: (refs\/heads\/(.+))$/.exec(fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim());
    if (!ref) return null;
    let sha = null;
    try { sha = fs.readFileSync(path.join(dir, ref[1]), 'utf8').trim(); } catch {
      const line = fs.readFileSync(path.join(dir, 'packed-refs'), 'utf8').split('\n').find((l) => l.trim().endsWith(` ${ref[1]}`));
      sha = line ? line.split(' ')[0] : null;
    }
    return sha ? { branch: ref[2], sha } : null;
  } catch { return null; }
}

/** Info line: main checkout parked on a landed branch, landed worktrees outside .claude/worktrees (#879, #875). */
function infoLine({ cwd, lang = 'de', report, now = Date.now(), env = process.env, headOf = readHead, midSession = false }) {
  const t = Date.parse((report && report.generatedAt) || '');
  if (!report || !Array.isArray(report.repos) || !Number.isFinite(t) || now - t > MAX_AGE_MS) return null;
  const here = norm(cwd);
  const entry = report.repos
    .filter((r) => r && r.path && (here === norm(r.path) || here.startsWith(`${norm(r.path)}/`)))
    .sort((a, b) => norm(b.path).length - norm(a.path).length)[0];
  if (!entry) return null;
  const en = lang === 'en';
  const lines = [];
  // The report is up to a day old: shown only while the checkout stands where the scan saw it.
  // Never in a cloud session, whose branch is assigned and whose rules forbid working on main.
  const at = entry.mainOnLanded && !midSession && env.CLAUDE_CODE_REMOTE !== 'true' ? headOf(entry.path) : null;
  if (at && at.branch === entry.mainOnLanded && at.sha === entry.mainOnLandedHead) {
    lines.push(en ? `ℹ main checkout sits on merged branch ${entry.mainOnLanded} → "switch to main"` : `ℹ Haupt-Checkout steht auf gemergtem Branch ${entry.mainOnLanded} → „auf main wechseln“`);
  }
  const out = Number(entry.landedOutside) || 0;
  if (out > 0) {
    lines.push(en
      ? `ℹ ${out} merged ${out === 1 ? 'worktree' : 'worktrees'} outside .claude/worktrees → ${PROMPT.en}`
      : `ℹ ${out} gemergte ${out === 1 ? 'Worktree' : 'Worktrees'} außerhalb von .claude/worktrees → ${PROMPT.de}`);
  }
  return lines.length ? lines.join('\n') : null;
}

function buildCore({ cwd, lang = 'de', report, now = Date.now() }) {
  if (!report || !Array.isArray(report.repos)) return null;
  const t = Date.parse(report.generatedAt || '');
  if (!Number.isFinite(t) || now - t > MAX_AGE_MS) return null;
  const here = norm(cwd);
  const entry = report.repos
    .filter((r) => r && r.path && (here === norm(r.path) || here.startsWith(`${norm(r.path)}/`)))
    .sort((a, b) => norm(b.path).length - norm(a.path).length)[0];
  const age = formatAge(now - t);
  const en = lang === 'en';
  // the whole machine: work piles up in repos nobody opens, so every start names the total
  let total = 0;
  let repos = 0;
  for (const r of report.repos) {
    const c = r && r.path ? counts(r) : null;
    const n = c ? c.unlanded + c.dirty + c.undecided : 0;
    if (n > 0) { total += n; repos++; }
  }
  const conceptN = entry ? conceptsOf(entry).length : 0;
  const c0 = entry ? counts(entry) : { unlanded: 0, dirty: 0, undecided: 0 };
  // a concept branch is named on its own point, not counted twice
  const unlanded = Math.max(0, c0.unlanded - conceptN);
  const { dirty, undecided } = c0;
  const stand = en ? `(as of ${age} ago)` : `(Stand vor ${age})`;
  const arrow = `→ ${en ? PROMPT.en : PROMPT.de}`;
  const machine = en
    ? `whole machine: ${total} open in ${repos} ${repos === 1 ? 'repo' : 'repos'}`
    : `Rechner: ${total} offen in ${repos} ${repos === 1 ? 'Repo' : 'Repos'}`;
  if (unlanded + dirty + undecided + conceptN === 0) {
    // nothing here (or a repo the scan does not know): still name what waits elsewhere
    if (total === 0) return null;
    // a repo the scan does not know gets no "nothing open here" claim
    const lead = entry ? (en ? 'Nothing open here · ' : 'Hier nichts offen · ') : '';
    return `ℹ ${lead}${machine} ${stand} ${arrow}`;
  }
  const parts = [];
  const concepts = entry ? conceptsOf(entry) : [];
  if (concepts.length) {
    const days = concepts.map((c) => shortDate(c.conceptDate)).filter(Boolean);
    const when = days.length ? (en ? ` of ${days.join(', ')}` : ` vom ${days.join(', ')}`) : '';
    parts.push(en
      ? `${concepts.length === 1 ? 'concept report' : concepts.length + ' concept reports'}${when} never landed → finalize?`
      : `${concepts.length === 1 ? 'Concept-Bericht' : concepts.length + ' Concept-Berichte'}${when} nie gelandet → abschließen?`);
  }
  if (unlanded > 0) {
    parts.push(en
      ? `${unlanded} ${unlanded === 1 ? 'branch' : 'branches'} not merged into main`
      : `${unlanded} ${unlanded === 1 ? 'Branch' : 'Branches'} nicht in main gemergt`);
  }
  if (dirty > 0) {
    parts.push(en
      ? `${dirty} ${dirty === 1 ? 'worktree' : 'worktrees'} with uncommitted work`
      : `${dirty} ${dirty === 1 ? 'Worktree' : 'Worktrees'} mit uncommitteter Arbeit`);
  }
  if (undecided > 0) {
    parts.push(en
      ? `${undecided} safety ${undecided === 1 ? 'copy' : 'copies'} without a decision`
      : `${undecided} ${undecided === 1 ? 'Sicherungskopie' : 'Sicherungskopien'} ohne Entscheidung`);
  }
  // a safety copy is a net, nothing is lost by waiting: only real work at risk warns
  const icon = unlanded + dirty + conceptN > 0 ? '⚠' : 'ℹ';
  const totalPart = repos > 1 ? ` · ${machine}` : '';
  return `${icon} ${en ? 'Here' : 'Hier'}: ${parts.join(' / ')}${totalPart} ${stand} ${arrow}`;
}

/** Copies an autosave or cleanup made count once they are this old — a fresh one is the live session's net. */
const UNDECIDED_AFTER_DAYS = 3;

/** Not-live, clean at-risk entries carrying an unlanded concept report (orphan-scan kind 'concept'). */
function conceptsOf(entry) {
  return (Array.isArray(entry.atRisk) ? entry.atRisk : []).filter((r) => r.kind === 'concept' && !r.live && !(r.dirty > 0));
}

/** "2026-11-15" -> "15.11." */
function shortDate(iso) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? `${m[2]}.${m[1]}.` : '';
}

/** At-risk branches, dirty worktrees and undecided safety copies of one report entry. */
function counts(entry) {
  // a worktree a live session uses is being worked on, not forgotten
  const risk = (Array.isArray(entry.atRisk) ? entry.atRisk : []).filter((r) => !r.live);
  const dirty = risk.filter((r) => r.dirty > 0).length;
  const parked = Array.isArray(entry.parked) ? entry.parked : [];
  const undecided = parked.filter((p) => (p.ageDays || 0) >= UNDECIDED_AFTER_DAYS && isUndecided(p)).length;
  const remote = Array.isArray(entry.remoteOnly) ? entry.remoteOnly.length : 0;
  return { unlanded: risk.length - dirty + remote, dirty, undecided };
}

/** "3 h" from one hour on, otherwise minutes (at least 1). */
function formatAge(ms) {
  const h = Math.floor(ms / 3_600_000);
  return h >= 1 ? `${h} h` : `${Math.max(1, Math.round(ms / 60_000))} min`;
}

const REFRESH_MS = 24 * 3_600_000;
const SPAWN_COOLDOWN_MS = 3_600_000;

/**
 * Daily refresh without an external scheduler: a missing or >24 h old report
 * starts scripts/orphan-scan.js detached (fire-and-forget, windowless). A
 * tmp marker keeps concurrent sessions from starting it twice within an hour.
 */
function refreshIfStale(file) {
  if (process.env.DEVOPS_ORPHAN_NO_SPAWN) return;
  try {
    let age = Infinity;
    try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { /* no report yet */ }
    if (age < REFRESH_MS) return;
    const marker = path.join(os.tmpdir(), 'dotclaude-orphan-scan.started');
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs < SPAWN_COOLDOWN_MS) return;
    } catch { /* never started */ }
    fs.writeFileSync(marker, String(Date.now()));
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..');
    const child = require('child_process').spawn(process.execPath, [path.join(pluginRoot, 'scripts', 'orphan-scan.js')], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: process.cwd(),
    });
    child.unref();
  } catch { /* the nudge is best effort */ }
}

const KILL_RATE_LIMIT = 0.05;
const KILL_MIN_RUNS = 20;
const NUDGE_INTERVAL_MS = 24 * 3_600_000;

/** "⚠ stop.flow.guard killed in 8 % of its last 200 runs (hook timeout) — ..." or null. */
function telemetryLine({ lang = 'de', file, now = Date.now(), stamp } = {}) {
  const tel = require('../lib/hook-telemetry');
  const target = file || tel.filePath();
  if (!target) return null;
  try { if (now - fs.statSync(stamp).mtimeMs < NUDGE_INTERVAL_MS) return null; } catch { /* never nudged */ }
  const bad = tel.killRates(target, { now })
    .filter((r) => r.runs >= KILL_MIN_RUNS && r.rate > KILL_RATE_LIMIT)
    .sort((a, b) => b.rate - a.rate)[0];
  if (!bad) return null;
  try { fs.writeFileSync(stamp, String(now)); } catch { /* best effort */ }
  const rate = Math.round(bad.rate * 100);
  return lang === 'en'
    ? `⚠ Hook ${bad.hook} was killed/timed out in ${rate} % of its last ${bad.runs} runs (overloaded machine or a slow hook)`
    : `⚠ Hook ${bad.hook} wurde in ${rate} % der letzten ${bad.runs} Läufe abgebrochen/Timeout (überlastete Maschine oder langsamer Hook)`;
}

const BACKLOG_MAX_AGE_MS = 72 * 3_600_000;
const BACKLOG_REFRESH_MS = 6 * 3_600_000;

function backlogReportPath() {
  return process.env.DEVOPS_BACKLOG_REPORT || path.join(os.homedir(), '.claude', 'backlog-report.json');
}

/** This repo's entry of backlog-report.json (longest path prefix), or null. */
function backlogEntry(report, cwd) {
  if (!report || !Array.isArray(report.repos)) return null;
  const here = norm(cwd);
  return report.repos
    .filter((r) => r && r.path && (here === norm(r.path) || here.startsWith(`${norm(r.path)}/`)))
    .sort((a, b) => norm(b.path).length - norm(a.path).length)[0] || null;
}

/**
 * "📋 Backlog: 18 open issues, 30-day mean 11 → "run the backlog"" when the
 * entry is due and at most 72 h old; else null.
 * @param {{cwd:string, lang?:string, report?:object|null, now?:number}} o
 */
function backlogLine({ cwd, lang = 'de', report, now = Date.now() }) {
  const e = backlogEntry(report, cwd);
  const t = Date.parse((e && e.at) || '');
  if (!e || !e.due || !Number.isFinite(t) || now - t > BACKLOG_MAX_AGE_MS) return null;
  const avg = String(Math.round(e.avg30 || 0));
  return lang === 'en'
    ? `📋 Backlog: ${e.open} open issues, 30-day mean ${avg} → "run the backlog"`
    : `📋 Backlog: ${e.open} offene Issues, Ø 30 Tage ${avg} → „Backlog abarbeiten“`;
}

/** Starts backlog-scan.js detached when this repo's entry is missing or older than 6 h (1 h cooldown per repo). */
function refreshBacklogIfStale(cwd, report, now = Date.now()) {
  if (process.env.DEVOPS_ORPHAN_NO_SPAWN) return;
  try {
    const e = backlogEntry(report, cwd);
    const t = Date.parse((e && e.at) || '');
    if (Number.isFinite(t) && now - t < BACKLOG_REFRESH_MS) return;
    const key = norm((e && e.path) || cwd).replace(/[^a-z0-9]+/gi, '-').slice(-80);
    const marker = path.join(os.tmpdir(), `dotclaude-backlog-scan-${key}.started`);
    try {
      if (now - fs.statSync(marker).mtimeMs < SPAWN_COOLDOWN_MS) return;
    } catch { /* never started */ }
    fs.writeFileSync(marker, String(now));
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..');
    const child = require('child_process').spawn(process.execPath, [path.join(pluginRoot, 'scripts', 'backlog-scan.js'), '--repo', cwd], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd,
    });
    child.unref();
  } catch { /* the nudge is best effort */ }
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    try {
      const hook = input.trim() ? JSON.parse(input) : {};
      refreshIfStale(reportPath());
      const midSession = hook.source === 'compact' || hook.source === 'resume';
      const turnState = require('../lib/turn-state');
      if (midSession && turnState.get(hook.session_id, SHOWN_KEY) !== null) process.exit(0);
      let lang = 'de';
      try { lang = require('../lib/locale').getLocale(hook.session_id); } catch { /* default */ }
      const lines = [];
      try {
        const report = JSON.parse(fs.readFileSync(reportPath(), 'utf8'));
        const orphan = buildNudge({ cwd: hook.cwd || process.cwd(), lang, report, midSession });
        if (orphan) lines.push(orphan);
      } catch { /* no report or unreadable */ }
      try {
        const cwd = hook.cwd || process.cwd();
        let backlog = null;
        try { backlog = JSON.parse(fs.readFileSync(backlogReportPath(), 'utf8')); } catch { /* no scan yet */ }
        refreshBacklogIfStale(cwd, backlog);
        const bl = backlogLine({ cwd, lang, report: backlog });
        if (bl) lines.push(bl);
      } catch { /* the backlog line is optional */ }
      try {
        const tl = telemetryLine({ lang, stamp: path.join(os.tmpdir(), 'dotclaude-hook-telemetry-nudged') });
        if (tl) lines.push(tl);
      } catch { /* telemetry is optional */ }
      const line = lines.join('\n');
      if (line) {
        try { turnState.set(hook.session_id, SHOWN_KEY, '1'); } catch { /* shown once more */ }
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: `[ss.orphan.nudge] Show the user this line verbatim in your first reply, once:\n${mark(line)}`,
          },
        }) + '\n');
      }
    } catch { /* no report or unreadable — stay silent */ }
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { buildNudge, readHead, reportPath, telemetryLine, backlogLine };
