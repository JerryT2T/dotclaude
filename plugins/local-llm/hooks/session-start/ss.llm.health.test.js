const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const HOOK = path.join(__dirname, 'ss.llm.health.js');
let home, proj;
const open = [];
const put = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
const userConfig = (c) => put(path.join(home, '.claude', 'local-llm', 'config.json'), c);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'llmhook-'));
  proj = path.join(home, 'proj');
  fs.mkdirSync(proj);
  put(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'local-llm@dotclaude': true } });
});
afterEach(() => {
  for (const s of open.splice(0)) { s.closeAllConnections(); s.close(); }
  fs.rmSync(home, { recursive: true, force: true });
});

/** A stand-in for the app: `routes` maps "METHOD /path" to a body, a function, or 'hang'. */
async function app(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const key = `${req.method} ${req.url}`;
      seen.push({ key, auth: req.headers.authorization, body: raw });
      const r = routes[key] ?? routes['*'];
      if (r === 'hang') return;
      if (r === undefined) { res.statusCode = 404; res.end(); return; }
      res.end(typeof r === 'string' ? r : JSON.stringify(r));
    });
  });
  open.push(server);
  await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
const UP = { 'GET /api/ping': { online: true }, 'GET /api/v1/auth': { authenticated: true } };

function run(env = {}, cwd = proj) {
  return new Promise((resolve) => {
    // Own HOME and no PATH tools: no real installation, window or process of the user is touched.
    const base = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, ProgramFiles: home, 'ProgramFiles(x86)': home, SystemRoot: process.env.SystemRoot || '', PATH: home };
    const child = spawn(process.execPath, [HOOK], { cwd, env: { ...base, ...env }, windowsHide: true });
    let out = '';
    let err = '';
    const t0 = Date.now();
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ out, err, code, ms: Date.now() - t0 }));
  });
}

describe('what answers at baseUrl', () => {
  it('does not take a web app on the port for AnythingLLM, nor send it the key', async () => {
    const a = await app({ '*': '<!doctype html><title>my dev server</title>' });
    userConfig({ anythingllm: { apiKey: 'SECRET', baseUrl: a.url } });
    const r = await run();
    expect(r.out).toContain('phase: network_blocked');
    expect(r.out).toContain('not like AnythingLLM');
    expect(a.seen.filter((s) => s.auth)).toEqual([]);
  });

  it('names an unreachable remote server instead of "not installed" on this machine', async () => {
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: 'http://llm-box.invalid:3001' } });
    const r = await run();
    expect(r.out).toContain('phase: network_blocked');
    expect(r.out).not.toContain('not installed');
  });

  it('names an unusable baseUrl', async () => {
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: 'localhost:3001' } });
    expect((await run()).out).toContain('no usable address');
  });
});

describe('a stuck app', () => {
  it('ends well inside the hook limit when the workspace list never answers', async () => {
    const a = await app({ ...UP, 'GET /api/v1/workspaces': 'hang' });
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: a.url } });
    const r = await run();
    expect(r.out).toContain('phase: network_blocked');
    expect(r.ms).toBeLessThan(25_000);
  });
});

describe('a missing workspace', () => {
  it('is created under the configured slug, not as another "Claude Code"', async () => {
    const a = await app({ ...UP, 'GET /api/v1/workspaces': { workspaces: [{ slug: 'claude-code' }] }, 'POST /api/v1/workspace/new': { workspace: {} } });
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: a.url, workspaceSlug: 'my-ws' } });
    expect((await run()).out).toContain('phase: configuring');
    expect(a.seen.filter((s) => s.key.startsWith('POST')).map((s) => JSON.parse(s.body))).toEqual([{ name: 'my-ws' }]);
  });
});

describe('readiness report', () => {
  const ready = (ws) => ({ ...UP, 'GET /api/v1/workspaces': { workspaces: [{ slug: 'claude-code' }] }, 'GET /api/v1/workspace/claude-code': ws });
  const cache = (o) => put(path.join(home, '.claude', 'cache', 'local-llm-benchmark.json'), { schemaVersion: 1, model: 'm1', ranAt: new Date().toISOString(), tier: 'high', score: 1, ...o });

  it('does not claim "no model" when the model could not be read', async () => {
    const a = await app(ready('hang'));
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: a.url } });
    cache();
    const r = await run();
    expect(r.out).toContain('phase: ready');
    expect(r.out).not.toContain('No chat model configured');
    expect(r.out).toContain('tier: HIGH');
  });

  it.skipIf(process.platform === 'win32')('leaves the window of an app it did not launch alone', async () => {
    const a = await app(ready({ workspace: [{ chatModel: 'm1' }] }));
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: a.url } });
    cache();
    // Windows as far as the hook can tell; the stand-in powershell.exe leaves a trace when started.
    const trace = path.join(home, 'started');
    const win = path.join(home, 'win.js');
    put(win, "Object.defineProperty(process, 'platform', { value: 'win32' });");
    fs.writeFileSync(path.join(home, 'powershell.exe'), `#!/bin/sh\n: > "${trace}"\n`, { mode: 0o755 });
    const r = await run({ NODE_OPTIONS: `--require ${JSON.stringify(win)}` });
    expect(r.out).toContain('phase: ready');
    await new Promise((ok) => { setTimeout(ok, 300); });
    expect(fs.existsSync(trace)).toBe(false);
  });
});

describe('the app is installed and not running', () => {
  // A downloaded AppImage without its execute bit.
  it.skipIf(process.platform !== 'linux')('does not claim a start that did not happen', async () => {
    put(path.join(home, 'Applications', 'AnythingLLMDesktop.AppImage'), 'x');
    userConfig({ anythingllm: { apiKey: 'k', baseUrl: 'http://127.0.0.1:9' } });
    const r = await run();
    expect(r.out).toContain('phase: not_running');
    expect(r.out).toContain('Start it manually');
  });
});

describe('a cloud container', () => {
  it('does not send the session to a setup that cannot work there', async () => {
    const r = await run({ CLAUDE_CODE_REMOTE: 'true' });
    expect(r.out).toContain('phase: not_installed');
    expect(r.out).not.toMatch(/local-llm-setup|Download/);
  });
});

describe('plugin-guard', () => {
  const settings = (file, on) => put(path.join(file), { enabledPlugins: { 'local-llm@dotclaude': on } });
  it('runs when only settings.local.json enables the plugin', async () => {
    put(path.join(home, '.claude', 'settings.json'), {});
    settings(path.join(proj, '.claude', 'settings.local.json'), true);
    expect((await run()).out).toContain('phase: needs_api_key');
  });
  it('stays silent when the project switches it off', async () => {
    settings(path.join(proj, '.claude', 'settings.json'), false);
    expect((await run()).out).toBe('');
  });
});
