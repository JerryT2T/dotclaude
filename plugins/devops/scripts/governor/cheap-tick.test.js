// The watcher's own cost (2026-12-30: 2.4 % of the PC on average): cheap ticks must decide what full ones would.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createWatcher } = require('./watcher');
const { createFakeAdapter } = require('./adapters/fake');
const { createWin32Adapter, mergeProcs } = require('./adapters/win32');
const { paths, loadConfig, merge, DEFAULTS } = require('./config');
const S = require('./state');

const T0 = 10000000;
let dir;
let p;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'govc-')); p = paths(dir); fs.mkdirSync(p.home, { recursive: true }); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const CLAUDE = { pid: 100, ppid: 1, name: 'claude.exe', path: 'C:\\x\\claude-code\\claude.exe', cmd: '', startMs: 1 };
const DESKTOP = { pid: 4000, ppid: 1, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe', cmd: null, startMs: 1 };
const JOB = { pid: 200, ppid: 100, name: 'node.exe', path: 'C:\\x\\node.exe', cmd: 'node build', startMs: 1000, memMB: 300 };
const GAME = { pid: 300, ppid: 1, name: 'game.exe', path: 'D:\\Games\\Foo\\game.exe', cmd: null, startMs: 2000, memMB: 3000 };

/** A PC whose load is a function of time; it answers like the real adapter (a list only when asked). */
function pc(at, clock) {
  const adapter = createFakeAdapter({});
  adapter.sample = async (o) => {
    adapter.calls.push(['sample', o]);
    const s = at(clock.t);
    const base = { cpuMs: 0, ioBytes: 0, ioOps: 0, gpuPct: 0, memMB: 0 };
    return {
      ts: clock.t, cores: 8, procs: o.procs ? s.procs.map((x) => ({ ...base, ...x })) : null, fg: s.fg || null, listening: [],
      sys: { cpuPct: 10, gpuPct: 0, freeMB: 20000, totalMB: 32768, diskQueue: 0, ...s.sys },
    };
  };
  return adapter;
}

function watcher(at, clock, over = {}, home = p) {
  const cfg = merge(DEFAULTS, { notify: false, ...over });
  const adapter = pc(at, clock);
  const w = createWatcher({ adapter, p: home, loadCfg: () => cfg, now: () => clock.t, deps: { version: '1', libraries: { discover: () => ({ roots: ['D:\\Games'], dirs: [], exes: [] }) } } });
  return { w, adapter, scans: () => adapter.calls.filter((c) => c[0] === 'sample' && c[1].procs).length };
}

describe('calm ticks', () => {
  const quiet = () => ({ procs: [CLAUDE, DESKTOP, JOB], fg: { pid: 4000, fullscreen: false, idleMs: 0 } });

  it('between two scans nothing is decided or written, and scans come half as often', async () => {
    const clock = { t: T0 };
    const { w, scans } = watcher(quiet, clock);
    await w.init(null);
    await w.tick();
    const before = fs.statSync(p.state).mtimeMs;
    for (let i = 0; i < 5; i++) { clock.t += 5000; expect((await w.tick()).calm).toBe(true); }
    expect(fs.statSync(p.state).mtimeMs).toBe(before);
    expect(scans()).toBe(1);
    clock.t += 5000;
    expect((await w.tick()).calm).toBeUndefined();
    expect(scans()).toBe(2);
    expect(S.readState(p).heartbeat).toBe(clock.t); // the sign of life is never older than a scan (30 s), stale is 60 s
    expect(DEFAULTS.calmScanMs + DEFAULTS.idleTickMs).toBeLessThan(DEFAULTS.admission.staleMs);
  });

  it('load over the budget ends the calm in the tick that sees it', async () => {
    const clock = { t: T0 };
    let cpu = 10;
    const { w } = watcher(() => ({ ...quiet(), sys: { cpuPct: cpu } }), clock);
    await w.init(null);
    await w.tick();
    cpu = 100;
    for (let i = 0; i < 4; i++) { clock.t += 3000; await w.tick(); }
    expect(w.st.pressure.over).toContain('cpu');
    expect(S.readState(p).pressure.over).toContain('cpu');
  });

  it('a game that comes to the front has priority in the next tick, not with the next scan', async () => {
    const clock = { t: T0 };
    let game = false;
    const { w } = watcher(() => (game ? { procs: [CLAUDE, DESKTOP, JOB, GAME], fg: { pid: 300, fullscreen: true, idleMs: 0 } } : quiet()), clock);
    await w.init(null);
    await w.tick();
    clock.t += 5000; await w.tick();
    game = true;
    clock.t += 5000; await w.tick();
    clock.t += 3000; await w.tick();
    expect(w.st.pressure.priority).toContain('cpu');
  });

  it('the manual switch works at once', async () => {
    const clock = { t: T0 };
    const { w } = watcher(quiet, clock);
    await w.init(null);
    await w.tick();
    S.writeJson(p.control, { manual: true });
    clock.t += 5000; await w.tick();
    expect(w.st.pressure.priority.length).toBeGreaterThan(0);
  });

  it('decides the same as a watcher that never takes a calm tick', async () => {
    let calmTicks = 0;
    let decided = 0;
    for (let seed = 1; seed <= 12; seed++) {
      let rnd = seed * 7919;
      const random = () => { rnd = (rnd * 16807) % 2147483647; return rnd / 2147483647; };
      const phases = Array.from({ length: 12 }, () => ({ cpu: random() < 0.4 ? 95 : 15, job: random() < 0.5, game: random() < 0.3, free: random() < 0.2 ? 1500 : 20000 }));
      const cpuMs = [0];
      for (const f of phases) for (let i = 0; i < 20; i++) cpuMs.push(cpuMs.at(-1) + (f.job ? 3000 * 8 * 0.6 : 0));
      const at = (t) => {
        const i = Math.min(239, Math.floor((t - T0) / 3000));
        const f = phases[Math.floor(i / 20)];
        return {
          procs: [CLAUDE, DESKTOP, { ...JOB, cpuMs: cpuMs[i] }, ...(f.game ? [GAME] : [])], sys: { cpuPct: f.cpu, freeMB: f.free },
          fg: f.game ? { pid: 300, fullscreen: true, idleMs: 0 } : { pid: 4000, fullscreen: false, idleMs: 0 },
        };
      };
      const logs = [];
      for (const never of [false, true]) {
        const home = paths(path.join(dir, `${seed}-${never}`));
        fs.mkdirSync(home.home, { recursive: true });
        const clock = { t: T0 };
        const { w, adapter } = watcher(at, clock, { calmScanMs: 15000 }, home);
        await w.init(null);
        const log = [];
        let calm = 0;
        for (let i = 0; i < 240; i++) {
          clock.t = T0 + i * 3000;
          if (never) w.st.manual = null; // reads as a changed switch: every tick runs in full
          const r = await w.tick();
          if (r.calm) calm++;
          log.push(JSON.stringify([i, r.pressure, r.throttles]));
        }
        logs.push([...log, ...adapter.calls.filter((c) => c[0] !== 'sample').map((c) => JSON.stringify(c))]);
        if (never) expect(calm).toBe(0); else calmTicks += calm;
      }
      expect(logs[0]).toEqual(logs[1]);
      decided += logs[0].filter((l) => l.startsWith('["apply"')).length;
    }
    expect(calmTicks).toBeGreaterThan(300); // the comparison did cover calm ticks and throttles
    expect(decided).toBeGreaterThan(5);
  }, 60000);
});

describe('reader', () => {
  it('sees a changed, replaced, new and removed file, and reads nothing twice', () => {
    const d = path.join(dir, 'd');
    const r = S.createReader();
    expect(r.readDir(d)).toEqual([]);
    const f = path.join(d, 'a.json');
    S.writeJson(f, { n: 1 });
    expect(r.readDir(d).map((x) => x.data.n)).toEqual([1]);
    S.writeJson(f, { n: 2 }); // same size, right after
    S.writeJson(path.join(d, 'b.json'), { n: 3 });
    expect(r.readDir(d).map((x) => x.data.n)).toEqual([2, 3]);
    S.removeFile(f);
    expect(r.readDir(d).map((x) => x.data.n)).toEqual([3]);
    const spy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(r.readJson(path.join(d, 'b.json'))).toEqual({ n: 3 });
      r.readDir(d); r.readDir(d, true);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
    expect(r.readJson(path.join(d, 'none.json'), { x: 1 })).toEqual({ x: 1 });
  });

  it('the config follows its file', () => {
    expect(loadConfig(p).tickMs).toBe(DEFAULTS.tickMs);
    S.writeJson(p.config, { tickMs: 1111 });
    expect(loadConfig(p).tickMs).toBe(1111);
    S.writeJson(p.config, { tickMs: 2222 });
    expect(loadConfig(p).tickMs).toBe(2222);
    fs.unlinkSync(p.config);
    expect(loadConfig(p).tickMs).toBe(DEFAULTS.tickMs);
  });
});

describe('process list in parts', () => {
  const row = (pid, start, cpu = 1) => [pid, start, cpu, 0, 0, 10, 0, 5.5];
  const stat = (pid, name) => ({ pid, ppid: 1, name, path: null, cmd: null });

  it('carries what a process keeps for life, drops the gone, asks again when a part is missing', () => {
    const m = new Map();
    expect(mergeProcs(m, { rows: [...row(5, 100), ...row(6, 100)], new: [stat(5, 'a'), stat(6, 'b')] }).map((x) => [x.name, x.cpuMs, x.privMB])).toEqual([['a', 1, 5.5], ['b', 1, 5.5]]);
    expect(mergeProcs(m, { rows: row(5, 100, 9), new: [] })).toMatchObject([{ pid: 5, name: 'a', startMs: 100, cpuMs: 9 }]);
    expect([...m.keys()]).toEqual([5]);
    expect(mergeProcs(m, { rows: row(5, 200), new: [] })).toBeNull(); // the pid was reused
    expect(mergeProcs(m, { rows: row(5, 200), new: [stat(5, 'c')] })[0].name).toBe('c');
  });
});

describe.skipIf(process.platform !== 'win32')('the real Windows helper', () => {
  it('reads this PC: a known child with its command line, its CPU, memory and parent', async () => {
    const child = spawn(process.execPath, ['-e', 'const t=Date.now();while(Date.now()-t<60000);', 'Käse "x"'], { stdio: 'ignore' });
    const a = createWin32Adapter(DEFAULTS);
    try {
      await a.start();
      const one = await a.sample({ gpu: true, procs: true });
      await new Promise((r) => setTimeout(r, 1200));
      const between = await a.sample({ gpu: false, procs: false });
      const two = await a.sample({ gpu: false, procs: true });
      const find = (raw) => raw.procs.find((x) => x.pid === child.pid);
      const [x, y] = [find(one), find(two)];
      expect(between.procs).toBeNull();
      expect(x).toMatchObject({ ppid: process.pid, name: 'node.exe', startMs: y.startMs });
      expect(x.path.toLowerCase()).toBe(process.execPath.toLowerCase());
      expect(x.cmd).toContain('while(Date.now()');
      expect(x.cmd).toContain('Käse');
      expect(y.cpuMs - x.cpuMs).toBeGreaterThan(100);
      expect(y.memMB).toBeGreaterThan(5);
      expect(y.privMB).toBeGreaterThan(1);
      expect(Math.abs(two.procsAt - Date.now())).toBeLessThan(10000);
      expect(two.procs.length).toBeGreaterThan(20);
      expect(two.sys.cpuPct).toBeGreaterThanOrEqual(0);
      expect(two.sys.totalMB).toBeGreaterThan(two.sys.freeMB);
      expect(two.sys.pagesIn).toBeGreaterThan(0);
    } finally { child.kill(); await a.stop(); }
  }, 60000);
});
