// Covers the three governor hooks end to end as child processes:
// fail open, timing, foreground record/clear, admission defer → queue.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOKS = path.resolve(__dirname, '..');
const PRE = path.join(HOOKS, 'pre-tool-use', 'pre.governor.gate.js');
const POST = path.join(HOOKS, 'post-tool-use', 'post.governor.clear.js');
const SS = path.join(HOOKS, 'session-start', 'ss.governor.attach.js');
const win = process.platform === 'win32';

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'govhook-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function run(script, payload) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...process.env, DOTCLAUDE_GOVERNOR_HOME: home, DOTCLAUDE_GOVERNOR_NO_SPAWN: '1' },
    encoding: 'utf8',
  });
  return { ...r, ms: Date.now() - t0 };
}

const bash = (command, o = {}) => ({ session_id: 's1', tool_use_id: 'tu1', tool_name: 'Bash', tool_input: { command }, cwd: home, ...o });

describe('governor hooks', () => {
  it('fail open on unusable stdin', () => {
    for (const s of [SS, PRE, POST]) {
      for (const bad of ['', 'null', '{nope', '[]']) {
        const r = run(s, bad);
        expect(r.status).toBe(0);
        expect(r.stdout).toBe('');
      }
    }
  });

  it.runIf(win)('records a foreground call and clears it after', () => {
    const r = run(PRE, bash('git status'));
    expect(r.status).toBe(0);
    const fg = path.join(home, 'foreground', 's1-tu1.json');
    expect(fs.existsSync(fg)).toBe(true);
    run(POST, bash('git status'));
    expect(fs.existsSync(fg)).toBe(false);
    run(PRE, bash('sleep 100', { tool_input: { command: 'sleep 100', run_in_background: true } }));
    expect(fs.existsSync(fg)).toBe(false);
  });

  const freshState = (o = {}) => {
    fs.rmSync(path.join(home, 'admitted.json'), { force: true }); // admissions of an earlier phase
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ format: 1, heartbeat: Date.now(), pressure: { priority: [], over: [] }, sys: { freeMB: 30000 }, ...o }));
  };

  it.runIf(win)('allow/defer table (D1 false positives now allowed)', () => {
    const cases = [
      ['git status', 0], ['git log --oneline', 0], ['gh pr list', 0], ['ffmpeg -version', 0], ['node --version', 0], ['ls -la', 0],
      ['npm test', 0], // no pressure → allow
    ];
    freshState();
    for (const [cmd, status] of cases) {
      const r = run(PRE, bash(cmd, { tool_use_id: `c${cmd.length}` }));
      expect([cmd, r.status]).toEqual([cmd, status]);
    }
    // Under CPU priority: light commands and tests stay allowed, a generator (loads cpu) defers.
    freshState({ pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games/foo' });
    expect(run(PRE, bash('git status', { tool_use_id: 'g2' })).status).toBe(0);
    expect(run(PRE, bash('npm test', { tool_use_id: 'n2' })).status).toBe(0);
    // #1115: the first test took the one build/test slot (reserved until measured) → a second one waits.
    expect(run(PRE, bash('npm test', { tool_use_id: 'n2b' })).status).toBe(2);
    expect(run(PRE, bash('docker build .', { tool_use_id: 'd2' })).status).toBe(2);
    // ffmpeg loads gpu; a gpu-priority state defers it but not npm test (no gpu).
    freshState({ pressure: { priority: ['gpu'], over: [] }, priorityBy: 'c:/games/foo' });
    expect(run(PRE, bash('npm test', { tool_use_id: 'n3' })).status).toBe(0);
    expect(run(PRE, bash('ffmpeg -i a.mp4 b.mkv', { tool_use_id: 'f3' })).status).toBe(2);
  });

  it.runIf(win)('defers a heavy start under priority: exit 2, recorded (not run), message tells Claude', () => {
    freshState({ pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games/foo' });
    const r = run(PRE, bash('ffmpeg -i a.wav b.mp3'));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Recorded as [\w-]+/);
    expect(r.stderr).toMatch(/report them as open/);
    expect(r.stderr).toMatch(/Pressed: CPU/);
    expect(r.stderr).toMatch(/cli\.js" wait [\w-]+/);
    const q = fs.readdirSync(path.join(home, 'queue')).filter((n) => n.endsWith('.json'));
    expect(q.length).toBe(1);
    const e = JSON.parse(fs.readFileSync(path.join(home, 'queue', q[0]), 'utf8'));
    expect(e).toMatchObject({ command: 'ffmpeg -i a.wav b.mp3', cwd: home, status: 'queued' });
    expect(fs.existsSync(path.join(home, 'foreground', 's1-tu1.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'reservations'))).toBe(false); // reservations dropped
  });

  it.runIf(win)('#812: the defer message carries a local HH:MM and says it is a snapshot, not a diagnosis', () => {
    freshState({ pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games/foo' });
    const r = run(PRE, bash('ffmpeg -i a.wav b.mp3', { tool_use_id: 't812' }));
    expect(r.status).toBe(2);
    const m = r.stderr.match(/^\[governor (\d{2}):(\d{2})\] Not starting/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeLessThan(24);
    expect(Number(m[2])).toBeLessThan(60);
    expect(r.stderr).toContain(`snapshot of the load at ${m[1]}:${m[2]}, not a diagnosis of errors that show up later`);
    expect(r.stderr).toMatch(/Pressed: CPU/);
    expect(r.stderr).toMatch(/cli\.js" wait [\w-]+ --timeout 60m with Bash run_in_background/);
    expect(r.stderr).toMatch(/before this turn ends/);
  });

  it.runIf(win)('the defer message never advertises an opt-out env var', () => {
    freshState({ pressure: { priority: ['cpu'], over: [] } });
    const r = run(PRE, bash('ffmpeg -i a.wav b.mp3'));
    expect(r.stderr).not.toMatch(/DOTCLAUDE_GOVERNOR/);
  });

  it.runIf(win)('resume hook offers ready commands for this repo, once', () => {
    const RESUME = path.join(HOOKS, 'user-prompt-submit', 'prompt.governor.resume.js');
    fs.mkdirSync(path.join(home, 'queue'), { recursive: true });
    fs.writeFileSync(path.join(home, 'queue', 'e1.json'), JSON.stringify({ id: 'e1', command: 'npm run build', cwd: home, branch: 'feat', head: 'abcdef12', status: 'ready', created_at: Date.now() }));
    const r = run(RESUME, { session_id: 's1', cwd: home, prompt: 'hi' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/can run again/);
    expect(r.stdout).toMatch(/npm run build/);
    expect(fs.existsSync(path.join(home, 'queue', 'e1.json'))).toBe(false); // consumed
    expect(run(RESUME, { session_id: 's1', cwd: home, prompt: 'again' }).stdout).toBe('');
  });

  it.runIf(win)('resume hook leaves the queue alone on a prompt that is never a turn (open-url)', () => {
    const RESUME = path.join(HOOKS, 'user-prompt-submit', 'prompt.governor.resume.js');
    fs.mkdirSync(path.join(home, 'queue'), { recursive: true });
    fs.writeFileSync(path.join(home, 'queue', 'e2.json'), JSON.stringify({ id: 'e2', command: 'npm run build', cwd: home, branch: 'feat', head: 'abcdef12', status: 'ready', created_at: Date.now() }));
    const r = run(RESUME, { session_id: 's1', cwd: home, prompt: 'Open in default browser: http://localhost:5173/x' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(fs.existsSync(path.join(home, 'queue', 'e2.json'))).toBe(true);
  });

  it.runIf(win)('disabled config skips everything', () => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ enabled: false }));
    freshState({ pressure: { priority: ['cpu'], over: [] } });
    expect(run(PRE, bash('docker build .')).status).toBe(0);
    expect(fs.existsSync(path.join(home, 'queue'))).toBe(false);
    run(SS, { session_id: 's1', cwd: home });
    expect(fs.existsSync(path.join(home, 'sessions'))).toBe(false);
  });

  it.runIf(win)('SessionStart registers the session with the claude pid from CLAUDE_PID (R6)', () => {
    const r = spawnSync(process.execPath, [SS], {
      input: JSON.stringify({ session_id: 'abc-1', cwd: home }),
      env: { ...process.env, DOTCLAUDE_GOVERNOR_HOME: home, DOTCLAUDE_GOVERNOR_NO_SPAWN: '1', CLAUDE_PID: '4242' },
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const s = JSON.parse(fs.readFileSync(path.join(home, 'sessions', 'abc-1.json'), 'utf8'));
    expect(s).toMatchObject({ sessionId: 'abc-1', cwd: home, claudePid: 4242 });
  });

  it.runIf(win)('E: the defer message names the culprit and a bounded wait command; that command passes the gate', () => {
    freshState({ pressure: { priority: [], over: ['ram'] }, culprit: { ram: { name: 'OneDrive.Sync.Service.exe', cls: 'foreign', text: 'RAM: OneDrive.Sync.Service.exe 33.0 GB' } } });
    const r = run(PRE, bash('docker build .', { tool_use_id: 'w1' }));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Pressed: RAM: OneDrive\.Sync\.Service\.exe 33\.0 GB/);
    const m = r.stderr.match(/node "([^"]+cli\.js)" wait ([\w-]+)/);
    expect(m).toBeTruthy();
    expect(fs.existsSync(m[1])).toBe(true);
    expect(run(PRE, bash(`node "${m[1]}" wait ${m[2]}`, { tool_use_id: 'w2' })).status).toBe(0);
  });

  it.runIf(win)('a fresh one-shot pass from `wait` admits the deferred SAME command once, never another or an expired one', () => {
    const S = require('../../scripts/governor/state');
    const { paths } = require('../../scripts/governor/config');
    const p = paths(home);
    const cmd = 'ffmpeg -i a.wav b.mp3';
    const own = (command) => ({ session: 's1', cwd: home, command });
    const passes = () => (fs.existsSync(p.passes) ? fs.readdirSync(p.passes).filter((n) => n.endsWith('.json')) : []);
    freshState({ pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games/foo' });
    // A pass for another command does not admit.
    S.grantPass(p, own('ffmpeg -i other.wav b.mp3'), Date.now());
    expect(run(PRE, bash(cmd, { tool_use_id: 'p0' })).status).toBe(2);
    fs.rmSync(p.passes, { recursive: true, force: true });
    // An expired pass does not admit and is cleaned up.
    S.grantPass(p, own(cmd), Date.now() - 10 * 60000);
    expect(run(PRE, bash(cmd, { tool_use_id: 'p1' })).status).toBe(2);
    expect(passes()).toEqual([]);
    // A fresh pass (surrounding whitespace ignored) admits once, reserves like an allow, then is gone.
    S.grantPass(p, own(`  ${cmd}
`), Date.now());
    const r = run(PRE, bash(cmd, { tool_use_id: 'p2' }));
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(passes()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(p.admitted, 'utf8')).length).toBeGreaterThan(0);
    expect(run(PRE, bash(cmd, { tool_use_id: 'p3' })).status).toBe(2);
  });

  it.runIf(win)('a pass of session A in cwd X admits only A in X: another session or cwd stays deferred and the pass survives', () => {
    const S = require('../../scripts/governor/state');
    const { paths } = require('../../scripts/governor/config');
    const p = paths(home);
    const cmd = 'ffmpeg -i a.wav b.mp3';
    const other = path.join(home, 'other-repo');
    fs.mkdirSync(other, { recursive: true });
    const passes = () => (fs.existsSync(p.passes) ? fs.readdirSync(p.passes).filter((n) => n.endsWith('.json')) : []);
    freshState({ pressure: { priority: ['cpu'], over: [] }, priorityBy: 'c:/games/foo' });
    S.grantPass(p, { session: 'A', cwd: home, command: cmd }, Date.now());
    expect(run(PRE, bash(cmd, { session_id: 'B', tool_use_id: 'q0' })).status).toBe(2);
    expect(passes()).toHaveLength(1);
    expect(run(PRE, bash(cmd, { session_id: 'A', cwd: other, tool_use_id: 'q1' })).status).toBe(2);
    expect(passes()).toHaveLength(1);
    expect(run(PRE, bash(cmd, { session_id: 'A', cwd: home.toUpperCase(), tool_use_id: 'q2' })).status).toBe(0);
    expect(passes()).toEqual([]);
    expect(run(PRE, bash(cmd, { session_id: 'A', tool_use_id: 'q3' })).status).toBe(2);
  });

  it.runIf(win)('the defer message says to re-run the SAME command within the pass TTL', () => {
    freshState({ pressure: { priority: ['cpu'], over: [] } });
    expect(run(PRE, bash('ffmpeg -i a.wav b.mp3')).stderr).toMatch(/re-run the SAME command yourself, unchanged, from this session and directory and within 2 min/);
  });

  it.runIf(win)('a second defer in the same session is one short line that still names the wait command', () => {
    freshState({ pressure: { priority: [], over: ['ram'] }, culprit: { ram: { name: 'x.exe', cls: 'foreign', text: 'RAM: x.exe 9.0 GB' } } });
    const first = run(PRE, bash('docker build .', { tool_use_id: 'r1' }));
    const again = run(PRE, bash('docker build ./b', { tool_use_id: 'r2' }));
    expect(first.stderr).toMatch(/Do NOT start it another way/);
    expect(again.status).toBe(2);
    expect(again.stderr).toMatch(/Deferred again: RAM: x\.exe 9\.0 GB/);
    expect(again.stderr).toMatch(/cli\.js" wait [\w-]+/);
    expect(again.stderr.length).toBeLessThan(first.stderr.length / 2);
    const other = run(PRE, bash('docker build ./c', { tool_use_id: 'r3', session_id: 's2' }));
    expect(other.stderr).toMatch(/Do NOT start it another way/);
  });

  it.runIf(win)('hooks stay fast (median of 5 < 300 ms per call beyond bare node start)', () => {
    const bare = [];
    const hook = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      spawnSync(process.execPath, ['-e', '0']);
      bare.push(Date.now() - t0);
      hook.push(run(PRE, bash('npm test', { tool_use_id: `t${i}` })).ms);
    }
    const med = (xs) => xs.sort((a, b) => a - b)[2];
    expect(med(hook) - med(bare)).toBeLessThan(300);
  });
});
