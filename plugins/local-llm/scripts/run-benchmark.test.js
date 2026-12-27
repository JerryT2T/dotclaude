const B = require('./run-benchmark');
const T = require('../hooks/lib/anythingllm-tier-cache');

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const merge = B.TESTS.find((t) => t.name === 'mergeSorted');
const score = (src) => B.scoreChecks(src, merge.checks, merge.bodyChecks);

describe('run-benchmark mergeSorted scoring', () => {
  it('does not pass a `return a;` stub', () => {
    const stub = 'function mergeSorted(a: number[], b: number[]): number[] { return a; }';
    expect(score(stub)).toBeLessThan(0.8);
  });
  it('passes a real two-pointer merge', () => {
    const ok = `function mergeSorted(a: number[], b: number[]): number[] {
  const out: number[] = []; let i = 0, j = 0;
  while (i < a.length && j < b.length) out.push(a[i] <= b[j] ? a[i++] : b[j++]);
  return out.concat(a.slice(i), b.slice(j));
}`;
    expect(score(ok)).toBeGreaterThanOrEqual(0.8);
  });
});

describe('tier-cache blocksGeneration', () => {
  const fresh = (o) => ({ model: 'm1', ranAt: new Date().toISOString(), tier: 'low', score: 0.2, ...o });
  it('blocks a valid LOW result', () => expect(T.blocksGeneration(fresh(), 'm1')).toBe(true));
  it('does not block after a model switch', () => expect(T.blocksGeneration(fresh(), 'm2')).toBe(false));
  it('does not block a stale result', () => {
    expect(T.blocksGeneration(fresh({ ranAt: '2020-01-01T00:00:00Z' }), 'm1')).toBe(false);
  });
  it('keeps blocking when the model is unknown; ignores non-low', () => {
    expect(T.blocksGeneration(fresh(), null)).toBe(true);
    expect(T.blocksGeneration(fresh({ tier: 'high' }), 'm1')).toBe(false);
  });
});

describe('run-benchmark next to a game', () => {
  let home, server;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'llmbench-')); });
  afterEach(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });

  it('does not load the model while an app has GPU priority', async () => {
    const seen = [];
    server = http.createServer((req, res) => {
      seen.push(req.url);
      req.resume();
      res.end(JSON.stringify({ workspace: [{ chatModel: 'm' }], choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] }));
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const cfg = path.join(home, '.claude', 'local-llm', 'config.json');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ anythingllm: { apiKey: 'k', baseUrl: `http://127.0.0.1:${server.address().port}` } }));
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ heartbeat: Date.now(), pressure: { priority: ['gpu'], over: [] } }));
    await new Promise((r) => {
      spawn(process.execPath, [path.join(__dirname, 'run-benchmark.js')], {
        env: { ...process.env, HOME: home, USERPROFILE: home, DOTCLAUDE_GOVERNOR_HOME: home }, cwd: home, stdio: 'ignore', windowsHide: true,
      }).on('close', r);
    });
    expect(seen).toContain('/api/v1/workspace/claude-code');
    expect(seen).not.toContain('/api/v1/openai/chat/completions');
    expect(fs.existsSync(path.join(home, '.claude', 'cache', 'local-llm-benchmark.json'))).toBe(false);
  });

  it('judges a reasoning model with the token limit local_generate gives it', async () => {
    const code = [
      'interface User { id: string; email: string; name: string; createdAt: Date }',
      'function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }',
      'function mergeSorted(a: number[], b: number[]): number[] { return [...a, ...b].sort((x, y) => x - y); }',
    ];
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const answer = (o) => res.end(JSON.stringify(o));
        if (!raw) { answer({ workspace: [{ chatModel: 'm' }] }); return; }
        const { max_tokens: max, messages } = JSON.parse(raw);
        const text = code[['`User`', 'debounce', 'mergeSorted'].findIndex((w) => messages[1].content.includes(w))];
        const cut = max < 2000; // 2000 tokens of thinking come first
        answer({ choices: [{ message: { content: cut ? '<think>\nhm' : `<think>\nhm\n</think>\n${text}` }, finish_reason: cut ? 'length' : 'stop' }] });
      });
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const cfg = path.join(home, '.claude', 'local-llm', 'config.json');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ anythingllm: { apiKey: 'k', baseUrl: `http://127.0.0.1:${server.address().port}` } }));
    await new Promise((r) => {
      spawn(process.execPath, [path.join(__dirname, 'run-benchmark.js')], {
        env: { ...process.env, HOME: home, USERPROFILE: home, DOTCLAUDE_GOVERNOR_HOME: home }, cwd: home, stdio: 'ignore', windowsHide: true,
      }).on('close', r);
    });
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'cache', 'local-llm-benchmark.json'), 'utf8')).tier).toBe('high');
  });
});
