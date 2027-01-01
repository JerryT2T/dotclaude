/**
 * @module governor/config
 * @description Paths and configuration of the Claude load governor.
 *   Everything lives under `~/.claude/governor/` (override with
 *   DOTCLAUDE_GOVERNOR_HOME — tests and the smoke use it). The user's
 *   `config.json` is deep-merged over DEFAULTS; a broken file means defaults,
 *   never a throw. `enabled: false` turns the whole feature into a no-op.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MB = 1024 * 1024;

const DEFAULTS = Object.freeze({
  enabled: true,
  notify: true, // OS notifications (newly learned app, starvation, a foreign app hogging a resource ≤ 1/h per app); always logged
  tickMs: 3000, // cadence while something presses or a fullscreen window is in front
  calmTickMs: 5000, // cadence while a Claude job is tracked and nothing presses
  idleTickMs: 20000, // cadence with no tracked Claude job (process list only, no GPU)
  procScanMs: 15000, // full process scan at most this often; system counters every tick
  calmScanMs: 30000, // the same while nothing presses
  heartbeatMs: 15000,
  // A Claude-attributed job is "heavy" after sustainMs over one threshold.
  // churnPerScan: a job with this many new descendants between two process scans counts as CPU-loaded
  // (short-lived children never show up in the per-process CPU rates).
  heavy: { cpuPct: 25, gpuPct: 20, diskBps: 20 * MB, diskOps: 500, ramMB: 1024, sustainMs: 20000, dipMs: 6000, generatorMs: 120000, churnPerScan: 8 },
  // "Noticeable load" of a foreign (non-Claude, non-OS) app, per resource. An unknown app's load earns
  // priority only while the system uses >= contendPct of that resource (games/learned apps: always).
  // decayMs: a RUNNING app keeps its claim this long after its last load (loading screen, pause menu).
  // awayMs: a game or learned app in front loses its claim after this long without any input (#1464).
  // exitGraceMs: an app that is gone keeps it only this long (restart, one failed scan; must exceed procScanMs).
  foreign: {
    cpuPct: 10, gpuPct: 10, diskBps: 10 * MB, diskOps: 300, contendPct: 60,
    decayMs: 10 * 60000, exitGraceMs: 20000, learnFullscreenMs: 15000, learnMs: 60000, interactiveIdleMs: 120000,
    awayMs: 30 * 60000,
  },
  // The 80 % rule (always on), the same bar for every resource: CPU/GPU > highPct, disk active time
  // >= diskActivePct, RAM in use >= 100 - ramFreePct. Disk = busiest physical disk: active AND slow
  // (latency > diskLatencyMs OR queue > diskQueue), averaged over diskSmoothMs; ok below diskReleasePct
  // or with latency and queue both under half. RAM paging is averaged over ramSmoothMs.
  budget: {
    highPct: 80, lowPct: 65, smoothMs: 10000, escalateMs: 10000, relaxMs: 30000,
    diskActivePct: 80, diskReleasePct: 65, diskLatencyMs: 20, diskQueue: 2, diskSmoothMs: 20000,
    ramFreePct: 20, ramFreeMB: 4096, pagingPerSec: 2500, ramSmoothMs: 30000,
  },
  cap: { cpuPct: 10 },
  // staleMs: state older than this = no watcher (fail open). Must exceed 2 x idleTickMs + the longest tick.
  // slotsUnderPriority: builds/tests allowed at once machine-wide while a CPU/disk priority app runs.
  // reserveMs: an admitted job's expected peak is reserved this long (it is not measured yet).
  // slotsOverBudget: builds/tests allowed at once while ANY resource (CPU, GPU, disk, RAM) is over the
  // 80 % budget. 0 = none start until the machine is back under it (a running one keeps running).
  // passTtlMs: `cli.js wait <id>` that admits grants a one-shot pass bound to the queue entry's
  // session, cwd and exact command (`wait --command` grants none); the gate
  // honors it this long even when the load is back over the threshold (no wait-admit-refuse loop).
  admission: { defaultMB: 1024, headroomMB: 4096, staleMs: 60000, slotsUnderPriority: 1, slotsOverBudget: 0, reserveMs: 30000, slotCpuPct: 5, passTtlMs: 120000 },
  infraGraceMs: 20000,
  selfLoopMs: 60000,
  starvationMs: 30 * 60000,
  queueExpiryMs: 24 * 3600000,
  // #1295: a deferred command turns ready after its session ended → start that session once more,
  // headless (`<command> -p --resume <id>`), for deferrals at most maxAgeMs old (scripts/governor/resume.js).
  // maxPerSession: resumes of one session within maxAgeMs, so a run that pauses itself again never loops.
  // pauseMinMs: a pause without an app to wait for turns ready no earlier than this.
  resume: { enabled: true, maxPerSession: 3, pauseMinMs: 120000, maxAgeMs: 6 * 3600000, command: 'claude', wake: true, wakeGraceMs: 300000 },
  foregroundTtlMs: 6 * 3600000,
  // Apps (top-level folder or exe name, case-insensitive substring of the app key).
  alwaysPriority: [],
  neverPriority: [],
  noLearn: [], // extra exe names / app-key substrings that never earn priority from load and are never learned (launchers, browsers and background tools are built in)
  // Local services Claude drives: their load counts as Claude load while a
  // Claude request is in flight or ended < selfLoopMs ago, and they are never
  // learned as priority apps. `inflight` names the marker dir under
  // governor/inflight/<inflight>/ the client writes.
  claudeServices: [
    { names: ['ollama', 'ollama.exe', 'ollama_llama_server', 'ollama_llama_server.exe', 'anythingllm.exe', 'anythingllm', 'llama-server', 'llama-server.exe'], inflight: 'local-llm' },
  ],
  ollamaUrl: 'http://127.0.0.1:11434',
  // Bounded debug log (scripts/governor/log.js): one JSONL file per watcher run.
  log: { keepRuns: 10, maxTotalMB: 20, maxFileMB: 2, hooksMaxMB: 1, dedupeMs: 30000, summaryMs: 60000 },
});

function home() {
  return process.env.DOTCLAUDE_GOVERNOR_HOME || path.join(os.homedir(), '.claude', 'governor');
}

function paths(base = home()) {
  return {
    home: base,
    config: path.join(base, 'config.json'),
    state: path.join(base, 'state.json'),
    learned: path.join(base, 'learned.json'),
    control: path.join(base, 'control.json'),
    lock: path.join(base, 'watcher.lock'),
    usage: path.join(base, 'usage.json'), // devops' own CPU and RAM per day (usage.js), read by the Home pane
    handover: path.join(base, 'handover.json'),
    sessions: path.join(base, 'sessions'),
    foreground: path.join(base, 'foreground'),
    inflight: path.join(base, 'inflight'),
    queue: path.join(base, 'queue'),
    admitted: path.join(base, 'admitted.json'),
    passes: path.join(base, 'passes'),
    logs: path.join(base, 'logs'),
    turns: path.join(base, 'turns'),
    waiters: path.join(base, 'waiters'),
  };
}

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (isObj(v) && isObj(base[k])) out[k] = merge(base[k], v);
    else if (v !== undefined && v !== null && (base[k] === undefined || typeof v === typeof base[k])) out[k] = v;
  }
  return out;
}

let last = null; // {key, cfg} of the last file read: the watcher asks twice per tick
/** @returns {typeof DEFAULTS} merged config; defaults on any read/parse error */
function loadConfig(p = paths()) {
  const st = fs.statSync(p.config, { throwIfNoEntry: false });
  const key = `${p.config}:${st ? `${st.mtimeMs}:${st.size}:${st.ino}` : ''}`;
  if (last && last.key === key) return last.cfg;
  const cfg = readConfig(p);
  last = st && Date.now() - st.mtimeMs > 50 ? { key, cfg } : null; // written just now: the next write may carry the same time
  return cfg;
}

function readConfig(p) {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(p.config, 'utf8').replace(/^\uFEFF/, '')); } catch { user = {}; }
  return merge(DEFAULTS, user);
}

const SUPPORTED = new Set(['win32', 'linux', 'darwin']);
function isSupported(platform = process.platform) { return SUPPORTED.has(platform); }

module.exports = { DEFAULTS, MB, home, paths, loadConfig, merge, isSupported };
