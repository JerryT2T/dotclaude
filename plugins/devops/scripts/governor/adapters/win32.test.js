const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Helper } = require('./win32');

// The helper is started as <SystemRoot>/System32/WindowsPowerShell/v1.0/powershell.exe: here a shell script plays it.
describe.skipIf(process.platform === 'win32')('governor helper process', () => {
  let root;
  let realRoot;
  const READY = `echo '{"id":0,"ok":true,"data":{"ready":true,"pid":1}}'`;
  const fake = (script) => {
    const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gov-helper-')));
    realRoot = process.env.SystemRoot;
    process.env.SystemRoot = root;
  });
  afterEach(() => {
    if (realRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = realRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('half a line of a killed helper does not garble the ready line of the next one', async () => {
    const h = new Helper();
    fake(`${READY}; printf '{"id":1,"ok":tr'; exit 0`);
    await h.start(5000);
    await vi.waitFor(() => expect(h.alive).toBe(false), 5000);
    fake(`${READY}; cat >/dev/null`);
    await expect(h.start(3000)).resolves.toMatchObject({ ready: true });
    h.proc.kill();
  });

  it('a helper that cannot start rejects at once and leaves no timer behind', async () => {
    const h = new Helper();
    await expect(h.start(60000)).rejects.toThrow(); // no powershell.exe at all
    expect(h.alive).toBe(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fake('exit 1');
      await expect(h.start(60000)).rejects.toThrow('helper exited');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('the watcher does not keep the directory of the session that started it in use', async () => {
    const worktree = path.join(root, 'worktree');
    fs.mkdirSync(worktree);
    fake(`pwd > "${root}/cwd.tmp"; mv "${root}/cwd.tmp" "${root}/cwd"; ${READY}; cat >/dev/null`);
    fs.writeFileSync(path.join(root, 'win.js'), "Object.defineProperty(process, 'platform', { value: 'win32' });");
    const child = spawn(process.execPath, ['-r', path.join(root, 'win.js'), path.join(__dirname, '..', 'watcher.js')], {
      cwd: worktree, stdio: 'ignore', env: { ...process.env, DOTCLAUDE_GOVERNOR_HOME: path.join(root, 'gov') },
    });
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(root, 'cwd'))).toBe(true), 10000);
      expect(fs.readFileSync(path.join(root, 'cwd'), 'utf8').trim()).not.toBe(worktree);
    } finally { child.kill('SIGKILL'); }
  }, 20000);
});
