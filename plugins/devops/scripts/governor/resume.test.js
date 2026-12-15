const fs = require('fs');
const os = require('os');
const path = require('path');
const { shouldResume, resumePrompt, childEnv } = require('./resume');
const { DEFAULTS, merge } = require('./config');

// #1295: a session that ended while its deferred command waited is started once more, headless.
const cfg = (over = {}) => merge(DEFAULTS, over);
const entry = (o = {}) => ({ id: 'q1', command: 'npm test', cwd: '/r', branch: 'feat/x', head: 'abcdef1234', sessionId: 's1', registered: true, status: 'ready', created_at: 0, ...o });

describe('governor resume', () => {
  it('resumes a ready entry whose registered session is not live', () => {
    expect(shouldResume(entry(), 1000, cfg(), new Set())).toBe(true);
  });

  it('never while the session is live, never twice, never unready, never unregistered', () => {
    expect(shouldResume(entry(), 1000, cfg(), new Set(['s1']))).toBe(false);
    expect(shouldResume(entry({ resumedAt: 5 }), 1000, cfg(), new Set())).toBe(false);
    expect(shouldResume(entry({ status: 'queued' }), 1000, cfg(), new Set())).toBe(false);
    expect(shouldResume(entry({ registered: false }), 1000, cfg(), new Set())).toBe(false);
  });

  it('never for an unsafe session id, past maxAgeMs, or when switched off', () => {
    expect(shouldResume(entry({ sessionId: 'a b&c' }), 1000, cfg(), new Set())).toBe(false);
    expect(shouldResume(entry(), 7 * 3600000, cfg(), new Set())).toBe(false);
    expect(shouldResume(entry(), 1000, cfg({ resume: { enabled: false } }), new Set())).toBe(false);
  });

  it('the prompt names the command and the tree, and says nobody can answer', () => {
    const t = resumePrompt(entry());
    expect(t).toContain('npm test');
    expect(t).toContain('feat/x@abcdef12');
    expect(t).toMatch(/Nobody can answer/);
  });

  it('concept: resumes once per session and round, never live, never without an id or when off', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { resumeConcept } = require('./resume');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'govr-'));
    const p = { home: dir, sessions: path.join(dir, 'sessions'), logs: path.join(dir, 'logs') };
    const spawned = [];
    const deps = { p, cfg: cfg(), sessionLive: () => false, spawn: (a) => { spawned.push(a); return { ok: true }; } };
    try {
      expect(resumeConcept({ sessionId: 's1', cwd: dir, version: 3, action: 'implement' }, deps)).toEqual({ ok: true });
      expect(resumeConcept({ sessionId: 's1', cwd: dir, version: 3, action: 'implement' }, deps).why).toBe('already-resumed');
      expect(resumeConcept({ sessionId: 's1', cwd: dir, version: 4 }, { ...deps, sessionLive: () => true }).why).toBe('session-live');
      expect(resumeConcept({ sessionId: '', cwd: dir, version: 5 }, deps).why).toBe('no-session');
      expect(resumeConcept({ sessionId: 's1', cwd: dir, version: 6 }, { ...deps, cfg: cfg({ resume: { enabled: false } }) }).why).toBe('disabled');
      expect(spawned.length).toBe(1);
      expect(spawned[0].prompt).toMatch(/round 3, action "implement"/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('Windows: starts the real .exe without a shell; only a .cmd shim gets one', () => {
    const { resolveCommand } = require('./resume');
    const win = (out) => ({ platform: 'win32', where: () => out });
    expect(resolveCommand('claude', win('C:\\x\\claude.cmd\r\nC:\\y\\claude.exe\r\n'))).toEqual({ file: 'C:\\y\\claude.exe', shell: false });
    expect(resolveCommand('claude', win('C:\\x\\claude.cmd\r\n'))).toEqual({ file: 'C:\\x\\claude.cmd', shell: true });
    expect(resolveCommand('claude', { platform: 'win32', where: () => { throw new Error('INFO: not found'); } })).toBe(null);
    expect(resolveCommand('claude', { platform: 'linux' })).toEqual({ file: 'claude', shell: false });
  });

  it('the child gets no marker of the session that started the watcher', () => {
    const env = childEnv({ PATH: 'x', CLAUDECODE: '1', CLAUDE_PID: '5', CLAUDE_CODE_ENTRYPOINT: 'cli' });
    expect(env).toEqual({ PATH: 'x' });
  });

  it('marks the child as headless, for the queue and the concept resume alike (#1375)', () => {
    const { spawnSession, resumeConcept } = require('./resume');
    const { isHeadless } = require('../../hooks/lib/title-pending');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-headless-'));
    const before = process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN;
    delete process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN;
    try {
      const envs = [];
      const spawn = (file, args, o) => { envs.push(o.env); return { pid: 1, on() {}, unref() {} }; };
      const cfg = { resume: { enabled: true, command: process.execPath } };
      const p = { home: dir, logs: path.join(dir, 'logs'), sessions: path.join(dir, 'sessions') };
      expect(spawnSession({ sessionId: 'abc', cwd: dir, prompt: 'x' }, cfg, p, { spawn })).toEqual({ ok: true, pid: 1 });
      const viaConcept = resumeConcept({ sessionId: 'abc', cwd: dir, version: 2 }, { p, cfg, spawn: (s, c, pp) => spawnSession(s, c, pp, { spawn }) });
      expect(viaConcept.ok).toBe(true);
      expect(envs.map((e) => isHeadless(e))).toEqual([true, true]);
      expect(isHeadless(process.env)).toBe(false);
    } finally {
      if (before !== undefined) process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
