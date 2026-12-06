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
 * Fail closed: no record, no `startedAt`, or an item without a launch time →
 * the item is kept. A false "still running" costs one `pending` entry; a missed
 * running agent loses its result.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Slack for clock skew between the transcript timestamp and the record. */
const START_SLACK_MS = 60_000;

/**
 * `startedAt` (ms) of the process running `sessionId`, or 0 when unknown.
 * Several records can name one session (a stale file of an earlier process):
 * the latest start wins — the earlier processes are gone with their work.
 * @param {string} sessionId
 * @param {{ home?: string }} [o] — the OS home directory (holds `.claude/`)
 * @returns {number}
 */
function processStartOf(sessionId, { home = os.homedir() } = {}) {
  if (!sessionId || typeof sessionId !== 'string') return 0;
  const dir = path.join(home, '.claude', 'sessions');
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let latest = 0;
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!r || r.sessionId !== sessionId || !Number.isFinite(r.startedAt)) continue;
    if (r.startedAt > latest) latest = r.startedAt;
  }
  return latest;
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

module.exports = { processStartOf, launchedByProcess, START_SLACK_MS };
