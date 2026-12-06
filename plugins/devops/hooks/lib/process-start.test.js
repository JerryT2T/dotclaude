const fs = require('fs');
const os = require('os');
const path = require('path');
const { processStartOf, launchedByProcess, ancestorPids } = require('./process-start');

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'pstart-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const SID = 'sess-1';
function record(pid, startedAt, sessionId = SID) {
  const dir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, startedAt }));
}

describe('processStartOf', () => {
  const alive = (...pids) => (pid) => pids.includes(pid);

  it('a newer record of a closed second process does not hide the live one', () => {
    record(100, 1000);
    record(200, 5000); // `--resume` in a second process, since closed
    expect(processStartOf(SID, { home, alive: alive(100), ancestors: [] })).toBe(1000);
  });

  it('all records dead → 0 (unknown, callers keep every item)', () => {
    record(100, 1000);
    record(200, 5000);
    expect(processStartOf(SID, { home, alive: alive(), ancestors: [] })).toBe(0);
  });

  it('the record of the process the hook runs under wins over a newer live one', () => {
    record(100, 1000);
    record(200, 5000);
    expect(processStartOf(SID, { home, alive: alive(100, 200), ancestors: [7, 100] })).toBe(1000);
  });

  it('no ancestor match → the oldest live record (fail closed: keeps the most items)', () => {
    record(100, 1000);
    record(200, 5000);
    record(300, 9000, 'other');
    expect(processStartOf(SID, { home, alive: alive(100, 200, 300), ancestors: [7] })).toBe(1000);
  });

  it('the real liveness check: this test process is alive, a huge pid is not', () => {
    record(process.pid, 1000);
    record(999999, 5000);
    expect(processStartOf(SID, { home })).toBe(1000);
  });

  it('no sessions dir or no session id → 0', () => {
    expect(processStartOf(SID, { home })).toBe(0);
    expect(processStartOf('', { home })).toBe(0);
  });

  it('ancestorPids starts at the parent', () => {
    expect(ancestorPids()[0]).toBe(process.ppid);
  });
});

describe('launchedByProcess', () => {
  it('keeps everything when the start is unknown, drops launches before it', () => {
    const items = [{ at: 0 }, { at: 1000 }, { at: 500000 }];
    expect(launchedByProcess(items, 0)).toEqual(items);
    expect(launchedByProcess(items, 400000)).toEqual([{ at: 0 }, { at: 500000 }]);
  });
});
