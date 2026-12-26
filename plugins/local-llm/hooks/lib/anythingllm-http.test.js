const http = require('http');
const net = require('net');
const H = require('./anythingllm-http');

const open = [];
afterEach(() => { for (const s of open.splice(0)) { s.closeAllConnections?.(); s.close(); } });
const listen = (server) => new Promise((resolve) => {
  open.push(server);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});
const HANG = Symbol('hang');
const within = (p, ms = 5000) => Promise.race([p, new Promise((r) => { setTimeout(() => r(HANG), ms); })]);

describe('requestJson failure modes', () => {
  it('settles when the backend dies in the middle of the answer', async () => {
    const url = await listen(net.createServer((c) => {
      c.on('error', () => {});
      c.once('data', () => {
        c.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"choices"');
        setTimeout(() => c.destroy(), 50);
      });
    }));
    const r = await within(H.chatCompletion(url, 'k', { workspaceSlug: 'w', messages: [] }));
    expect(r).toMatchObject({ ok: false, errorType: 'connection_lost' });
  });

  it('reports a key no HTTP header can carry instead of rejecting, without the key', async () => {
    const url = await listen(http.createServer((req, res) => res.end('{}')));
    const r = await H.verifyAuth(url, 'KEY-1234…5678');
    expect(r).toMatchObject({ valid: false, errorType: 'bad_request' });
    expect(JSON.stringify(r)).not.toContain('1234');
  });
});

describe('chatCompletion answers that are no model output', () => {
  const answering = (status, body) => listen(http.createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }));
  const ask = (url) => H.chatCompletion(url, 'k', { workspaceSlug: 'w', messages: [] });

  it.each(['abort', 'no_content'])('never passes the workspace refusal off as code (%s)', async (reason) => {
    const content = 'There is no relevant information in this workspace to answer your query.';
    const url = await answering(200, { choices: [{ message: { content }, finish_reason: reason }] });
    const r = await ask(url);
    expect(r).toMatchObject({ ok: false, errorType: 'no_answer' });
    expect(r.error).toContain(content);
  });

  it('names the error of a JSON error body as text', async () => {
    const url = await answering(400, { type: 'abort', error: 'No user prompt found.' });
    expect((await ask(url)).error).toBe('No user prompt found.');
  });

  it('says something for an empty 500', async () => {
    const url = await answering(500, '');
    expect(await ask(url)).toMatchObject({ ok: false, status: 500, error: 'HTTP 500 without an error message' });
  });

  it('returns a real answer unchanged', async () => {
    const url = await answering(200, { choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: { total_tokens: 3 } });
    expect(await ask(url)).toEqual({ ok: true, content: 'x', finishReason: 'stop', tokensUsed: 3 });
  });
});
