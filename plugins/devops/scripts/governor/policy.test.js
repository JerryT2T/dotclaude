const P = require('./policy');
const { DEFAULTS, merge } = require('./config');

const cfg = merge(DEFAULTS, {});
const S = 1000;
const MIN = 60 * S;

function proc(o) { return { ppid: 0, name: 'x.exe', path: null, cmd: '', startMs: 0, cpuPct: 0, gpuPct: 0, ioBps: 0, memMB: 0, ...o }; }

describe('isOsProcess', () => {
  const win = { platform: 'win32', systemRoot: 'C:\\Windows' };
  it('Windows: under SystemRoot or Defender = OS, no signature lookup', () => {
    expect(P.isOsProcess(proc({ pid: 10, path: 'C:\\Windows\\System32\\svchost.exe' }), win)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 10, path: 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18\\MsMpEng.exe' }), win)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 10, path: 'C:\\Games\\x.exe' }), win)).toBe(false);
    expect(P.isOsProcess(proc({ pid: 10, name: 'MsMpEng.exe', path: null }), win)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 10, name: 'game.exe', path: null }), win)).toBe(false);
    expect(P.isOsProcess(proc({ pid: 4, name: 'System' }), win)).toBe(true);
  });
  it('Linux: kernel threads and system.slice', () => {
    const lx = { platform: 'linux' };
    expect(P.isOsProcess(proc({ pid: 55, ppid: 2 }), lx)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 55, cgroup: '/system.slice/sshd.service' }), lx)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 55, cgroup: '/user.slice/user-1000.slice/user@1000.service/x.scope' }), lx)).toBe(false);
  });
  it('macOS: /System and /usr/libexec paths', () => {
    const mac = { platform: 'darwin' };
    expect(P.isOsProcess(proc({ pid: 77, path: '/System/Library/CoreServices/WindowServer' }), mac)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 77, path: '/usr/libexec/x' }), mac)).toBe(true);
    expect(P.isOsProcess(proc({ pid: 77, path: '/Applications/Game.app/Contents/MacOS/Game' }), mac)).toBe(false);
  });
});

describe('appKey', () => {
  it('single game dir, library root, container folder, vendor folder', () => {
    const dirs = ['C:/Program Files (x86)/Ubisoft/Ubisoft Game Launcher/games/Anno 1800/'];
    expect(P.appKey('C:\\Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher\\games\\Anno 1800\\Bin\\Win64\\Anno1800.exe', [], dirs)).toBe('c:/program files (x86)/ubisoft/ubisoft game launcher/games/anno 1800');
    expect(P.appKey('C:\\Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher\\upc.exe', [], dirs)).toBe('c:/program files (x86)/ubisoft');
    expect(P.appKey('D:\\SteamLibrary\\steamapps\\common\\Cool Game\\cool.exe', ['D:\\SteamLibrary\\steamapps\\common'])).toBe('d:/steamlibrary/steamapps/common/cool game');
    expect(P.appKey('C:/Program Files/WindowsApps/Foo_1.0__abc/app/foo.exe')).toBe('c:/program files/windowsapps/foo_1.0__abc');
    expect(P.appKey('C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe')).toBe('c:/program files/blender foundation');
    expect(P.appKey('/Applications/Game.app/Contents/MacOS/Game')).toBe('/applications/game.app');
    expect(P.appKey(null)).toBe(null);
    expect(P.appLabel('/applications/game.app')).toBe('game');
  });
  it('listed matches key substrings and exact names', () => {
    expect(P.listed(['blender'], 'c:/program files/blender foundation', 'blender.exe')).toBe(true);
    expect(P.listed(['obs64.exe'], 'c:/x', 'OBS64.exe')).toBe(true);
    expect(P.listed([], 'c:/x', 'a')).toBe(false);
  });
});

describe('attribution', () => {
  const procs = [
    proc({ pid: 100, ppid: 1, name: 'claude.exe', path: 'C:\\Users\\a\\AppData\\Roaming\\Claude\\claude-code\\2\\x\\claude.exe', startMs: 0 }),
    proc({ pid: 101, ppid: 100, name: 'node.exe', cmd: 'node mcp-server/index.js', startMs: 1 * S }),
    proc({ pid: 102, ppid: 100, name: 'bash.exe', startMs: 100 * S }),
    proc({ pid: 103, ppid: 102, name: 'node.exe', cmd: 'node vitest', startMs: 101 * S }),
    proc({ pid: 200, ppid: 1, name: 'game.exe', path: 'D:\\Games\\g.exe', startMs: 5 * S }),
    proc({ pid: 300, ppid: 100, name: 'reused.exe', startMs: -50 * S }),
  ];
  it('Desktop app Claude.exe is NOT a root; the CLI is', () => {
    expect(P.isClaudeRoot(proc({ name: 'Claude.exe', path: 'C:\\Program Files\\WindowsApps\\Claude_2.19_x64__p\\app\\Claude.exe', cmd: '"...Claude.exe"' }))).toBe(false);
    expect(P.isClaudeRoot(proc({ name: 'Claude.exe', path: 'C:\\Program Files\\WindowsApps\\Claude_2.19_x64__p\\app\\Claude.exe', cmd: '...Claude.exe --type=renderer' }))).toBe(false);
    expect(P.isClaudeRoot(procs[0])).toBe(true);
    expect(P.isClaudeRoot(proc({ name: 'node', cmd: 'node /x/@anthropic-ai/claude-code/cli.js' }))).toBe(true);
  });
  it('collects CLI descendants and extra roots by ancestry; ignores pid reuse', () => {
    const a = P.attributedPids(procs);
    expect([...a].sort((x, y) => x - y)).toEqual([100, 101, 102, 103]);
    expect(P.attributedPids(procs, { extraRoots: [200] }).has(200)).toBe(true);
    expect(P.attributedPids(procs, { extraRoots: [200], claudeRoots: false }).has(100)).toBe(false);
  });
  it('sessionMap maps descendants to their session', () => {
    const m = P.sessionMap(procs, { s1: 100 });
    expect(m.get(103)).toBe('s1');
    expect(m.has(200)).toBe(false);
  });
  it('a test run over files of an mcp-server folder is work, not a server', () => {
    expect(P.isInfra({ name: 'node.exe', cmd: '"node" "P:\\r\\node_modules\\.bin\\\\..\\vitest\\vitest.mjs" run plugins/devops/mcp-server/index.test.js' })).toBe(false);
    expect(P.isInfra({ name: 'node.exe', cmd: 'node C:/x/mcp-server/index.js' })).toBe(true);
  });
  it('MCP servers and session-start processes are infra', () => {
    const attributed = P.attributedPids(procs);
    const ctx = { attributed, sessionStarts: [0], graceMs: 20 * S, selfPids: new Set([999]) };
    expect(P.classify(procs[0], ctx)).toBe('infra');
    expect(P.classify(procs[1], ctx)).toBe('infra');
    expect(P.classify(procs[3], ctx)).toBe('claude');
    expect(P.classify(proc({ pid: 999 }), ctx)).toBe('self');
    expect(P.classify(procs[4], ctx)).toBe('foreign');
    expect(P.classify({ ...procs[4], os: true }, ctx)).toBe('os');
    expect(P.classify(proc({ pid: 5, name: 'Ollama.exe' }), { attributed: new Set(), activeServices: new Set(['ollama.exe']) })).toBe('service');
  });
  it('self-loop service names: in flight (counter) or < 60 s after end; service names are known', () => {
    const svc = cfg.claudeServices;
    const now = 1000 * S;
    expect(P.activeServiceNames(svc, { 'local-llm': [{ count: 1, updatedAt: now }] }, now, cfg.selfLoopMs).has('ollama.exe')).toBe(true);
    expect(P.activeServiceNames(svc, { 'local-llm': [{ count: 0, endedAt: now - 30 * S }] }, now, cfg.selfLoopMs).size).toBeGreaterThan(0);
    expect(P.activeServiceNames(svc, { 'local-llm': [{ count: 0, endedAt: now - 61 * S }] }, now, cfg.selfLoopMs).size).toBe(0);
    expect(P.activeServiceNames(svc, { 'local-llm': [{ count: 1, updatedAt: now - 40 * MIN }] }, now, cfg.selfLoopMs).size).toBe(0);
    expect(P.serviceNames(svc).has('anythingllm.exe')).toBe(true);
  });
  it('groups a tool-call subtree into one job with summed load and its session', () => {
    const ps = [
      proc({ pid: 100, ppid: 1, name: 'claude.exe', path: 'x\\claude-code\\claude.exe' }),
      proc({ pid: 102, ppid: 100, name: 'bash.exe', startMs: 100 * S }),
      proc({ pid: 103, ppid: 102, cpuPct: 20, memMB: 300, startMs: 101 * S }),
      proc({ pid: 104, ppid: 103, cpuPct: 15, gpuPct: 30, memMB: 200, startMs: 102 * S }),
    ];
    const classes = new Map([[100, 'infra'], [102, 'claude'], [103, 'claude'], [104, 'claude']]);
    const jobs = P.groupJobs(ps, classes, new Set([104]), new Map([[102, 's1']]));
    const j = [...jobs.values()][0];
    expect([j.rootPid, j.cpuPct, j.gpuPct, j.memMB, j.listening, j.session]).toEqual([102, 35, 30, 500, true, 's1']);
  });
});

describe('trackJobs', () => {
  const job = (o) => new Map([['j', { id: 'j', rootPid: 1, startMs: 0, pids: [{ pid: 1, startMs: 0 }], cpuPct: 0, gpuPct: 0, ioBps: 0, memMB: 0, listening: false, session: 's1', ...o }]]);
  function run(load, seconds, ctx = {}) {
    let t = {};
    for (let s = 0; s <= seconds; s += 2) t = P.trackJobs(t, job(load), s * S, cfg, ctx);
    return t.j;
  }
  it('needs 20 s over a CPU/GPU/disk threshold; RAM alone is not heavy', () => {
    expect(run({ cpuPct: 30 }, 18).heavy).toBe(false);
    expect(run({ cpuPct: 30 }, 20).heavy).toBe(true);
    expect(run({ gpuPct: 25 }, 20).heavy).toBe(true);
    expect(run({ ioBps: 50 * 1024 * 1024 }, 20).heavy).toBe(true);
    expect(run({ ioBps: 50 * 1024 * 1024 }, 20, { diskBusy: false }).heavy).toBe(false);
    expect(run({ iops: 800 }, 20).heavy).toBe(true); // many small accesses, few MB/s
    expect(run({ iops: 800 }, 20, { diskBusy: false }).heavy).toBe(false);
    expect(run({ iops: 200 }, 20).heavy).toBe(false);
    expect(run({ memMB: 8000 }, 60).heavy).toBe(false);
  });
  it('heavy stays sticky once reached', () => {
    let t = {};
    for (let s = 0; s <= 22; s += 2) t = P.trackJobs(t, job({ cpuPct: 30 }), s * S, cfg);
    t = P.trackJobs(t, job({ cpuPct: 1 }), 60 * S, cfg);
    expect(t.j.heavy).toBe(true);
  });
  it('kinds: server, foreground (same session), generator, build; max level', () => {
    expect(run({ cpuPct: 30, listening: true }, 200).kind).toBe('server');
    expect(run({ cpuPct: 30 }, 60, { foreground: [{ startedAt: 0, sessionId: 's1' }] }).kind).toBe('foreground');
    expect(run({ cpuPct: 30 }, 60, { foreground: [{ startedAt: 0, sessionId: 's2' }] }).kind).toBe('build');
    const g = run({ cpuPct: 30 }, 150);
    expect(g.kind).toBe('generator');
    expect(P.maxLevel(g)).toBe(P.LEVEL.PAUSE);
    expect(P.maxLevel(run({ cpuPct: 30, gpuPct: 50 }, 150))).toBe(P.LEVEL.CAP);
    expect(P.maxLevel(run({ cpuPct: 30, listening: true }, 200))).toBe(P.LEVEL.CAP);
  });
  it.each([
    ['cmd.exe /d /s /c "npm run test"'],
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\n\\npm-cli.js" run build'],
    ['"C:\\nodejs\\node.exe" "P:\\x\\node_modules\\vitest\\vitest.mjs" run'],
    ['node P:/x/node_modules/eslint/bin/eslint.js .'],
    ['C:\\Python\\Scripts\\pytest.exe -q'],
  ])('a build, lint or test run is capped at most, however long it takes: %s (#1503)', (cmd) => {
    for (const load of [{ cmd }, { cmd: 'cmd.exe', cmds: ['cmd.exe', cmd] }]) {
      const t = run({ cpuPct: 30, ...load }, 600);
      expect([t.kind, P.maxLevel(t)]).toEqual(['build', P.LEVEL.CAP]);
    }
  });
  it.each([
    ['"C:\\Program Files\\Blender\\blender.exe" -b x.blend -a'],
    ['python train.py --epochs 3'],
    ['node P:/x/build/render-frames.js'],
    ['cmd.exe /d /s /c "npm run build && ffmpeg -i a b"'],
  ])('a render of the same age is still a generator: %s', (cmd) => expect(run({ cpuPct: 30, cmd }, 600).kind).toBe('generator'));
  it('a ship step is foreground by its parent, not by another command of the session (#1503)', () => {
    const ship = [{ startedAt: 0, ppid: 77 }];
    expect(run({ cpuPct: 30, ppid: 77 }, 600, { foreground: ship }).kind).toBe('foreground');
    expect(run({ cpuPct: 30, ppid: 78 }, 600, { foreground: ship }).kind).toBe('generator');
  });
});

describe('updatePriority', () => {
  const game = (o = {}) => proc({ pid: 50, name: 'g.exe', path: 'C:\\Games\\Foo\\g.exe', ...o });
  const ctx = (o = {}) => ({ cfg, libraryRoots: [], libraryDirs: [], learned: {}, manual: false, foreground: null, ...o });
  const fgq = (pid = 50) => ({ pid, fullscreen: false, idleMs: 10 * MIN }); // owns the foreground, user idle → per resource
  it('priority only on the loaded CPU/GPU/disk resource — never RAM', () => {
    expect(P.updatePriority({}, [game({ gpuPct: 60 })], 0, ctx({ foreground: fgq() })).active).toEqual({ gpu: 'c:/games/foo' });
    const r = P.updatePriority({}, [game({ cpuPct: 15, memMB: 9000 })], 0, ctx({ foreground: fgq() }));
    expect(Object.keys(r.active)).toEqual(['cpu']);
  });
  it('no priority below threshold', () => {
    expect(P.updatePriority({}, [game({ cpuPct: 5 })], 0, ctx()).active).toEqual({});
  });
  it('a running app below the thresholds decays 10 min after its last load', () => {
    let st = P.updatePriority({}, [game({ cpuPct: 50 })], 0, ctx({ foreground: fgq() }));
    for (const at of [MIN, 9.9 * MIN]) {
      st = P.updatePriority(st, [game({ cpuPct: 1 })], at, ctx());
      expect(st.active.cpu).toBeTruthy();
    }
    st = P.updatePriority(st, [game({ cpuPct: 1 })], 10.1 * MIN, ctx());
    expect(st.active).toEqual({});
  });
  describe('a game left open with nobody at the PC (#1464)', () => {
    const KEY = 'c:/games/foo';
    const learned = { [KEY]: { resources: ['cpu', 'gpu', 'disk'] } };
    const at = (idleMs) => ({ pid: 50, fullscreen: true, idleMs });
    const load = () => [game({ cpuPct: 50, gpuPct: 80 })];
    const tick = (st, now, idleMs, o = {}) => P.updatePriority(st, load(), now, ctx({ learned, foreground: at(idleMs), ...o }));
    const away = cfg.foreign.awayMs;
    it('loses every claim at the limit, its own load included, and gets it back with the first input', () => {
      let st = tick({}, 0, away - S);
      expect(Object.keys(st.active).sort()).toEqual(['cpu', 'disk', 'gpu']);
      st = tick(st, S, away);
      expect(st.active).toEqual({});
      expect(P.pressureOf(st, { over: {} }).priority).toEqual([]);
      st = tick(st, 2 * S, 500);
      expect(st.active.gpu).toBe(KEY);
      expect(st.all).toBe(true);
    });
    it('the manual switch and alwaysPriority hold as before', () => {
      expect(tick({}, 0, 2 * away, { manual: true }).all).toBe(true);
      expect(tick({}, 0, 2 * away, { cfg: { ...cfg, alwaysPriority: ['games/foo'] } }).active.gpu).toBe(KEY);
    });
    it('stays away when another window or none is in front, the lock screen for one', () => {
      for (const foreground of [null, { pid: 7, fullscreen: true, idleMs: 2 * away }]) {
        const st = tick(tick({}, 0, 0), S, 0, { foreground, idleMs: 2 * away });
        expect(st.active).toEqual({});
      }
      expect(tick({}, 0, 0, { foreground: null, idleMs: S }).active).toEqual({}); // somebody is there, but not in the game (#1483)
    });
    it('no reading of the idle time keeps the claim', () => {
      expect(tick({}, 0, undefined).active.gpu).toBe(KEY);
    });
  });
  describe('an app that exited (#1423)', () => {
    const grace = cfg.foreign.exitGraceMs;
    const learned = { 'c:/games/foo': { resources: ['cpu', 'gpu', 'disk'] } };
    const start = () => P.updatePriority({}, [game({ cpuPct: 50, gpuPct: 60 })], 0, ctx({ learned, foreground: fgq() }));
    it('loses every claim once the grace is over, however fresh its load was', () => {
      let st = start();
      expect(Object.keys(st.active).sort()).toEqual(['cpu', 'disk', 'gpu']);
      st = P.updatePriority(st, [], grace - S, ctx({ learned }));
      expect(st.active.gpu).toBe('c:/games/foo');
      st = P.updatePriority(st, [], grace + S, ctx({ learned }));
      expect(st.active).toEqual({});
      expect(P.pressureOf(st, { over: {} }).priority).toEqual([]);
    });
    it('gives a record from before the lastSeen field one grace, not the long decay', () => {
      const st0 = start();
      delete st0.apps['c:/games/foo'].lastSeen;
      let st = P.updatePriority(st0, [], S, ctx({ learned }));
      expect(st.active.gpu).toBe('c:/games/foo');
      st = P.updatePriority(st, [], S + grace, ctx({ learned }));
      expect(st.active).toEqual({});
    });
    it('keeps the claim over a restart, and a later exit gets a full grace again', () => {
      let st = P.updatePriority(start(), [], grace - S, ctx({ learned }));
      st = P.updatePriority(st, [game({ pid: 51, cpuPct: 1 })], grace, ctx({ learned }));
      expect(st.active.cpu).toBeTruthy();
      st = P.updatePriority(st, [], 2 * grace - S, ctx({ learned }));
      expect(st.active.cpu).toBeTruthy();
      st = P.updatePriority(st, [], 2 * grace, ctx({ learned }));
      expect(st.active).toEqual({});
    });
    it('the grace outlasts one empty process scan', () => {
      expect(grace).toBeGreaterThan(cfg.procScanMs);
    });
  });
  it('foreground interactive app with load → yield on ALL resources (RAM included as system resource, not as trigger)', () => {
    const fg = { pid: 50, fullscreen: false, idleMs: 1000 };
    const r = P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ foreground: fg }));
    expect(r.all).toBe(true);
    expect(Object.keys(r.active).sort()).toEqual(['cpu', 'disk', 'gpu', 'ram']);
    expect(P.updatePriority({}, [game({ memMB: 9000 })], 0, ctx({ foreground: fg })).all).toBe(false);
    expect(P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ foreground: { ...fg, idleMs: 10 * MIN } })).all).toBe(false);
  });
  it('library and GameConfigStore apps get priority in the foreground, not merely for running or for load behind other windows', () => {
    const steam = (o = {}) => proc({ pid: 9, name: 'cool.exe', path: 'D:\\Lib\\steamapps\\common\\Foo\\foo.exe', ...o });
    const roots = ['D:\\Lib\\steamapps\\common'];
    expect(P.updatePriority({}, [steam()], 0, ctx({ libraryRoots: roots })).active).toEqual({});
    const fg = P.updatePriority({}, [steam()], 0, ctx({ libraryRoots: roots, foreground: { pid: 9, fullscreen: false, idleMs: 100 } }));
    expect(Object.keys(fg.active).sort()).toEqual(['cpu', 'disk', 'gpu', 'ram']);
    // Load without the window in front is no playing (shader build, #1483): no claim, and an old one decays.
    expect(P.updatePriority({}, [steam({ gpuPct: 50 })], 0, ctx({ libraryRoots: roots })).active).toEqual({});
    expect(P.updatePriority(fg, [steam({ gpuPct: 50 })], 5 * MIN, ctx({ libraryRoots: roots })).active.gpu).toBeTruthy();
    expect(P.updatePriority(fg, [steam({ gpuPct: 50 })], 11 * MIN, ctx({ libraryRoots: roots })).active).toEqual({});
  });
  it('unknown app load earns priority only in the foreground and while the resource is contended; known apps there always', () => {
    const calm = { cpu: 30, gpu: 20 };
    expect(P.updatePriority({}, [game({ cpuPct: 15, gpuPct: 40 })], 0, ctx({ sysUse: calm, foreground: fgq() })).active).toEqual({});
    expect(P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ sysUse: { cpu: 70, gpu: 20 }, foreground: fgq() })).active).toEqual({ cpu: 'c:/games/foo' });
    expect(P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ sysUse: { cpu: 70, gpu: 20 } })).active).toEqual({}); // background: budget only
    const fg = { pid: 50, fullscreen: false, idleMs: 1000 };
    expect(P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ sysUse: calm, foreground: fg })).all).toBe(false);
    const learned = { 'c:/games/foo': { resources: ['cpu', 'gpu', 'disk'] } };
    expect(P.updatePriority({}, [game({ gpuPct: 40 })], 0, ctx({ sysUse: calm, learned })).active).toEqual({});
    expect(P.updatePriority({}, [game({ gpuPct: 40 })], 0, ctx({ sysUse: calm, learned, foreground: fgq() })).active.gpu).toBe('c:/games/foo');
    expect(P.updatePriority({}, [game({ cpuPct: 15 })], 0, ctx({ sysUse: calm, learned, foreground: fg })).all).toBe(true);
  });
  it('browsers, chat hosts and script runtimes never earn priority by measured load, even when contended', () => {
    const busy = { cpu: 95, gpu: 95 };
    const fg = (pid) => ({ pid, fullscreen: false, idleMs: 100 });
    const edge = proc({ pid: 60, name: 'msedge.exe', path: 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', cpuPct: 40, gpuPct: 50 });
    const edgeSt = P.updatePriority({}, [edge], 0, ctx({ sysUse: busy, foreground: fg(60) }));
    expect(edgeSt.active).toEqual({});
    expect(edgeSt.all).toBe(false);
    const node = proc({ pid: 61, name: 'node.exe', path: 'C:\Program Files\nodejs\node.exe', cpuPct: 60 });
    expect(P.updatePriority({}, [node], 0, ctx({ sysUse: busy })).active).toEqual({});
    let st = {};
    const py = proc({ pid: 62, name: 'python.exe', path: 'C:\Py\python.exe', gpuPct: 80 });
    for (let s = 0; s <= 70; s += 5) st = P.updatePriority(st, [py], s * S, ctx({ sysUse: busy, foreground: fg(62) }));
    expect(st.newlyLearned).toEqual([]);
    expect(P.updatePriority({}, [edge], 0, ctx({ cfg: merge(cfg, { alwaysPriority: ['msedge.exe'] }) })).active.cpu).toBeTruthy();
  });
  it('alwaysPriority grants priority; neverPriority ignores', () => {
    expect(P.updatePriority({}, [game()], 0, ctx({ cfg: merge(cfg, { alwaysPriority: ['c:/games'] }) })).active.cpu).toBeTruthy();
    expect(P.updatePriority({}, [game({ cpuPct: 90 })], 0, ctx({ cfg: merge(cfg, { neverPriority: ['g.exe'] }) })).active).toEqual({});
  });
  it('learns only a foreground app with 3D load, after 60 s (15 s fullscreen); once', () => {
    const fg = { pid: 50, fullscreen: false, idleMs: 0 };
    let st = {};
    let at = null;
    for (let s = 0; s <= 70; s += 5) { st = P.updatePriority(st, [game({ gpuPct: 80 })], s * S, ctx({ foreground: fg })); if (st.newlyLearned.length && at === null) at = s; }
    expect(at).toBe(60);
    let fsAt = null;
    let fsSt = {};
    for (let s = 0; s <= 20; s += 5) { fsSt = P.updatePriority(fsSt, [game({ gpuPct: 80 })], s * S, ctx({ foreground: { ...fg, fullscreen: true } })); if (fsSt.newlyLearned.length && fsAt === null) fsAt = s; }
    expect(fsAt).toBe(15);
  });
  it('never learns CPU-only, background, launcher, browser or service apps', () => {
    const fg = { pid: 50, fullscreen: false, idleMs: 0 };
    const cpuOnly = (seed) => { let st = seed; for (let s = 0; s <= 70; s += 5) st = P.updatePriority(st, [game({ cpuPct: 90 })], s * S, ctx({ foreground: fg })); return st; };
    expect(cpuOnly({}).newlyLearned).toEqual([]);
    let bg = {};
    for (let s = 0; s <= 70; s += 5) bg = P.updatePriority(bg, [game({ gpuPct: 80 })], s * S, ctx());
    expect(bg.newlyLearned).toEqual([]);
    const launcher = (o) => proc({ pid: 50, name: 'Steam.exe', path: 'C:\\Program Files (x86)\\Steam\\steam.exe', ...o });
    let lt = {};
    for (let s = 0; s <= 70; s += 5) lt = P.updatePriority(lt, [launcher({ gpuPct: 80 })], s * S, ctx());
    expect(lt.newlyLearned).toEqual([]); // a launcher is never learned/from-start
    let st = {};
    for (let s = 0; s <= 70; s += 5) st = P.updatePriority(st, [proc({ pid: 50, name: 'ollama.exe', path: 'C:/svc/ollama.exe', gpuPct: 80 })], s * S, ctx({ foreground: fg, noLearn: new Set(['ollama.exe']) }));
    expect(st.newlyLearned).toEqual([]);
  });
  it('an open launcher is no running game, its game next to it is (#1483)', () => {
    const DIR = 'C:\\Program Files\\Roberts Space Industries\\';
    const launcher = proc({ pid: 70, name: 'RSI Launcher.exe', path: DIR + 'RSI Launcher\\RSI Launcher.exe', gpuPct: 80, cpuPct: 40 });
    const sc = proc({ pid: 71, name: 'StarCitizen.exe', path: DIR + 'StarCitizen\\LIVE\\Bin64\\StarCitizen.exe', gpuPct: 80, cpuPct: 40 });
    const key = 'c:/program files/roberts space industries';
    const learned = { [key]: { resources: ['cpu', 'gpu', 'disk'] } };
    const at = (pid) => ({ pid, fullscreen: false, idleMs: 0 });
    for (const known of [{}, learned]) {
      let st = {};
      for (let s = 0; s <= 90; s += 5) {
        st = P.updatePriority(st, [launcher], s * S, ctx({ sysUse: { cpu: 95, gpu: 95 }, learned: known, foreground: at(70) }));
        expect([st.newlyLearned, st.active, st.all]).toEqual([[], {}, false]);
      }
    }
    expect(P.updatePriority({}, [launcher, sc], 0, ctx({ learned, foreground: at(71) })).active.gpu).toBe(key);
    expect(P.isLauncherKey('c:/programdata/wargaming.net/gamecenter')).toBe(true);
    expect(P.isLauncherKey('rsi launcher.exe')).toBe(true);
    expect(P.isLauncherKey(key)).toBe(false);
  });
  it('a learned app keeps priority while foreground', () => {
    const r = P.updatePriority({}, [game({ cpuPct: 50 })], 0, ctx({ learned: { 'c:/games/foo': { resources: ['gpu'] } }, foreground: { pid: 50, idleMs: 100 } }));
    expect(r.active.gpu).toBe('c:/games/foo');
  });
  it('manual switch → all resources', () => {
    const r = P.updatePriority({}, [], 0, ctx({ manual: true }));
    expect([r.all, r.allBy, Object.keys(r.active).length]).toEqual([true, 'manual', 4]);
  });
});

describe('updateBudget', () => {
  const sys = (o) => ({ cpuPct: 10, gpuPct: 0, diskMs: 1, diskQueue: 0, totalMB: 32768, freeMB: 20000, pagesPerSec: 0, ...o });
  function feed(prev, o, from, to) { let st = prev; for (let s = from; s <= to; s += 2) st = P.updateBudget(st, sys(o), s * S, cfg); return st; }
  it('CPU 80/65 hysteresis and smoothing', () => {
    let st = feed({}, { cpuPct: 85 }, 0, 12);
    expect(st.over.cpu).toBe(true);
    st = feed(st, { cpuPct: 70 }, 14, 30);
    expect(st.over.cpu).toBe(true);
    st = feed(st, { cpuPct: 60 }, 32, 50);
    expect(st.over.cpu).toBe(false);
    st = feed({}, { cpuPct: 20 }, 0, 10);
    expect(P.updateBudget(st, sys({ cpuPct: 100 }), 12 * S, cfg).over.cpu).toBe(false);
  });
  it('RAM: free < 20 % of total (80 % in use), or < 4096 MB, or hard paging', () => {
    expect(feed({}, { totalMB: 65536, freeMB: 12000 }, 0, 12).over.ram).toBe(true);
    expect(feed({}, { totalMB: 65536, freeMB: 14000 }, 0, 12).over.ram).toBe(false);
    expect(feed({}, { totalMB: 16384, freeMB: 3500 }, 0, 12).over.ram).toBe(true);
    expect(feed({}, { totalMB: 16384, freeMB: 4500 }, 0, 12).over.ram).toBe(false);
    expect(feed({}, { pagesPerSec: 5000 }, 0, 12).over.ram).toBe(true);
  });
  it('disk (DRAM-less NVMe): over only at >= 80 % active AND slow (latency > 20 ms or queue > 2), 20 s mean; hysteresis', () => {
    expect(feed({}, { diskBusyPct: 100, diskMs: 1, diskQueue: 0 }, 0, 30).over.disk).toBe(false); // busy but fast
    expect(feed({}, { diskBusyPct: 75, diskMs: 300, diskQueue: 10 }, 0, 30).over.disk).toBe(false); // below 80 %
    let st = feed({}, { diskBusyPct: 98, diskMs: 40, diskQueue: 0 }, 0, 30);
    expect(st.over.disk).toBe(true);
    expect(feed({}, { diskBusyPct: 98, diskMs: 1, diskQueue: 3 }, 0, 30).over.disk).toBe(true); // queue confirms too
    st = feed(st, { diskBusyPct: 70, diskMs: 15, diskQueue: 0 }, 32, 60); // >= 65 % and latency >= half: stays over
    expect(st.over.disk).toBe(true);
    st = feed(st, { diskBusyPct: 70, diskMs: 5, diskQueue: 0.5 }, 62, 90); // latency and queue both under half → ok
    expect(st.over.disk).toBe(false);
    st = feed(feed({}, { diskBusyPct: 98, diskMs: 40 }, 0, 30), { diskBusyPct: 50, diskMs: 40 }, 32, 60); // active < 65 → ok
    expect(st.over.disk).toBe(false);
    st = feed({}, { diskBusyPct: 40, diskMs: 1 }, 0, 20);
    expect(P.updateBudget(st, sys({ diskBusyPct: 100, diskMs: 200, diskQueue: 9 }), 22 * S, cfg).over.disk).toBe(false); // one spike
    expect(feed({}, { diskBusyPct: NaN }, 0, 20).over.disk).toBe(false);
    expect(feed({}, { diskBusyPct: 98, diskMs: NaN, diskQueue: NaN }, 0, 30).over.disk).toBe(true); // no latency/queue reading: active decides
    expect(feed({}, { diskBusyPct: 90 }, 0, 12).mean.diskMs).toBe(1);
  });
  it('RAM paging is averaged over 30 s: one spike never flips RAM over', () => {
    const st = feed({}, { pagesPerSec: 0 }, 0, 30);
    expect(P.updateBudget(st, sys({ pagesPerSec: 20000 }), 32 * S, cfg).over.ram).toBe(false);
    expect(feed({}, { pagesPerSec: 5000 }, 0, 30).over.ram).toBe(true);
  });
});

describe('plan', () => {
  const tj = (id, heavySince, o = {}) => ({ id, heavy: true, heavySince, startMs: heavySince, res: ['cpu'], kind: 'build', gpu: false, ...o });
  it('priority: every heavy job on that resource yields at once to its max level', () => {
    const jobs = { a: tj('a', 0), b: tj('b', 10, { kind: 'generator' }), c: tj('c', 5, { res: ['gpu'] }) };
    expect(P.plan(jobs, {}, { priority: ['cpu'], over: [] }, 100 * S, cfg).desired).toEqual({ a: { level: 1, resources: ['cpu'] }, b: { level: 2, resources: ['cpu'] } });
  });
  it('servers and foreground jobs only capped', () => {
    const jobs = { s: tj('s', 0, { kind: 'server' }), f: tj('f', 0, { kind: 'foreground' }) };
    const d = P.plan(jobs, {}, { priority: ['cpu'], over: [] }, 0, cfg).desired;
    expect([d.s.level, d.f.level]).toEqual([1, 1]);
  });
  it('non-heavy never yields', () => {
    expect(P.plan({ a: { ...tj('a', 0), heavy: false } }, {}, { priority: ['cpu'], over: ['cpu'] }, 0, cfg).desired).toEqual({});
  });
  it('over budget: newest first, one step per escalateMs', () => {
    const jobs = { old: tj('old', 0, { kind: 'generator' }), mid: tj('mid', 10), new: tj('new', 20) };
    let r = P.plan(jobs, {}, { priority: [], over: ['cpu'] }, 100 * S, cfg);
    expect(r.desired).toEqual({ new: { level: 1, resources: ['cpu'] } });
    expect(P.plan(jobs, r.desired, { priority: [], over: ['cpu'] }, 105 * S, cfg, r.last).desired).toEqual(r.desired);
    r = P.plan(jobs, r.desired, { priority: [], over: ['cpu'] }, 110 * S, cfg, r.last);
    expect(Object.keys(r.desired).sort()).toEqual(['mid', 'new']);
  });
  it('relief: each throttled job steps down on its own once none of its resources was pressed for 30 s', () => {
    const jobs = { old: tj('old', 0), new: tj('new', 20), gen: tj('gen', 5, { kind: 'generator' }), disk: tj('disk', 30, { res: ['disk'] }) };
    const cur = { old: { level: 1, resources: ['cpu'] }, new: { level: 1, resources: ['cpu'] }, gen: { level: 2, resources: ['cpu'] }, disk: { level: 1, resources: ['disk'] } };
    let r = P.plan(jobs, cur, { priority: [], over: ['disk'] }, 100 * S, cfg, {}); // adopted: the relief clock starts now
    expect(r.desired).toEqual(cur);
    r = P.plan(jobs, r.desired, { priority: [], over: ['disk'] }, 120 * S, cfg, r.last);
    expect(r.desired).toEqual(cur);
    r = P.plan(jobs, r.desired, { priority: [], over: ['disk'] }, 130 * S, cfg, r.last);
    // both CPU caps lift together, the paused generator steps to a cap; the disk cap stays while disk presses
    expect(r.desired).toEqual({ gen: { level: 1, resources: ['cpu'] }, disk: { level: 1, resources: ['disk'] } });
    r = P.plan(jobs, r.desired, { priority: [], over: [] }, 150 * S, cfg, r.last);
    expect(Object.keys(r.desired)).toEqual(['gen', 'disk']);
    r = P.plan(jobs, r.desired, { priority: [], over: [] }, 160 * S, cfg, r.last);
    expect(r.desired).toEqual({});
  });
  it('keeps a throttle while its resource presses; drops dead jobs', () => {
    const cur = { a: { level: 1, resources: ['gpu'] }, gone: { level: 2, resources: ['cpu'] } };
    expect(P.plan({ a: tj('a', 0, { res: ['gpu'] }) }, cur, { priority: ['gpu'], over: [] }, 500 * S, cfg, { changeAt: 0 }).desired).toEqual({ a: { level: 1, resources: ['gpu'] } });
  });
  it('pressureOf', () => {
    expect(P.pressureOf({ active: { gpu: 'x' } }, { over: { cpu: true, ram: false } })).toEqual({ priority: ['gpu'], over: ['cpu'] });
  });
});

describe('commandSegments & classifyCommand', () => {
  it('matches only the leading command of each segment', () => {
    expect(P.commandSegments('cd x && npm test')).toEqual([['cd', 'x'], ['npm', 'test']]);
    expect(P.commandSegments('FOO=1 npm run build | tee log')).toEqual([['npm', 'run', 'build'], ['tee', 'log']]);
    expect(P.commandSegments("echo 'npm test' && ls")).toEqual([['echo', '""'], ['ls']]);
  });
  it('strips heredoc bodies so their content is not matched', () => {
    const segs = P.commandSegments('cat <<EOF\nnpm test\nffmpeg x\nEOF\necho done');
    expect(segs.some((t) => t[0] === 'npm' || t[0] === 'ffmpeg')).toBe(false);
    expect(segs).toContainEqual(['echo', 'done']);
  });
  it('heavy kinds', () => {
    expect(P.commandKind('cd x && npm test')).toBe('npm test');
    expect(P.commandKind('npm run build')).toBe('npm build');
    expect(P.commandKind('npx vitest run a.test.js')).toBe('vitest');
    expect(P.commandKind('cargo build --release')).toBe('cargo build');
    expect(P.commandKind('docker compose up -d')).toBe('docker');
    expect(P.commandKind('ffmpeg -i a.mp4 b.mkv')).toBe('ffmpeg');
    expect(P.classifyCommand('ffmpeg -i a.mp4 b.mkv').resources).toContain('gpu');
  });
  it('sees the build or test behind the flags of npx, npm and python -m', () => {
    expect(P.commandKind('npx --yes vitest run')).toBe('vitest');
    expect(P.commandKind('npx -y -p playwright@1.50 playwright test')).toBe('playwright');
    expect(P.commandKind('npm --prefix plugins/devops test')).toBe('npm test');
    expect(P.commandKind('npm -w api run test:unit')).toBe('npm test');
    expect(P.commandKind('npm run -s build')).toBe('npm build');
    expect(P.commandKind('pnpm -w build')).toBe('pnpm build');
    expect(P.commandKind('pnpm --filter web build')).toBe('pnpm build');
    expect(P.commandKind('python -m pytest -q')).toBe('pytest');
    for (const c of ['npm --prefix test start', 'npm run -s lint', 'npm --prefix build', 'npx --yes serve', 'npx', 'python -m http.server']) {
      expect([c, P.commandKind(c)]).toEqual([c, null]);
    }
  });
  it('git, gh and info flags are never heavy (D1 false positives)', () => {
    for (const c of ['git status', 'git log', 'gh pr list', 'ffmpeg -version', 'ffmpeg --help', 'node --version', 'go version', 'cargo --help', 'ls -la']) {
      expect(P.commandKind(c)).toBe(null);
    }
  });
  it('escapes: minimal, segment-anchored; nohup is not an escape', () => {
    expect(P.classifyCommand('wsl -e make').escape).toBe(true);
    expect(P.classifyCommand('schtasks /create /tn x').escape).toBe(true);
    expect(P.classifyCommand('Start-Process foo -Verb RunAs').escape).toBe(true);
    expect(P.classifyCommand('sc create svc binPath= x').escape).toBe(true);
    expect(P.classifyCommand('systemd-run --user x').escape).toBe(true);
    expect(P.classifyCommand('nohup npm start').escape).toBe(false);
    expect(P.classifyCommand('echo wslconfig').escape).toBe(false);
    expect(P.classifyCommand('sc query svc').escape).toBe(false);
  });
});

describe('admit', () => {
  const now = 1000 * S;
  const st = (o = {}) => ({ heartbeat: now - S, pressure: { priority: [], over: [] }, sys: { freeMB: 20000 }, ...o });
  it('light commands pass even under pressure', () => {
    expect(P.admit({ command: 'git status', now, state: st({ pressure: { priority: ['cpu'], over: [] } }), cfg }).decision).toBe('allow');
  });
  it('defers only when a resource the command loads is pressed', () => {
    expect(P.admit({ command: 'npm test', now, state: st({ pressure: { priority: ['gpu'], over: [] }, priorityBy: 'c:/games' }), cfg }).decision).toBe('allow'); // npm test loads cpu/disk/ram, not gpu
    expect(P.admit({ command: 'ollama run x', now, state: st({ pressure: { priority: ['gpu'], over: [] }, priorityBy: 'c:/games' }), cfg })).toMatchObject({ decision: 'defer', reason: 'priority:c:/games' });
    expect(P.admit({ command: 'ffmpeg -i a.wav b.mp3', now, state: st({ pressure: { priority: ['cpu'], over: [] } }), cfg }).reason).toBe('priority:app');
    expect(P.admit({ command: 'docker build .', now, state: st({ pressure: { priority: [], over: ['disk'] } }), cfg }).reason).toBe('budget:disk');
  });
  it('builds, tests and browser checks never wait for a priority app alone (only for its slot, RAM or the 80 % budget)', () => {
    const prio = st({ pressure: { priority: ['cpu', 'gpu', 'disk', 'ram'], over: [] }, priorityBy: 'c:/games' });
    const over = st({ pressure: { priority: [], over: ['cpu', 'disk'] } });
    for (const cmd of ['npm test', 'npx vitest run a.test.ts', 'npx playwright test', 'npx tsc --noEmit', 'npm run build', 'cargo build']) {
      expect([cmd, P.admit({ command: cmd, now, state: prio, cfg }).decision]).toEqual([cmd, 'allow']);
      expect([cmd, P.admit({ command: cmd, now, state: over, cfg }).reason]).toEqual([cmd, 'budget:cpu,disk']);
    }
  });
  it('escape routes defer only while pressed', () => {
    expect(P.admit({ command: 'schtasks /run /tn x', now, state: st(), cfg }).decision).toBe('allow');
    expect(P.admit({ command: 'schtasks /run /tn x', now, state: st({ pressure: { priority: ['cpu'], over: [] } }), cfg }).decision).toBe('defer');
  });
  it('plain free-RAM check with expected MB (no reservations)', () => {
    expect(P.admit({ command: 'npm test', now, state: st({ sys: { freeMB: 6000 } }), cfg })).toMatchObject({ decision: 'allow', reason: 'slot' });
    expect(P.admit({ command: 'npm test', now, state: st({ sys: { freeMB: 6000 } }), kinds: { 'npm test': { peakMB: 3000 } }, cfg })).toMatchObject({ decision: 'defer', reason: 'ram' });
  });
  it('no or stale watcher → allow (fail open)', () => {
    expect(P.admit({ command: 'npm test', now, state: null, cfg }).reason).toBe('watcher-absent');
    expect(P.admit({ command: 'npm test', now, state: st({ heartbeat: now - 2 * MIN, pressure: { priority: ['cpu'], over: [] } }), cfg }).decision).toBe('allow');
  });
});

describe('24 h review: host tree, background tools, culprits', () => {
  const DESK = 'C:/Program Files/WindowsApps/Claude_2.26454.0.0_x64__pzs8sxrjxfjjc/app/Claude.exe';
  it('A: the Desktop app is recognised by name + WindowsApps\\Claude_ path, any version', () => {
    expect(P.isClaudeDesktop({ name: 'Claude.exe', path: DESK })).toBe(true);
    expect(P.isClaudeDesktop({ name: 'Claude.exe', path: DESK.replace('2.26454.0.0', '9.1.0.0') })).toBe(true);
    expect(P.isClaudeDesktop({ name: 'claude.exe', path: 'C:/Users/J/AppData/Roaming/Claude/claude-code/2/x/claude.exe' })).toBe(false);
    expect(P.isClaudeDesktop({ name: 'node.exe', path: DESK })).toBe(false);
  });
  it('A: the MSIX folder with a publisher prefix (AnthropicPBC.Claude_…) is the Desktop app, never a Claude root', () => {
    // 2026-12-13: the main Claude.exe under AnthropicPBC.Claude_ counted as a Claude root,
    // so its GPU process became a "job" and was capped while a game had priority.
    const MSIX = 'C:\\Program Files\\WindowsApps\\AnthropicPBC.Claude_19.9903.1.0_x64__fnn82j28hfe8t\\app\\Claude.exe';
    expect(P.isClaudeDesktop({ name: 'Claude.exe', path: MSIX })).toBe(true);
    expect(P.isClaudeRoot({ name: 'Claude.exe', path: MSIX, cmd: `"${MSIX}"` })).toBe(false);
    expect(P.isClaudeDesktop({ name: 'Claude.exe', path: 'C:\\Program Files\\WindowsApps\\Foo.NotClaude_1.0_x64__p\\app\\Claude.exe' })).toBe(false);
  });
  it('A: host tree = Desktop processes + non-OS ancestors of a Claude root + all descendants; OS parents never', () => {
    const isOs = (x) => /^C:\/Windows\//i.test(x.path || '');
    const procs = [
      { pid: 1, ppid: 0, name: 'explorer.exe', path: 'C:/Windows/explorer.exe', startMs: 0 },
      { pid: 10, ppid: 1, name: 'Claude.exe', path: DESK, startMs: 10 },
      { pid: 11, ppid: 10, name: 'node.exe', path: 'C:/Program Files/nodejs/node.exe', cmd: 'vite', startMs: 20 },
      { pid: 12, ppid: 11, name: 'esbuild.exe', path: 'C:/p/node_modules/@esbuild/win32-x64/esbuild.exe', startMs: 21 },
      { pid: 20, ppid: 1, name: 'Code.exe', path: 'C:/Users/J/AppData/Local/Programs/Microsoft VS Code/Code.exe', startMs: 5 },
      { pid: 21, ppid: 20, name: 'claude.exe', path: 'C:/Users/J/.local/bin/claude.exe', startMs: 30 },
      { pid: 22, ppid: 20, name: 'pwsh.exe', path: 'C:/Program Files/PowerShell/7/pwsh.exe', startMs: 31 },
      { pid: 30, ppid: 1, name: 'game.exe', path: 'D:/Games/x/game.exe', startMs: 40 },
    ];
    expect([...P.hostPids(procs, isOs)].sort((a, b) => a - b)).toEqual([10, 11, 12, 20, 21, 22]);
    expect(P.hostPids(procs.filter((x) => x.pid === 30 || x.pid === 1), isOs).size).toBe(0);
  });
  it('A: background tools never earn priority from load, not even in the foreground; noLearn extends the set', () => {
    const fg = (pid) => ({ pid, fullscreen: false, idleMs: 100 });
    const ctx = (o = {}) => ({ cfg, libraryRoots: [], libraryDirs: [], learned: {}, manual: false, foreground: null, sysUse: { cpu: 95, gpu: 95 }, diskPressed: true, ...o });
    const tools = [
      proc({ pid: 1, name: 'bash.exe', path: 'C:/Program Files/Git/usr/bin/bash.exe', cpuPct: 50 }),
      proc({ pid: 2, name: 'OneDrive.Sync.Service.exe', path: 'C:/Program Files/Microsoft OneDrive/25.1/OneDrive.Sync.Service.exe', ioBps: 100e6 }),
      proc({ pid: 3, name: '7zG.exe', path: 'C:/Program Files/7-Zip/7zG.exe', cpuPct: 80 }),
      proc({ pid: 4, name: 'GoogleUpdater.exe', path: 'C:/Program Files (x86)/Google/GoogleUpdater/updater.exe', cpuPct: 30 }),
      proc({ pid: 5, name: 'Unity Hub.exe', path: 'C:/Program Files/Unity Hub/Unity Hub.exe', ioBps: 100e6 }),
    ];
    for (const t of tools) expect([t.name, P.updatePriority({}, [t], 0, ctx({ foreground: fg(t.pid) })).active]).toEqual([t.name, {}]);
    const sync = proc({ pid: 6, name: 'sync.exe', path: 'C:/Sync/sync.exe', cpuPct: 50 });
    expect(P.updatePriority({}, [sync], 0, ctx({ foreground: fg(6) })).active.cpu).toBeTruthy();
    expect(P.updatePriority({}, [sync], 0, ctx({ foreground: fg(6), cfg: merge(cfg, { noLearn: ['c:/sync'] }) })).active).toEqual({});
    expect(P.isBackgroundTool('c:/program files/github desktop', 'GitHubDesktop.exe')).toBe(false);
  });
  it('E/F: culprit per resource — the priority app, else the dominant consumer grouped by class + name', () => {
    const classes = new Map([[1, 'foreign'], [2, 'foreign'], [3, 'claude'], [4, 'self']]);
    const procs = [
      proc({ pid: 1, name: 'OneDrive.Sync.Service.exe', memMB: 33 * 1024, iops: 900, ioBps: 4 * 1048576 }),
      proc({ pid: 2, name: 'OneDrive.Sync.Service.exe', memMB: 1024 }),
      proc({ pid: 3, name: 'node.exe', cpuPct: 60, memMB: 2000 }),
      proc({ pid: 4, name: 'node.exe', cpuPct: 99 }),
      proc({ pid: 0, name: 'System Idle Process', cpuPct: 95 }),
    ];
    const c = P.culprits(procs, classes, ['ram', 'cpu', 'disk', 'gpu'], { gpu: 'c:/games/foo' });
    expect(c.ram).toMatchObject({ name: 'OneDrive.Sync.Service.exe', cls: 'foreign', text: 'RAM: OneDrive.Sync.Service.exe 34.0 GB' });
    expect(c.cpu.text).toBe('CPU: node.exe (claude) 60 %');
    expect(c.disk.text).toBe('disk: OneDrive.Sync.Service.exe 900 IO/s, 4 MB/s');
    expect(c.gpu).toMatchObject({ cls: 'priority', text: 'GPU: foo has priority' });
    expect(P.isHog(c.ram, 'ram', cfg, 65536)).toBe(true);
    expect(P.isHog(c.ram, 'ram', cfg, 256 * 1024)).toBe(false);
    expect(P.isHog(c.cpu, 'cpu', cfg, 65536)).toBe(false); // Claude's own job: never a toast
    expect(P.isHog(c.disk, 'disk', cfg, 65536)).toBe(true);
    expect(P.pressedText({ pressed: ['ram'], reason: 'budget:ram' }, { culprit: c })).toBe(c.ram.text);
    expect(P.pressedText({ pressed: ['cpu'], reason: 'budget:cpu' }, {})).toBe('CPU');
  });
  it('E: admit names the pressed resources; `governor wait` itself is light for the gate', () => {
    const now = 1e9;
    const st = { heartbeat: now, pressure: { priority: [], over: ['disk', 'ram'] }, sys: { freeMB: 30000 } };
    expect(P.admit({ command: 'docker build .', now, state: st, cfg }).pressed).toEqual(['disk', 'ram']);
    expect(P.admit({ command: 'npm ci', now, state: { ...st, pressure: { priority: [], over: [] }, sys: { freeMB: 100 } }, cfg })).toMatchObject({ decision: 'defer', reason: 'ram', pressed: ['ram'] });
    for (const c of ['node "C:/x/scripts/governor/cli.js" wait abc-123', 'node "C:/x/cli.js" wait --command "npm ci" --timeout 10m']) {
      expect(P.classifyCommand(c)).toMatchObject({ kind: null, escape: false });
      expect(P.admit({ command: c, now, state: st, cfg }).decision).toBe('allow');
    }
  });
});

describe('wave 5', () => {
  it('R2: hostKeys = app keys of every ancestor of a Claude root (real Desktop chain shape)', () => {
    const DESK = 'C:/Program Files/WindowsApps/Claude_2.19675.0.0_x64__pzs8sxrjxfjjc/app/Claude.exe';
    const procs = [
      { pid: 9028, ppid: 1, name: 'explorer.exe', path: 'C:/Windows/explorer.exe', startMs: 0 },
      { pid: 13716, ppid: 9028, name: 'Claude.exe', path: DESK, cmd: '"Claude.exe"', startMs: 10 },
      { pid: 15080, ppid: 13716, name: 'Claude.exe', path: DESK, cmd: 'Claude.exe --type=gpu-process', startMs: 11 },
      { pid: 28064, ppid: 13716, name: 'claude.exe', path: 'C:/Users/J/AppData/Roaming/Claude/claude-code/2.1.286/x/claude.exe', startMs: 100 },
      { pid: 777, ppid: 1, name: 'Code.exe', path: 'C:/Users/J/AppData/Local/Programs/Microsoft VS Code/Code.exe', startMs: 5 },
    ];
    const keys = P.hostKeys(procs, (x) => P.appKey(x.path));
    expect(keys.has(P.appKey(DESK))).toBe(true);
    expect(P.isClaudeRoot(procs[2])).toBe(false);
    expect(keys.has(P.appKey(procs[4].path))).toBe(false); // VS Code is not hosting this Claude
    const viaCode = [...procs, { pid: 30000, ppid: 777, name: 'claude.exe', path: 'C:/x/claude-code/claude.exe', startMs: 200 }];
    expect(P.hostKeys(viaCode, (x) => P.appKey(x.path)).has(P.appKey(procs[4].path))).toBe(true);
  });
  it('R8: foreign disk IO earns priority only while the disk budget is pressed', () => {
    const ctx = (diskPressed) => ({ cfg, libraryRoots: [], libraryDirs: [], learned: {}, manual: false, foreground: { pid: 5, fullscreen: false, idleMs: 10 * MIN }, diskPressed });
    const io = [proc({ pid: 5, name: 'sync.exe', path: 'C:/Sync/sync.exe', ioBps: 500 * 1024 * 1024 })];
    expect(P.updatePriority({}, io, 0, ctx(false)).active).toEqual({});
    expect(P.updatePriority({}, io, 0, ctx(true)).active.disk).toBeTruthy();
  });
  it('R9: shell wrappers, script prefixes, -v only as version for a known set', () => {
    expect(P.commandKind('bash -c "npm test"')).toBe('npm test');
    expect(P.commandKind('cmd /c "cargo build"')).toBe('cargo build');
    expect(P.commandKind('pwsh -NoProfile -Command "npm run build:prod"')).toBe('npm build');
    expect(P.commandKind('npm run test:unit')).toBe('npm test');
    expect(P.commandKind('node -v')).toBe(null);
    expect(P.commandKind('cargo build -v')).toBe('cargo build');
    expect(P.commandKind('ffmpeg -v quiet -i a.mp4 b.mkv')).toBe('ffmpeg');
    expect(P.commandKind('git commit -m "npm test"')).toBe(null);
  });
});

describe('self-check (wave 6)', () => {
  const tj = (id, o = {}) => ({ id, heavy: true, heavySince: 0, startMs: 0, res: ['cpu'], kind: 'build', gpu: false, ...o });
  it('a Claude-launched app the user works in (foreground / non-headless browser) is never throttled, and an existing throttle is dropped', () => {
    const jobs = new Map([['j', { id: 'j', rootPid: 1, startMs: 0, pids: [{ pid: 1, startMs: 0 }, { pid: 2, startMs: 0 }], cpuPct: 90, gpuPct: 0, ioBps: 0, memMB: 0, listening: false }]]);
    let t = {};
    for (let s = 0; s <= 30; s += 2) t = P.trackJobs(t, jobs, s * 1000, cfg, { userPids: new Set([2]) });
    expect(t.j.kind).toBe('user-app');
    expect(P.maxLevel(t.j)).toBe(0);
    expect(P.plan(t, {}, { priority: ['cpu'], over: ['cpu'] }, 60000, cfg).desired).toEqual({});
    expect(P.plan(t, { j: { level: 2, resources: ['cpu'] } }, { priority: ['cpu'], over: [] }, 60000, cfg).desired).toEqual({});
    expect(P.isUserAppProc({ name: 'chrome.exe', cmd: 'chrome.exe https://x' })).toBe(true);
    expect(P.isUserAppProc({ name: 'chrome.exe', cmd: 'chrome.exe --headless=new' })).toBe(false);
    expect(P.isUserAppProc({ name: 'node.exe', cmd: 'node build' })).toBe(false);
    expect(P.maxLevel(tj('x'))).toBe(1);
  });
  it('`npm i -g @anthropic-ai/claude-code` is not a Claude root; the installed CLI path is', () => {
    expect(P.isClaudeRoot({ name: 'npm.cmd', cmd: 'npm i -g @anthropic-ai/claude-code' })).toBe(false);
    expect(P.isClaudeRoot({ name: 'node.exe', cmd: 'node C:/npm/node_modules/@anthropic-ai/claude-code/cli.js' })).toBe(true);
  });
  it('wsl / schtasks management commands are not escape routes; workloads are', () => {
    for (const c of ['wsl --list', 'wsl -l -v', 'wsl --shutdown', 'wsl --status', 'schtasks /query /tn x', 'wsl -d Ubuntu --cd ~ --version']) expect([c, P.classifyCommand(c).escape]).toEqual([c, false]);
    for (const c of ['wsl -e make', 'wsl make', 'wsl -d Ubuntu -- npm test', 'schtasks /create /tn x', 'schtasks /run /tn x']) expect([c, P.classifyCommand(c).escape]).toEqual([c, true]);
  });
});

describe('priority app vs many short builds and tests (#1115)', () => {
  const now = 1000 * S;
  const base = { heartbeat: now - S, pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games', sys: { freeMB: 20000 }, jobs: [], admitted: [] };
  it('six dotnet test under a CPU priority app: one admit, five defer with a priority reason', () => {
    const state = { ...base, admitted: [] };
    const res = [];
    for (let i = 0; i < 6; i++) {
      const r = P.admit({ command: 'dotnet test', now, state, cfg });
      res.push(r);
      if (r.decision === 'allow') state.admitted.push({ at: now, kind: r.kind, mb: r.expectedMB });
    }
    expect(res.filter((r) => r.decision === 'allow')).toHaveLength(1);
    expect(res.filter((r) => r.decision === 'defer').every((r) => r.reason === 'priority:c:/games')).toBe(true);
  });
  it('counts running build jobs from state.jobs; disk priority too; gpu-only priority and no priority stay open', () => {
    const jobs = [{ id: 'a', name: 'dotnet.exe', kind: 'build', heavy: false, cmdKind: 'dotnet test', cpuPct: 12 }];
    // An idle `governor wait`, a shell or `tail -f` holds no slot; a CPU-burning job without a known kind does.
    const idle = [{ id: 'w', name: 'node.exe', kind: 'foreground', heavy: false, cmdKind: null, cpuPct: 0 }];
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs: idle }, cfg }).decision).toBe('allow');
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs: [{ ...idle[0], cpuPct: 30 }] }, cfg }).decision).toBe('defer');
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs: [{ id: 'o', kind: 'build' }] }, cfg }).decision).toBe('allow'); // older watcher state
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs }, cfg })).toMatchObject({ decision: 'defer', reason: 'priority:c:/games' });
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs, pressure: { priority: ['disk'], over: [] } }, cfg }).decision).toBe('defer');
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs, pressure: { priority: ['gpu'], over: [] } }, cfg }).decision).toBe('allow');
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs, pressure: { priority: [], over: [] } }, cfg }).decision).toBe('allow');
    expect(P.admit({ command: 'dotnet test', now, state: base, cfg }).decision).toBe('allow'); // no jobs -> allow
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, jobs }, cfg: merge(cfg, { admission: { slotsUnderPriority: 2 } }) }).decision).toBe('allow');
  });
  it('an admission older than reserveMs no longer holds the slot', () => {
    const old = [{ at: now - cfg.admission.reserveMs - S, kind: 'dotnet test', mb: 361 }];
    expect(P.admit({ command: 'dotnet test', now, state: { ...base, admitted: old }, cfg }).decision).toBe('allow');
  });
  it('summed load of short jobs is throttled although no single job is heavy', () => {
    const jobs = {};
    for (let i = 0; i < 6; i++) jobs[`j${i}`] = { id: `j${i}`, kind: 'build', heavy: false, heavySince: null, res: [], startMs: 100 * S + i * S, cpuPct: 15, gpu: false };
    const { desired } = P.plan(jobs, {}, { priority: ['cpu'], over: [] }, 200 * S, cfg);
    expect(Object.keys(desired).sort()).toEqual(['j1', 'j2', 'j3', 'j4', 'j5']); // newest five yield, the oldest keeps running
    expect(desired.j5).toEqual({ level: 1, resources: ['cpu'] });
    expect(jobs.j5.heavy).toBe(false); // input untouched
    // over budget (no priority app): one step per escalateMs, newest first
    expect(Object.keys(P.plan(jobs, {}, { priority: [], over: ['cpu'] }, 200 * S, cfg).desired)).toEqual(['j5']);
    // no CPU pressure, or user apps / servers: nothing to aggregate
    expect(P.plan(jobs, {}, { priority: ['gpu'], over: [] }, 200 * S, cfg).desired).toEqual({});
    const mixed = { a: { ...jobs.j0, kind: 'user-app' }, b: { ...jobs.j1, kind: 'server' }, c: jobs.j2 };
    expect(P.plan(mixed, {}, { priority: ['cpu'], over: [] }, 200 * S, cfg).desired).toEqual({});
  });
  it('RAM: two admits in the same tick, free RAM covers one peak plus headroom -> second defers ram', () => {
    const free = 361 + cfg.admission.headroomMB + 200;
    const kinds = { 'dotnet test': { peakMB: 361 } };
    const state = { heartbeat: now - S, pressure: { priority: [], over: [] }, sys: { freeMB: free }, admitted: [] };
    const first = P.admit({ command: 'dotnet test', now, state, kinds, cfg });
    expect(first).toMatchObject({ decision: 'allow', expectedMB: 361 });
    state.admitted.push({ at: now, kind: first.kind, mb: first.expectedMB });
    expect(P.admit({ command: 'dotnet test', now, state, kinds, cfg })).toMatchObject({ decision: 'defer', reason: 'ram' });
    expect(P.admit({ command: 'dotnet test', now: now + cfg.admission.reserveMs, state, kinds, cfg }).decision).toBe('allow');
  });
});

describe('spawn storm at 100 % CPU without a priority app', () => {
  const now = 1000 * S;
  const base = { heartbeat: now - S, pressure: { priority: [], over: ['cpu'] }, priorityBy: null, sys: { freeMB: 20000 }, jobs: [], admitted: [] };
  it('CPU over budget: parallel test suites share slotsOverBudget slots', () => {
    const one = merge(cfg, { admission: { slotsOverBudget: 1 } });
    const state = { ...base, admitted: [] };
    const res = [];
    for (let i = 0; i < 4; i++) {
      const r = P.admit({ command: 'npx vitest run', now, state, cfg: one });
      res.push(r);
      if (r.decision === 'allow') state.admitted.push({ at: now, kind: r.kind, mb: r.expectedMB });
    }
    expect(res.filter((r) => r.decision === 'allow')).toHaveLength(1);
    expect(res.filter((r) => r.decision === 'defer').every((r) => r.reason === 'budget:cpu')).toBe(true);
    const jobs = [{ id: 'a', name: 'node.exe', kind: 'foreground', heavy: false, cmdKind: 'vitest', cpuPct: 1 }];
    expect(P.admit({ command: 'npm test', now, state: { ...base, jobs }, cfg: one })).toMatchObject({ decision: 'defer', reason: 'budget:cpu' });
    expect(P.admit({ command: 'npm test', now, state: { ...base, jobs }, cfg: merge(cfg, { admission: { slotsOverBudget: 2 } }) }).decision).toBe('allow');
  });
  it('the 80 % rule holds back every new build/test while ANY resource is over budget (default 0 slots)', () => {
    expect(cfg.admission.slotsOverBudget).toBe(0);
    for (const r of ['cpu', 'gpu', 'disk', 'ram']) {
      const state = { ...base, pressure: { priority: [], over: [r] } };
      expect(P.admit({ command: 'npx vitest run', now, state, cfg })).toMatchObject({ decision: 'defer', reason: `budget:${r}`, pressed: [r] });
      expect(P.admit({ command: 'npm run build', now, state, cfg }).decision).toBe('defer');
    }
    expect(P.admit({ command: 'npm test', now, state: { ...base, pressure: { priority: [], over: ['gpu', 'ram'] } }, cfg }).reason).toBe('budget:gpu,ram');
    // under budget, and light commands, still start at once
    expect(P.admit({ command: 'npm test', now, state: { ...base, pressure: { priority: [], over: [] } }, cfg }).decision).toBe('allow');
    expect(P.admit({ command: 'git status', now, state: base, cfg }).decision).toBe('allow');
  });
  it('budget thresholds sit at 80 % for every resource', () => {
    const b = cfg.budget;
    expect(b.highPct).toBe(80);
    expect(b.diskActivePct).toBe(80);
    expect(100 - b.ramFreePct).toBe(80);
    const at = (sys) => P.updateBudget(null, { cpuPct: 10, gpuPct: 10, diskBusyPct: 10, diskMs: 1, diskQueue: 0, totalMB: 100000, freeMB: 50000, pagesPerSec: 0, ...sys }, now, cfg).over;
    expect(at({}).ram).toBe(false);
    expect(at({ freeMB: 21000 }).ram).toBe(false); // 79 % used
    expect(at({ freeMB: 19000 }).ram).toBe(true); // 81 % used
    expect(at({ diskBusyPct: 85, diskMs: 40 }).disk).toBe(true); // 85 % active and slow
    expect(at({ diskBusyPct: 85, diskMs: 1 }).disk).toBe(false); // busy but responsive NVMe
    expect(at({ gpuPct: 85 }).gpu).toBe(true);
    expect(at({ cpuPct: 85 }).cpu).toBe(true);
  });
  it('a job forking many short-lived children turns heavy on CPU although its measured CPU is ~0', () => {
    const at = (s, n) => new Map([['j', { id: 'j', rootPid: 1, startMs: 0, pids: [{ pid: 1, startMs: 0 }, ...Array.from({ length: n }, (_, i) => ({ pid: s * 100 + i + 2, startMs: s * S }))], cpuPct: 0.4, gpuPct: 0, ioBps: 0, memMB: 0, listening: false, session: 's1' }]]);
    let t = {};
    // a fresh scan every 15 s with 10 new children, reused lists (same pids) on the ticks between
    for (let s = 0; s <= 45; s += 3) t = P.trackJobs(t, at(Math.floor(s / 15) * 15, 10), s * S, cfg);
    expect(t.j.churn).toBe(10);
    expect(t.j.heavy).toBe(true);
    expect(t.j.res).toContain('cpu');
    let q = {};
    for (let s = 0; s <= 45; s += 3) q = P.trackJobs(q, at(Math.floor(s / 15) * 15, 2), s * S, cfg);
    expect(q.j.heavy).toBe(false);
  });
  it('#1387: CPU over budget + a job with >= 8 new children per scan and ~0 own CPU is capped at once and named culprit, not Defender', () => {
    const job = { id: 'v', name: 'node.exe', cmd: 'node vitest run', kind: 'build', heavy: false, startMs: 5, cpuPct: 0.5, res: [], churn: 10, churnNow: 10 };
    const over = { priority: [], over: ['cpu'] };
    const { desired } = P.plan({ v: job }, {}, over, 100 * S, cfg);
    expect(desired).toEqual({ v: { level: 1, resources: ['cpu'] } }); // within one tick, far below 20 s
    // below the churn bar, or CPU within budget: untouched
    expect(P.plan({ v: { ...job, churnNow: 3 } }, {}, over, 100 * S, cfg).desired).toEqual({});
    expect(P.plan({ v: job }, {}, { priority: [], over: [] }, 100 * S, cfg).desired).toEqual({});
    // culprit: Defender (os) is the top raw CPU consumer, the spawning job is named instead
    const procs = [{ pid: 1, name: 'MsMpEng.exe', cpuPct: 16 }, { pid: 2, name: 'node.exe', cpuPct: 0.5 }];
    const classes = new Map([[1, 'os'], [2, 'claude']]);
    expect(P.culprits(procs, classes, ['cpu'], {}).cpu.name).toBe('MsMpEng.exe');
    const c = P.culprits(procs, classes, ['cpu'], {}, { v: job }, cfg.heavy.churnPerScan).cpu;
    expect(c).toMatchObject({ name: 'node.exe', cls: 'claude' });
    expect(c.text).toContain('spawning 10 processes');
    // stale carried churn of an idle job (same pid list, no new children now) under foreign CPU load: not heavy, not culprit
    const idle = { ...job, churn: 10, churnNow: 0 };
    expect(P.plan({ v: idle }, {}, over, 100 * S, cfg).desired).toEqual({});
    expect(P.culprits(procs, classes, ['cpu'], {}, { v: idle }, cfg.heavy.churnPerScan).cpu.name).toBe('MsMpEng.exe');
  });
});
