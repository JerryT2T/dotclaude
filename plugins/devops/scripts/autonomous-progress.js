#!/usr/bin/env node
'use strict';
/**
 * @script autonomous-progress
 * @version 0.1.0
 * @plugin devops
 * @description Does an autonomous run still get somewhere, or does it hang (#1487)? The watchdog asks before it
 *   acts: a run that is only slow gets more time.
 *
 *   A mark is something only real work leaves in the run's folder: a commit, a changed file, the run's own state
 *   and log files. The session's transcript is no mark: a hanging run goes on writing it (retries, a stuck agent).
 *
 *   check --dir <project> [--within <minutes>]   JSON { progress, mark, ageMin }; exit 3 = progress within that time,
 *                                                0 = none, also when nothing could be read
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const WITHIN_MIN = 45;
const EXIT_PROGRESS = 3;
const STATE_FILES = ['AUTONOMOUS-LOG.md', 'AUTONOMOUS-RESUME.json', 'BURN-STATE.json', 'BACKLOG-LOG.md'];
/** A huge unstaged tree must not hold the watchdog up; thousands of files take well under a second. */
const STAT_BUDGET_MS = 10_000;

const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

function git(dir, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], { cwd: dir, encoding: 'utf8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch { return ''; }
}

/** The newest mark of work in `dir`. @returns {{mark:string, at:number}|null} */
function newestMark(dir) {
  const marks = STATE_FILES.map((f) => ({ mark: f, at: mtime(path.join(dir, f)) }));
  marks.push({ mark: 'commit', at: Number(git(dir, ['log', '-1', '--format=%ct', 'HEAD']).trim()) * 1000 || 0 });
  const top = git(dir, ['rev-parse', '--show-toplevel']).trim() || dir;
  const changed = git(dir, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']).split('\0').filter(Boolean);
  const end = Date.now() + STAT_BUDGET_MS;
  for (const line of changed) if (Date.now() < end) marks.push({ mark: line.slice(3), at: mtime(path.join(top, line.slice(3))) });
  const best = marks.reduce((a, b) => (b.at > a.at ? b : a));
  return best.at ? best : null;
}

function check(dir, { within = WITHIN_MIN, now = Date.now() } = {}) {
  const m = newestMark(dir);
  const ageMin = m ? Math.round((now - m.at) / 6000) / 10 : null;
  // A time in the future (a wrong clock) is no proof of work.
  return { progress: Boolean(m) && ageMin <= within && ageMin > -5, mark: m ? m.mark : null, ageMin };
}

function main(argv) {
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = opt('--dir');
  if (argv[0] !== 'check' || !dir) { process.stderr.write('usage: autonomous-progress.js check --dir <project> [--within <minutes>]\n'); return 2; }
  const within = Number(opt('--within')) > 0 ? Number(opt('--within')) : WITHIN_MIN;
  const r = check(dir, { within });
  process.stdout.write(`${JSON.stringify(r)}\n`);
  return r.progress ? EXIT_PROGRESS : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { check, newestMark, main, WITHIN_MIN, EXIT_PROGRESS };
