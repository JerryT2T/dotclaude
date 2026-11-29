import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const require = createRequire(import.meta.url);
const B = require('../hooks/lib/batch-state.js');
const W = require('./batch-watchdog.js');
const { on } = require('./batch-on.js');
const SCRIPT = path.join(__dirname, 'batch-on.js');

let cwd;
let started;
let realStart;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-on-'));
  started = [];
  realStart = W.start;
  W.start = c => { started.push(c); return 1; }; // never spawn a real watchdog in a test
});
afterEach(() => {
  W.start = realStart;
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('batch-on', () => {
  it('re-arms an expired collection: a fresh window, the notes kept, the watchdog started', () => {
    B.activate(cwd, { sessionId: 'sess-1', startedAt: '2026-01-01T00:00:00Z', expiryHours: 1 });
    B.appendNote(cwd, 'first');
    B.appendNote(cwd, 'second');
    expect(B.isModeActive(cwd)).toBe(false);
    expect(on({ cwd, sessionId: 'sess-1' })).toEqual({ ok: true, notes: 2 });
    expect(B.isModeActive(cwd)).toBe(true);
    expect(B.readMode(cwd).sessionId).toBe('sess-1');
    expect(B.readNotes(cwd).map(n => n.text)).toEqual(['first', 'second']);
    expect(started).toEqual([cwd]);
  });

  it('a full collection gets room for further notes', () => {
    B.activate(cwd, { sessionId: 'sess-1', maxNotes: 2 });
    B.appendNote(cwd, 'first');
    B.appendNote(cwd, 'second');
    expect(B.expiryReason(cwd)).toBe('full');
    expect(on({ cwd, sessionId: 'sess-1' }).ok).toBe(true);
    expect(B.isModeActive(cwd)).toBe(true);
    expect(B.readMode(cwd).maxNotes).toBe(4);
  });

  it('expired AND full: the cap is raised too, the answer is ok (no "not-armed")', () => {
    B.activate(cwd, { sessionId: 'sess-1', maxNotes: 2, startedAt: '2026-01-01T00:00:00Z', expiryHours: 1 });
    B.appendNote(cwd, 'first');
    B.appendNote(cwd, 'second');
    expect(B.expiryReason(cwd)).toBe('expired');
    expect(on({ cwd, sessionId: 'sess-1' })).toEqual({ ok: true, notes: 2 });
    expect(B.isModeActive(cwd)).toBe(true);
    expect(B.readMode(cwd).maxNotes).toBe(4);
  });

  it('a failure leaves the mode file exactly as it was', () => {
    B.activate(cwd, { sessionId: 'sess-1', maxNotes: 2, startedAt: '2026-01-01T00:00:00Z', expiryHours: 1 });
    B.appendNote(cwd, 'first');
    B.appendNote(cwd, 'second');
    const file = B.modePath(cwd);
    const before = fs.readFileSync(file, 'utf8');
    // Force the failure: the write lands but the mode does not read as armed afterwards.
    const real = B.activate;
    B.activate = c => fs.writeFileSync(B.modePath(c), JSON.stringify({ active: false }), 'utf8');
    try {
      expect(on({ cwd, sessionId: 'sess-1' })).toEqual({ ok: false, reason: 'not-armed' });
    } finally {
      B.activate = real;
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(started).toEqual([]);
  });

  it('a collection that still runs is left alone (idempotent)', () => {
    B.activate(cwd, { sessionId: 'sess-1' });
    const before = fs.readFileSync(path.join(cwd, '.claude', 'batch-mode.json'), 'utf8');
    expect(on({ cwd, sessionId: 'sess-1' })).toEqual({ ok: true, notes: 0 });
    expect(fs.readFileSync(path.join(cwd, '.claude', 'batch-mode.json'), 'utf8')).toBe(before);
    expect(started).toEqual([]);
  });

  it('refuses another session\'s collection and a missing mode file', () => {
    B.activate(cwd, { sessionId: 'sess-1', startedAt: '2026-01-01T00:00:00Z', expiryHours: 1 });
    expect(on({ cwd, sessionId: 'other' })).toEqual({ ok: false, reason: 'foreign' });
    expect(B.isModeActive(cwd)).toBe(false);
    B.deactivate(cwd);
    expect(on({ cwd, sessionId: 'sess-1' })).toEqual({ ok: false, reason: 'inactive' });
    expect(on({})).toEqual({ ok: false, reason: 'no-cwd' });
  });

  it('CLI: JSON in, JSON out, exit 1 without a mode file', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ cwd }), encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout).reason).toBe('inactive');
  });
});
