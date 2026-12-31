#!/usr/bin/env node
/**
 * @hook ss.backup.stale
 * @version 0.3.1
 * @event SessionStart
 * @plugin devops
 * @description One context line about the opt-in backup of ~/.claude: an info
 *   while files were left out of it, a warning when the last run without an
 *   error is older than 2 days. Names counts only, never a file or matched value; the
 *   prompt "Backup-Details" lists them. File reads only; silent otherwise; fails open.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { mark } = require('../lib/devops-mark');

const STALE_MS = 2 * 86_400_000;
/** Every word of the line, per language; the prompt works in both. */
const TEXT = {
  de: {
    head: 'Claude-Konfig-Backup:', prompt: '„Backup-Details“', failed: ', letzter Versuch fehlgeschlagen',
    out: (n) => `${n} ${n === 1 ? 'Datei' : 'Dateien'} ausgelassen`,
    today: (c) => `heute ${c}`, yesterday: (c) => `gestern ${c}`, ago: (n) => `vor ${n} Tagen`,
    none: 'noch keine Sicherung bestätigt', future: 'letzte Sicherung liegt in der Zukunft (Uhr prüfen)',
    last: (w) => `zuletzt gesichert ${w}`, done: (w) => `${w} gesichert`,
  },
  en: {
    head: 'Claude config backup:', prompt: '"backup details"', failed: ', last attempt failed',
    out: (n) => `${n} ${n === 1 ? 'file' : 'files'} left out`,
    today: (c) => `today ${c}`, yesterday: (c) => `yesterday ${c}`, ago: (n) => `${n} days ago`,
    none: 'no backup confirmed yet', future: 'the last backup lies in the future (check the clock)',
    last: (w) => `last backed up ${w}`, done: (w) => `backed up ${w}`,
  },
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** "heute 10:49", "gestern 10:49", "vor 4 Tagen" in local time. */
function when(at, now, t) {
  const a = new Date(at);
  const n = new Date(now);
  const days = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000);
  const clock = `${String(a.getHours()).padStart(2, '0')}:${String(a.getMinutes()).padStart(2, '0')}`;
  if (days <= 0) return t.today(clock);
  if (days === 1) return t.yesterday(clock);
  return t.ago(days);
}

/** The line, or null. `enabled` comes from devops-config (global only setting). */
function buildLine({ home = os.homedir(), enabled, now = Date.now(), lang = 'de' } = {}) {
  const t = TEXT[lang] || TEXT.en;
  if (enabled === undefined) {
    try { enabled = require('../lib/devops-config').load(home, { home }).values.homeBackup.enabled; } catch { return null; }
  }
  if (!enabled) return null;
  const claude = path.join(home, '.claude');
  const state = readJson(path.join(claude, 'home-backup-state.json')) || {};
  const report = readJson(path.join(claude, 'home-backup-report.json'));
  const hits = report && Array.isArray(report.hits) ? report.hits : [];
  const skipped = new Set(hits.map((h) => h.file)).size;
  const out = skipped ? t.out(skipped) : '';
  const failed = Boolean(report && report.kind === 'error');
  // lastBackupAt: the last run without an error, also one that left files out. A failed run leaves it alone. Older state files only have
  // lastSuccessAt, and a partial report written before lastBackupAt existed dates its own run.
  const stamps = [state.lastBackupAt, state.lastSuccessAt, report && report.kind === 'partial' ? report.generatedAt : null]
    .map((v) => Date.parse(v || '')).filter(Number.isFinite);
  const last = stamps.length ? Math.max(...stamps) : NaN;
  if (Number.isNaN(last)) {
    if (!report) return null;
    return `⚠ ${t.head} ${t.none}${out ? `, ${out}` : ''}${failed ? t.failed : ''} → ${t.prompt}`;
  }
  if (last > now) return `⚠ ${t.head} ${t.future} → ${t.prompt}`;
  if (now - last > STALE_MS) {
    return `⚠ ${t.head} ${t.last(when(last, now, t))}${out ? `, ${out}` : ''}${failed ? t.failed : ''} → ${t.prompt}`;
  }
  return out ? `ℹ ${t.head} ${t.done(when(last, now, t))}, ${out} → ${t.prompt}` : null;
}

function main() {
  process.stdin.setEncoding('utf8');
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    try {
      let hook = {};
      try { hook = JSON.parse(input) || {}; } catch { /* no payload */ }
      const line = buildLine({ lang: require('../lib/locale').startLocale(hook.session_id, { cwd: hook.cwd }) });
      if (line) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: `[ss.backup.stale] Show the user this line verbatim in your first reply, once:\n${mark(line)}`,
          },
        }) + '\n');
      }
    } catch { /* fail open */ }
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { buildLine };
