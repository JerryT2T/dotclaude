const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOK = path.join(__dirname, 'ss.llm.deps.js');
const SOURCE_PKG = path.join(__dirname, '..', '..', 'mcp-server', 'package.json');
const DEPS = ['@modelcontextprotocol/sdk', 'zod'];

let root, data, plugin, bin;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-deps-'));
  [data, plugin, bin] = ['data', 'plugin', 'bin'].map((d) => path.join(root, d));
  fs.mkdirSync(path.join(plugin, 'mcp-server'), { recursive: true });
  fs.copyFileSync(SOURCE_PKG, path.join(plugin, 'mcp-server', 'package.json'));
  fs.mkdirSync(data);
  fs.copyFileSync(SOURCE_PKG, path.join(data, 'package.json'));
  // npm as it behaves: a package folder that exists is "up to date", whatever it holds.
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm.js'), `
    const fs = require('fs'), path = require('path');
    fs.appendFileSync(${JSON.stringify(path.join(root, 'npm.log'))}, 'run\\n');
    for (const d of ${JSON.stringify(DEPS)}) {
      const p = path.join('node_modules', d);
      if (fs.existsSync(p)) continue;
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'package.json'), '{}');
    }`);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'npm.js')}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm.cmd'), `@"${process.execPath}" "${path.join(bin, 'npm.js')}"\r\n`);
});
afterEach(() => {
  // Unlink the junction first so rmSync can never reach through it.
  try { fs.unlinkSync(path.join(plugin, 'mcp-server', 'node_modules')); } catch { /* absent */ }
  fs.rmSync(root, { recursive: true, force: true });
});

const run = () => spawnSync(process.execPath, [HOOK], {
  encoding: 'utf8', windowsHide: true,
  env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_DATA: data },
});
const npmRuns = () => { try { return fs.readFileSync(path.join(root, 'npm.log'), 'utf8').trim().split('\n').length; } catch { return 0; } };

describe('ss.llm.deps', () => {
  it('rebuilds an install whose packages lost their files', () => {
    for (const d of DEPS) fs.mkdirSync(path.join(data, 'node_modules', d), { recursive: true });
    expect(run().status).toBe(0);
    for (const d of DEPS) {
      expect(fs.existsSync(path.join(plugin, 'mcp-server', 'node_modules', d, 'package.json'))).toBe(true);
    }
  });

  it('does not run npm next to another session installing into the same folder', () => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { windowsHide: true });
    try {
      fs.writeFileSync(path.join(data, '.installing'), String(other.pid));
      expect(run().status).toBe(0);
      expect(npmRuns()).toBe(0);
    } finally { other.kill(); }
  });

  it('takes over after a hook that was killed mid-install', () => {
    const gone = 2147483632; // a freed pid can be reused at once on Windows; this one is never handed out
    fs.writeFileSync(path.join(data, '.installing'), String(gone));
    expect(run().status).toBe(0);
    expect(npmRuns()).toBe(1);
    expect(fs.existsSync(path.join(data, '.installing'))).toBe(false);
  });

  // Every session sees the broken folder; only one may delete it and run npm.
  it('sessions starting together over a broken install run npm once and all end with the packages', async () => {
    const slow = fs.readFileSync(path.join(bin, 'npm.js'), 'utf8') + ';Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);';
    fs.writeFileSync(path.join(bin, 'npm.js'), slow);
    for (const cut of [false, true]) {
      fs.rmSync(path.join(root, 'npm.log'), { force: true });
      fs.rmSync(path.join(data, 'node_modules'), { recursive: true, force: true });
      for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(data, 'node_modules', `junk${i}`, 'lib'), { recursive: true });
      if (cut) fs.writeFileSync(path.join(data, '.installing'), String(2147483632)); // a freed pid can be reused at once on Windows; this one is never handed out
      const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_DATA: data };
      await Promise.all(Array.from({ length: 4 }, () => new Promise((done) => spawn(process.execPath, [HOOK], { env, windowsHide: true, stdio: 'ignore' }).on('exit', done))));
      expect(npmRuns(), `cut ${cut}`).toBe(1);
      for (const d of DEPS) expect(fs.existsSync(path.join(data, 'node_modules', d, 'package.json'))).toBe(true);
      expect(fs.readdirSync(data).filter((n) => n.startsWith('.installing'))).toEqual([]);
    }
  }, 30_000);
});
