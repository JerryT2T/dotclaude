const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWatcher } = require('./watcher');
const { createFakeAdapter } = require('./adapters/fake');
const { paths, loadConfig, DEFAULTS, merge } = require('./config');
const S = require('./state');

const CLAUDE = 'C:\\Users\\a\\AppData\\Roaming\\Claude\\claude-code\\2\\x\\claude.exe';
let dir;
let p;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'govw-')); p = paths(dir); fs.mkdirSync(p.home, { recursive: true }); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// Fast config so "heavy" and relax happen within a few synthetic ticks.
function writeCfg(over = {}) {
  fs.writeFileSync(p.config, JSON.stringify(merge({ notify: false, heavy: { cpuPct: 5, sustainMs: 4000, generatorMs: 10000 }, budget: { relaxMs: 4000 } }, over)));
}
const cfg = () => loadConfig(p);

function sample(ts, procs, sys = {}) {
  return { ts, cores: 8, procs, sys: { cpuPct: 10, gpuPct: 0, freeMB: 20000, totalMB: 32768, pagesPerSec: 0, diskQueue: 0, ...sys }, fg: null, listening: [], jobPids: {} };
}
const claudeProc = (o = {}) => ({ pid: 100, ppid: 1, name: 'claude.exe', path: CLAUDE, cmd: '', startMs: 0, cpuPct: 0, gpuPct: 0, memMB: 0, ...o });
const busy = (o = {}) => ({ pid: 200, ppid: 100, name: 'node.exe', path: 'C:\\x\\node.exe', cmd: 'node build', startMs: 1000, cpuPct: 80, gpuPct: 0, memMB: 300, ...o });

function mkWatcher(adapter, clock) {
  writeCfg();
  return createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', log: () => {} } });
}

describe('watcher tick with a fake adapter', () => {
  it('throttles a heavy Claude job under manual priority, records before applying, releases when priority ends', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])] });
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 8000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    const applied = adapter.calls.filter((c) => c[0] === 'apply');
    expect(applied.length).toBeGreaterThan(0);
    const rec = S.readState(p).throttles;
    expect(rec.length).toBe(1);
    expect(rec[0].pids.map((x) => x.pid)).toContain(200);
    // Record is written in state before the apply call returns (apply pushed only once recorded).
    fs.writeFileSync(p.control, JSON.stringify({ manual: false, at: -1 }));
    for (clock.t = 10000; clock.t <= 60000; clock.t += 4000) { adapter.samples = [sample(clock.t, [claudeProc(), busy({ cpuPct: 1 })])]; await w.tick(); }
    expect(adapter.calls.some((c) => c[0] === 'release')).toBe(true);
    expect(S.readState(p).throttles.length).toBe(0);
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('orphan reversal on init: releases every throttle a previous watcher recorded', async () => {
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc()])] });
    const w = mkWatcher(adapter, { t: 0 });
    await w.init({ throttles: [{ jobId: '200@1000', key: '200-1000', pids: [{ pid: 200, startMs: 1000 }] }, { jobId: '201@1', key: '201-1', pids: [{ pid: 201, startMs: 1 }] }] });
    const released = adapter.calls.filter((c) => c[0] === 'release').map((c) => c[1]);
    expect(released.sort()).toEqual(['200-1000', '201-1']);
    expect(S.readState(p).throttles).toEqual([]);
  });

  it('releases a throttle when its job disappears (never just drops the record)', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 8000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    expect(Object.keys(w.st.throttles).length).toBe(1);
    clock.t = 10000; adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); // job gone
    expect(adapter.calls.some((c) => c[0] === 'release')).toBe(true);
    expect(Object.keys(w.st.throttles).length).toBe(0);
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('a failed release keeps the record for the next start', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])], failRelease: () => true });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 8000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    clock.t = 10000; adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick();
    expect(adapter.calls.some((c) => c[0] === 'release')).toBe(true);
    expect(Object.keys(w.st.throttles).length).toBe(1); // kept
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('R6: resolves the session from the recorded pid (walking up to the Claude root) and expires it when gone', async () => {
    const clock = { t: 0 };
    S.writeJson(path.join(p.sessions, 's1.json'), { sessionId: 's1', claudePid: 150, startedAt: 0 });
    const shell = { pid: 150, ppid: 100, name: 'bash.exe', path: 'x', cmd: '', startMs: 10, cpuPct: 0 };
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), shell])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    expect((await w.tick()).liveSessions).toBe(1);
    expect(S.readJson(path.join(p.sessions, 's1.json')).claudePid).toBe(100);
    clock.t = 40000; adapter.samples = [sample(40000, [])];
    expect((await w.tick()).liveSessions).toBe(0);
    expect(fs.existsSync(path.join(p.sessions, 's1.json'))).toBe(false);
  });

  it('a failed apply is retried until it succeeds, then left alone', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])] });
    let fail = true;
    let attempts = 0;
    const apply = adapter.apply;
    adapter.apply = async (...a) => { attempts++; if (fail) throw new Error('apply failed'); return apply(...a); };
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    const run = async (from, to) => {
      for (clock.t = from; clock.t <= to; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    };
    await run(0, 16000);
    expect(attempts).toBeGreaterThan(1);
    expect(S.readState(p).throttles.length).toBe(1); // kept: a partial apply must stay releasable
    fail = false;
    await run(18000, 18000);
    expect(adapter.calls.filter((c) => c[0] === 'apply').length).toBe(1);
    const applied = attempts;
    await run(20000, 24000);
    expect(attempts).toBe(applied);
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('a failing apply is logged once, and again only when the reason changes', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])] });
    let reason = 'access denied';
    let attempts = 0;
    adapter.apply = async () => { attempts++; throw new Error(reason); };
    const logged = [];
    writeCfg();
    const logger = { event: (name, f) => { if (name === 'apply-failed') logged.push(f.error); }, flush() {} };
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0', logger } });
    await w.init(null);
    for (clock.t = 0; clock.t <= 30000; clock.t += 2000) {
      if (clock.t > 16000) reason = 'no such process';
      adapter.samples = [sample(clock.t, [claudeProc(), busy()])];
      await w.tick();
    }
    expect(attempts).toBeGreaterThan(3);
    expect(logged).toEqual(['access denied', 'no such process']);
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('R3: a failed orphan revert keeps the record (carried into the throttles), retried on reapply', async () => {
    let fail = true;
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc()])], failRelease: () => fail });
    const w = mkWatcher(adapter, { t: 0 });
    await w.init({ throttles: [{ jobId: '200@1000', key: '200-1000', level: 2, resources: ['cpu'], pids: [{ pid: 200, startMs: 1000 }] }] });
    expect(Object.keys(w.st.throttles)).toEqual(['200@1000']);
    expect(S.readState(p).throttles.length).toBe(1);
    await w.reapply(); // helper restart, still failing
    expect(Object.keys(w.st.throttles)).toEqual(['200@1000']);
    fail = false;
    await w.reapply();
    expect(Object.keys(w.st.throttles)).toEqual([]);
  });

  it('R5: a reused pid is pruned from a throttle record and never released by identity again', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    const child = { pid: 201, ppid: 200, name: 'node.exe', path: 'C:/x/node.exe', cmd: '', startMs: 1500, cpuPct: 40, memMB: 10 };
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy(), child])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 8000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy(), child])]; await w.tick(); }
    expect(w.st.throttles['200@1000'].pids.map((x) => x.pid).sort()).toEqual([200, 201]);
    // pid 201 exits and the OS reuses it for an unrelated, later process
    clock.t = 10000; adapter.samples = [sample(clock.t, [claudeProc(), busy(), { ...child, ppid: 999, startMs: 99999 }])]; await w.tick();
    expect(w.st.throttles['200@1000'].pids.map((x) => x.pid)).toEqual([200]);
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
  });

  it('R2: the app hosting Claude (Desktop Claude.exe chain) never gets priority, even under GPU load in the foreground', async () => {
    const clock = { t: 0 };
    const DESK = 'C:/Program Files/WindowsApps/Claude_2.19675.0.0_x64__pzs8/app/Claude.exe';
    const procs = [
      { pid: 13716, ppid: 9028, name: 'Claude.exe', path: DESK, cmd: '"Claude.exe"', startMs: 0, cpuPct: 1 },
      { pid: 15080, ppid: 13716, name: 'Claude.exe', path: DESK, cmd: 'Claude.exe --type=gpu-process', startMs: 5, cpuPct: 30, gpuPct: 60 },
      { ...claudeProc({ pid: 28064, ppid: 13716, startMs: 100 }) },
    ];
    const adapter = createFakeAdapter({ samples: [{ ...sample(0, procs), fg: { pid: 15080, fullscreen: true, idleMs: 0 } }] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 70000; clock.t += 5000) { adapter.samples = [{ ...sample(clock.t, procs), fg: { pid: 15080, fullscreen: true, idleMs: 0 } }]; await w.tick(); }
    expect(w.st.pressure.priority).toEqual([]);
    expect(fs.existsSync(p.learned)).toBe(false);
  });

  it('R6: pressure alone keeps no watcher alive once Claude is closed (2026-12-13)', async () => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    const adapter = createFakeAdapter({ samples: [sample(0, [])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    clock.t = 30000; await w.tick();
    expect(w.canExit()).toBe(false); // the first minute always stays
    clock.t = 120000; await w.tick();
    expect(w.st.pressure.priority.length).toBeGreaterThan(0);
    expect(w.canExit()).toBe(true);
  });

  it('no toast while a foreign app holds priority; the same toast shows once it is gone (2026-12-13)', async () => {
    const Q = require('./queue');
    const run = async (manual) => {
      for (const f of fs.existsSync(p.queue) ? fs.readdirSync(p.queue) : []) fs.rmSync(path.join(p.queue, f));
      const clock = { t: 0 };
      writeCfg({ notify: true });
      fs.writeFileSync(p.control, JSON.stringify({ manual, at: -1 }));
      fs.mkdirSync(p.queue, { recursive: true });
      Q.save(p.queue, { id: 'q1', command: 'npm test', cwd: 'C:/x', status: 'queued', created_at: 0 });
      const adapter = createFakeAdapter({ samples: [] });
      const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', log: () => {} } });
      await w.init(null);
      clock.t = 31 * 60000; adapter.samples = [sample(clock.t, [])]; await w.tick();
      return adapter.calls.filter((c) => c[0] === 'notify').length;
    };
    expect(await run(true)).toBe(0);
    expect(await run(false)).toBe(1);
  });

  it('self-check: `priority on` after an earlier `stop` never shuts a running watcher down (separate stopAt)', () => {
    const { run } = require('./cli');
    const prev = process.env.DOTCLAUDE_GOVERNOR_HOME;
    process.env.DOTCLAUDE_GOVERNOR_HOME = dir;
    try {
      run(['stop'], () => {});
      const startedAt = Date.now() + 5;
      const until = Date.now() + 10; while (Date.now() < until) { /* move the clock */ }
      run(['priority', 'on'], () => {});
      const c = S.readJson(p.control, {});
      expect(c.manual).toBe(true);
      expect(c.stopAt > startedAt).toBe(false); // the watcher compares stopAt with its own start
    } finally { if (prev === undefined) delete process.env.DOTCLAUDE_GOVERNOR_HOME; else process.env.DOTCLAUDE_GOVERNOR_HOME = prev; }
  });

  it('notify:false logs but never calls the adapter notify', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: dir, now: 0 }));
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 })); // pressure → stays queued → starves
    const adapter = createFakeAdapter({ samples: [sample(0, [])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    clock.t = 31 * 60000; await w.tick();
    expect(adapter.calls.some((c) => c[0] === 'notify')).toBe(false);
    expect(Q.list(p.queue)[0].starvationNotified).toBe(true);
    expect(Q.list(p.queue)[0].status).toBe('queued'); // R10: never marked ready under pressure
  });

  it('B: a cap is lifted by relief (reason relief) once its resource is no longer pressed, while the job still runs', async () => {
    const clock = { t: 0 };
    const events = [];
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID = '100';
    writeCfg();
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc(), busy()])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', logger: { event: (n, f) => events.push([n, f]), flush() {} } } });
    await w.init(null);
    for (clock.t = 0; clock.t <= 8000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    expect(Object.keys(w.st.throttles).length).toBe(1);
    fs.writeFileSync(p.control, JSON.stringify({ manual: false, at: -1 }));
    for (clock.t = 10000; clock.t <= 20000; clock.t += 2000) { adapter.samples = [sample(clock.t, [claudeProc(), busy()])]; await w.tick(); }
    delete process.env.DOTCLAUDE_GOVERNOR_SCOPE_PID;
    expect(Object.keys(w.st.throttles).length).toBe(0);
    expect(events.find((e) => e[0] === 'release')[1].reason).toBe('relief');
  });

  it('A: a dev server the Desktop app started (no Claude CLI involved) and git never get priority', async () => {
    const DESK = 'C:\\Program Files\\WindowsApps\\Claude_2.26454.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe';
    const procs = [
      { pid: 10, ppid: 1, name: 'Claude.exe', path: DESK, cmd: '', startMs: 10, cpuPct: 1, gpuPct: 0, memMB: 100 },
      { pid: 11, ppid: 10, name: 'esbuild.exe', path: 'C:\\p\\node_modules\\@esbuild\\win32-x64\\esbuild.exe', cmd: '', startMs: 20, cpuPct: 70, gpuPct: 0, memMB: 100 },
      { pid: 12, ppid: 1, name: 'git.exe', path: 'C:\\Program Files\\Git\\cmd\\git.exe', cmd: 'git status', startMs: 30, cpuPct: 70, gpuPct: 0, memMB: 50 },
    ];
    const clock = { t: 0 };
    const adapter = createFakeAdapter({ samples: [] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (const fgPid of [10, 11, 12]) {
      adapter.samples = [{ ...sample(clock.t, procs, { cpuPct: 95 }), fg: { pid: fgPid, fullscreen: false, idleMs: 100 } }];
      await w.tick();
      expect([fgPid, S.readState(p).pressure.priority]).toEqual([fgPid, []]);
      clock.t += 3000;
    }
  });

  it('a learned game in front without input for 30 min lets deferred work run (#1464)', async () => {
    const Q = require('./queue');
    fs.writeFileSync(p.learned, JSON.stringify({ 'c:/games/foo': { name: 'Foo', resources: ['cpu', 'gpu', 'disk'] } }));
    fs.mkdirSync(p.queue, { recursive: true });
    const game = { pid: 50, ppid: 1, name: 'g.exe', path: 'C:\\Games\\Foo\\g.exe', cmd: '', startMs: 5, cpuPct: 20, gpuPct: 60, memMB: 500 };
    const clock = { t: 0 };
    const adapter = createFakeAdapter({ samples: [] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    Q.save(p.queue, { id: 'q1', command: 'npx tsc --noEmit', cwd: 'C:/x', status: 'queued', created_at: 0 });
    const tick = async (idleMs) => { adapter.samples = [{ ...sample(clock.t, [game]), fg: { pid: 50, fullscreen: true, idleMs } }]; await w.tick(); clock.t += 3000; };
    for (let i = 0; i < 4; i++) await tick(60000);
    expect(w.st.pressure.priority).toContain('gpu');
    for (let i = 0; i < 4; i++) await tick(cfg().foreign.awayMs + 1);
    expect(w.st.pressure.priority).toEqual([]);
    expect(Q.list(p.queue).find((x) => x.id === 'q1').status).toBe('ready');
    for (let i = 0; i < 3; i++) { adapter.samples = [{ ...sample(clock.t, [game]), fg: null, idleMs: 2 * cfg().foreign.awayMs }]; await w.tick(); clock.t += 3000; }
    expect(w.st.pressure.priority).toEqual([]); // the lock screen took the front
    await tick(100);
    expect(w.st.pressure.priority).toContain('gpu');
  });

  it('a backup notice waits for the game and comes once; a shutdown notice comes at once (#1489)', async () => {
    const { notify, dismiss } = require('../lib/desktop-notify');
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    const adapter = createFakeAdapter({ samples: [] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    const tick = async () => { clock.t += 10000; adapter.samples = [sample(clock.t, [])]; await w.tick(); };
    await tick();
    const shown = [];
    const io = () => ({ governor: p, hold: { now: clock.t, alive: () => true }, run: (_c, _a, o) => { shown.push(o && o.env ? o.env.DEVOPS_NOTIFY_BODY : ''); return { status: 0 }; }, platform: 'win32' });
    expect(notify({ title: 'Home-Backup', body: 'alt' }, io())).toBe(true);
    expect(notify({ title: 'Home-Backup', body: 'neu' }, io())).toBe(true);
    notify({ title: 'Update', body: 'da' }, io());
    dismiss('Update', io());
    expect(shown).toEqual([]);
    notify({ title: 'PC', body: 'geht gleich aus', urgent: true }, io());
    expect(shown).toEqual(['geht gleich aus']);
    await tick();
    const toasts = () => adapter.calls.filter((c) => c[0] === 'notify');
    expect(toasts()).toEqual([]);
    fs.writeFileSync(p.control, JSON.stringify({ manual: false, at: -1 }));
    await tick(); await tick(); await tick();
    expect(toasts().map((c) => c.slice(1))).toEqual([['Home-Backup', 'neu']]);
    notify({ title: 'Home-Backup', body: 'ohne Spiel' }, io());
    expect(shown).toEqual(['geht gleich aus', 'ohne Spiel']);
  });

  it('a learned launcher is dropped, and an open one lets deferred work run (#1483)', async () => {
    const Q = require('./queue');
    fs.writeFileSync(p.learned, JSON.stringify({ 'c:/programdata/wargaming.net/gamecenter': { name: 'gamecenter', resources: ['cpu', 'gpu', 'disk'] }, 'c:/games/foo': { name: 'Foo', resources: ['gpu'] } }));
    fs.mkdirSync(p.queue, { recursive: true });
    const wgc = { pid: 50, ppid: 1, name: 'wgc.exe', path: 'C:\\ProgramData\\Wargaming.net\\GameCenter\\wgc.exe', cmd: '', startMs: 5, cpuPct: 5, gpuPct: 60, memMB: 500 };
    const clock = { t: 0 };
    const adapter = createFakeAdapter({ samples: [] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    Q.save(p.queue, { id: 'q1', command: 'npx tsc --noEmit', cwd: 'C:/x', status: 'queued', created_at: 0 });
    for (let i = 0; i < 25; i++) { adapter.samples = [{ ...sample(clock.t, [wgc]), fg: { pid: 50, fullscreen: false, idleMs: 100 } }]; await w.tick(); clock.t += 3000; }
    expect(w.st.pressure.priority).toEqual([]);
    expect(Q.list(p.queue).find((x) => x.id === 'q1').status).toBe('ready');
    expect(Object.keys(JSON.parse(fs.readFileSync(p.learned, 'utf8')))).toEqual(['c:/games/foo']);
  });

  it('E/F: persists the culprit of a pressed resource and toasts a foreign hog at most once per hour', async () => {
    const clock = { t: 0 };
    writeCfg({ notify: true });
    const hog = { pid: 300, ppid: 1, name: 'OneDrive.Sync.Service.exe', path: 'C:\\Program Files\\Microsoft OneDrive\\OneDrive.Sync.Service.exe', cmd: '', startMs: 5, cpuPct: 1, gpuPct: 0, memMB: 33 * 1024 };
    const adapter = createFakeAdapter({ samples: [] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0' } });
    await w.init(null);
    for (clock.t = 0; clock.t <= 40 * 60000; clock.t += 10 * 60000) { adapter.samples = [sample(clock.t, [hog], { freeMB: 1000 })]; await w.tick(); }
    expect(S.readState(p).culprit.ram).toMatchObject({ name: 'OneDrive.Sync.Service.exe', cls: 'foreign' });
    expect(adapter.calls.filter((c) => c[0] === 'notify').length).toBe(1);
    clock.t = 61 * 60000;
    adapter.samples = [sample(clock.t, [hog], { freeMB: 1000 })];
    await w.tick();
    expect(adapter.calls.filter((c) => c[0] === 'notify').length).toBe(2);
    expect(adapter.calls.find((c) => c[0] === 'notify')[2]).toMatch(/RAM: OneDrive\.Sync\.Service\.exe 33\.0 GB/);
  });

  it('G: sweeps stale tmp, foreground and dead-session files on start', async () => {
    const old = (f) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}'); const s = (Date.now() - 2 * 3600000) / 1000; fs.utimesSync(f, s, s); };
    old(path.join(p.foreground, 'a.json.1.x.tmp'));
    old(path.join(p.home, 'state.json.2.y.tmp'));
    fs.writeFileSync(path.join(p.foreground, 'b.json'), JSON.stringify({ startedAt: 0 }));
    fs.writeFileSync(path.join(p.foreground, 'fresh.json.3.z.tmp'), '{}');
    fs.mkdirSync(p.sessions, { recursive: true });
    fs.writeFileSync(path.join(p.sessions, 'dead.json'), JSON.stringify({ sessionId: 'dead', claudePid: 999999, startedAt: 0 }));
    const w = mkWatcher(createFakeAdapter({ samples: [sample(0, [])] }), { t: Date.now() });
    await w.init(null);
    expect(fs.readdirSync(p.foreground)).toEqual(['fresh.json.3.z.tmp']);
    expect(fs.existsSync(path.join(p.home, 'state.json.2.y.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(p.sessions, 'dead.json'))).toBe(false);
  });

  it.each([[true, 3], [false, 2]])('D: asks for the full process list every procScanMs under pressure (%s), else half as often; system counters every tick', async (manual, scans) => {
    const clock = { t: 0 };
    fs.writeFileSync(p.control, JSON.stringify({ manual, at: -1 }));
    const adapter = createFakeAdapter({ samples: [] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    for (clock.t = 0; clock.t <= 30000; clock.t += 3000) { adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); }
    const asks = adapter.calls.filter((c) => c[0] === 'sample').map((c) => c[1].procs);
    expect([asks.length, asks.filter(Boolean).length]).toEqual([11, scans]); // full scans at 0, 15 s, 30 s
  });

  it('marks deferred commands ready when no pressure, and drains them on shutdown', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: dir, now: 0 }));
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc()])] });
    const w = mkWatcher(adapter, clock);
    await w.init(null);
    await w.tick();
    expect(Q.list(p.queue)[0].status).toBe('ready');
  });

  // #1295 Beweis: an entry marked ready while its session is not live resumes that session once
  // (injected spawn, prompt names the command), and never while the session is still live.
  it('resumes the session that ended while its command waited: once, never while it is live', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    S.writeJson(path.join(p.sessions, 's1.json'), { sessionId: 's1', claudePid: 100, startedAt: 0 });
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: dir, sessionId: 's1', registered: true, now: 0 }));
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 })); // a priority app presses
    const spawned = [];
    writeCfg();
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc()])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: (e) => { spawned.push(e); return { ok: true }; } } });
    await w.init(null);
    await w.tick();
    fs.writeFileSync(p.control, JSON.stringify({ manual: false, at: -1 })); // the game closes, the session still lives
    for (clock.t = 3000; clock.t <= 9000; clock.t += 3000) { adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); }
    expect(Q.list(p.queue)[0].status).toBe('ready');
    expect(spawned).toEqual([]); // live session: the next prompt picks it up, no resume
    clock.t = 60000; adapter.samples = [sample(clock.t, [])]; await w.tick(); // the session process is gone
    clock.t = 63000; await w.tick();
    expect(spawned.length).toBe(1);
    expect(spawned[0]).toMatchObject({ sessionId: 's1', command: 'npm test' });
    expect(Q.list(p.queue)[0].resumedAt).toBe(60000);
  });

  it('never resumes a session the governor never saw registered', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: dir, sessionId: 'ghost', registered: false, now: 0 }));
    const spawned = [];
    writeCfg();
    const adapter = createFakeAdapter({ samples: [sample(0, [])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: (e) => { spawned.push(e); return { ok: true }; } } });
    await w.init(null);
    await w.tick();
    expect(Q.list(p.queue)[0].status).toBe('ready');
    expect(spawned).toEqual([]);
  });
  // #1386 Beweis: ready + live session + idle turn + no waiter -> woken once within grace; a running turn is left alone.
  it('wakes a live idle session once, leaves a running turn alone, ignores an unknown session', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    const T = require('./turn');
    S.writeJson(path.join(p.sessions, 'idle.json'), { sessionId: 'idle', claudePid: 100, startedAt: 0 });
    S.writeJson(path.join(p.sessions, 'busy.json'), { sessionId: 'busy', claudePid: 100, startedAt: 0 });
    for (const id of ['idle', 'busy', 'ghost']) Q.save(p.queue, Q.newEntry({ command: `cmd-${id}`, cwd: dir, sessionId: id, registered: true, now: 0 }));
    T.markTurn(p, 'idle', false, 0);
    T.markTurn(p, 'busy', true, 0);
    const woken = [];
    const tm = { idle: 0 };
    const looked = [];
    writeCfg();
    const adapter = createFakeAdapter({ samples: [sample(0, [claudeProc()])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: () => ({ ok: true }), spawnWake: (e) => { woken.push(e.sessionId); return { ok: true }; }, transcriptMtime: (id) => { looked.push(id); return id === 'idle' ? tm.idle : 0; } } });
    await w.init(null);
    await w.tick(); // entries turn ready at t=0
    expect(woken).toEqual([]); // inside the grace
    for (clock.t = 60000; clock.t <= 290000; clock.t += 60000) { adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); }
    expect(woken).toEqual([]); // still inside the 5 min grace
    expect(looked).toEqual([]); // the lookup reads every project folder: never for an entry that is not due
    tm.idle = 290000; // idle flag is old, but the transcript was just touched (another Stop hook continued the turn)
    for (clock.t = 300000; clock.t <= 400000; clock.t += 50000) { adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); }
    expect(woken).toEqual([]);
    tm.idle = 0;
    for (clock.t = 450000; clock.t <= 480000; clock.t += 30000) { adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick(); }
    expect(woken).toEqual(['idle']);
    expect([...new Set(looked)]).toEqual(['idle']); // nor for a running turn or an unknown session
    expect(Q.list(p.queue).find((e) => e.sessionId === 'idle').wokenAt).toBeGreaterThan(0);
    clock.t = 600000; adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick();
    expect(woken).toEqual(['idle']); // second scan: not again
    // claim file exists: an entry that lost its wokenAt (re-created) is not woken a second time
    const e = Q.list(p.queue).find((x) => x.sessionId === 'idle');
    Q.save(p.queue, { ...e, wokenAt: undefined });
    clock.t = 660000; adapter.samples = [sample(clock.t, [claudeProc()])]; await w.tick();
    expect(woken).toEqual(['idle']);
  });

  // #1428 Beweis: a pause without a command, whose session ended under the game, is continued once the game is gone.
  it('continues a paused session after the game closed: the watcher waits for it, resumes once, never for a running game', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    Q.save(p.queue, Q.newPause({ note: 'render the video', reason: 'game', untilExit: 'g.exe', cwd: dir, sessionId: 's1', registered: true, now: 0 }));
    const spawned = [];
    writeCfg();
    const game = { pid: 50, ppid: 1, name: 'g.exe', path: 'C:\\Games\\Foo\\g.exe', cmd: '', startMs: 0, cpuPct: 0, gpuPct: 0, memMB: 0 };
    const adapter = createFakeAdapter({ samples: [] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: (e) => { spawned.push(e); return { ok: true }; } } });
    await w.init(null);
    for (clock.t = 0; clock.t <= 300000; clock.t += 60000) { adapter.samples = [sample(clock.t, [game])]; await w.tick(); }
    expect(Q.list(p.queue)[0].status).toBe('queued'); // the game idles below every threshold and still runs
    expect(w.canExit()).toBe(false); // no session left, but this one is owed a resume
    await w.drain(); // a handover to a newer watcher must not release it either
    expect(Q.list(p.queue)[0].status).toBe('queued');
    for (; clock.t <= 480000; clock.t += 60000) { adapter.samples = [sample(clock.t, [{ ...game, pid: 9, name: 'other.exe', path: 'C:\\x\\other.exe' }])]; await w.tick(); }
    expect(spawned.map((e) => e.note)).toEqual(['render the video']);
    expect(w.canExit()).toBe(true);
  });

  it('two ready entries of one session wait for its one run; the end of the run shows one toast, held back under priority', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    const Runs = require('./runs');
    writeCfg({ notify: true });
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: dir, sessionId: 's1', registered: true, now: 0 }));
    Q.save(p.queue, Q.newEntry({ command: 'npm run lint', cwd: dir, sessionId: 's1', registered: true, now: 0 }));
    const spawned = [];
    const adapter = createFakeAdapter({ samples: [sample(0, [])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: (e) => {
      spawned.push(e.command);
      Runs.claimRun(p, { sessionId: 's1', cwd: 'P:/x/demo/.claude/worktrees/a-b' }, cfg(), clock.t);
      Runs.patchRun(p, 's1', { pid: process.pid });
      return { ok: true };
    } } });
    await w.init(null);
    await w.tick();
    clock.t = 90000; await w.tick();
    expect(spawned.length).toBe(1);
    expect(w.canExit()).toBe(false); // the run it started still works: its end is this watcher's to record
    expect(Q.list(p.queue).filter((e) => e.resumedAt !== undefined).length).toBe(1); // the other one is not used up
    Runs.endRun(p, 's1', 0, clock.t);
    Q.list(p.queue).forEach((e) => Q.remove(p.queue, e.id));
    fs.writeFileSync(p.control, JSON.stringify({ manual: true, at: -1 }));
    clock.t = 93000; await w.tick();
    const toasts = () => adapter.calls.filter((c) => c[0] === 'notify');
    expect(toasts()).toEqual([]);
    fs.writeFileSync(p.control, JSON.stringify({ manual: false, at: -1 }));
    for (clock.t = 96000; clock.t <= 102000; clock.t += 3000) await w.tick();
    expect(toasts().length).toBe(1);
    expect(JSON.stringify(toasts()[0])).toContain('worked on demo');
    expect(w.canExit()).toBe(true);
  });

  it('a session out of resumes is named once instead of being dropped silently', async () => {
    const clock = { t: 0 };
    const Q = require('./queue');
    const Runs = require('./runs');
    writeCfg({ notify: true });
    for (const t of [-3, -2, -1]) { Runs.claimRun(p, { sessionId: 's1', capped: true }, cfg(), t, () => false); Runs.endRun(p, 's1', t, t, 0); }
    Runs.patchRun(p, 's1', { notified: true });
    Q.save(p.queue, Q.newEntry({ command: 'npm test', cwd: 'P:/x/demo', sessionId: 's1', registered: true, now: 0 }));
    const spawned = [];
    const adapter = createFakeAdapter({ samples: [sample(0, [])] });
    const w = createWatcher({ adapter, p, loadCfg: cfg, now: () => clock.t, deps: { version: '0.246.0', spawnResume: () => { spawned.push(1); return { ok: true }; } } });
    await w.init(null);
    for (clock.t = 1000; clock.t <= 7000; clock.t += 3000) await w.tick();
    expect(spawned).toEqual([]);
    expect(adapter.calls.filter((c) => c[0] === 'notify').length).toBe(1);
    expect(Q.list(p.queue)[0].status).toBe('ready'); // the next prompt of the session still gets it
  });
});
