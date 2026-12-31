const { sayLine, priorityNote, hhmm } = require('./reading');

const NOW = Date.parse('2026-12-30T10:48:00Z');
const st = (o = {}) => ({
  heartbeat: NOW - 5000, priorityBy: null, priorityAt: null, pressure: { priority: [], over: [] },
  culprit: {}, sys: { cpuPct: 99.6, gpuPct: 12, freeMB: 8192 }, ...o,
});

describe('what may be said about the load (#1460)', () => {
  it('a fresh reading carries its time and names a cause only from the measured culprit', () => {
    const line = sayLine(st({ pressure: { priority: [], over: ['cpu', 'ram'] }, culprit: { cpu: { text: 'CPU: node.exe 40 %' } } }), NOW, 60000);
    expect(line).toContain(`Reading ${hhmm(NOW - 5000)}: CPU 100 %, GPU 12 %, 8.0 GB RAM free`);
    expect(line).toContain('CPU over budget, most of it: CPU: node.exe 40 %');
    expect(line).toContain('RAM over budget, no single cause measured');
    expect(line).toContain('no app has precedence');
  });
  it('an old or missing reading is no cause', () => {
    expect(sayLine(st({ heartbeat: NOW - 120000, priorityBy: 'c:/games/foo' }), NOW, 60000)).toBe(`No current reading (last one ${hhmm(NOW - 120000)}): cause unverified.`);
    expect(sayLine(null, NOW, 60000)).toBe('No reading: cause unverified.');
  });
  it('speaks only when the app changed since the session last heard of it', () => {
    const at = NOW - 14 * 60000;
    expect(priorityNote(undefined, st({ priorityBy: 'a' }))).toBeNull();
    expect(priorityNote('a', st({ priorityBy: 'a' }))).toBeNull();
    expect(priorityNote(null, st())).toBeNull();
    expect(priorityNote('a', st({ priorityAt: at }))).toContain(`a has no precedence any more since ${hhmm(at)}`);
    expect(priorityNote(null, st({ priorityBy: 'b', priorityAt: at }))).toContain(`Precedence since ${hhmm(at)}: b`);
  });
});
