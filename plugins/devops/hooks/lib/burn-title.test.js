import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const S = require('./title-scheme.js');
const T = require('./session-title.js');
const B = require('./burn-state.js');
const { titlePlan } = require('./title-plan.js');
const { interruptedFor, limitFor } = require('./stale-titles.js');

describe('🔥 burn head (title-scheme 3.2)', () => {
  it('reads like its ⏳ twin', () => {
    expect(S.classify('🔥 ➜ 🤖 X')).toBe('work');
    expect(S.classify('🔥 ➜ 🚀 X')).toBe('shipping');
    expect(S.classify('🔥 ➜ 🤖🤖🤖 X')).toBe('process');
    expect(S.stripPrefixes('🔗 🔥 ➜ 🧪 X')).toBe('X');
  });
  it('burnTitle swaps only ⏳ heads, activity and sub marker kept', () => {
    expect(S.burnTitle('⏳ ➜ 🤖🤖🤖 X')).toBe('🔥 ➜ 🤖🤖🤖 X');
    expect(S.burnTitle('🔗 ⏳ ➜ 🧪 X')).toBe('🔗 🔥 ➜ 🧪 X');
    expect(S.burnTitle('⏳ X')).toBe('🔥 ➜ 🤖 X');
    expect(S.burnTitle('👉 ➜ 📦 X')).toBeNull();
    expect(S.burnTitle('🧘 ➜ 🧪 X')).toBeNull();
    expect(S.burnTitle('🔥 ➜ 🤖 X')).toBeNull();
  });
  it('unburnTitle and burnPrefix', () => {
    expect(S.unburnTitle('🔥 ➜ 🤖🤖🤖 X')).toBe('⏳ ➜ 🤖🤖🤖 X');
    expect(S.unburnTitle('⏳ ➜ 🤖 X')).toBeNull();
    expect(S.burnPrefix(S.WORK_PREFIX)).toBe(S.BURN_PREFIX);
    expect(S.burnPrefix('👉 ➜ 📦 ')).toBe('👉 ➜ 📦 ');
  });
  it('stale 🔥 titles go Interrupted / Limit like ⏳', () => {
    expect(interruptedFor('🔥 ➜ 🤖🤖🤖 X')).toBe(S.INTERRUPTED_PREFIX + 'X');
    expect(limitFor('🔥 ➜ 🤖 X')).toBe(S.LIMIT_PREFIX + 'X');
  });
});

describe('nextTitle with burn', () => {
  it('burns on user and machine turns, unburns only on user turns', () => {
    expect(T.nextTitle('👉 ➜ 📦 X', { burn: true })).toBe('🔥 ➜ 🤖 X');
    expect(T.nextTitle('⏳ ➜ 🤖🤖🤖 X', { burn: true, machine: true })).toBe('🔥 ➜ 🤖🤖🤖 X');
    expect(T.nextTitle('🔥 ➜ 🤖 X', { burn: false })).toBe('⏳ ➜ 🤖 X');
    expect(T.nextTitle('🔥 ➜ 🤖 X', { burn: false, machine: true })).toBeNull();
    expect(T.nextTitle('🔥 ➜ 🤖 X', {})).toBeNull();
  });
  it('titlePlan: the /do-run burn prompt asks for the 🔥 head', () => {
    const plan = titlePlan({ prompt: '/do-run burn', current: '🟩 ➜ 🚀 Feature', firstPrompt: false, fresh: false, burn: true });
    expect(plan.context).toContain('"🔥 ➜ 🤖 Feature"');
  });
});

describe('burn-state: isBurnPrompt / burnPhase', () => {
  it('isBurnPrompt only on the literal burn', () => {
    expect(B.isBurnPrompt('/do-run burn')).toBe(true);
    expect(B.isBurnPrompt('/devops:do-run burn inkl. ship')).toBe(true);
    expect(B.isBurnPrompt('<command-name>/devops:do-run</command-name>\n<command-args>burn</command-args>')).toBe(true);
    expect(B.isBurnPrompt('BURN_TICK: go')).toBe(true);
    expect(B.isBurnPrompt('burn the budget')).toBe(false);
    expect(B.isBurnPrompt('/do-run backlog')).toBe(false);
  });
  it('burnPhase per status, session and finish window', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'burnphase-'));
    const put = (s) => fs.writeFileSync(path.join(root, 'BURN-STATE.json'), JSON.stringify(s));
    const now = Date.parse('2026-12-19T12:00:00Z');
    try {
      expect(B.burnPhase(root, 's1', { root, now })).toBeNull();
      put({ status: 'running', sessionId: 's1', queue: [{ id: 1 }], inFlight: [] });
      expect(B.burnPhase(root, 's1', { root, now })).toBe('running');
      expect(B.burnPhase(root, 's2', { root, now })).toBeNull();
      // Its week is over (#1439): it finishes, it does not burn any more.
      put({ status: 'running', sessionId: 's1', queue: [{ id: 1 }], weekResetAt: '2026-12-17T12:00:00Z' });
      expect(B.burnPhase(root, 's1', { root, now })).toBeNull();
      put({ status: 'draining', drained: true, drainReason: 'week-reset', sessionId: 's1', inFlight: [{ id: 1 }] });
      expect(B.burnPhase(root, 's1', { root, now })).toBeNull();
      put({ status: 'draining', drained: true, drainReason: 'week-target', sessionId: 's1', inFlight: [{ id: 1 }] });
      expect(B.burnPhase(root, 's1', { root, now })).toBe('running');
      put({ status: 'paused', sessionId: 's1', queue: [{ id: 1 }] });
      expect(B.burnPhase(root, 's1', { root, now })).toBeNull();
      put({ status: 'finished', sessionId: 's1', finishedAt: '2026-12-19T11:00:00Z' });
      expect(B.burnPhase(root, 's1', { root, now })).toBe('finished');
      put({ status: 'finished', sessionId: 's1', finishedAt: '2026-12-19T06:00:00Z' });
      expect(B.burnPhase(root, 's1', { root, now })).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
