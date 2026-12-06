'use strict';

/**
 * When the Claude Code process that runs a session started, and which open
 * background work belongs to it.
 *
 * Background agents, tasks and workflows live inside the process. A restart
 * (CLI update, app restart, resumed session) kills them without the
 * task-notification that would close them in the transcript, so a transcript
 * scan alone keeps reporting them open forever. The process start comes from
 * the session record `~/.claude/sessions/<pid>.json` (`sessionId`, `startedAt`)
 * — the same source scripts/sessions-active.js reads.
 *
 * Fail closed: no live record, no `startedAt`, or an item without a launch time
 * → the item is kept. A false "still running" costs one `pending` entry; a
 * missed running agent loses its result.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isAlive } = require('../../scripts/governor/state');

/** Slack for clock skew between the transcript timestamp and the record. */
const START_SLACK_MS = 60_000;

/**
 * The hook's ancestor pids, nearest first: the parent always; on Linux the
 * chain from /proc (a few levels — the hook usually runs under a shell under
 * Claude). Other platforms have no cheap lookup: the parent only.
 * @returns {number[]}
 */
function ancestorPids(max = 6) {
  const out = [];
  let pid = process.ppid;
  while (Number.isInteger(pid) && pid > 1 && out.length < max) {
    out.push(pid);
    if (process.platform !== 'linux') break;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { break; }
  }
  return out;
}

/**
 * `startedAt` (ms) of the process running `sessionId`, or 0 when unknown.
 * Several records can name one session: a stale file of an earlier process,
 * or a second process that opened the same session (`--resume`, Desktop + CLI)
 * and was closed again. Records whose pid is dead are ignored — a lingering
 * newer record must not hide work the live process launched. Among the live
 * ones, the record of the process the hook runs under (parent or ancestor)
 * wins, else the oldest live start (fail closed). No live record → 0 (callers keep every item).
 * @param {string} sessionId
 * @param {{ home?: string, alive?: (pid: number) => boolean, ancestors?: number[] }} [o]
 *   — the OS home directory (holds `.claude/`); liveness check and ancestor pids (tests)
 * @returns {number}
 */
function processStartOf(sessionId, { home = os.homedir(), alive = isAlive, ancestors } = {}) {
  if (!sessionId || typeof sessionId !== 'string') return 0;
  const dir = path.join(home, '.claude', 'sessions');
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const live = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    let raw;
    try { raw = fs.readFileSync(path.join(dir, n), 'utf8'); } catch { continue; }
    // Hundreds of stale records are common: skip the parse unless the id is in it.
    if (!raw.includes(sessionId)) continue;
    let r;
    try { r = JSON.parse(raw); } catch { continue; }
    if (!r || r.sessionId !== sessionId || !Number.isFinite(r.startedAt)) continue;
    const pid = Number.isInteger(r.pid) ? r.pid : Number(n.slice(0, -5));
    if (!alive(pid)) continue;
    live.push({ pid, startedAt: r.startedAt });
  }
  if (!live.length) return 0;
  const chain = ancestors || ancestorPids();
  for (const a of chain) {
    const own = live.find(x => x.pid === a);
    if (own) return own.startedAt;
  }
  // No own record found (win32/macOS see only the direct parent, usually a
  // shell): the OLDEST live start keeps the most items — two live processes on
  // one session (Desktop + CLI) must not drop what the older one launched.
  return Math.min(...live.map(x => x.startedAt));
}

/**
 * The items (from scanOpenTasks with `times`) that the current process
 * launched. `startedAt` 0 or an item `at` of 0 keeps the item.
 * @template {{ at?: number }} T
 * @param {T[]} items
 * @param {number} startedAt
 * @returns {T[]}
 */
function launchedByProcess(items, startedAt) {
  if (!Array.isArray(items)) return [];
  if (!Number.isFinite(startedAt) || startedAt <= 0) return items;
  const born = startedAt - START_SLACK_MS;
  return items.filter(x => !x || !x.at || x.at >= born);
}

module.exports = { processStartOf, launchedByProcess, ancestorPids, START_SLACK_MS };
