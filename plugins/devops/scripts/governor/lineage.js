/**
 * @module governor/lineage
 * @description Repairs the parent links the attribution stands on. Windows names a parent only by pid,
 *   and that pid is often gone while its child works on:
 *   - Git Bash (MSYS) starts `npm`, `npx` or a script in a stub that replaces itself: the new process
 *     points at the stub, which has exited. MSYS keeps the real parent in its own process table (`ps -l`).
 *   - a shell that ended leaves what it started in the background.
 *   Such a run counted as a foreign app: never throttled, invisible to the build/test slot, so the gate
 *   admitted the next one on top (2026-12-29: 40 of ~50 test processes, CPU at 100 % under a game).
 *
 *   Two sources, only for shells, runtimes and build tools (WORK): the MSYS table, and the memory of what
 *   was Claude's in an earlier scan. Any other program keeps today's rule: once its launcher is gone it is
 *   the user's own app (a game or browser Claude opened for them).
 */
'use strict';

const { isClaudeRoot } = require('./policy');

const WORK = /^(node|npm|npx|git|bash|sh|dash|cmd|pwsh|powershell|python[\d.]*|cargo|rustc|rustdoc|cargo-clippy|clippy-driver|link|cl|esbuild|tsc|java|dotnet|msbuild|go|deno|bun|chrome-headless-shell|make|ninja|cmake|tail|head|grep|sleep|find|rg)(\.exe)?$/i;
const isWork = (p) => WORK.test(String(p.name || '')) || /--headless/.test(String(p.cmd || ''));

const idOf = (p) => `${p.pid}@${Math.round(p.startMs || 0)}`;

/** The live parent of `p`, or null: gone, or its pid now belongs to a younger process. */
function parentOf(p, byPid) {
  const q = byPid.get(p.ppid);
  if (!q || q.pid === p.pid) return null;
  if (Number.isFinite(q.startMs) && Number.isFinite(p.startMs) && p.startMs + 1000 < q.startMs) return null;
  return q;
}

/** `ps -l` of MSYS/Cygwin → Map winpid → parent winpid. Rows may start with a status letter (S, I, O). */
function parseMsysTable(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), winpid: Number(m[4]) });
  }
  const win = new Map(rows.map((r) => [r.pid, r.winpid]));
  const out = new Map();
  for (const r of rows) if (r.ppid > 1 && win.has(r.ppid) && win.get(r.ppid) !== r.winpid) out.set(r.winpid, win.get(r.ppid));
  return out;
}

/** Install roots of the Git Bash / MSYS shells running right now (at most two). */
function msysRoots(procs) {
  const out = new Set();
  for (const p of procs) {
    const m = String(p.path || '').match(/^(.+)[\\/]usr[\\/]bin[\\/](?:bash|sh)\.exe$/i);
    if (m) out.add(m[1]);
  }
  return [...out].slice(0, 2);
}

/**
 * @param {{msysTable?:(root:string) => Promise<string>}} adapter
 * @returns {{relink:(procs:object[]) => Promise<object[]>, orphanPids:(procs:object[]) => number[], remember:(procs:object[], attributed:Set<number>) => void}}
 */
function createLineage(adapter) {
  let known = new Map(); // id of a Claude process → id parts of its Claude root (null: none was seen)
  let links = new Map(); // id → parent id parts from the MSYS table; null = asked, no live parent there

  const alive = (ref, byPid) => {
    const q = ref && byPid.get(ref.pid);
    return q && Math.abs((q.startMs || 0) - (ref.startMs || 0)) < 2000 ? q : null;
  };

  return {
    /** The list with every lost parent link that can be repaired set to the real parent. */
    async relink(procs, { ask: mayAsk = true } = {}) {
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      const lost = procs.filter((p) => isWork(p) && !isClaudeRoot(p) && !parentOf(p, byPid));
      const ask = mayAsk ? lost.filter((p) => !links.has(idOf(p))) : [];
      if (ask.length && adapter.msysTable) {
        const table = new Map();
        for (const root of msysRoots(procs)) {
          try { for (const [k, v] of parseMsysTable(await adapter.msysTable(root))) table.set(k, v); } catch { /* the memory below still applies */ }
        }
        for (const p of ask) {
          const q = byPid.get(table.get(p.pid));
          links.set(idOf(p), q && parentOf({ ...p, ppid: q.pid }, byPid) ? { pid: q.pid, startMs: q.startMs } : null);
        }
      }
      const parents = new Map();
      for (const p of lost) {
        const q = alive(links.get(idOf(p)), byPid) || alive(known.get(idOf(p)), byPid);
        if (q) parents.set(p.pid, q.pid);
      }
      const ids = new Set(procs.map(idOf));
      links = new Map([...links].filter(([id]) => ids.has(id)));
      return parents.size ? procs.map((p) => (parents.has(p.pid) ? { ...p, ppid: parents.get(p.pid) } : p)) : procs;
    },

    /** Claude's work whose session has ended as well: still Claude's, with no parent left to hang it on. */
    orphanPids(procs) {
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      return procs.filter((p) => known.has(idOf(p)) && isWork(p) && !parentOf(p, byPid)).map((p) => p.pid);
    },

    /** Id of the Claude process `p` belongs to, or null. Valid after `remember`. */
    rootIdOf(p) {
      const root = known.get(idOf(p));
      return root ? idOf(root) : null;
    },

    /** Note what is Claude's in this scan, with the Claude process it belongs to. */
    remember(procs, attributed) {
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      const next = new Map();
      for (const p of procs) {
        if (!attributed.has(p.pid) || isClaudeRoot(p)) continue;
        let root = null;
        for (let q = parentOf(p, byPid), i = 0; q && i < 64; q = parentOf(q, byPid), i++) {
          if (isClaudeRoot(q)) { root = { pid: q.pid, startMs: q.startMs }; break; }
        }
        next.set(idOf(p), root || known.get(idOf(p)) || null);
      }
      known = next;
    },
  };
}

module.exports = { createLineage, parseMsysTable, msysRoots, isWork, parentOf, idOf };
