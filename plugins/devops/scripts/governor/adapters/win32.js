/**
 * @module governor/adapters/win32
 * @description Windows adapter: a thin JSON-lines client of ONE long-lived
 *   win-helper.ps1 (PowerShell start + Add-Type cost seconds, so never one
 *   PowerShell per action). The helper reverts everything it applied when
 *   its stdin closes, so a crashed watcher leaves nothing suspended.
 */
'use strict';

const path = require('path');
const { spawn, execFile } = require('child_process');
const { mark } = require('../../../hooks/lib/devops-mark'); // the toast itself names PowerShell as its sender

const SCRIPT = path.join(__dirname, 'win-helper.ps1');

class Helper {
  constructor(script = SCRIPT) { this.script = script; this.proc = null; this.pending = new Map(); this.seq = 0; this.buf = ''; this.timeouts = 0; this.onEvent = () => {}; }

  start(readyMs = 180000) {
    return new Promise((resolve, reject) => {
      const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const p = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      this.proc = p;
      this.buf = ''; // half a line of a killed predecessor would swallow the ready line
      this.timeouts = 0;
      const timer = setTimeout(() => { reject(new Error('helper not ready')); try { p.kill(); } catch {} }, readyMs);
      this.pending.set(0, { resolve: (d) => { clearTimeout(timer); this.pid = d && d.pid; resolve(d); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => this.onData(d));
      const gone = (why) => {
        if (this.proc !== p) return;
        this.proc = null;
        for (const [, w] of this.pending) w.reject(new Error(why));
        this.pending.clear();
      };
      p.on('exit', () => gone('helper exited'));
      p.on('error', (e) => gone(`helper not started: ${e.message}`)); // unhandled, it would end the watcher
      p.stdin.on('error', () => {});
    });
  }

  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const w = this.pending.get(msg.id);
      if (!w) continue;
      this.pending.delete(msg.id);
      if (msg.ok) w.resolve(msg.data); else w.reject(new Error(msg.error || 'helper error'));
    }
  }

  get alive() { return Boolean(this.proc); }

  call(op, args = {}, timeoutMs = 60000) {
    if (!this.proc) return Promise.reject(new Error('helper not running'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A wedged helper: after MAX_TIMEOUTS consecutive timeouts kill it; the watcher restarts it and re-releases.
        if (this.timeouts === 0) this.onEvent('helper-timeout', { op }); // once per streak
        if (++this.timeouts >= Helper.MAX_TIMEOUTS && this.proc) { this.onEvent('helper-killed', { after: this.timeouts }); try { this.proc.kill(); } catch {} }
        reject(new Error(`helper ${op} timeout`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (d) => { clearTimeout(timer); this.timeouts = 0; resolve(d); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  /** Graceful: ask the helper to revert everything and exit, then wait for its exit op. */
  async stop(waitMs = 15000) {
    const p = this.proc;
    if (!p) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { p.kill(); } catch {} resolve(); }, waitMs);
      p.once('exit', () => { clearTimeout(t); resolve(); });
      this.call('exit', {}, waitMs).then(() => {}).catch(() => {});
    });
  }
}

/**
 * One answer of win-sampler.cs → raw snapshot (sample.js). What a process keeps for life comes once, in
 * `new`; `statics` (pid → that part, with its start time) carries it to the later scans.
 * @returns {object[]|null} null: a process without that part (an answer was lost) → ask for everything
 */
const FIELDS = 8;
function mergeProcs(statics, raw) {
  const fresh = new Map((raw.new || []).map((x) => [x.pid, x]));
  const procs = [];
  const next = new Map();
  for (let i = 0; i + FIELDS <= raw.rows.length; i += FIELDS) {
    const [pid, startMs, cpuMs, ioBytes, ioOps, memMB, gpuPct, privMB] = raw.rows.slice(i, i + FIELDS);
    const had = statics.get(pid);
    const s = fresh.get(pid) || (had && had.startMs === startMs ? had : null);
    if (!s) return null;
    const keep = { pid, ppid: s.ppid, name: s.name, path: s.path, cmd: s.cmd, startMs };
    next.set(pid, keep);
    procs.push({ ...keep, cpuMs, ioBytes, ioOps, memMB, gpuPct, privMB });
  }
  statics.clear();
  for (const [k, v] of next) statics.set(k, v);
  return procs;
}

function createWin32Adapter(cfg, opts = {}) {
  const h = new Helper();
  const statics = new Map();
  let listening = [];
  if (opts.onEvent) h.onEvent = (n, f) => { try { opts.onEvent(n, f); } catch {} };
  return {
    name: 'win32',
    get selfPids() { return [process.pid, h.pid].filter(Boolean); },
    get alive() { return h.alive; },
    start: () => h.start(),
    stop: () => h.stop(),
    // procs:false = system counters + foreground only. gpu:false = the GPU values of the last query.
    sample: async (opts = {}) => {
      const ask = (all) => h.call('sample', { gpu: opts.gpu !== false, procs: opts.procs !== false, all }, 60000);
      let raw = await ask(false);
      if (!raw.rows) return { ...raw, procs: null, listening };
      let procs = mergeProcs(statics, raw);
      if (!procs) { raw = await ask(true); procs = mergeProcs(statics, raw); }
      if (!procs) throw new Error('process list incomplete');
      ({ listening } = raw);
      const { rows: _rows, new: _new, ...rest } = raw;
      return { ...rest, procs };
    },
    // Key-based: the helper keeps key -> {pid -> {startMs, suspended, capped}} and merges pids.
    apply: (key, level, pids) => h.call('apply', { key, level, pids, cpuPct: cfg.cap.cpuPct }),
    release: (key, pids) => h.call('release', { key, pids: pids || [] }),
    // Normal and above → below normal priority (on), below normal → normal or the `cls` given (off);
    // answers [{pid, cls}] of what it changed, cls = the class before.
    yieldPriority: (on, pids) => h.call('yield', { on, pids }).then((d) => [].concat((d && d.changed) || [])),
    // Git Bash's own process table: it knows the parents Windows has lost (governor/lineage.js).
    msysTable: (root) => new Promise((resolve) => {
      execFile(path.join(root, 'usr', 'bin', 'ps.exe'), ['-l'], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (e, out) => resolve(e ? '' : String(out)));
    }),
    notify: (title, text) => h.call('notify', { title: mark(title), text }, 15000).catch(() => null),
  };
}

Helper.MAX_TIMEOUTS = 3;

module.exports = { createWin32Adapter, Helper, mergeProcs };
