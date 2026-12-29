const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWatcher } = require('./watcher');
const { createFakeAdapter } = require('./adapters/fake');
const { paths, loadConfig } = require('./config');
const { parseMsysTable, msysRoots, createLineage } = require('./lineage');
const P = require('./policy');
const S = require('./state');

const GIT = 'C:\\Program Files\\Git';
const CLAUDE = { pid: 100, ppid: 1, name: 'claude.exe', path: 'C:\\x\\claude-code\\2\\claude.exe', cmd: '', startMs: 1000 };
const SHELL = { pid: 24304, ppid: 100, name: 'bash.exe', path: `${GIT}\\usr\\bin\\bash.exe`, cmd: 'bash -c "npm run check | tail"', startMs: 5000 };
// As measured on 2026-12-29: Windows names 49000 as the parent, a stub that is gone.
const NPM = { pid: 28980, ppid: 49000, name: 'bash.exe', path: `${GIT}\\usr\\bin\\bash.exe`, cmd: 'bash "/c/Program Files/nodejs/npm" run check', startMs: 6000 };
const VITEST = { pid: 36344, ppid: 28980, name: 'node.exe', path: 'C:\\n\\node.exe', cmd: 'node vitest.mjs run', startMs: 7000 };
const GAME = { pid: 16892, ppid: 39124, name: 'WardogsClient-Win64-Shipping.exe', path: 'D:\\games\\wardogs\\WardogsClient-Win64-Shipping.exe', cmd: '', startMs: 500 };
const TABLE = `      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND
    50816       1   50816      24304  ?         197609 14:37:57 /usr/bin/bash
S   50819   50816   50816      28980  ?         197609 14:37:58 /usr/bin/bash
    40003   39971   39971      13440  ?         197609 12:54:03 /usr/bin/bash
`;

describe('parent links Windows has lost', () => {
  it('reads the MSYS table, also with a status letter and a parent that is gone', () => {
    expect([...parseMsysTable(TABLE)]).toEqual([[28980, 24304]]);
    expect(parseMsysTable('')).toEqual(new Map());
    expect(msysRoots([SHELL, NPM, VITEST])).toEqual([GIT]);
  });

  it('a run started by Git Bash belongs to the Claude session that started it', async () => {
    const procs = [CLAUDE, SHELL, NPM, VITEST, GAME];
    expect(P.attributedPids(procs).has(36344)).toBe(false); // the defect
    const l = createLineage(createFakeAdapter({ msysTable: () => TABLE }));
    const fixed = await l.relink(procs);
    expect([...P.attributedPids(fixed)].sort((a, b) => a - b)).toEqual([100, 24304, 28980, 36344]);
    expect(fixed.find((p) => p.pid === 16892)).toBe(GAME);
  });

  it('asks the MSYS table once per process, not on every scan', async () => {
    const adapter = createFakeAdapter({ msysTable: () => '' });
    const l = createLineage(adapter);
    for (let i = 0; i < 3; i++) await l.relink([CLAUDE, SHELL, NPM]);
    expect(adapter.calls.filter((c) => c[0] === 'msys').length).toBe(1);
  });

  it('work whose shell, then whose session, ended stays Claude\'s; a program opened for the user does not', async () => {
    const l = createLineage(createFakeAdapter());
    const sh = { ...SHELL, name: 'cmd.exe', path: 'C:\\Windows\\System32\\cmd.exe' };
    const run = { ...VITEST, ppid: sh.pid };
    const game = { ...GAME, ppid: sh.pid, startMs: 8000 };
    const scan = async (procs) => {
      const r = await l.relink(procs);
      const a = P.attributedPids(r, { extraRoots: l.orphanPids(r) });
      l.remember(r, a);
      return a;
    };
    expect((await scan([CLAUDE, sh, run, game])).has(run.pid)).toBe(true);
    const noShell = await scan([CLAUDE, run, game]);
    expect(noShell.has(run.pid)).toBe(true);
    expect(noShell.has(game.pid)).toBe(false);
    expect((await scan([run, game])).has(run.pid)).toBe(true);
    // Another process that got the same pid later is not that run.
    expect((await scan([{ ...run, startMs: 99000 }])).size).toBe(0);
  });
});

describe('below normal priority while an app has CPU priority', () => {
  let dir;
  let p;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'govl-')); p = paths(dir); fs.mkdirSync(p.home, { recursive: true }); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const manual = (on) => fs.writeFileSync(p.control, JSON.stringify({ manual: on, at: -1 }));
  const sample = (ts, procs, fg = null) => ({ ts, cores: 8, procs, sys: { cpuPct: 50, gpuPct: 0, freeMB: 20000, totalMB: 32768 }, fg, listening: [] });
  const mk = (adapter, clock) => createWatcher({ adapter, p, loadCfg: () => loadConfig(p), now: () => clock.t, deps: { version: '0.0.1', libraries: { discover: () => ({ roots: [], dirs: [], exes: [] }) } } });
  const yields = (a) => a.calls.filter((c) => c[0] === 'yield');

  it('lowers the CLI and all its work, recorded first, new processes once, and raises them after the game', async () => {
    const clock = { t: 100000 };
    manual(true);
    let recorded = null;
    const adapter = createFakeAdapter({
      msysTable: () => TABLE,
      yieldChanged: (on, pids) => { if (on && !recorded) recorded = S.readState(p).yielded.map((x) => x.pid); return pids.filter((x) => x.pid !== 24304 && x.pid !== 777).map((x) => ({ pid: x.pid, cls: x.pid === 100 ? 0x8000 : 0x20 })); },
    });
    const w = mk(adapter, clock);
    await w.init(null);
    adapter.samples = [sample(clock.t, [CLAUDE, SHELL, NPM, VITEST, GAME])];
    await w.tick();
    expect(yields(adapter)).toEqual([['yield', true, [100, 24304, 28980, 36344]]]);
    expect(recorded).toEqual([100, 24304, 28980, 36344]);
    expect(S.readState(p).yielded.map((x) => x.pid)).toEqual([100, 28980, 36344]); // 24304 was already low by its own choice
    clock.t += 16000;
    adapter.samples = [sample(clock.t, [CLAUDE, SHELL, NPM, VITEST, { ...VITEST, pid: 777, ppid: 100, startMs: 110000 }])];
    await w.tick();
    expect(yields(adapter)[1]).toEqual(['yield', true, [777]]);
    expect(S.readState(p).yielded.find((x) => x.pid === 100).cls).toBe(0x8000); // survives a helper restart
    manual(false);
    clock.t += 16000;
    // 777 and 778 began under the game and inherited the low class: 777 was seen by a scan, 778 was not.
    const born = [{ ...VITEST, pid: 777, ppid: 100, startMs: 110000 }, { ...VITEST, pid: 778, ppid: 100, startMs: 117000 }];
    adapter.samples = [sample(clock.t, [CLAUDE, SHELL, NPM, VITEST, ...born])];
    await w.tick();
    expect(yields(adapter)[2]).toEqual(['yield', false, [100, 28980, 36344, 777, 778]]);
    expect(S.readState(p).yielded).toEqual([]);
  });

  it('REGRESSION: a run begun between the last scan and the end of the game is raised by the next scan, with its children', async () => {
    const clock = { t: 100000 };
    manual(true);
    const runner = { ...CLAUDE, pid: 400, startMs: 2000 }; // a routine that runs low by its own choice
    let low = new Set([400]);
    const adapter = createFakeAdapter({ yieldChanged: (on, pids) => {
      const hit = pids.filter((x) => low.has(x.pid) !== on);
      for (const x of hit) if (on) low.add(x.pid); else low.delete(x.pid);
      return hit.map((x) => ({ pid: x.pid, cls: 0x20 }));
    } });
    const w = mk(adapter, clock);
    await w.init(null);
    adapter.samples = [sample(clock.t, [CLAUDE, runner])];
    await w.tick();
    manual(false);
    clock.t = 105000; // no full scan is due: the list of the last one is used
    adapter.samples = [{ ...sample(clock.t, []), procs: null }];
    await w.tick();
    const e2e = { ...VITEST, pid: 500, ppid: 100, startMs: 104000 };
    const kid = { ...VITEST, pid: 501, ppid: 500, startMs: 109000 };
    const orphan = { ...VITEST, pid: 503, ppid: 100, startMs: 110000 }; // the one that started it is gone again
    const own = { ...VITEST, pid: 502, ppid: 400, startMs: 104000 };
    low = new Set([400, 500, 501, 502, 503]);
    for (const t of [116000, 132000, 148000]) { clock.t = t; adapter.samples = [sample(t, [CLAUDE, runner, e2e, kid, orphan, own])]; await w.tick(); }
    expect([...low]).toEqual([400, 502]);
    expect(w.st.yieldTail).toBe(null);
  });

  it('never lowers the program in front of the user, and raises it when Claude had opened it', async () => {
    const clock = { t: 100000 };
    manual(true);
    const app = { ...GAME, ppid: 100, startMs: 9000 };
    const adapter = createFakeAdapter({ samples: [sample(clock.t, [CLAUDE, app], { pid: app.pid, fullscreen: true, idleMs: 0 })] });
    const w = mk(adapter, clock);
    await w.init(null);
    await w.tick();
    expect(yields(adapter)).toEqual([['yield', false, [app.pid]], ['yield', true, [100]]]);
  });

  it('the Claude app steps back behind the game and comes back when it is the window in front', async () => {
    const clock = { t: 100000 };
    manual(true);
    const app = { pid: 11720, ppid: 1, name: 'claude.exe', path: 'C:\\Program Files\\WindowsApps\\AnthropicPBC.Claude_19.1_x64__f\\app\\Claude.exe', cmd: '', startMs: 10 };
    const gpu = { ...app, pid: 20632, ppid: 11720, cmd: 'Claude.exe --type=gpu-process' };
    const adapter = createFakeAdapter();
    const w = mk(adapter, clock);
    await w.init(null);
    const at = async (fgPid) => { clock.t += 16000; adapter.samples = [sample(clock.t, [app, gpu, GAME], { pid: fgPid, fullscreen: false, idleMs: 0 })]; await w.tick(); };
    await at(GAME.pid);
    await at(app.pid);
    await at(app.pid);
    await at(GAME.pid);
    expect(yields(adapter)).toEqual([['yield', true, [11720, 20632]], ['yield', false, [11720, 20632]], ['yield', true, [11720, 20632]]]);
  });

  it('a run begun while another session starts, or its own compacts, is a job; what starts with its session is not', async () => {
    const clock = { t: 9000000 };
    manual(true);
    const HOUR = 3600000;
    const other = { ...CLAUDE, pid: 300, startMs: HOUR };
    const server = { pid: 101, ppid: 100, name: 'node.exe', path: 'C:\\n\\node.exe', cmd: 'node server.js', startMs: 3000 };
    const shots = { pid: 102, ppid: 100, name: 'node.exe', path: 'C:\\n\\node.exe', cmd: 'node scripts/stage-shots.mjs', startMs: HOUR + 6000 };
    const late = { ...shots, pid: 103, startMs: 2 * HOUR + 1000 };
    S.writeJson(path.join(p.sessions, 'a.json'), { sessionId: 'a', claudePid: 100, startedAt: 2 * HOUR });
    S.writeJson(path.join(p.sessions, 'b.json'), { sessionId: 'b', claudePid: 300, startedAt: HOUR + 1000 });
    const w = mk(createFakeAdapter({ samples: [sample(clock.t, [CLAUDE, other, server, shots, late])] }), clock);
    await w.init(null);
    await w.tick();
    expect(Object.values(w.st.tracked).map((j) => j.rootPid).sort()).toEqual([102, 103]);
  });

  it('raises what a crashed watcher left low', async () => {
    const adapter = createFakeAdapter({ samples: [sample(0, [CLAUDE])] });
    const w = mk(adapter, { t: 100000 });
    await w.init({ yielded: [{ pid: 100, startMs: 1000 }] });
    expect(yields(adapter)).toEqual([['yield', false, [100]]]);
    expect(S.readState(p).yielded).toEqual([]);
  });
});
