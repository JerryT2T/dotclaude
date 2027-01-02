#!/usr/bin/env node
/**
 * @module governor/watcher
 * @description The one governor process for all sessions. Started detached by
 *   ss.governor.attach / the gate hook (a second start exits at once:
 *   singleton lock). Each tick: sample → attribute (claude ancestry) →
 *   priority/budget → plan → apply. Every throttle is recorded in state.json
 *   BEFORE the OS call and removed ONLY after a successful release — a crash,
 *   a failed orphan revert or a failed release keeps it for the next attempt.
 *   Exits when no session, no Claude job, no throttle and no entry to resume a session for remain (pressure alone keeps nothing alive),
 *   after marking deferred commands ready and releasing everything.
 *
 *   `--revert-only`: take the lock, reverse recorded throttles, exit (used by
 *   the disabled path and `governor stop` when no watcher is running).
 *
 *   createWatcher() holds all tick logic with an injected adapter (unit-tested
 *   with a fake adapter, watcher.test.js); main() wires the real adapter.
 */
'use strict';

const path = require('path');
const http = require('http');
const S = require('./state');
const P = require('./policy');
const Q = require('./queue');
const R = require('./resume');
const T = require('./turn');
const Runs = require('./runs');
const Held = require('./held-notices');
const SessionProcs = require('./session-procs');
const { derive } = require('./sample');
const { createLineage, idOf } = require('./lineage');
const { createUsage } = require('./usage');
const libraries = require('./libraries');

const SAVE_MS = 15000;

const sanitize = (jobId) => String(jobId).replace(/[^A-Za-z0-9_@-]/g, '-');

function pluginVersion() {
  try { return require('../../.claude-plugin/plugin.json').version; } catch { return '0.0.0'; }
}

/** Best effort: unload the models listed in the local-llm markers (loaded by Claude requests). */
function unloadOllama(baseUrl, models) {
  const req = (body) => new Promise((resolve) => {
    try {
      const r = http.request(new URL('/api/generate', baseUrl), { method: 'POST', timeout: 3000, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve); });
      r.on('error', resolve); r.on('timeout', () => { r.destroy(); resolve(); });
      r.end(JSON.stringify(body));
    } catch { resolve(); }
  });
  return Promise.all((models || []).map((m) => req({ model: m, keep_alive: 0 })));
}

/**
 * @param {object} o
 * @param {object} o.adapter OS adapter (real or fake): sample/apply/release/notify/selfPids
 * @param {object} o.p paths
 * @param {() => object} o.loadCfg
 * @param {() => number} o.now
 * @param {{version?:string, logger?:{event:function, flush:function, name?:string}, libraries?:object, unload?:function}} [o.deps]
 */
function createWatcher({ adapter, p, loadCfg, now, deps = {} }) {
  const version = deps.version || pluginVersion();
  const logger = deps.logger || { event() {}, flush() {} };
  const ev = (name, fields, level) => logger.event(name, fields, level);
  const libs = deps.libraries || { discover: libraries.discover };
  const unload = deps.unload || unloadOllama;
  const spawnResume = deps.spawnResume || R.spawnResume;
  const spawnWake = deps.spawnWake || R.spawnWake;
  const transcriptMtime = deps.transcriptMtime || R.transcriptMtime;
  const lineage = createLineage(adapter);
  const reader = S.createReader(); // the same few files every tick: read again only when they changed
  const usage = createUsage({ file: p.usage, selfPids: () => adapter.selfPids, isDevops: deps.isDevops });

  const st = {
    pid: process.pid, throttles: {}, tracked: {}, prio: {}, budget: {}, last: {}, kinds: {}, notified: {},
    prevSample: null, procsAt: 0, lib: { roots: [], dirs: [], exes: [] }, libAt: 0, startedAt: now(), summaryAt: now(),
    pressure: { priority: [], over: [] }, priorityBy: null, priorityAt: null, sys: {}, liveSessions: 0, liveIds: new Set(), culprit: {}, hogAt: {},
    yielded: {}, yieldSeen: new Map(), yieldAt: null, ownLow: new Set(), yieldTail: null, yieldFg: null,
    scan: null, manual: false, fgPid: null, askedFront: null, fullscreen: false, askedAt: -Infinity, blame: '', savedKey: '', savedAt: 0,
  };

  const save = () => S.writeState(p, {
    pid: st.pid, version, heartbeat: now(), helperPid: adapter.selfPids[1] || null, logFile: logger.name || null,
    throttles: Object.values(st.throttles), yielded: Object.values(st.yielded), pressure: st.pressure, priorityBy: st.priorityBy, priorityAt: st.priorityAt, culprit: st.culprit, sys: st.sys, kinds: st.kinds,
    budget: { over: st.budget.over },
    // cmdKind + cpuPct: the gate's build/test slot counts only jobs that are a known build/test
    // command or actually burn CPU — never an idle `governor wait`, shell or `tail -f` (#1115).
    jobs: Object.values(st.tracked).map((j) => ({ id: j.id, name: j.name, kind: j.kind, heavy: j.heavy, cmdKind: kindOf(j.cmd), cpuPct: j.cpuPct })),
  });
  const kinds = new Map(); // command → kind: a job's command never changes, parsing it does cost
  const kindOf = (cmd) => {
    if (!kinds.has(cmd)) { if (kinds.size > 500) kinds.clear(); kinds.set(cmd, P.commandKind(cmd)); }
    return kinds.get(cmd);
  };
  // At the end of a tick: written when something others act on changed, with each process scan, and every
  // SAVE_MS as the sign of life (admission.staleMs is 60 s).
  const saveChanged = (t, fresh) => {
    const key = JSON.stringify([Object.values(st.throttles), Object.keys(st.yielded), st.pressure, st.priorityBy, st.budget.over, Object.values(st.tracked).map((j) => [j.id, j.kind, j.heavy])]);
    if (!fresh && key === st.savedKey && t - st.savedAt < SAVE_MS) return;
    st.savedKey = key;
    st.savedAt = t;
    save();
  };

  // Release by key; the record goes ONLY on success.
  const release = async (id, reason) => {
    const t = st.throttles[id];
    if (!t) return true;
    try {
      await adapter.release(t.key, t.pids);
      delete st.throttles[id];
      save();
      ev('release', { key: t.key, name: t.name, reason });
      return true;
    } catch (e) { ev('release-failed', { key: t.key, reason, error: e.message }, 'error'); return false; }
  };

  // While an app has CPU priority everything of Claude's runs below normal priority, the CLI included.
  // Windows hands that class on to every child, so the thousands of short-lived git, node and hook
  // processes no scan ever sees step back too (2026-12-29: a quarter of the CPU under a game). Nothing is
  // capped here: with a free core Claude is as fast as before. Recorded before the OS call, like a throttle;
  // the helper leaves a class below that alone and names the processes it changed.
  // The Claude Desktop app steps back as well while it is not the window in front: its GPU process runs
  // above normal priority, ahead of the game.
  const yieldCpu = async (procs, attributed, userPids, fgPid, fresh) => {
    if (!adapter.yieldPriority) return;
    const wanted = st.pressure.priority.includes('cpu');
    if (!wanted && st.yieldAt === null && !st.yieldTail && !Object.keys(st.yielded).length) return; // no app has priority, nothing is low
    if (wanted && !fresh && st.yieldAt !== null && st.yieldFg === fgPid) return; // same processes, same window: done
    st.yieldFg = fgPid;
    const byId = new Map(procs.map((x) => [idOf(x), x]));
    for (const id of Object.keys(st.yielded)) if (!byId.has(id)) delete st.yielded[id];
    st.yieldSeen = new Map([...st.yieldSeen].filter(([id]) => byId.has(id)));
    const on = st.pressure.priority.includes('cpu');
    const desktop = new Set(procs.filter((x) => P.isClaudeDesktop(x)).map((x) => x.pid));
    const ours = (x) => attributed.has(x.pid) || desktop.has(x.pid);
    // Started while its parent was low: it inherited that class and has to come back up as well, or an MCP
    // server or a session opened during a game stays slow for good.
    // Not below a process that chose a low class itself (a routine runner): that one hands its own down.
    st.ownLow = new Set([...st.ownLow].filter((id) => byId.has(id)));
    const ownLow = st.ownLow.size ? P.attributedPids(procs, { extraRoots: [...st.ownLow].map((id) => byId.get(id).pid), claudeRoots: false }) : new Set();
    const inherited = (x) => st.yieldAt !== null && (x.startMs || 0) >= st.yieldAt && !ownLow.has(x.pid);
    if (!on) {
      await raiseStragglers(procs, (x) => ours(x) && !ownLow.has(x.pid), fresh);
      for (const x of procs) if (ours(x) && inherited(x) && !st.yielded[idOf(x)]) st.yielded[idOf(x)] = { pid: x.pid, startMs: x.startMs || 0 };
      return void await unyield('priority-over');
    }
    st.yieldAt = st.yieldAt ?? now();
    st.yieldTail = null;
    // The app in front of the user never stays low, also when it inherited that from the Claude that opened it.
    const front = new Set([...userPids, ...(desktop.has(fgPid) ? desktop : [])]);
    const raise = procs.filter((x) => front.has(x.pid) && st.yieldSeen.get(idOf(x)) !== 'up');
    const lower = procs.filter((x) => ours(x) && !front.has(x.pid) && st.yieldSeen.get(idOf(x)) !== 'low');
    const refs = (xs) => xs.map((x) => ({ pid: x.pid, startMs: x.startMs || 0 }));
    try {
      if (raise.length) {
        await adapter.yieldPriority(false, refs(raise));
        for (const x of raise) { delete st.yielded[idOf(x)]; st.yieldSeen.set(idOf(x), 'up'); }
      }
      if (lower.length) {
        const had = new Set(Object.keys(st.yielded)); // a retry after a failed call: maybe lowered already
        const first = !had.size;
        for (const x of lower) st.yielded[idOf(x)] = { pid: x.pid, startMs: x.startMs || 0 };
        save();
        const changed = new Map((await adapter.yieldPriority(true, refs(lower))).map((c) => [c.pid, c.cls]));
        for (const x of lower) {
          const id = idOf(x);
          if (changed.has(x.pid)) st.yielded[id].cls = changed.get(x.pid); // kept here too: a restarted helper no longer knows it
          else if (!had.has(id) && !inherited(x)) {
            delete st.yielded[id];
            if (!ownLow.has(x.pid)) st.ownLow.add(id); // low by its own choice
          }
          st.yieldSeen.set(id, 'low');
        }
        if (first && changed.size) ev('yield', { on: true, count: changed.size, by: st.priorityBy });
      }
    } catch (e) { ev('yield-failed', { error: e.message }, 'error'); } // still recorded: the release reverses it
  };
  // The process list is up to procScanMs old when the priority ends, so what began after it was not in the
  // release and stays low, with everything it starts (2026-12-29: an e2e run begun one second before the game
  // counted as gone). The next scans raise those, until one finds nothing low any more. Not by who started
  // whom: the one in between may be gone already. Below normal is all the helper raises, so at worst a worker
  // that chose that class in this minute runs at normal priority.
  const raiseStragglers = async (procs, ours, fresh) => {
    const tail = st.yieldTail;
    if (!tail || !fresh) return;
    const capped = new Set(Object.values(st.throttles).flatMap((t) => t.pids.map((x) => x.pid))); // over budget: their own release raises them
    const pids = procs.filter((x) => ours(x) && x.startMs >= tail.from && !capped.has(x.pid)).map((x) => ({ pid: x.pid, startMs: x.startMs || 0 }));
    try {
      const raised = pids.length ? await adapter.yieldPriority(false, pids) : [];
      if (raised.length) ev('yield', { on: false, count: raised.length, reason: 'began at the end' });
      if (!raised.length || --tail.scans <= 0) st.yieldTail = null;
    } catch (e) { ev('yield-failed', { error: e.message }, 'error'); }
  };
  const unyield = async (reason) => {
    const from = st.yieldAt;
    st.yieldSeen = new Map();
    st.yieldAt = null;
    const capped = new Set(Object.values(st.throttles).flatMap((t) => t.pids.map((x) => x.pid)));
    const pids = Object.values(st.yielded).filter((x) => !capped.has(x.pid)); // a throttle's own release restores its pids
    if (!Object.keys(st.yielded).length) return;
    try {
      if (pids.length) await adapter.yieldPriority(false, pids);
      st.yielded = {};
      if (from !== null) st.yieldTail = { from, scans: 5 };
      save();
      ev('yield', { on: false, count: pids.length, reason });
    } catch (e) { ev('yield-failed', { error: e.message }, 'error'); }
  };

  // Housekeeping (stale tmp/foreground/session/queue files), then orphan reversal: adopt every
  // recorded throttle, then release it; failures stay recorded.
  const init = async (prevState) => {
    const swept = S.sweep(p, now(), { queueExpiryMs: loadCfg().queueExpiryMs });
    if (swept.total) ev('sweep', swept);
    st.kinds = (prevState && prevState.kinds) || {};
    for (const t of (prevState && prevState.throttles) || []) st.throttles[t.jobId] = t;
    for (const x of (prevState && prevState.yielded) || []) st.yielded[idOf(x)] = x;
    save();
    for (const id of Object.keys(st.throttles)) await release(id, 'orphan');
    if (adapter.yieldPriority) await unyield('orphan');
  };

  // After a helper restart the new helper knows nothing: release every record again (idempotent).
  const reapply = async () => { for (const id of Object.keys(st.throttles)) await release(id, 'helper-restart'); if (adapter.yieldPriority) await unyield('helper-restart'); };

  // #1295: a ready entry whose session ended → start that session once more (resume.js decides).
  // resumedAt is saved BEFORE the spawn: a crash between the two never resumes twice.
  // Out of resumes: say it once instead of dropping the entry silently; it stays for the session's next prompt.
  const capReached = (e, t, cfg) => {
    if (!Runs.isCapped(p, e.sessionId, cfg, t)) return false;
    Q.save(p.queue, { ...e, resumedAt: t });
    ev('session-resume-failed', { id: e.id, session: e.sessionId, why: 'resume-cap' }, 'error');
    notify(cfg, `Claude stopped on ${Runs.projectName(e.cwd)}`, `Continued ${cfg.resume.maxPerSession} times by itself and still not done. Open the session and write a line to go on.`);
    return true;
  };

  const queued = () => reader.readDir(p.queue).map((x) => x.data).filter((e) => e && e.id);

  const resumeEnded = (t, cfg) => {
    for (const e of queued()) {
      if (!R.shouldResume(e, t, cfg, st.liveIds) || Runs.isActive(Runs.readRun(p, e.sessionId), t) || capReached(e, t, cfg)) continue;
      Q.save(p.queue, { ...e, resumedAt: t });
      let r;
      try { r = spawnResume(e, cfg, p); } catch (err) { r = { ok: false, why: err.message }; }
      if (r && r.why === 'already-running') { Q.save(p.queue, e); continue; } // another starter was faster: later
      ev(r && r.ok ? 'session-resume' : 'session-resume-failed', { id: e.id, session: e.sessionId, why: (r && r.why) || undefined }, r && r.ok ? undefined : 'error');
    }
  };

  // #1386: a ready entry whose session lives but is idle and unwaited → wake it once (wokenAt saved before the spawn).
  const wakeIdle = (t, cfg) => {
    for (const e of queued()) {
      if (!e.sessionId || e.status !== 'ready' || e.wokenAt || !st.liveIds.has(e.sessionId) || Runs.isActive(Runs.readRun(p, e.sessionId), t)) continue;
      // The transcript is looked up in every project folder, so only for an entry nothing else rules out (0 = long idle):
      // done for each entry on each tick, it was the governor's main cost (2026-12-30: 14 entries x 1226 folders, 0.6 s CPU per tick).
      const turn = T.readTurn(p, e.sessionId);
      const due = (mtime) => R.shouldWake(e, t, cfg, st.liveIds, turn, T.waiterFresh(p, e.id, t), mtime);
      if (!due(0) || !due(transcriptMtime(e.sessionId)) || capReached(e, t, cfg)) continue;
      // Claim exclusively, then re-read: a second watcher or a removed entry never wakes (or resurrects) it.
      if (!R.claimOnce(path.join(p.home, 'resumed'), `wake-${e.id}`)) continue;
      const cur = Q.list(p.queue).find((x) => x.id === e.id);
      if (!cur || cur.wokenAt) continue;
      Q.save(p.queue, { ...cur, wokenAt: t });
      let r;
      try { r = spawnWake(e, cfg, p); } catch (err) { r = { ok: false, why: err.message }; }
      ev(r && r.ok ? 'session-wake' : 'session-wake-failed', { id: e.id, session: e.sessionId, why: (r && r.why) || undefined }, r && r.ok ? undefined : 'error');
    }
  };

  // No toast while a foreign app holds priority: that app is a game or whatever the user works in, and a
  // toast over it (or one naming it as the culprit) is the disturbance the governor exists to prevent
  // (2026-12-13: "Wardogs is slowing this PC" popped up in the game itself). Logged, never shown.
  const notify = (cfg, title, text) => {
    const quiet = Object.keys((st.prio && st.prio.active) || {}).length > 0;
    const shown = Boolean(cfg.notify) && !quiet;
    ev('notify', { title, shown, ...(quiet && cfg.notify ? { why: 'priority-app' } : {}) });
    return shown ? Promise.resolve(adapter.notify(title, text)).catch(() => null) : null;
  };

  // #1428: a headless run has no thread or chat tools, so its end is a toast here and its report rides the
  // session's next prompt. A game holds the toast back until it is over; a taken-over run needs none.
  const announceRuns = async (t, cfg) => {
    if (Object.keys(st.prio.active || {}).length) return;
    for (const r of Runs.unannounced(p, t, cfg.resume.maxAgeMs)) {
      Runs.patchRun(p, r.sessionId, { notified: true });
      const how = r.code === 0 ? 'A paused session continued by itself and is done.' : 'A paused session continued by itself and stopped early.';
      await notify(cfg, `Claude worked on ${Runs.projectName(r.cwd)}`, `${how} Open it and write a line to get its report.`);
    }
  };
  // #1489: notices of other devops jobs that came while an app had priority.
  const announceHeld = async (t) => {
    if (Object.keys(st.prio.active || {}).length || !Held.waiting(p, t).length) return;
    const n = Held.take(p, t);
    ev('notify', { title: n.title, shown: true, why: 'held-back' });
    await Promise.resolve(adapter.notify(n.title, n.body)).catch(() => null);
  };
  const awaited = (t, cfg) => Held.waiting(p, t).length > 0 || queued().some((e) => R.awaitsResume(e, t, cfg)) 
    || Runs.anyActive(p, t, cfg.resume.maxAgeMs) || Runs.unannounced(p, t, cfg.resume.maxAgeMs).length > 0;

  /**
   * Whose every process of a scan is. Ticks between two scans see the same list, so this is worked out once
   * per scan: sessions alive, Claude's processes, the session each belongs to, the hosts of Claude.
   */
  const attribute = (sm, t) => {
    const { procs } = sm;
    const byPid = new Map(procs.map((x) => [x.pid, x]));

    // Sessions: the hook records the session's claude pid; liveness = that pid alive with the same start.
    const sessions = reader.readDir(p.sessions, true);
    const sessionPids = {};
    let liveSessions = 0;
    const liveIds = new Set(); // a record not (yet) judged dead counts as live: never resume on doubt
    for (const { file, data } of sessions) {
      let c = byPid.get(data.claudePid);
      for (let i = 0; c && !P.isClaudeRoot(c) && i < 10; i++) c = byPid.get(c.ppid); // walk up to the Claude root
      const ok = c && P.isClaudeRoot(c) && (!Number.isFinite(data.claudeStartMs) || Math.abs(c.startMs - data.claudeStartMs) < 2000);
      if (!ok) { if (t - (data.startedAt || 0) > 30000) S.removeFile(file); else if (data.sessionId) liveIds.add(data.sessionId); continue; }
      if (data.sessionId) liveIds.add(data.sessionId);
      if (!Number.isFinite(data.claudeStartMs)) S.writeJson(file, { ...data, claudePid: c.pid, claudeStartMs: c.startMs });
      liveSessions++;
      sessionPids[data.sessionId] = c.pid;
    }
    // What starts with a session (its servers and hooks) is infrastructure, but only its own: with 20 sessions
    // some session always starts, and a browser run begun in those seconds was never throttled (2026-12-29).
    // A later SessionStart (compaction, resume) is no start of the process.
    const startsOf = new Map();
    for (const { data } of sessions) {
      const c = byPid.get(sessionPids[data.sessionId]);
      if (c) startsOf.set(data.sessionId, [c.startMs, ...(data.startedAt - c.startMs < 5 * 60000 ? [data.startedAt] : [])]);
    }

    const scopePid = Number(process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID) || 0; // smoke/test scope: only this tree is Claude's
    const attributed = scopePid ? P.attributedPids(procs, { extraRoots: [scopePid], claudeRoots: false }) : P.attributedPids(procs, { extraRoots: lineage.orphanPids(procs) });
    if (sm.freshProcs) {
      lineage.remember(procs, attributed);
      try { st.owned = SessionProcs.remember(p, procs, (x) => lineage.rootIdOf(x), st.owned); } catch { /* the list of leftovers is then shorter */ }
    }
    const sessionOf = scopePid ? new Map() : P.sessionMap(procs, sessionPids);

    const env = { platform: process.platform, systemRoot: process.env.SystemRoot };
    const os = new Set(procs.filter((x) => P.isOsProcess(x, env)).map((x) => x.pid));
    const keyOf = (x) => P.appKey(x.path, st.lib.roots, st.lib.dirs);
    const hosts = P.hostKeys(procs, keyOf);
    const hostTree = P.hostPids(procs, (x) => os.has(x.pid));
    return { byPid, liveSessions, liveIds, startsOf, attributed, sessionOf, os, keyOf, hosts, hostTree, classes: null, services: null, jobs: null };
  };

  async function tick() {
    const cfg = loadCfg();
    const control = reader.readJson(p.control, {});
    const t = now();
    if (t - st.libAt > 30 * 60000) { st.lib = libs.discover(); st.libAt = t; st.scan = null; }

    const pressed = st.pressure.priority.length > 0 || st.pressure.over.length > 0;
    const busy = Object.keys(st.tracked).length > 0 || pressed;
    // The full process scan only every procScanMs, or at once when a window of a program the last one did not see
    // is in front (a game that just started); ticks in between reuse the last list (system counters stay fresh).
    const unseenFront = Boolean(st.fgPid && st.fgPid !== st.askedFront && st.scan && !st.scan.byPid.has(st.fgPid));
    if (unseenFront) st.askedFront = st.fgPid; // one scan for it, also when the list does not have it
    // While nothing presses and no fullscreen window is in front, half as often is enough.
    const alert = pressed || st.fullscreen;
    const fullScan = !st.prevSample || unseenFront || t - st.procsAt >= (alert ? cfg.procScanMs : cfg.calmScanMs);
    const raw = await adapter.sample({ gpu: Boolean(busy) && (fullScan || alert), procs: fullScan });
    if (fullScan && Array.isArray(raw.procs)) st.procsAt = t;
    const sm = derive(st.prevSample, raw);
    const mayAsk = alert || t - st.askedAt >= 60000; // it starts a program of Git Bash
    if (sm.freshProcs && mayAsk) st.askedAt = t;
    if (sm.freshProcs) sm.procs = await lineage.relink(sm.procs, { ask: mayAsk }); // reused as is until the next full scan
    st.prevSample = sm;
    const procs = sm.procs;
    const budget = P.updateBudget(st.budget, sm.sys, t, cfg);
    const fgPid = (sm.fg && sm.fg.pid) || null;
    st.fullscreen = Boolean(sm.fg && sm.fg.fullscreen && !(st.scan && st.scan.os.has(fgPid))); // the desktop itself is a fullscreen window

    // A calm tick: no new process list, nothing pressed, held back or in front that was not there before. Then
    // no decision below can come out differently, so only the counters are kept.
    const f = cfg.foreign.contendPct;
    if (!sm.freshProcs && st.scan && !pressed && !Object.values(budget.over).some(Boolean) && !(budget.mean.cpu >= f) && !(budget.mean.gpu >= f)
      && !Object.keys(st.throttles).length && !Object.keys(st.yielded).length && fgPid === st.fgPid && Boolean(control.manual) === st.manual) {
      st.budget = budget;
      st.sys = { freeMB: sm.sys.freeMB, totalMB: sm.sys.totalMB, cpuPct: sm.sys.cpuPct, gpuPct: sm.sys.gpuPct };
      return { calm: true, liveSessions: st.liveSessions, jobs: Object.keys(st.tracked).length, throttles: 0, pressure: st.pressure };
    }
    st.fgPid = fgPid;
    st.manual = Boolean(control.manual);

    if (sm.freshProcs) {
      // What devops itself costs, from the list this tick took anyway. A figure never stops the governor.
      try { usage.scan(procs, raw.procsAt || raw.ts, { cores: raw.cores, totalMB: sm.sys.totalMB }); usage.flush(t); } catch (e) { ev('usage-failed', { error: e.message }, 'error'); }
    }
    if (sm.freshProcs || !st.scan) st.scan = attribute(sm, t);
    const { byPid, liveSessions, liveIds, startsOf, attributed, sessionOf } = st.scan;

    const markers = {};
    for (const { file, data } of reader.readDir(path.join(p.inflight, 'local-llm'))) {
      const pid = Number(path.basename(file, '.json'));
      // Clean up markers of gone client processes once their self-loop window passed.
      if (!S.isAlive(pid) && t - (data.endedAt || data.updatedAt || 0) > cfg.selfLoopMs) { S.removeFile(file); continue; }
      (markers['local-llm'] = markers['local-llm'] || []).push(data);
    }
    const activeServices = P.activeServiceNames(cfg.claudeServices, markers, t, cfg.selfLoopMs);

    const services = [...activeServices].sort().join();
    if (!st.scan.classes || st.scan.services !== services) {
      const selfPids = new Set(adapter.selfPids);
      const { os, hosts, hostTree, keyOf } = st.scan;
      const classes = new Map();
      for (const x of procs) {
        let c = P.classify({ ...x, os: os.has(x.pid) }, { selfPids, attributed, sessionStarts: startsOf.get(sessionOf.get(x.pid)), graceMs: cfg.infraGraceMs, activeServices });
        // The app hosting Claude and everything it started (Desktop app, VS Code, terminal): never priority, never learned.
        if (c === 'foreign' && (hostTree.has(x.pid) || (x.path && hosts.has(keyOf(x))))) c = 'host';
        classes.set(x.pid, c);
      }
      Object.assign(st.scan, { classes, services, jobs: P.groupJobs(procs, classes, sm.listening, sessionOf) });
    }
    const { classes, jobs } = st.scan;

    const fgRecs = [];
    for (const { file, data } of reader.readDir(p.foreground)) {
      if (t - (data.startedAt || 0) > cfg.foregroundTtlMs) S.removeFile(file); else fgRecs.push(data);
    }

    const prevTracked = st.tracked;
    const userPids = new Set(procs.filter((x) => attributed.has(x.pid) && P.isUserAppProc(x)).map((x) => x.pid));
    if (sm.fg && attributed.has(sm.fg.pid)) userPids.add(sm.fg.pid);
    st.tracked = P.trackJobs(prevTracked, jobs, t, cfg, { diskBusy: Boolean(st.budget.over && st.budget.over.disk), foreground: fgRecs, userPids });
    for (const [id, j] of Object.entries(st.tracked)) {
      const was = prevTracked[id];
      if (j.heavy && !(was && was.heavy)) ev('job-heavy', { job: id, name: j.name, kind: j.kind, res: j.res, session: j.session });
      else if (j.heavy && was && was.kind !== j.kind) ev('job-kind', { job: id, name: j.name, kind: j.kind });
    }
    for (const [id, j] of Object.entries(prevTracked)) {
      if (st.tracked[id]) continue;
      const kind = j.cmdKind || kindOf(j.cmd);
      if (kind && j.peakMB) st.kinds[kind] = { peakMB: Math.round(Math.max(j.peakMB, ((st.kinds[kind] && st.kinds[kind].peakMB) || 0) * 0.8)) };
    }

    st.budget = budget;
    const learned = { ...reader.readJson(p.learned, {}) };
    const launchers = Object.keys(learned).filter(P.isLauncherKey);
    if (launchers.length) {
      for (const key of launchers) delete learned[key];
      S.writeJson(p.learned, learned);
      ev('unlearned', { apps: launchers });
    }
    const foreign = procs.filter((x) => classes.get(x.pid) === 'foreign');
    const fg = sm.fg && classes.get(sm.fg.pid) === 'foreign' ? sm.fg : null;
    const beforePrio = new Set(st.pressure.priority);
    st.prio = P.updatePriority(st.prio, foreign, t, {
      cfg, libraryRoots: st.lib.roots, libraryDirs: st.lib.dirs, libraryExes: new Set(st.lib.exes.map((e) => e.toLowerCase())),
      learned, manual: Boolean(control.manual), foreground: fg, idleMs: sm.idleMs ?? (sm.fg ? sm.fg.idleMs : undefined), diskPressed: Boolean(st.budget.over.disk),
      sysUse: { cpu: st.budget.mean.cpu, gpu: st.budget.mean.gpu },
      noLearn: new Set([...(cfg.noLearn || []).map((x) => x.toLowerCase()), ...P.serviceNames(cfg.claudeServices)]),
    });
    for (const a of st.prio.newlyLearned) {
      learned[a.key] = { name: a.name, resources: a.resources, learnedAt: a.learnedAt };
      ev('learned', { app: a.key, resources: a.resources });
      S.writeJson(p.learned, learned);
      await notify(cfg, `Claude yields to ${a.name}`, `Claude's heavy jobs now give way to ${a.name}. Wrong? Run: governor not-priority "${a.key}"`);
    }
    const before = st.pressure;
    st.pressure = P.pressureOf(st.prio, st.budget);
    const by = st.prio.allBy || Object.values(st.prio.active)[0] || null;
    if (by !== st.priorityBy) st.priorityAt = t;
    st.priorityBy = by;
    for (const r of st.pressure.priority) if (!before.priority.includes(r)) ev('priority-gained', { resource: r, app: st.prio.active[r], all: st.prio.all || undefined });
    for (const r of before.priority) if (!st.pressure.priority.includes(r)) ev('priority-lost', { resource: r });
    for (const r of st.pressure.over) if (!before.over.includes(r)) ev('budget-over', { resource: r });
    for (const r of before.over) if (!st.pressure.over.includes(r)) ev('budget-ok', { resource: r });
    st.sys = { freeMB: sm.sys.freeMB, totalMB: sm.sys.totalMB, cpuPct: sm.sys.cpuPct, gpuPct: sm.sys.gpuPct };

    await yieldCpu(procs, attributed, userPids, sm.fg && sm.fg.pid, sm.freshProcs);

    // Culprit per pressed resource (state.json → gate message, `governor wait`); a foreign app hogging a
    // resource over budget gets one toast per hour.
    const pressedNow = [...new Set([...st.pressure.priority, ...st.pressure.over])];
    const blame = `${pressedNow}|${JSON.stringify(st.prio.active)}`;
    if (sm.freshProcs || blame !== st.blame) st.culprit = P.culprits(procs, classes, pressedNow, st.prio.active, st.tracked, cfg.heavy.churnPerScan);
    st.blame = blame;
    for (const r of st.pressure.over) {
      const c = st.culprit[r];
      if (!P.isHog(c, r, cfg, sm.sys.totalMB) || t - (st.hogAt[c.name] ?? -Infinity) < 3600000) continue;
      st.hogAt[c.name] = t;
      ev('hog', { resource: r, app: c.name, value: c.value });
      await notify(cfg, `${c.name} is slowing this PC`, `${c.text}. Claude's heavy work waits until it frees up.`);
    }

    // GPU/RAM priority just started: unload the models Claude's local requests loaded.
    if (['gpu', 'ram'].some((r) => st.pressure.priority.includes(r) && !beforePrio.has(r))) {
      const models = [...new Set((markers['local-llm'] || []).flatMap((m) => m.models || []))];
      if (models.length) unload(cfg.ollamaUrl, models).catch(() => {});
    }

    // Prune recorded pids to live (pid, start) pairs: a reused pid is never acted on again.
    for (const tr of Object.values(st.throttles)) {
      tr.pids = tr.pids.filter((x) => { const cur = byPid.get(x.pid); return cur && Math.abs((cur.startMs || 0) - (x.startMs || 0)) < 2000; });
    }

    const current = {};
    for (const [id, tr] of Object.entries(st.throttles)) current[id] = { level: tr.level, resources: tr.resources };
    const { desired, last } = P.plan(st.tracked, current, st.pressure, t, cfg, st.last);
    st.last = last;
    for (const id of Object.keys(st.throttles)) if (!desired[id]) await release(id, st.tracked[id] ? 'relief' : 'job-gone');
    for (const [id, d] of Object.entries(desired)) {
      const j = st.tracked[id];
      if (!j) continue;
      const old = st.throttles[id];
      const pids = old ? [...old.pids] : [];
      for (const x of j.pids) if (!pids.some((o) => o.pid === x.pid)) pids.push(x);
      if (old && !old.failed && old.level === d.level && pids.length === old.pids.length) continue;
      st.throttles[id] = {
        jobId: id, key: sanitize(id), level: d.level, resources: d.resources, kind: j.kind, name: j.name, pids,
        requeue: j.gpu && j.kind === 'generator', by: st.priorityBy, appliedAt: (old && old.appliedAt) || t,
      };
      save(); // BEFORE the OS call
      try { await adapter.apply(st.throttles[id].key, d.level, pids); ev('throttle', { key: st.throttles[id].key, kind: j.kind, name: j.name, resources: d.resources, level: d.level, by: st.priorityBy }); } catch (e) {
        // The record stays (a partial apply must be releasable); `failed` makes the next tick try again.
        st.throttles[id].failed = e.message || 'unknown';
        save();
        // Retried every tick: logged on the first failure and when the reason changes.
        if (!old || old.failed !== st.throttles[id].failed) ev('apply-failed', { key: st.throttles[id].key, error: e.message }, 'error');
      }
      if (d.level >= 2 && !st.throttles[id].failed && !st.notified[id]) st.notified[id] = { pausedAt: t };
    }
    for (const [id, n] of Object.entries(st.notified)) {
      if (!st.throttles[id] || st.throttles[id].level < 2) { delete st.notified[id]; continue; }
      if (!n.sent && t - n.pausedAt >= cfg.starvationMs) { n.sent = true; await notify(cfg, 'Claude job waiting', `${st.throttles[id].name} has been paused for 30 min because of ${P.appLabel(st.priorityBy || 'budget')}.`); }
    }

    // Queue: expire, starvation notice, mark ready only while nothing presses.
    const noPressure = !st.pressure.priority.length && !st.pressure.over.length;
    st.seen = { procs, runningApps: new Set(Object.values(st.prio.apps || {}).filter((a) => a.running).map((a) => a.key)) };
    for (const e of queued()) {
      if (Q.isExpired(e, t, cfg)) { Q.remove(p.queue, e.id); ev('queue-expired', { id: e.id, kind: e.kind }); continue; }
      if (Q.starving(e, t, cfg)) { await notify(cfg, 'Claude command waiting', `"${Q.label(e).slice(0, 60)}" has waited 30 min.`); Q.save(p.queue, { ...e, starvationNotified: true }); }
      else if (noPressure && e.status === 'queued' && Q.pauseOver(e, t, cfg, st.seen)) { Q.save(p.queue, Q.markReady(e, t)); ev('queue-ready', { id: e.id, kind: e.kind }); }
    }
    st.liveIds = liveIds;
    // Several files per entry, and minutes do not matter here: with each process scan.
    if (sm.freshProcs) {
      resumeEnded(t, cfg);
      wakeIdle(t, cfg);
      await announceRuns(t, cfg);
      await announceHeld(t);
      st.awaited = awaited(t, cfg);
    }

    st.liveSessions = liveSessions;
    const active = Object.keys(st.tracked).length || st.pressure.priority.length || st.pressure.over.length || Object.keys(st.throttles).length;
    if (active && t - st.summaryAt >= ((cfg.log && cfg.log.summaryMs) || 60000)) {
      st.summaryAt = t;
      const m = st.budget.mean || {};
      const r1 = (x) => (Number.isFinite(x) ? Math.round(x) : null);
      ev('summary', {
        cpu: r1(m.cpu), gpu: r1(m.gpu), disk: r1(m.disk), diskMs: Number.isFinite(m.diskMs) ? Math.round(m.diskMs * 10) / 10 : null, freeMB: r1(m.freeMB),
        diskTop: procs.filter((x) => (x.iops || 0) >= 50 || (x.ioBps || 0) >= 1048576)
          .sort((a, b) => (b.iops || 0) - (a.iops || 0)).slice(0, 3)
          .map((x) => `${x.name}:${classes.get(x.pid) || '?'}:${Math.round(x.iops || 0)}ops/${Math.round((x.ioBps || 0) / 1048576)}MB`),
        priority: [...new Set(Object.values(st.prio.active || {}))], over: st.pressure.over,
        jobs: Object.keys(st.tracked).length, heavy: Object.values(st.tracked).filter((j) => j.heavy).length, throttled: Object.keys(st.throttles).length,
      });
      logger.flush();
    } else if (!active) st.summaryAt = t;
    saveChanged(t, sm.freshProcs);
    return { liveSessions, jobs: Object.keys(st.tracked).length, throttles: Object.keys(st.throttles).length, pressure: st.pressure };
  }

  // Shutdown: mark pending commands ready only if nothing presses; release all throttles.
  const drain = async () => {
    const t = now();
    usage.flush(t, true);
    const cfg = loadCfg();
    if (!st.pressure.priority.length && !st.pressure.over.length) {
      for (const e of Q.list(p.queue)) if (e.status === 'queued' && !Q.isExpired(e, t, cfg) && Q.pauseOver(e, t, cfg, st.seen)) Q.save(p.queue, Q.markReady(e, t));
      resumeEnded(t, cfg);
    }
    for (const id of Object.keys(st.throttles)) await release(id, 'shutdown');
    if (adapter.yieldPriority) await unyield('shutdown');
  };

  // Stay alive while anything could still need us: a session, a job, a throttle, or a waiting entry whose session
  // this watcher is to resume (bounded by resume.maxAgeMs, #1428: it used to exit under the game and nothing came back). Pressure alone is not
  // enough: with Claude closed there is nothing to yield, and a watcher kept alive by a running game only
  // went on toasting about it (2026-12-13). The next session's gate starts it again.
  const canExit = () => st.liveSessions === 0 && !Object.keys(st.tracked).length && !Object.keys(st.throttles).length && !st.awaited
    && now() - st.startedAt > 60000;

  return { st, init, reapply, tick, drain, save, release, canExit };
}

async function main(argv = process.argv.slice(2)) {
  const { paths: govPaths, loadConfig } = require('./config');
  const { createAdapter } = require('./adapters');
  const p = govPaths();
  const cfg = loadConfig(p);
  const revertOnly = argv.includes('--revert-only') || !cfg.enabled;
  const prevState = S.readState(p);
  if (revertOnly && !(prevState && ((prevState.throttles || []).length || (prevState.yielded || []).length))) return; // nothing to undo
  let logger = null;
  const ev = (name, fields, level) => logger && logger.event(name, fields, level);
  const adapter = createAdapter(process.platform, cfg, { onEvent: (n, f) => ev(n, f, 'error') });
  if (!adapter) return;
  const version = pluginVersion();
  const pid = process.pid;
  const L = require('./log');

  let got = S.acquireLock(p, { pid, version, now: Date.now(), startOf: S.processStart });
  for (let i = 0; i < 40 && !got.ok && got.handover; i++) { await new Promise((r) => setTimeout(r, 500)); got = S.acquireLock(p, { pid, version, now: Date.now(), startOf: S.processStart }); }
  if (!got.ok) return;
  if (prevState && prevState.newer) { S.releaseLock(p, pid); return; }
  logger = L.openRun(p.logs, cfg, { pid });
  ev('start', { version, revertOnly: revertOnly || undefined, platform: process.platform });
  try { await adapter.start(); } catch (e) { ev('helper-failed', { error: e.message }, 'error'); ev('stop', { why: 'helper failed' }); S.releaseLock(p, pid); return; }

  const w = createWatcher({ adapter, p, loadCfg: () => loadConfig(p), now: Date.now, deps: { version, logger } });
  await w.init(prevState);

  let stopping = false;
  const shutdown = async (why) => {
    if (stopping) return; stopping = true;
    await w.drain();
    logger.flush();
    ev('stop', { why });
    await adapter.stop();
    S.releaseLock(p, pid);
    process.exit(0);
  };
  if (revertOnly) return shutdown(cfg.enabled ? 'revert only' : 'disabled');
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const beat = setInterval(() => {
    if (!S.heartbeat(p, pid, version, Date.now())) { ev('stop', { why: 'lock lost' }); adapter.stop().finally(() => process.exit(0)); }
  }, cfg.heartbeatMs);
  beat.unref();

  const reader = S.createReader();
  let skipped = 0; // consecutive ticks skipped by a helper timeout: logged once per streak
  for (;;) {
    const tickStart = Date.now();
    const c = loadConfig(p);
    if (!c.enabled) return shutdown('disabled');
    if (S.handoverRequested(p, version, tickStart, 60000, reader.readJson)) return shutdown('handover to newer version');
    const control = reader.readJson(p.control, {});
    if (control.stopAt > w.st.startedAt) return shutdown('stop requested');
    if (!adapter.alive) {
      ev('helper-restart', {});
      try { await adapter.start(); await w.reapply(); } catch (e) { ev('helper-restart-failed', { error: e.message }, 'error'); }
    }
    try {
      await w.tick();
      if (skipped) { ev('tick-resumed', { skipped }); skipped = 0; }
    } catch (e) {
      if (/helper \w+ timeout|helper not running|helper exited/.test(String(e && e.message))) { if (!skipped++) ev('tick-skipped', { why: e.message }, 'error'); } else ev('tick-error', { error: e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e) }, 'error');
    }
    if (w.canExit()) return shutdown('no session and no Claude job left');
    const idle = !Object.keys(w.st.tracked).length && !w.st.pressure.priority.length && !w.st.pressure.over.length;
    const calm = !w.st.pressure.priority.length && !w.st.pressure.over.length && !w.st.fullscreen;
    await new Promise((r) => setTimeout(r, Math.max(250, (idle ? c.idleTickMs : calm ? c.calmTickMs : c.tickMs) - (Date.now() - tickStart))));
  }
}

if (require.main === module) {
  // It outlives the session that started it: on Windows a process holds its working directory, so staying in
  // that session's worktree would keep the folder from being removed.
  try { process.chdir(require('os').homedir()); } catch { /* stay */ }
  main().catch((e) => { try { const { paths } = require('./config'); require('./log').hookLogger(paths(), null, 'watcher').event('fatal', { error: e.message }, 'error'); } catch {} process.exit(1); });
}

module.exports = { createWatcher, main, sanitize };
