const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUsage, devopsPids, createLocator, scriptOf, KEEP_DAYS } = require('./usage');
const { attach, watch } = require('./usage-watch');
const { createFakeAdapter } = require('./adapters/fake');

const ROOT = 'C:\\Users\\a\\AppData\\Local\\Claude-Data\\x\\rpm\\1\\2\\plugin_01AbC';
const CACHE = 'C:\\Users\\a\\.claude\\plugins\\cache\\dotclaude\\devops\\0.467.0';
const NODE = '"C:\\Program Files\\nodejs\\node.exe"';
const isDevops = (root) => root.endsWith('plugin_01AbC');
const locate = createLocator(isDevops);
const T0 = Date.UTC(2026, 11, 30, 10);

const proc = (pid, ppid, name, cmd = '', o = {}) => ({ pid, ppid, name, cmd, path: '', startMs: T0 - 100000, cpuMs: 0, memMB: 10, ...o });
const claude = proc(100, 1, 'claude.exe');
const groupsOf = (procs, selfPids = []) => Object.fromEntries(devopsPids(procs, { selfPids, locate }));

describe('whose process it is', () => {
  it('knows the plugin by its install folder, in every group', () => {
    expect(groupsOf([
      claude,
      proc(1, 0, 'node.exe', `${NODE} ${CACHE}\\scripts\\governor\\watcher.js`),
      proc(2, 1, 'powershell.exe', `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${CACHE}\\scripts\\governor\\adapters\\win-helper.ps1`),
      proc(3, 100, 'node.exe', `node ${ROOT.replace(/\\/g, '/')}/mcp-server/index.js`),
      proc(4, 100, 'node.exe', `${NODE} "${ROOT}\\mcp-server\\ship\\cli.js" ship_run -`),
      proc(5, 100, 'bash.exe', 'bash -c "command -v node >/dev/null 2>&1 || { echo \'{\\"systemMessage\\":\\"devops inactive: node/git missing\\"}\'; exit 0; }"'),
      proc(6, 5, 'node.exe', `${NODE} ${ROOT}\\hooks\\dispatch\\dispatch.js PreToolUse`),
      proc(7, 1, 'node.exe', `${NODE} C:\\Users\\a\\.claude\\devops-jobs\\home-backup.js run`),
      proc(8, 0, 'node.exe', `${NODE} "${ROOT}\\scripts\\bedtime-shutdown.js" run`),
    ])).toEqual({ 1: 'guard', 2: 'guard', 3: 'mcp', 4: 'ship', 5: 'hooks', 6: 'hooks', 7: 'jobs', 8: 'other' });
  });

  it('counts what a devops process started: the test run of a ship, the git call of a hook', () => {
    const g = groupsOf([
      proc(3, 100, 'node.exe', `node ${ROOT}\\mcp-server\\index.js`),
      proc(10, 3, 'cmd.exe', 'cmd /c "npm run test"'),
      proc(11, 10, 'node.exe', 'node vitest.mjs run'),
      proc(6, 100, 'node.exe', `node ${ROOT}\\hooks\\dispatch\\dispatch.js Stop`),
      proc(12, 6, 'git.exe', 'git status'),
    ]);
    expect(g).toEqual({ 3: 'mcp', 10: 'ship', 11: 'ship', 6: 'hooks', 12: 'hooks' });
  });

  it('leaves out Claude Code, its commands, other plugins, the repo checkout and the user\'s browser', () => {
    expect(groupsOf([
      claude,
      proc(20, 100, 'bash.exe', `bash -c "node ${ROOT}/scripts/x.js"`), // Claude's shell, not the script
      proc(21, 20, 'node.exe', 'node vitest.mjs run plugins/devops/scripts/governor'),
      proc(22, 100, 'node.exe', 'node P:\\Projects\\dotclaude\\plugins\\devops\\hooks\\dispatch\\dispatch.js Stop'),
      proc(23, 100, 'node.exe', 'node C:\\x\\rpm\\1\\2\\plugin_09Zz\\mcp-server\\index.js'),
      proc(24, 100, 'node.exe', `node -e "require('${ROOT}\\scripts\\a.js')"`),
      proc(30, 0, 'node.exe', `node ${ROOT}\\scripts\\concept-open.js`),
      proc(31, 30, 'msedge.exe', 'msedge.exe https://x'), // opened for the user
      proc(32, 30, 'claude.exe', 'claude -p'), // Claude Code that devops started
      proc(33, 32, 'node.exe', 'node build.js'),
    ])).toEqual({ 30: 'other' });
  });

  it('counts a headless browser with its children, and only the wrapper of a filtered command', () => {
    expect(groupsOf([
      proc(30, 0, 'node.exe', `node ${ROOT}\\scripts\\refresh-usage-headless.js`),
      proc(31, 30, 'msedge.exe', 'msedge.exe --headless=new https://x'),
      proc(34, 31, 'msedge.exe', 'msedge.exe --type=renderer'),
      proc(40, 100, 'node.exe', `node ${ROOT}\\scripts\\run-filtered.js -- npm test`),
      proc(41, 40, 'node.exe', 'node vitest.mjs run'),
    ])).toEqual({ 30: 'other', 31: 'other', 34: 'other', 40: 'other' });
  });

  it('never follows a parent pid that was reused', () => {
    expect(groupsOf([
      proc(3, 0, 'node.exe', `node ${ROOT}\\mcp-server\\index.js`, { startMs: T0 }),
      proc(50, 3, 'game.exe', 'game.exe', { startMs: T0 - 50000 }),
    ])).toEqual({ 3: 'mcp' });
  });

  it('reads the script out of a command line', () => {
    expect(scriptOf({ name: 'node.exe', cmd: `${NODE} --max-old-space-size=99 "C:\\a b\\x.js" --y` })).toBe('C:\\a b\\x.js');
    expect(scriptOf({ name: 'powershell.exe', cmd: 'powershell -Command "x C:\\a.ps1"' })).toBe('');
    expect(scriptOf({ name: 'notepad.exe', cmd: 'notepad C:\\x.js' })).toBe('');
  });
});

describe('measuring', () => {
  let dir;
  let file;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'govu-')); file = path.join(dir, 'usage.json'); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const mk = () => createUsage({ file, isDevops });
  const mcp = (o) => proc(3, 100, 'node.exe', `node ${ROOT}\\mcp-server\\index.js`, o);
  const guard = (o) => proc(1, 0, 'node.exe', `node ${CACHE}\\scripts\\governor\\watcher.js`, o);

  it('averages over time and keeps the highest scan with what led it', () => {
    const u = mk();
    expect(u.scan([claude, mcp({ cpuMs: 1000 })], T0, { cores: 4 })).toBeNull(); // baseline
    u.scan([claude, mcp({ cpuMs: 1000 + 4000 }), guard({ cpuMs: 9 })], T0 + 10000, { cores: 4, totalMB: 32768 }); // 4 s of 40 s = 10 %
    u.scan([claude, mcp({ cpuMs: 5000, privMB: 4 })], T0 + 40000, { cores: 4, totalMB: 32768 });
    expect(u.flush(T0 + 40000, true)).toBe(true);
    const { days, cores, totalMB } = read();
    const s = days['2026-12-30'].open;
    expect(cores).toBe(4);
    expect(totalMB).toBe(32768);
    expect(s.ms).toBe(40000);
    expect(s.cpu / s.ms).toBeCloseTo(2.5, 1);
    expect(s).toMatchObject({ cpuMax: 10, cpuBy: 'mcp', ramMax: 20, runs: 0 });
    expect(s.ram / s.ms).toBeCloseTo((20 * 10 + 4 * 30) / 40, 5); // private memory wins over the working set
    expect(s.groups.mcp.cpu).toBeGreaterThan(s.groups.guard.cpu);
  });

  it('finds the load of processes that live far shorter than the scan interval', () => {
    // 200 ms hooks, one every 2 s, each a full core while it lives: 10 % of one core, 2.5 % of 4.
    const u = mk();
    let rnd = 7;
    const random = () => { rnd = (rnd * 16807) % 2147483647; return rnd / 2147483647; };
    const hooks = Array.from({ length: 60000 }, (_, i) => T0 + i * 2000 + random() * 1800);
    let t = T0;
    let sum = 0;
    let ms = 0;
    for (let k = 0; k < 7500; k++) {
      t += 12000 + random() * 8000;
      const alive = hooks[Math.floor((t - T0) / 2000)];
      const procs = [claude];
      if (alive !== undefined && alive <= t && t < alive + 200) procs.push(proc(9000 + k, 100, 'node.exe', `node ${ROOT}\\hooks\\dispatch\\dispatch.js Stop`, { startMs: alive, cpuMs: t - alive }));
      const r = u.scan(procs, t, { cores: 4 });
      if (r) { sum += r.cpuPct * r.ms; ms += r.ms; }
    }
    expect(sum / ms).toBeGreaterThan(2.5 * 0.8);
    expect(sum / ms).toBeLessThan(2.5 * 1.2);
  });

  it('takes the age of a young process from when Windows took the list, not from when it was asked', () => {
    const u = mk();
    u.scan([claude], T0, { cores: 1 });
    // Asked at +10 s, listed at +11 s: the hook ran 1 s and used 0.5 s.
    const r = u.scan([claude, proc(60, 100, 'node.exe', `node ${ROOT}\\hooks\\dispatch\\dispatch.js Stop`, { startMs: T0 + 10000, cpuMs: 500 }), proc(61, 0, 'x.exe', '', { startMs: T0 + 11000 })], T0 + 10000, { cores: 1 });
    expect(r.cpuPct).toBeCloseTo(50, 5);
  });

  it('counts a sleeping PC as no measured time', () => {
    const u = mk();
    u.scan([claude, mcp()], T0);
    expect(u.scan([claude, mcp()], T0 + 8 * 3600000).ms).toBe(60000);
  });

  it('keeps open and closed apart, adds up two writers and drops old days', () => {
    fs.writeFileSync(file, JSON.stringify({ v: 1, days: { '2026-12-01': { open: { ms: 1 } } } }));
    for (const first of [[claude, mcp()], [guard()]]) {
      const u = mk();
      u.scan(first, T0);
      u.scan(first, T0 + 10000);
      u.scan(first, T0 + 20000);
      u.flush(T0 + 20000, true);
      expect(u.flush(T0 + 20000, true)).toBe(false); // nothing new: nothing counted twice
    }
    const u = mk();
    u.scan([claude, mcp()], T0);
    u.scan([claude, mcp()], T0 + 5000);
    u.flush(T0 + 20000, true);
    expect(Object.keys(read().days)).toEqual(['2026-12-30']);
    expect(read().days['2026-12-30'].open.ms).toBe(25000);
    expect(read().days['2026-12-30'].closed.ms).toBe(20000);
    expect(KEEP_DAYS).toBeGreaterThanOrEqual(7);
  });

  it('a second writer waits: nothing is lost, a lock left by a killed one is taken over', () => {
    const u = mk();
    u.scan([claude, mcp()], T0);
    u.scan([claude, mcp()], T0 + 10000);
    fs.writeFileSync(`${file}.lock`, '');
    expect(u.flush(T0 + 10000)).toBe(false); // kept in memory
    expect(fs.existsSync(file)).toBe(false);
    fs.utimesSync(`${file}.lock`, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    expect(u.flush(T0 + 10000, true)).toBe(true);
    expect(read().days['2026-12-30'].open.ms).toBe(10000);
    expect(fs.readdirSync(dir)).toEqual(['usage.json']);
  });

  it('writes at most once a minute and survives a broken file', () => {
    fs.writeFileSync(file, '{broken');
    const u = mk();
    u.scan([claude, mcp()], T0);
    u.scan([claude, mcp()], T0 + 10000);
    expect(u.flush(T0 + 10000)).toBe(true);
    u.scan([claude, mcp()], T0 + 20000);
    expect(u.flush(T0 + 20000)).toBe(false);
    expect(u.flush(T0 + 80000)).toBe(true);
    expect(read().days['2026-12-30'].open.ms).toBe(20000);
  });

  it('a scheduled job is measured from its start, until it ends or a watcher takes over', async () => {
    const job = proc(7, 1, 'node.exe', `${NODE} C:\\Users\\a\\.claude\\devops-jobs\\home-backup.js run`, { startMs: T0, cpuMs: 1000 });
    const adapter = createFakeAdapter({});
    let t = T0 + 5000;
    const sample = adapter.sample;
    adapter.sample = async (o) => { adapter.samples = [{ ts: t, procsAt: t, cores: 4, procs: [{ ...job, cpuMs: (t - T0) / 5 }], sys: { totalMB: 1000 } }]; return sample(o); };
    const usage = createUsage({ file, isDevops, selfPids: () => [] });
    const run = (over) => watch({ adapter, usage, pid: 7, since: T0, now: () => t, sleep: async (ms) => { t += ms; }, ...over });
    expect(await run({ alive: () => t < T0 + 20000 })).toBe(2);
    const s = read().days['2026-12-30'].closed;
    expect(s.runs).toBe(1);
    expect(s.ms).toBe(15000);
    expect(s.cpu / s.ms).toBeCloseTo(5, 1); // a fifth of a core of four
    expect(s.cpuBy).toBe('jobs');
    expect(adapter.calls.at(-1)).toEqual(['stop']);
    expect(await run({ alive: () => true, taken: () => true })).toBe(0);
  });
});

it('attach starts nothing in tests or off Windows', () => {
  const spawnImpl = () => { throw new Error('must not start'); };
  expect(attach({ platform: 'linux', env: {}, spawnImpl })).toBe(false);
  expect(attach({ platform: 'win32', env: { VITEST: '1' }, spawnImpl })).toBe(false);
});
