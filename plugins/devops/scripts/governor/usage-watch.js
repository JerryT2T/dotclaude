#!/usr/bin/env node
/**
 * @module governor/usage-watch
 * @description Measures what a scheduled devops job (backup, WIP check, session grader) costs while no
 *   Claude Code is open. The watcher only lives with a session, so without this the Statistik tab would call
 *   that time free. `attach()` in the job starts it detached; it ends with the job, or as soon as a watcher
 *   runs (that one measures everything). It throttles nothing and shows nothing, and runs below normal
 *   priority: a game goes first. Its own cost is part of the figure.
 */
'use strict';

const os = require('os');
const { spawn } = require('child_process');
const S = require('./state');
const { createUsage } = require('./usage');

const EVERY_MS = 10000;
const MAX_MS = 45 * 60000; // the jobs' own limit is 30 min

const watcherRuns = (p, now, staleMs) => { const s = S.readState(p); return Boolean(s && now - (s.heartbeat || 0) < staleMs && S.isAlive(s.pid)); };

/** Called by a job at its start. Never throws, never waits. */
function attach({ now = Date.now(), platform = process.platform, spawnImpl = spawn, env = process.env } = {}) {
  try {
    if (platform !== 'win32' || env.VITEST) return false;
    const { paths, loadConfig } = require('./config');
    const p = paths();
    const cfg = loadConfig(p);
    if (!cfg.enabled || watcherRuns(p, now, cfg.admission.staleMs)) return false;
    const started = Math.round(now - process.uptime() * 1000);
    spawnImpl(process.execPath, [__filename, '--pid', String(process.pid), '--since', String(started)], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() }).unref();
    return true;
  } catch { return false; }
}

/** The loop with everything injected. @returns {Promise<number>} scans taken */
async function watch({ adapter, usage, pid, since, now, sleep, alive = S.isAlive, taken = () => false }) {
  const begun = now();
  let scans = 0;
  await adapter.start();
  try {
    while (alive(pid) && !taken() && now() - begun < MAX_MS) {
      const raw = await adapter.sample({ gpu: false, procs: true });
      if (Array.isArray(raw.procs)) {
        usage.scan(raw.procs, raw.procsAt || raw.ts, { cores: raw.cores, totalMB: raw.sys && raw.sys.totalMB, since });
        scans++;
      }
      await sleep(EVERY_MS);
    }
  } finally {
    usage.flush(now(), true);
    await adapter.stop();
  }
  return scans;
}

async function main(argv = process.argv.slice(2)) {
  const arg = (n) => Number(argv[argv.indexOf(n) + 1]);
  const pid = arg('--pid');
  const since = arg('--since');
  if (!(pid > 0) || !(since > 0)) return;
  const { paths, loadConfig } = require('./config');
  const p = paths();
  const cfg = loadConfig(p);
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* normal then */ }
  const adapter = require('./adapters').createAdapter(process.platform, cfg);
  if (!adapter) return;
  await watch({
    adapter, pid, since, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    usage: createUsage({ file: p.usage, selfPids: () => adapter.selfPids }),
    taken: () => watcherRuns(p, Date.now(), cfg.admission.staleMs),
  });
}

if (require.main === module) main().then(() => process.exit(0), () => process.exit(1));

module.exports = { attach, watch };
