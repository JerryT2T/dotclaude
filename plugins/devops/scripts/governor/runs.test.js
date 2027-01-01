const fs = require('fs');
const os = require('os');
const path = require('path');
const Runs = require('./runs');
const R = require('./resume');
const Q = require('./queue');
const S = require('./state');
const { registerPause } = require('./cli');
const { paths, DEFAULTS, merge } = require('./config');
const adapters = require('./adapters');

// #1428: one headless run per session, handed over to a session somebody opens meanwhile.
let dir;
let p;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-runs-')); p = paths(dir); });
// Hooks and `pause` are a no-op without an OS adapter (Windows only); the records tested here are the same everywhere.
beforeEach(() => { vi.spyOn(adapters, 'hasAdapter').mockReturnValue(true); });
afterEach(() => { vi.restoreAllMocks(); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const H = 3600000;
const cfg = DEFAULTS;
const CMD = 'C:\\x\\claude.exe -p --resume s1';
const T0 = Date.parse('2026-12-23T18:09:00Z');

function started(pid = 4242, over = {}) {
  Runs.claimRun(p, { sessionId: 's1', why: 'to continue paused work: render', cwd: dir, logFile: path.join(dir, 'resume-s1.log'), ...over }, cfg, T0);
  Runs.patchRun(p, 's1', { pid });
}
/** A process table of one: alive until it is killed. */
function proc(cmd = CMD) {
  const killed = [];
  return { killed, deps: { env: {}, now: T0 + 60000, alive: (x) => x === 4242 && !killed.includes(x), cmdOf: () => cmd, kill: (x) => killed.push(x) } };
}

describe('one headless run per session', () => {
  it('refuses a second spawn while the first lives, and frees the session once it ended', () => {
    started();
    expect(Runs.claimRun(p, { sessionId: 's1' }, cfg, T0 + 1000, () => true)).toEqual({ ok: false, why: 'already-running' });
    expect(Runs.claimRun(p, { sessionId: 's2' }, cfg, T0 + 1000, () => true).ok).toBe(true);
    Runs.endRun(p, 's1', T0 - 5); // the exit of an older run
    expect(Runs.isActive(Runs.readRun(p, 's1'), T0, () => true)).toBe(true);
    Runs.endRun(p, 's1', T0);
    expect(Runs.claimRun(p, { sessionId: 's1' }, cfg, T0 + 2000, () => true).ok).toBe(true);
  });

  it('caps governor resumes within the window; a concept resume neither counts nor is stopped', () => {
    const go = (now, capped = true) => Runs.claimRun(p, { sessionId: 's1', capped }, cfg, now, () => false).why || 'ok';
    const step = 2 * 60000;
    expect([0, 1, 2, 3].map((i) => go(T0 + i * step))).toEqual(['ok', 'ok', 'ok', 'resume-cap']);
    expect(go(T0 + 4 * step, false)).toBe('ok');
    expect(go(T0 + 5 * step)).toBe('resume-cap');
    expect(go(T0 + 7 * H)).toBe('ok');
  });

  it('spawnSession claims, records pid and reason, and starts nothing while a run works', () => {
    const before = process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN;
    delete process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN;
    try {
      const calls = [];
      const spawn = () => { calls.push(1); return { pid: process.pid, on() {}, unref() {} }; };
      const c = merge(DEFAULTS, { resume: { command: process.execPath } });
      expect(R.spawnSession({ sessionId: 's1', cwd: dir, prompt: 'x', why: 'w' }, c, p, { spawn }).ok).toBe(true);
      expect(Runs.readRun(p, 's1')).toMatchObject({ pid: process.pid, why: 'w' });
      expect(R.spawnSession({ sessionId: 's1', cwd: dir, prompt: 'x' }, c, p, { spawn })).toEqual({ ok: false, why: 'already-running' });
      expect(calls.length).toBe(1);
    } finally { if (before !== undefined) process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN = before; }
  });
});

describe('takeover by a session somebody opens or prompts', () => {
  it('ends the run, tells the next prompt once what it did, and frees its report', () => {
    started();
    const transcript = path.join(dir, 's1.jsonl');
    const row = (at, name, input) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', name, input }] } });
    fs.writeFileSync(transcript, [
      row(T0 - 1000, 'Bash', { command: 'before the run' }),
      row(T0 + 1000, 'Bash', { command: 'python tts.py', run_in_background: true }),
      row(T0 + 2000, 'Edit', { file_path: 'C:/x/render.py' }),
      'half a li',
    ].join('\n'));
    const { killed, deps } = proc();
    expect(Runs.takeOver(p, 's1', { ...deps, transcript })).toEqual({ ended: true });
    expect(killed).toEqual([4242]);
    const note = Runs.takeNote(p, 's1');
    expect(note).toContain('render');
    expect(note).toContain('background command: python tts.py');
    expect(note).toContain('changed C:/x/render.py');
    expect(note).not.toContain('before the run');
    expect(Runs.takeNote(p, 's1')).toBeNull();
    expect(fs.readFileSync(path.join(dir, 'resume-s1.log'), 'utf8')).toContain('[resume exit taken-over]');
    expect(Runs.takeOver(p, 's1', deps)).toBeNull();
    expect(Runs.unannounced(p, T0 + 120000)).toEqual([]); // the person is there: no toast
  });

  it('writes note and mark before it ends the run, so a hook cut off by its budget leaves both', () => {
    started();
    const { deps } = proc();
    let seen;
    Runs.takeOver(p, 's1', { ...deps, kill: () => { seen = [fs.existsSync(path.join(Runs.runsDir(p), 's1.note')), Runs.readRun(p, 's1').takenOver]; } });
    expect(seen).toEqual([true, true]);
    expect(Runs.takeNote(p, 's1')).toContain('STILL RUN'); // this kill did not work: the note says so
  });

  it('never ends a foreign process: a reused pid, another session, a one-shot without --resume', () => {
    for (const cmd of ['', 'notepad.exe', 'claude.exe -p --resume s10', 'claude.exe --resume s1']) {
      started();
      const { killed, deps } = proc(cmd);
      expect(Runs.takeOver(p, 's1', deps)).toBeNull();
      expect(killed).toEqual([]);
      expect(Runs.takeNote(p, 's1')).toBeNull();
    }
  });

  it('says once that the run may still work when its identity cannot be read', () => {
    started();
    const { killed, deps } = proc(null);
    expect(Runs.takeOver(p, 's1', { ...deps, atStart: true })).toEqual({ ended: false });
    expect(Runs.takeNote(p, 's1')).toBeNull(); // the first prompt looks again
    expect(Runs.takeOver(p, 's1', deps)).toEqual({ ended: false });
    expect(killed).toEqual([]);
    expect(Runs.takeNote(p, 's1')).toMatch(/may still run/i);
    Runs.takeOver(p, 's1', deps);
    expect(Runs.takeNote(p, 's1')).toBeNull();
  });

  it('never from inside the headless run, never its own process', () => {
    started();
    const { killed, deps } = proc();
    expect(Runs.takeOver(p, 's1', { ...deps, env: { DOTCLAUDE_HEADLESS_RESUME: '1' } })).toBeNull();
    expect(Runs.takeOver(p, 's1', { ...deps, env: { CLAUDE_PID: '4242' } })).toBeNull();
    expect(killed).toEqual([]);
  });

  it('reads the command line of a live process and ends exactly that one', async () => {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '-p', '--resume', 's1'], { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true });
    const gone = new Promise((r) => { child.on('exit', r); });
    try {
      // A cold PowerShell on a loaded Windows runner needs longer than the budget a prompt may wait.
      const cmd = Runs.commandLine(child.pid, 30_000);
      expect(Runs.isRunOf(cmd, 's1')).toBe(true);
      Runs.killTree(child.pid);
      await gone;
      expect(S.isAlive(child.pid)).toBe(false);
    } finally { try { child.kill(); } catch { /* gone */ } }
  }, 60_000);

  it('a long journal keeps background work and changed files', () => {
    const f = path.join(dir, 'long.jsonl');
    const row = (name, input) => JSON.stringify({ timestamp: new Date(T0 + 1).toISOString(), message: { content: [{ type: 'tool_use', name, input }] } });
    fs.writeFileSync(f, [row('Write', { file_path: 'a.js' }), ...Array.from({ length: 30 }, (_, i) => row('Bash', { command: `ls ${i}` }))].join('\n'));
    const rows = Runs.journal(f, T0);
    expect(rows[0]).toBe('(19 more not listed)');
    expect(rows).toContain('changed a.js');
    expect(rows).toContain('command: ls 29');
  });
});

describe('what a headless run leaves alone', () => {
  const home = (fn) => {
    const keep = { h: process.env.DOTCLAUDE_GOVERNOR_HOME, r: process.env.DOTCLAUDE_HEADLESS_RESUME, c: process.env.CLAUDE_PID };
    process.env.DOTCLAUDE_GOVERNOR_HOME = dir;
    const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    try { return fn(set); } finally { set('DOTCLAUDE_GOVERNOR_HOME', keep.h); set('DOTCLAUDE_HEADLESS_RESUME', keep.r); set('CLAUDE_PID', keep.c); }
  };

  it('the record of a session that is still open; a prompt of the open session writes a lost one again', () => home((set) => {
    const { register } = require('../../hooks/session-start/ss.governor.attach');
    const { main } = require('../../hooks/user-prompt-submit/prompt.governor.resume');
    const rec = () => S.readJson(path.join(p.sessions, 's1.json'), null);
    S.writeJson(path.join(p.sessions, 's1.json'), { sessionId: 's1', claudePid: process.pid });
    expect(register(p, { session_id: 's1' }, { DOTCLAUDE_HEADLESS_RESUME: '1', CLAUDE_PID: '77' })).toBe(false);
    expect(rec().claudePid).toBe(process.pid);
    fs.rmSync(path.join(p.sessions, 's1.json'));
    expect(register(p, { session_id: 's1' }, { DOTCLAUDE_HEADLESS_RESUME: '1', CLAUDE_PID: '999999999' })).toBe(true); // ended session: its own record
    set('CLAUDE_PID', String(process.pid));
    main({ session_id: 's1', cwd: dir, prompt: 'hi' });
    expect(rec().claudePid).toBe(process.pid);
  }));

  it('the report and the note for the person, and a report waits for a run that still works', () => home((set) => {
    const { main } = require('../../hooks/user-prompt-submit/prompt.governor.resume');
    started(process.pid);
    const logFile = path.join(dir, 'resume-s1.log');
    fs.writeFileSync(logFile, 'First run done.\n[resume exit 0]\n');
    R.recordReport(p, 's1', { logFile, offset: 0, at: T0 });
    expect(R.takeReport(p, 's1', T0 + 1000)).toBeNull(); // the second run is at work
    Runs.patchRun(p, 's1', { pid: 999999999 }); // gone without an exit line: the watcher was replaced
    fs.writeFileSync(path.join(Runs.runsDir(p), 's1.note'), 'NOTE');
    fs.appendFileSync(logFile, 'Second run done.');
    set('DOTCLAUDE_HEADLESS_RESUME', '1');
    expect(main({ session_id: 's1', cwd: dir, prompt: 'x' })).toBeNull();
    set('DOTCLAUDE_HEADLESS_RESUME', undefined);
    const text = main({ session_id: 's1', cwd: dir, prompt: 'x' });
    expect(text).toContain('NOTE');
    expect(text).toContain('First run done.');
    expect(text).toContain('Second run done.');
  }));

  it('a concept round is not used up while a run of the session works', () => {
    started(process.pid);
    const claims = [];
    const deps = { p, cfg, sessionLive: () => false, claimOnce: () => { claims.push(1); return true; }, spawn: () => ({ ok: true }) };
    expect(R.resumeConcept({ sessionId: 's1', cwd: dir, version: 2 }, deps).why).toBe('already-running');
    expect(claims).toEqual([]);
  });
});

describe('cli pause', () => {
  const base = (over = {}) => ({ p, cfg, note: 'render the video', reason: 'game', untilExit: null, sessionId: 's1', cwd: dir, now: T0, git: () => ({ branch: 'b', head: 'h' }), startWatcher: () => {}, ...over });
  const known = () => S.writeJson(path.join(p.sessions, 's1.json'), { sessionId: 's1', claudePid: 1, startedAt: 0 });

  it('waits for the app that holds priority, starts a watcher when none runs, and replaces the same pause', () => {
    known();
    S.writeJson(p.state, { v: 1, pid: 1, heartbeat: T0 - 1000, pressure: { priority: ['gpu'], over: [] }, priorityBy: 'c:/games/foo' });
    const out = [];
    let starts = 0;
    expect(registerPause(base({ out: (s) => out.push(s), startWatcher: () => { starts++; } }))).toBe(0);
    expect(Q.list(p.queue)[0]).toMatchObject({ type: 'pause', command: null, untilApp: 'c:/games/foo', registered: true, status: 'queued' });
    expect(out[0]).toContain('is closed');
    expect(starts).toBe(0);
    expect(registerPause(base({ now: T0 + 10 * 60000, out: () => {}, startWatcher: () => { starts++; } }))).toBe(0);
    expect(starts).toBe(1);
    expect(Q.list(p.queue).length).toBe(1);
  });

  it('says that nothing will continue instead of registering a pause nobody can resume', () => {
    const out = [];
    known();
    for (let i = 0; i < 3; i++) Runs.claimRun(p, { sessionId: 's9', capped: true }, cfg, T0 + i, () => false) && Runs.endRun(p, 's9', T0 + i, T0 + i);
    S.writeJson(path.join(p.sessions, 's9.json'), { sessionId: 's9' });
    for (const over of [{ sessionId: 's8' }, { sessionId: 's9' }, { sessionId: undefined }, { cfg: merge(cfg, { resume: { enabled: false } }) }]) {
      expect(registerPause(base({ ...over, out: (s) => out.push(s) }))).toBe(1);
    }
    expect(out.every((s) => /NOT registered/.test(s))).toBe(true);
    expect(Q.list(p.queue)).toEqual([]);
  });

  it('promises nothing on a platform without an adapter', () => {
    adapters.hasAdapter.mockReturnValue(false);
    const out = [];
    known();
    expect(registerPause(base({ out: (s) => out.push(s) }))).toBe(1);
    expect(out[0]).toContain('no governor on this platform');
    expect(Q.list(p.queue)).toEqual([]);
  });

  it('is ready only when the app is gone; without an app after the minimum time; a missing scan means still running', () => {
    const e = Q.newPause({ note: 'n', reason: 'game', untilExit: 'Game.exe', sessionId: 's1', registered: true, now: T0 });
    const seen = (...names) => ({ procs: names.map((name) => ({ name })), runningApps: new Set() });
    expect(Q.pauseOver(e, T0 + H, cfg, seen('game.exe', 'x.exe'))).toBe(false);
    expect(Q.pauseOver(e, T0 + H, cfg, seen('x.exe'))).toBe(true);
    expect(Q.pauseOver(e, T0 + H, cfg, undefined)).toBe(false);
    expect(Q.pauseOver(e, T0 + H, cfg, seen())).toBe(false);
    const app = { ...e, untilExit: null, untilApp: 'c:/games/foo' };
    expect(Q.pauseOver(app, T0 + H, cfg, { ...seen('x.exe'), runningApps: new Set(['c:/games/foo']) })).toBe(false);
    expect(Q.pauseOver(app, T0 + H, cfg, seen('x.exe'))).toBe(true);
    const plain = { ...e, untilExit: null };
    expect(Q.pauseOver(plain, T0 + 60000, cfg, seen('x.exe'))).toBe(false);
    expect(Q.pauseOver(plain, T0 + 121000, cfg, seen('x.exe'))).toBe(true);
  });

  it('only its own session hears of a pause; the prompts carry the note, not a command', () => {
    const e = { ...Q.newPause({ note: 'render the video', reason: 'game', cwd: dir, sessionId: 's1', registered: true, now: T0 }), status: 'ready' };
    expect(Q.readyFor([e], T0, cfg, { cwd: dir, sessionId: 's2' })).toEqual([]);
    expect(Q.readyFor([e], T0, cfg, { cwd: dir, sessionId: 's1' }).length).toBe(1);
    for (const t of [R.resumePrompt(e), R.wakePrompt(e)]) {
      expect(t).toContain('render the video');
      expect(t).not.toMatch(/null|undefined/);
      expect(t).toContain('cli.js pause');
    }
  });
});

describe('prompt.governor.resume', () => {
  it('says once that the app with precedence is gone (#1460)', () => {
    const before = process.env.DOTCLAUDE_GOVERNOR_HOME;
    process.env.DOTCLAUDE_GOVERNOR_HOME = dir;
    try {
      const { main } = require('../../hooks/user-prompt-submit/prompt.governor.resume');
      const ask = (o) => { S.writeState(p, { heartbeat: Date.now(), priorityBy: null, ...o }); return main({ session_id: sid, cwd: dir, prompt: 'hi' }); };
      const sid = `s-prio-${process.pid}-${Date.now()}`;
      expect(ask({ priorityBy: 'c:/games/foo' })).toBeNull();
      expect(ask({ priorityBy: 'c:/games/foo' })).toBeNull();
      expect(ask({ heartbeat: 1 })).toBeNull(); // no current reading: nothing is claimed
      expect(ask({ priorityAt: Date.now() })).toMatch(/c:\/games\/foo has no precedence any more since \d\d:\d\d/);
      expect(ask({})).toBeNull();
    } finally { if (before === undefined) delete process.env.DOTCLAUDE_GOVERNOR_HOME; else process.env.DOTCLAUDE_GOVERNOR_HOME = before; }
  });

  it('hands over the takeover note and names a waiting pause once', () => {
    const before = process.env.DOTCLAUDE_GOVERNOR_HOME;
    process.env.DOTCLAUDE_GOVERNOR_HOME = dir;
    try {
      const { main } = require('../../hooks/user-prompt-submit/prompt.governor.resume');
      const sid = `s-${process.pid}-${Date.now()}`;
      const e = Q.newPause({ note: 'render the video', reason: 'game', cwd: dir, sessionId: sid, registered: true, now: Date.now() });
      Q.save(p.queue, e);
      fs.mkdirSync(Runs.runsDir(p), { recursive: true });
      fs.writeFileSync(path.join(Runs.runsDir(p), `${sid}.note`), 'NOTE');
      const first = main({ session_id: sid, cwd: dir, prompt: 'hi' });
      expect(first).toContain('NOTE');
      expect(first).toContain(`unpause ${e.id}`);
      expect(main({ session_id: sid, cwd: dir, prompt: 'hi' })).toBeNull();
      Q.save(p.queue, { ...e, status: 'ready' });
      expect(main({ session_id: sid, cwd: dir, prompt: 'hi' })).toContain('paused work: render the video');
      expect(Q.list(p.queue)).toEqual([]);
    } finally { if (before === undefined) delete process.env.DOTCLAUDE_GOVERNOR_HOME; else process.env.DOTCLAUDE_GOVERNOR_HOME = before; }
  });
});
