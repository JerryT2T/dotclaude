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
