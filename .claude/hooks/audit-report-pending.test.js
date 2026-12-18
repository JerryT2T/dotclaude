import { describe, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const { pendingNotice, MAX_AGE_MS } = createRequire(import.meta.url)('./audit-report-pending.js');

const NOW = Date.parse('2026-12-18T22:00:00Z');

function setup({ pending, results = true } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'arp-'));
  const run = join(state, 'runs', '0.441.3-x');
  mkdirSync(run, { recursive: true });
  if (results) writeFileSync(join(run, 'results.json'), '{}');
  if (pending !== null) {
    writeFileSync(join(state, 'report-pending.json'), JSON.stringify({ dir: run, version: '0.441.3', createdAt: '2026-12-17T22:22:50Z', ...pending }));
  }
  return { state, run };
}

describe('pendingNotice', () => {
  test('a finished run without a report tells the next session to open it', () => {
    const { state, run } = setup({ pending: {} });
    const notice = pendingNotice(state, NOW);
    expect(notice).toContain(run);
    expect(notice).toContain('steps 2-5');
    expect(notice).toContain('WITHOUT asking');
  });
  test('nothing pending, no results yet, or a stale marker: silent', () => {
    expect(pendingNotice(setup({ pending: null }).state, NOW)).toBeNull();
    expect(pendingNotice(setup({ pending: {}, results: false }).state, NOW)).toBeNull();
    const old = new Date(NOW - MAX_AGE_MS - 1000).toISOString();
    expect(pendingNotice(setup({ pending: { createdAt: old } }).state, NOW)).toBeNull();
  });
  test('a run already recorded in last.json is silent', () => {
    const { state } = setup({ pending: {} });
    writeFileSync(join(state, 'last.json'), JSON.stringify({ version: '0.441.3', ranAt: '2026-12-17T22:22:50Z' }));
    expect(pendingNotice(state, NOW)).toBeNull();
    writeFileSync(join(state, 'last.json'), JSON.stringify({ version: '0.380.0', ranAt: '2026-11-16T22:21:11Z' }));
    expect(pendingNotice(state, NOW)).not.toBeNull();
  });
  test('an unreadable marker is silent, never a crash', () => {
    const { state } = setup({ pending: null });
    writeFileSync(join(state, 'report-pending.json'), 'not json');
    expect(pendingNotice(state, NOW)).toBeNull();
  });
});
