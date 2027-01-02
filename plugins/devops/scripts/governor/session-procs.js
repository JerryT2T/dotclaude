'use strict';
/**
 * @module governor/session-procs
 * @description What a session started on this computer and still runs, so that Claude can end it when its work is
 *   done (#1484). Read only: nothing here ends a process.
 *
 *   A process list alone misses the leftovers that matter most: once the shell that started a dev server has
 *   ended, nothing links the server to the session any more. The watcher remembers the link (lineage.js) and
 *   writes it down with each scan (`session-procs.json`, Claude process → its processes); the list is the union
 *   of both. Without a running watcher only the live links count, and the list says so.
 */

const path = require('path');
const S = require('./state');
const P = require('./policy');
const { parentOf, idOf } = require('./lineage');

const fileOf = (p) => path.join(p.home, 'session-procs.json');

/** Processes that wait for the person or for the load on purpose: they end by themselves with what they wait for. */
const KEEP = [
  [/concept-(server|bridge|watch|waker|pulse)[\w-]*\.(js|py)|[\\/]concept[\w-]*[\\/][^"]*\.(js|py)/i, 'concept page'],
  [/web-guide-ping\.js/i, 'web guide'],
  [/[\\/]governor[\\/]cli\.js"?\s+wait\b/i, 'load wait'],
  [/sessions-active\.js|autonomous-[\w-]+\.js|bedtime-shutdown\.js|post-merge-watcher\.js|batch-watchdog\.js/i, 'armed watcher'],
];
const keepReason = (p) => (KEEP.find(([re]) => re.test(String(p.cmd || ''))) || [])[1] || null;

/** Watcher: note which Claude process every attributed process belongs to. @returns {object} what was written */
function remember(p, procs, rootIdOf, last = null) {
  const owned = {};
  for (const x of procs) {
    const root = rootIdOf(x);
    if (root) (owned[root] = owned[root] || []).push(idOf(x));
  }
  if (JSON.stringify(owned) !== JSON.stringify(last)) S.writeJson(fileOf(p), owned);
  return owned;
}

/**
 * The live processes a session started for its work, outermost first.
 * @param {object[]} procs a full process list
 * @param {{rootPid:number, sessionStarts?:number[], graceMs?:number, owned?:object, selfPids?:number[]}} o
 *   `rootPid`: the session's Claude process or a child of it
 * @returns {{pid:number, startMs:number, name:string, cmd:string, children:number, keep:string|null}[]|null} null: no such session
 */
function ofSession(procs, { rootPid, sessionStarts = [], graceMs, owned = {}, selfPids = [] }) {
  const byPid = new Map(procs.map((x) => [x.pid, x]));
  let root = byPid.get(rootPid);
  for (let i = 0; root && !P.isClaudeRoot(root) && i < 10; i++) root = byPid.get(root.ppid);
  if (!root || !P.isClaudeRoot(root)) return null;
  const mine = new Set(owned[idOf(root)] || []);
  const extraRoots = [root.pid, ...procs.filter((x) => mine.has(idOf(x))).map((x) => x.pid)];
  const pids = P.attributedPids(procs, { extraRoots, claudeRoots: false });
  // This very call: its own chain up to Claude, and what it started.
  const own = new Set(P.attributedPids(procs, { extraRoots: selfPids, claudeRoots: false }));
  for (const pid of selfPids) for (let q = byPid.get(pid), i = 0; q && q !== root && i < 64; q = parentOf(q, byPid), i++) own.add(q.pid);
  const infra = (x) => P.isInfra(x, { sessionStarts: [root.startMs, ...sessionStarts], ...(graceMs ? { graceMs } : {}) });
  const work = procs.filter((x) => pids.has(x.pid) && x !== root && !own.has(x.pid) && !x.os && !/^conhost(\.exe)?$/i.test(x.name || ''));
  const servers = P.attributedPids(procs, { extraRoots: work.filter(infra).map((x) => x.pid), claudeRoots: false });
  const list = work.filter((x) => !servers.has(x.pid));
  const ids = new Set(list.map((x) => x.pid));
  const below = (x) => P.attributedPids(procs, { extraRoots: [x.pid], claudeRoots: false });
  return list.filter((x) => { const q = parentOf(x, byPid); return !q || !ids.has(q.pid); })
    .map((x) => {
      const tree = [...below(x)].filter((pid) => ids.has(pid));
      return {
        pid: x.pid, startMs: x.startMs, name: x.name, cmd: String(x.cmd || ''), children: tree.length - 1,
        keep: tree.map((pid) => keepReason(byPid.get(pid))).find(Boolean) || null,
      };
    });
}

/** The list as text. */
function render(rows, { watcher = true } = {}) {
  const line = (r) => `${r.pid}  since ${new Date(r.startMs).toISOString().slice(0, 16)}Z  ${r.name}${r.children > 0 ? ` (+${r.children})` : ''}  ${r.cmd.slice(0, 160)}`;
  const end = rows.filter((r) => !r.keep);
  const keep = rows.filter((r) => r.keep);
  return [
    ...(end.length ? [`${end.length} still running, started by this session (end each by its task id, else by its pid with its children):`, ...end.map(line)] : ['nothing of this session is left running']),
    ...(keep.length ? ['stays on purpose:', ...keep.map((r) => `${line(r)}  [${r.keep}]`)] : []),
    ...(watcher ? [] : ['the watcher has noted nothing (not running, or an older version): a process whose shell has ended cannot be matched to the session and would be missing here']),
  ].join('\n');
}

module.exports = { remember, ofSession, render, keepReason, fileOf };
