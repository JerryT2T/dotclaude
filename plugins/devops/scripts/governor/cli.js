#!/usr/bin/env node
/**
 * @module governor/cli
 * @description `node cli.js status | priority on|off | not-priority <app> |
 *   always-priority <app> | queue | log | report [--hours N] |
 *   wait <queue-id> | wait --command "<cmd>" [--timeout 15m] | stop |
 *   pause --note "<what is left>" [--reason game|load] [--until-exit <exe>] | unpause <id> |
 *   processes [--session <id>]`.
 *   `processes` (#1484) lists what this session started and still runs; it ends nothing.
 *   `pause` (#1428) registers work Claude stopped by itself: the watcher continues the session once the
 *   app is gone and nothing presses, also after its process ended.
 *   Writes only CLI-owned files (control.json, config.json); the watcher
 *   picks them up on its next tick. `wait` polls the same admission rule the
 *   gate uses: exit 0 = admitted (re-run the SAME command now: for `wait <id>`
 *   a one-shot pass bound to the entry's session and cwd lets the gate admit it
 *   within admission.passTtlMs even if the load is back over the threshold;
 *   `wait --command` grants none), 2 = timeout,
 *   1 = unknown queue id / usage.
 */
'use strict';

const { paths, loadConfig } = require('./config');
const S = require('./state');
const Q = require('./queue');
const P = require('./policy');

/** "900", "90s", "15m", "1h" → ms; NaN when unparsable. */
function parseDuration(s) {
  const m = String(s || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return NaN;
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000 }[(m[2] || 's').toLowerCase()];
  return Number(m[1]) * mult;
}

/**
 * Wait until the gate would admit a command (the queue entry's, or `command`). Bounded; prints why
 * it waits (the pressed resource and its culprit) whenever that changes. A watcher that is gone
 * admits (fail open, like the gate).
 * @returns {Promise<0|1|2>}
 */
async function waitFor({ p, cfg, id, command, timeoutMs = 15 * 60000, pollMs = 3000, now = Date.now, sleep, out }) {
  const nap = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let cmd = command;
  let entry = null;
  if (id) {
    entry = Q.list(p.queue).find((x) => x.id === id);
    if (entry && entry.type === 'pause') { out('wait: a pause has no command to wait for — the watcher continues the session by itself'); return 1; }
    if (!entry) { out(`wait: no queue entry ${id} (expired or already re-run) — just re-run the command; the gate decides again`); return 1; }
    cmd = entry.command;
  }
  if (!cmd) { out('usage: wait <queue-id> | wait --command "<cmd>" [--timeout 15m]'); return 1; }
  const start = now();
  let why = null;
  // Heartbeat for the watcher (#1386): a fresh waiter file means someone holds this entry, no wake needed.
  const T = require('./turn');
  try {
    for (;;) {
      const r = await waitStep();
      if (r !== undefined) return r;
    }
  } finally { if (id) T.clearWaiter(p, id); }
  async function waitStep() {
    if (id) T.beatWaiter(p, id, now());
    const state = S.readState(p);
    const res = P.admit({ command: cmd, now: now(), state, kinds: (state && state.kinds) || {}, cfg });
    const secs = Math.round((now() - start) / 1000);
    if (res.decision === 'allow') {
      out(why ? `admitted after ${secs}s (waited for ${why}) — re-run the command now` : `admitted (${res.reason}) — run the command now`);
      // One-shot pass: the gate re-evaluates from scratch, and a load hovering at the threshold
      // would defer the re-run again (wait-admit-refuse loop). Bound to the queue entry's session
      // and cwd, so another session running the same command cannot take it. `--command` knows no
      // session: no pass, the gate decides. Fail open: no pass, gate decides.
      if (entry) S.grantPass(p, { session: entry.sessionId, cwd: entry.cwd, command: cmd }, now());
      if (id) Q.remove(p.queue, id);
      return 0;
    }
    const cur = `${P.pressedText(res, state)} [${res.reason}]`;
    if (cur !== why) { out(`waiting: ${cur}`); why = cur; }
    const left = timeoutMs - (now() - start);
    if (left <= 0) { out(`timeout after ${secs}s — still waiting for ${why}`); return 2; }
    await nap(Math.min(pollMs, left));
  }
}

function editConfig(p, fn) {
  let raw = {};
  const fs = require('fs');
  // A typo or a locked file reads as null: written back, the person's own values would be gone.
  if (fs.existsSync(p.config)) raw = S.readJson(p.config, null);
  if (!raw) throw new Error(`${p.config} cannot be read as JSON, nothing was changed: fix it first`);
  fn(raw);
  S.writeJson(p.config, raw);
}

/** Exit 0 only when the watcher can really bring the session back; 1 says in words that nothing continues. */
function registerPause({ p, cfg, note, reason, untilExit, sessionId, cwd, now, out, git, startWatcher }) {
  const no = (why) => { out(`pause NOT registered: ${why}. Nothing will continue by itself: say so instead of promising it.`); return 1; };
  if (!cfg.enabled || !cfg.resume.enabled) return no('the governor or its resume is switched off');
  if (!require('./adapters').hasAdapter()) return no('no governor on this platform');
  if (!sessionId) return no('no session id ($CLAUDE_CODE_SESSION_ID is not set)');
  if (!require('fs').existsSync(require('path').join(p.sessions, `${sessionId}.json`))) return no('the governor does not know this session');
  if (require('./runs').isCapped(p, sessionId, cfg, now)) return no(`this session was already continued ${cfg.resume.maxPerSession} times`);
  let g = {};
  try {
    const { gitOut } = require('../../hooks/lib/git-timeout');
    g = git ? git(cwd) : { branch: gitOut(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']), head: gitOut(cwd, ['rev-parse', 'HEAD']) };
  } catch { g = {}; }
  const st = S.readState(p);
  const fresh = st && now - (st.heartbeat || 0) < cfg.admission.staleMs;
  const holder = fresh && st.pressure && (st.pressure.priority || []).length && st.priorityBy !== 'manual' ? st.priorityBy : null;
  const e = Q.record(p.queue, Q.newPause({ note, reason, untilExit, untilApp: untilExit ? null : holder, cwd, branch: g.branch, head: g.head, sessionId, registered: true, now }), now, cfg);
  if (!fresh) (startWatcher || spawnWatcher)();
  const what = e.untilExit || (e.untilApp ? P.appLabel(e.untilApp) : null);
  out(`pause ${e.id} registered: this session continues by itself once ${what ? `${what} is closed and ` : ''}the load is down, also when its process has ended (within ${Math.round(cfg.resume.maxAgeMs / 3600000)} h, while this PC stays on). `
    + `Continued before that → drop it: unpause ${e.id}`);
  return 0;
}

function spawnWatcher() {
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return;
  try { require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'watcher.js')], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* the next session starts it */ }
}

/** `processes`: what this session started and still runs (#1484). @returns {Promise<0|1>} */
async function listProcesses(p, argv, out) {
  const i = argv.indexOf('--session');
  const sid = i >= 0 ? argv[i + 1] : process.env.CLAUDE_CODE_SESSION_ID;
  const rec = S.readDir(p.sessions).map((x) => x.data).find((d) => d && sid && d.sessionId === sid) || null;
  const rootPid = (i < 0 && Number(process.env.CLAUDE_PID)) || (rec && rec.claudePid);
  if (!rootPid) { out('processes: this session is not known (no CLAUDE_PID and no governor record)'); return 1; }
  const cfg = loadConfig(p);
  const adapter = require('./adapters').createAdapter(process.platform, cfg);
  if (!adapter) { out('processes: Windows only'); return 1; }
  const SP = require('./session-procs');
  let raw;
  await adapter.start();
  try { raw = await adapter.sample({ gpu: false, procs: true }); } finally { await adapter.stop(); }
  const owned = S.readJson(SP.fileOf(p), null);
  const rows = Array.isArray(raw && raw.procs)
    ? SP.ofSession(raw.procs, { rootPid, sessionStarts: rec ? [rec.startedAt] : [], owned: owned || {}, selfPids: adapter.selfPids })
    : null;
  if (!rows) { out('processes: the process list could not be read, unknown whether anything is left'); return 1; }
  const st = S.readState(p);
  out(SP.render(rows, { watcher: Boolean(owned && st && Date.now() - (st.heartbeat || 0) < cfg.admission.staleMs) }));
  return 0;
}

function run(argv, out = (s) => process.stdout.write(`${s}\n`)) {
  const p = paths();
  const [cmd, arg] = argv;
  const now = Date.now();
  switch (cmd) {
    case 'priority': {
      if (arg !== 'on' && arg !== 'off') { out('usage: priority on|off'); return 2; }
      S.writeJson(p.control, { ...S.readJson(p.control, {}), manual: arg === 'on', manualAt: now });
      out(`manual priority ${arg}`);
      return 0;
    }
    case 'not-priority':
    case 'always-priority': {
      if (!arg) { out(`usage: ${cmd} <app folder or exe>`); return 2; }
      const listKey = cmd === 'not-priority' ? 'neverPriority' : 'alwaysPriority';
      const other = cmd === 'not-priority' ? 'alwaysPriority' : 'neverPriority';
      editConfig(p, (c) => {
        c[listKey] = Array.from(new Set([...(c[listKey] || []), arg]));
        c[other] = (c[other] || []).filter((x) => x !== arg);
      });
      out(`${arg} added to ${listKey}`);
      return 0;
    }
    case 'log': {
      const L = require('./log');
      const i = argv.indexOf('--runs');
      const runs = i >= 0 ? Math.max(1, parseInt(argv[i + 1], 10) || 1) : 1;
      for (const l of L.readable(p.logs, runs)) out(l);
      if (argv.includes('--tail')) {
        const files = L.runFiles(p.logs);
        const file = require('path').join(p.logs, files[files.length - 1] || 'hooks.jsonl');
        let pos = (() => { try { return require('fs').statSync(file).size; } catch { return 0; } })();
        const fs = require('fs');
        setInterval(() => {
          try {
            const size = fs.statSync(file).size;
            if (size > pos) { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(size - pos); fs.readSync(fd, b, 0, b.length, pos); fs.closeSync(fd); pos = size; process.stdout.write(b.toString('utf8')); }
          } catch {}
        }, 1000);
        return null; // keep running until Ctrl+C
      }
      return 0;
    }
    case 'report': {
      const i = argv.indexOf('--hours');
      const hours = i >= 0 ? Math.max(1, Number(argv[i + 1]) || 24) : 24;
      for (const l of require('./log').report(p.logs, { hours, now })) out(l);
      return 0;
    }
    case 'wait': {
      const ci = argv.indexOf('--command');
      const ti = argv.indexOf('--timeout');
      const timeoutMs = ti >= 0 ? parseDuration(argv[ti + 1]) : 15 * 60000;
      if (!(timeoutMs > 0)) { out('usage: wait <queue-id> | wait --command "<cmd>" [--timeout 15m]'); return 1; }
      const command = ci >= 0 ? argv[ci + 1] : null;
      const id = ci >= 0 ? null : (arg && !arg.startsWith('--') ? arg : null);
      return waitFor({ p, cfg: loadConfig(p), id, command, timeoutMs, out });
    }
    case 'queue': {
      const list = Q.list(p.queue);
      if (!list.length) out('queue empty');
      for (const e of list) out(`${e.id}  ${e.status}  ${new Date(e.created_at).toISOString()}  ${e.cwd}  ${Q.label(e)}`);
      return 0;
    }
    case 'pause': {
      const opt = (name) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
      const note = opt('--note');
      if (!note) { out('usage: pause --note "<what is left to do>" [--reason game|load] [--until-exit <exe>]'); return 1; }
      return registerPause({ p, cfg: loadConfig(p), note, reason: opt('--reason') || 'load', untilExit: opt('--until-exit'), sessionId: opt('--session') || process.env.CLAUDE_CODE_SESSION_ID, cwd: process.cwd(), now, out });
    }
    case 'unpause': {
      const e = Q.list(p.queue).find((x) => x.id === arg && x.type === 'pause');
      if (!e) { out(`unpause: no pause ${arg || ''}`); return 1; }
      Q.remove(p.queue, e.id);
      out(`pause ${e.id} dropped`);
      return 0;
    }
    case 'processes': return listProcesses(p, argv, out);
    case 'stop': {
      S.writeJson(p.control, { ...S.readJson(p.control, {}), stopAt: now });
      const st = S.readState(p);
      const running = st && S.isAlive(st.pid) && now - (st.heartbeat || 0) < loadConfig(p).admission.staleMs;
      if (!running && st && ((st.throttles || []).length || (st.yielded || []).length)) {
        // No watcher to drain them: a revert-only watcher takes the lock, reverses the records and exits.
        const { spawnSync } = require('child_process');
        spawnSync(process.execPath, [require('path').join(__dirname, 'watcher.js'), '--revert-only'], { stdio: 'ignore', windowsHide: true, timeout: 120000 });
        out('stop: reverted recorded throttles');
      } else out('stop requested');
      return 0;
    }
    case 'status':
    case undefined: {
      const cfg = loadConfig(p);
      const st = S.readState(p);
      const alive = st && now - (st.heartbeat || 0) < cfg.admission.staleMs;
      out(JSON.stringify({
        enabled: cfg.enabled, watcher: alive ? `running (pid ${st.pid}, v${st.version})` : 'not running',
        manual: Boolean(S.readJson(p.control, {}).manual), pressure: st && st.pressure, priorityBy: st && st.priorityBy,
        yielding: ((st && st.yielded) || []).length,
        throttles: ((st && st.throttles) || []).map((t) => ({ job: t.jobId, name: t.name, level: t.level === 2 ? 'paused' : 'capped', resources: t.resources, requeue: t.requeue || undefined })),
        queue: Q.list(p.queue).length, sys: st && st.sys,
        // Quote this one to the person: it carries its time and names only a measured cause (#1460).
        say: require('./reading').sayLine(st, now, cfg.admission.staleMs),
      }, null, 2));
      return 0;
    }
    default:
      out('usage: governor status | priority on|off | not-priority <app> | always-priority <app> | queue | log [--runs N] [--tail] | report [--hours N] | wait <queue-id> | wait --command "<cmd>" [--timeout 15m] | pause --note "<what is left>" [--reason game|load] [--until-exit <exe>] | unpause <id> | processes [--session <id>] | stop');
      return 2;
  }
}

if (require.main === module) {
  Promise.resolve().then(() => run(process.argv.slice(2))).then((code) => { if (code !== null) process.exitCode = code; }, (e) => { process.stderr.write(`governor: ${e.message}\n`); process.exitCode = 1; });
}

module.exports = { registerPause, run, waitFor, parseDuration };
