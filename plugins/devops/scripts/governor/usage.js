/**
 * @module governor/usage
 * @description What devops itself costs this PC: CPU and RAM of the plugin's own processes, average and
 *   peak, for the Statistik tab of the Home pane. Costs no scan of its own: it reads the process list the
 *   watcher takes anyway (usage-watch.js takes it for a scheduled job while no Claude Code is open).
 *
 *   Whose process it is: the script a runtime runs lies in an INSTALLED devops plugin (not in a checkout of
 *   its repo), plus everything such a process started, e.g. the test run of a ship. Not devops: Claude Code
 *   itself, also when devops started it, a browser window opened for the user, and a command of Claude's
 *   that only runs under a devops wrapper (WRAPPERS).
 *
 *   Short-lived processes: a hook or a git call mostly begins and ends between two scans. Each scan therefore
 *   counts a process by its RATE (CPU since the last scan, for a new one CPU since its start ÷ its age) for the
 *   whole interval. A process that lives L seconds is met by a scan every S seconds with probability L/S, so
 *   over many scans the sum is right, also for those no scan met. One scan is a sample: a short peak can be missed.
 *
 *   File: governor/usage.json, one entry per UTC day and state (`open` = a Claude Code process runs, else
 *   `closed`), KEEP_DAYS kept. Times are ms, `cpu` = % of the whole PC × ms, `ram` = MB × ms, so ÷ ms = average.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const S = require('./state');
const P = require('./policy');
const { parentOf, idOf } = require('./lineage');

const KEEP_DAYS = 8;
const FLUSH_MS = 60000;
/** A longer gap between two scans is the PC asleep or a stuck helper, not measured time. */
const MAX_WEIGHT_MS = 60000;
const MIN_AGE_MS = 50;

const RUNTIME = /^(node|python[\d.]*w?|py|bun|deno)(\.exe)?$/i;
const POWERSHELL = /^(powershell|pwsh)(\.exe)?$/i;
const SHELL = /^(bash|sh|cmd)(\.exe)?$/i;
/** The one-line shell every hooks.json command starts with. */
const HOOK_SHELL = 'devops inactive: node/git missing';
const JOB_SCRIPT = /^scripts\/(home-backup|wip-watch|session-grader)\.js$/;
/** They run a command of Claude's: the wrapper is devops, what it runs is not. */
const WRAPPERS = /^scripts\/run-filtered\.js$/;

function tokens(cmd) {
  return [...String(cmd || '').matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
}

/** The script file a runtime was started with, or '' (inline code, no script, another program). */
function scriptOf(p) {
  const args = tokens(p.cmd).slice(1);
  if (POWERSHELL.test(p.name || '')) {
    const i = args.findIndex((a) => /^-file$/i.test(a));
    return i >= 0 ? args[i + 1] || '' : '';
  }
  if (!RUNTIME.test(p.name || '')) return '';
  const first = args.find((a) => !a.startsWith('-'));
  return args.some((a) => /^(-e|-p|-c|--eval|--print)$/.test(a)) ? '' : first || '';
}

function namedDevops(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name === 'devops'; } catch { return false; }
}

/** Path of a process's script inside an installed devops plugin ('job' for a scheduled job's launcher), or ''. */
function createLocator(isDevops = namedDevops) {
  const known = new Map();
  const byCmd = new Map(); // the same few hundred command lines in every scan
  return (p) => {
    const key = `${p.name}\n${p.cmd}`;
    if (!byCmd.has(key)) { if (byCmd.size > 5000) byCmd.clear(); byCmd.set(key, find(scriptOf(p))); }
    return byCmd.get(key);
  };
  function find(script) {
    const s = String(script || '').replace(/\\/g, '/');
    if (/\/\.claude\/devops-jobs\/[^/]+\.js$/i.test(s)) return 'job';
    const cache = s.match(/\/plugins\/cache\/[^/]+\/devops\/[^/]+\/(.+)$/i);
    if (cache) return cache[1];
    const m = s.match(/^(.*?\/plugin_[A-Za-z0-9]+)\/(.+)$/);
    if (!m) return '';
    if (!known.has(m[1])) known.set(m[1], isDevops(m[1]));
    return known.get(m[1]) ? m[2] : '';
  }
}

function groupOfPath(rel) {
  if (rel === 'job' || JOB_SCRIPT.test(rel)) return 'jobs';
  if (/^mcp-server\/ship\//.test(rel)) return 'ship';
  if (/^mcp-server\//.test(rel)) return 'mcp';
  if (/^hooks\//.test(rel)) return 'hooks';
  if (/^scripts\/governor\//.test(rel)) return 'guard';
  return 'other';
}

/**
 * devops' processes in a scan → their group: guard (load governor), mcp (the server each session starts),
 * ship (build, tests, release), hooks, jobs (scheduled), other.
 * @returns {Map<number, string>} pid → group
 */
function devopsPids(procs, { selfPids = [], locate = createLocator() } = {}) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const self = new Set(selfPids);
  const seen = new Map(); // pid → {group: string|null, wraps: boolean}
  const look = (p, depth) => {
    const had = seen.get(p.pid);
    if (had) return had;
    const none = { group: null, wraps: false };
    seen.set(p.pid, none);
    const parent = parentOf(p, byPid);
    let r = none;
    if (self.has(p.pid)) r = { group: 'guard', wraps: false };
    else if (P.isClaudeRoot(p) || P.isClaudeDesktop(p)) r = none;
    else if (P.isUserAppProc(p) && !(parent && parent.name === p.name)) r = none; // a headless browser's children do not name the flag
    else {
      const rel = p.cmd ? locate(p) : '';
      if (rel) r = { group: groupOfPath(rel), wraps: WRAPPERS.test(rel) };
      else if (SHELL.test(p.name || '') && String(p.cmd || '').includes(HOOK_SHELL)) r = { group: 'hooks', wraps: false };
      else if (parent && depth < 64) {
        const up = look(parent, depth + 1);
        if (up.group && !up.wraps) r = { group: up.group === 'mcp' ? 'ship' : up.group, wraps: false };
      }
    }
    seen.set(p.pid, r);
    return r;
  };
  const out = new Map();
  for (const p of procs) { const { group } = look(p, 0); if (group) out.set(p.pid, group); }
  return out;
}

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const newSide = () => ({ ms: 0, cpu: 0, ram: 0, cpuMax: 0, cpuBy: null, ramMax: 0, ramBy: null, runs: 0, groups: {} });
const topOf = (groups, key) => Object.entries(groups).sort((a, b) => b[1][key] - a[1][key]).map(([g]) => g)[0] || null;

const LOCK_STALE_MS = 10000;
/** Run `fn` as the only writer of `file`. False: another one writes right now (after `tries` looks, 25 ms apart). */
function alone(file, tries, fn) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      if (e.code === 'ENOENT') fs.mkdirSync(path.dirname(lock), { recursive: true });
      const st = fs.statSync(lock, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) S.removeFile(lock); // its writer was killed
      if (i >= tries) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { fn(); return true; } finally { S.removeFile(lock); }
}

/** Add side `b` to side `a` (mutates a). */
function addSide(a, b) {
  for (const k of ['ms', 'cpu', 'ram', 'runs']) a[k] = (Number(a[k]) || 0) + (Number(b[k]) || 0);
  for (const [max, by] of [['cpuMax', 'cpuBy'], ['ramMax', 'ramBy']]) if ((Number(b[max]) || 0) > (Number(a[max]) || 0)) { a[max] = b[max]; a[by] = b[by]; }
  a.groups = a.groups || {};
  for (const [g, v] of Object.entries(b.groups || {})) {
    const t = a.groups[g] || (a.groups[g] = { cpu: 0, ram: 0 });
    t.cpu += Number(v.cpu) || 0;
    t.ram += Number(v.ram) || 0;
  }
  return a;
}

/**
 * Turns scans into day totals. `scan` measures, `flush` merges into the file, so two writers (watcher
 * handover, a job's own meter) add up instead of overwriting each other.
 */
function createUsage({ file, selfPids = () => [], isDevops } = {}) {
  const locate = createLocator(isDevops);
  let prev = null; // {at, cpu: Map id → cpuMs}
  let days = {};
  let meta = {};
  let flushedAt = 0;

  return {
    /**
     * One full process scan asked for at `askedAt`. `since`: measured time before the first scan (a job's start);
     * without it the first scan only sets the baseline.
     * @returns {{cpuPct:number, ramMB:number, ms:number, groups:object}|null}
     */
    scan(procs, askedAt, { cores = 1, totalMB = 0, since = null } = {}) {
      const last = prev;
      // Windows takes the list 0.2 to 1 s after it was asked. The youngest process in it says when: a hook's age
      // counted from the question would be far too short, and its rate too high.
      const at = procs.reduce((t, p) => Math.max(t, p.startMs || 0), askedAt);
      const from = last ? last.at : since;
      const cpu = new Map();
      const groups = {};
      let cpuPct = 0;
      let ramMB = 0;
      const mine = devopsPids(procs, { selfPids: selfPids(), locate });
      for (const p of procs) {
        const g = mine.get(p.pid);
        if (!g || !Number.isFinite(p.cpuMs)) continue;
        const id = idOf(p);
        cpu.set(id, p.cpuMs);
        const had = last && last.cpu.has(id);
        const spent = had ? p.cpuMs - last.cpu.get(id) : p.cpuMs;
        const span = had ? at - last.at : Math.max(MIN_AGE_MS, at - (p.startMs || 0));
        const pct = span > 0 ? Math.min(100, (Math.max(0, spent) / span / cores) * 100) : 0;
        const t = groups[g] || (groups[g] = { cpu: 0, ram: 0 });
        // Private memory: 17 idle servers share one node.exe, their whole working sets would count it 17 times.
        const mb = Number.isFinite(p.privMB) ? p.privMB : p.memMB || 0;
        t.cpu += pct;
        t.ram += mb;
        cpuPct += pct;
        ramMB += mb;
      }
      prev = { at, cpu };
      meta = { cores, totalMB };
      const ms = from === null ? 0 : Math.min(MAX_WEIGHT_MS, at - from);
      if (!(ms > 0)) return null;
      cpuPct = Math.min(100, cpuPct);
      const side = {
        ...newSide(), ms, cpu: Math.round(cpuPct * ms), ram: Math.round(ramMB * ms),
        cpuMax: Math.round(cpuPct * 10) / 10, cpuBy: topOf(groups, 'cpu'), ramMax: Math.round(ramMB), ramBy: topOf(groups, 'ram'),
        runs: last ? 0 : 1, // a meter with `since`: one scheduled run
        groups: Object.fromEntries(Object.entries(groups).map(([g, v]) => [g, { cpu: Math.round(v.cpu * ms), ram: Math.round(v.ram * ms) }])),
      };
      const day = days[dayOf(at)] || (days[dayOf(at)] = {});
      const state = procs.some((p) => P.isClaudeRoot(p)) ? 'open' : 'closed';
      day[state] = addSide(day[state] || newSide(), side);
      return { cpuPct, ramMB, ms, groups };
    },

    /** Merge what was measured into the file, at most once a minute unless forced. Never throws. */
    flush(now, force = false) {
      if (!Object.keys(days).length || (!force && now - flushedAt < FLUSH_MS)) return false;
      flushedAt = now;
      try {
        return alone(file, force ? 40 : 2, () => {
          const cur = S.readJson(file, {}) || {};
          const all = cur.v === 1 && cur.days && typeof cur.days === 'object' ? cur.days : {};
          for (const [d, sides] of Object.entries(days)) {
            const t = all[d] || (all[d] = {});
            for (const [k, v] of Object.entries(sides)) t[k] = addSide(t[k] || newSide(), v);
          }
          const oldest = dayOf(now - (KEEP_DAYS - 1) * 86400000);
          for (const d of Object.keys(all)) if (d < oldest) delete all[d];
          S.writeJson(file, { v: 1, ...meta, at: now, days: all });
          days = {};
        });
      } catch { return false; } // kept in memory for the next minute
    },
  };
}

module.exports = { createUsage, devopsPids, createLocator, scriptOf, addSide, KEEP_DAYS };
