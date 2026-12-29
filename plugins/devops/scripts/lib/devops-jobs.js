'use strict';
/**
 * @module scripts/lib/devops-jobs
 * @version 0.1.0
 * @plugin devops
 * @description The plugin's own recurring OS jobs in one place. A job that was
 *   registered by an older plugin version keeps its old triggers and launcher;
 *   `refreshJobs` registers every enabled one again, once per REVISION, so an
 *   existing installation gets a change without a manual setup (#1447).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Raise it when the triggers or the launcher of the jobs change. */
const REVISION = 2;
// session-grader is not listed: its day is no setting, so only `--schedule` can register it again.
const JOBS = Object.freeze({
  'home-backup': (io) => require('../home-backup').refreshJob(io),
  'wip-watch': (io) => require('../wip-watch').refreshJob(io),
});

function markFile(home) {
  return path.join(home, '.claude', 'devops-jobs', 'revision.json');
}

function readMarks(home) {
  try { return JSON.parse(fs.readFileSync(markFile(home), 'utf8')) || {}; } catch { return {}; }
}

/** Any job not yet brought to this revision? One small file read, for a hook. */
function refreshDue(home = os.homedir()) {
  const marks = readMarks(home);
  return Object.keys(JOBS).some((name) => marks[name] !== REVISION);
}

/**
 * Never throws. A switched-off job is marked too: its next `enable` registers the current form anyway.
 * @returns {{name:string, ok:boolean, detail:string}[]} the jobs registered again
 */
function refreshJobs({ home = os.homedir(), jobs = JOBS, ...io } = {}) {
  const marks = readMarks(home);
  const out = [];
  for (const [name, refresh] of Object.entries(jobs)) {
    if (marks[name] === REVISION) continue;
    let r;
    try { r = refresh({ home, ...io }); } catch (e) { r = { ok: false, detail: e.message }; }
    if (r) out.push({ name, ok: r.ok, detail: r.detail });
    if (!r || r.ok) marks[name] = REVISION;
  }
  try {
    fs.mkdirSync(path.dirname(markFile(home)), { recursive: true });
    fs.writeFileSync(markFile(home), JSON.stringify(marks));
  } catch { /* tried again next time */ }
  return out;
}

module.exports = { REVISION, JOBS, refreshDue, refreshJobs };
