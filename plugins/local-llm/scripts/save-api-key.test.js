const { EventEmitter } = require('events');
const { askHidden } = require('./save-api-key');

function terminal() {
  const input = Object.assign(new EventEmitter(), {
    raw: false, setRawMode(v) { this.raw = v; }, setEncoding() {}, resume() {}, pause() {},
  });
  let shown = '';
  return { input, output: { write: (s) => { shown += s; } }, shown: () => shown };
}

describe('save-api-key at a terminal', () => {
  it('takes a pasted key without showing it', async () => {
    const t = terminal();
    const got = askHidden(t.input, t.output);
    expect(t.input.raw).toBe(true);
    t.input.emit('data', '\x1b[200~KEY-12');
    t.input.emit('data', '34x\x1b[201~');
    t.input.emit('data', '\x7f\r');
    expect(await got).toBe('KEY-1234');
    expect(t.input.raw).toBe(false);
    expect(t.shown()).not.toMatch(/KEY-|1234/);
  });
  it('saves nothing on Ctrl+C', async () => {
    const t = terminal();
    const got = askHidden(t.input, t.output);
    t.input.emit('data', 'KEY\u0003');
    expect(await got).toBe(null);
  });
});
