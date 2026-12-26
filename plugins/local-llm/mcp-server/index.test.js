const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

// The SDK is installed at runtime (ss.llm.deps), not in this repo: a stub collects
// the tools and calls the one named in TOOL.
const STUB = `
import { register } from 'node:module';
const src = {
  mcp: "export class McpServer { constructor() { globalThis.T = {}; } registerTool(n, d, f) { globalThis.T[n] = f; } async connect() { const r = await globalThis.T[process.env.TOOL](JSON.parse(process.env.ARGS || '{}')); process.stdout.write(r.content[0].text); } }",
  stdio: "export class StdioServerTransport {}",
};
const hooks = 'const src = ' + JSON.stringify(src) + ';'
  + 'export async function resolve(s, c, n) { const m = /sdk\\\\/server\\\\/(\\\\w+)\\\\.js$/.exec(s); return m ? { url: "stub:" + m[1], shortCircuit: true } : n(s, c); }'
  + 'export async function load(u, c, n) { return u.startsWith("stub:") ? { format: "module", source: src[u.slice(5)], shortCircuit: true } : n(u, c); }';
register('data:text/javascript,' + encodeURIComponent(hooks));
`;

let home;
let server;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'llmmcp-')); });
afterEach(() => {
  if (server) { server.closeAllConnections(); server.close(); server = null; }
  fs.rmSync(home, { recursive: true, force: true });
});

async function app(completion, slug = 'claude-code') {
  server = http.createServer((req, res) => {
    const body = {
      '/api/ping': { online: true },
      '/api/v1/auth': { authenticated: true },
      '/api/v1/workspaces': { workspaces: [{ slug }] },
      '/api/v1/openai/chat/completions': completion,
    }[req.url];
    req.resume();
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return `http://127.0.0.1:${server.address().port}`;
}
const put = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };

function call(tool, args, env = {}) {
  const stub = path.join(home, 'stub.mjs');
  fs.writeFileSync(stub, STUB);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', require('url').pathToFileURL(stub).href, path.join(__dirname, 'index.js')], {
      // .mcp.json starts the server in the plugin folder
      cwd: path.join(__dirname, '..'), windowsHide: true,
      env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, SystemRoot: process.env.SystemRoot || '', PATH: home, TMPDIR: home, TEMP: home, TMP: home, TOOL: tool, ARGS: JSON.stringify(args), ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(`${out}\n${err}`)); } });
  });
}

describe('local_generate', () => {
  it('logs only the code Claude did not write as saved, not the reasoning', async () => {
    const content = `<think>${'x'.repeat(3500)}</think>\n${'a'.repeat(35)}`;
    const baseUrl = await app({ choices: [{ message: { content }, finish_reason: 'stop' }] });
    put(path.join(home, '.claude', 'local-llm', 'config.json'), { anythingllm: { apiKey: 'k', baseUrl } });
    expect((await call('local_generate', { task: 't' })).code).toBe('a'.repeat(35));
    const line = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'devops-savings.jsonl'), 'utf8'));
    expect(line.estTokens).toBe(10);
  });
});

describe('local_status', () => {
  it('looks at the workspace of the project config', async () => {
    const baseUrl = await app(null, 'proj-ws');
    put(path.join(home, '.claude', 'local-llm', 'config.json'), { anythingllm: { apiKey: 'k', baseUrl } });
    put(path.join(home, 'proj', '.claude', 'local-llm', 'config.json'), { anythingllm: { workspaceSlug: 'proj-ws' } });
    expect(await call('local_status', {}, { CLAUDE_PROJECT_DIR: path.join(home, 'proj') })).toMatchObject({ phase: 'ready', workspaceSlug: 'proj-ws' });
  });
  it('offers no setup in a cloud container', async () => {
    const r = await call('local_status', {}, { CLAUDE_CODE_REMOTE: 'true' });
    expect(r.phase).toBe('not_installed');
    expect(r.hint).not.toMatch(/local-llm-setup/);
  });
});
