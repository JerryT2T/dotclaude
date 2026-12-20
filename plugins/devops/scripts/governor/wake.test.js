const fs = require('fs');
const os = require('os');
const path = require('path');
const { shouldWake, wakePrompt } = require('./resume');
const { DEFAULTS, merge, paths } = require('./config');
const T = require('./turn');

// #1386: a live but idle session (turn ended, no `wait`) is woken once when its entry turns ready.
const cfg = (over = {}) => merge(DEFAULTS, over);
const entry = (o = {}) => ({ id: 'q1', command: 'cargo build', cwd: '/r', sessionId: 's1', registered: true, status: 'ready', created_at: 0, readyAt: 1000, ...o });
const live = new Set(['s1']);
const idle = { turnRunning: false, at: 1000 };
const NOW = 1000 + 61000;

describe('shouldWake', () => {
  it('wakes a live idle session after the grace', () => {
    expect(shouldWake(entry(), NOW, cfg(), live, idle, false)).toBe(true);
  });
  it('leaves a running turn, a fresh waiter, an unknown or dead session alone', () => {
    expect(shouldWake(entry(), NOW, cfg(), live, { turnRunning: true, at: 1000 }, false)).toBe(false);
    expect(shouldWake(entry(), NOW, cfg(), live, idle, true)).toBe(false);
    expect(shouldWake(entry(), NOW, cfg(), live, null, false)).toBe(false); // no turn state: unknown
    expect(shouldWake(entry(), NOW, cfg(), new Set(), idle, false)).toBe(false);
    expect(shouldWake(entry({ sessionId: 'ghost', registered: false }), NOW, cfg(), live, idle, false)).toBe(false);
  });
  it('waits for the grace, never twice, never unready, off when disabled', () => {
    expect(shouldWake(entry(), 1000 + 30000, cfg(), live, idle, false)).toBe(false);
    expect(shouldWake(entry({ wokenAt: 5 }), NOW, cfg(), live, idle, false)).toBe(false);
    expect(shouldWake(entry({ status: 'queued' }), NOW, cfg(), live, idle, false)).toBe(false);
    expect(shouldWake(entry(), NOW, cfg({ resume: { wake: false } }), live, idle, false)).toBe(false);
  });
  it('the prompt names the command', () => { expect(wakePrompt(entry())).toContain('cargo build'); });
});

describe('turn state files', () => {
  let p;
  beforeEach(() => { p = paths(fs.mkdtempSync(path.join(os.tmpdir(), 'govt-'))); });
  it('round-trips the flag and refuses unsafe ids', () => {
    expect(T.readTurn(p, 's1')).toBeNull();
    T.markTurn(p, 's1', true, 5);
    expect(T.readTurn(p, 's1')).toMatchObject({ turnRunning: true, at: 5 });
    T.markTurn(p, 's1', false, 9);
    expect(T.readTurn(p, 's1')).toMatchObject({ turnRunning: false, at: 9 });
    expect(T.markTurn(p, '../x', true)).toBe(false);
  });
  it('a waiter heartbeat is fresh only while recent and until cleared', () => {
    T.beatWaiter(p, 'q1', 1000);
    expect(T.waiterFresh(p, 'q1', 20000)).toBe(true);
    expect(T.waiterFresh(p, 'q1', 40000)).toBe(false);
    T.clearWaiter(p, 'q1');
    expect(T.waiterFresh(p, 'q1', 1000)).toBe(false);
  });
});
