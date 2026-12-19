/**
 * @module title-pending
 * @version 0.1.0
 * @description Keeps a session title nobody could set yet (#1375). A session the
 *   load governor or the concept watcher resumes runs as `claude -p --resume <id>`:
 *   it has no Desktop app tools, so the title its completion card demands cannot
 *   be applied there and the sidebar kept the hourglass of the interrupted turn
 *   although the work was done.
 *
 *   stop.flow.guard writes the demanded title here instead of asking for a tool
 *   the run does not have. ss.title.sweep (lib/stale-titles) hands it to the next
 *   Desktop session as the right-hand side of its rename list.
 *
 *   One file per session, `~/.claude/title-pending/<cliSessionId>.json`:
 *   `{ from, title, at, prompted }`. `from` is the title the sidebar showed when
 *   the turn ended: the entry applies only while the sidebar still shows exactly
 *   that. Anything else is a newer state or a rename by the user, and wins.
 *   `prompted` = the session got another prompt since: a crash of THAT turn is
 *   Interrupted, so the sweep ignores the entry; only the session's own Stop
 *   hook may still use it.
 *
 *   Every function fails open: no entry is better than a wrong title.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { STATUS, SUB_MARK } = require('./title-scheme');

/** Set by governor/resume.js spawnSession on the headless child. */
const HEADLESS_ENV = 'DOTCLAUDE_HEADLESS_RESUME';
const TTL_MS = 14 * 24 * 3_600_000;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** True in a session resumed headless: no Desktop app tools, nobody at the screen. */
function isHeadless(env = process.env) {
  return env[HEADLESS_ENV] === '1';
}

function pendingDir() {
  return process.env.DEVOPS_TITLE_PENDING_DIR || path.join(os.homedir(), '.claude', 'title-pending');
}

function fileOf(sessionId, dir) {
  return SAFE_ID.test(String(sessionId || '')) ? path.join(dir, `${sessionId}.json`) : null;
}

/** A title that says Claude still works; untrue once the headless process is gone. */
function saysWorking(title) {
  const core = title.startsWith(SUB_MARK) ? title.slice(SUB_MARK.length).trimStart() : title;
  return core.startsWith(STATUS.work) || core.startsWith(STATUS.burn);
}

/** The kept title of `sessionId`, or null. */
function readPending(sessionId, { dir = pendingDir(), now = Date.now() } = {}) {
  const file = fileOf(sessionId, dir);
  if (!file) return null;
  try {
    const e = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!e || typeof e.from !== 'string' || typeof e.title !== 'string' || !Number.isFinite(e.at)) return null;
    return now - e.at < TTL_MS ? e : null;
  } catch { return null; }
}

function dropPending(sessionId, { dir = pendingDir() } = {}) {
  const file = fileOf(sessionId, dir);
  if (file) try { fs.unlinkSync(file); } catch { /* none kept */ }
}

function write(file, entry) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(entry));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    return false;
  }
}

/**
 * Keeps `title` for a session whose sidebar shows `from`. Nothing to apply
 * (no title, unknown or equal current title, a title that says ⏳) drops an
 * older entry instead: the newest turn end always decides.
 * @returns {boolean} true when an entry was written
 */
function keepPending(sessionId, { from, title }, { dir = pendingDir(), now = Date.now() } = {}) {
  const file = fileOf(sessionId, dir);
  if (!file) return false;
  if (typeof from !== 'string' || !from || typeof title !== 'string' || !title || title === from || saysWorking(title)) {
    dropPending(sessionId, { dir });
    return false;
  }
  return write(file, { from, title, at: now });
}

/** The session got another prompt: from now on only its own Stop hook may use the entry. */
function markPrompted(sessionId, { dir = pendingDir() } = {}) {
  const e = readPending(sessionId, { dir });
  if (e && !e.prompted) write(fileOf(sessionId, dir), { ...e, prompted: true });
}

/** Every kept entry by session id; expired and unreadable ones are removed. */
function readAllPending({ dir = pendingDir(), now = Date.now() } = {}) {
  const out = {};
  let names;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const id = n.slice(0, -5);
    const e = readPending(id, { dir, now });
    if (e) out[id] = e;
    else dropPending(id, { dir });
  }
  return out;
}

module.exports = { HEADLESS_ENV, TTL_MS, isHeadless, pendingDir, readPending, readAllPending, keepPending, markPrompted, dropPending };
