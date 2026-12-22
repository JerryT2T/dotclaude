#!/usr/bin/env node
'use strict';
/**
 * @script mod-check-report
 * @version 0.1.0
 * @plugin devops
 * @description What moving a check from a hook process into the mod saves: the
 *   mod's own timings (~/.claude/devops-mods-checks.jsonl, hooks/mods/checks.ts)
 *   next to the hook process of the same tool call
 *   (~/.claude/devops-hook-telemetry-daily.json, `dispatch:PreToolUse:fast`).
 *   Local files only.
 *
 * Usage: node mod-check-report.js [--json]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { percentile } = require('../hooks/lib/hook-telemetry');

const TOOL = 'mcp__ccd_session_mgmt__list_sessions';
const HOOK_KEY = `dispatch:PreToolUse:fast|PreToolUse|${TOOL}`;

/** Median of raw values, null for none. */
function median(values) {
  const v = values.filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
}

/**
 * @param {string} modLog JSONL text of the mod's timings
 * @param {{days?: object}|null} rollup the hook telemetry's daily rollup
 */
function report(modLog, rollup) {
  const rows = String(modLog || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const hist = [];
  let runs = 0;
  for (const day of Object.values((rollup && rollup.days) || {})) {
    const e = day && day[HOOK_KEY];
    if (!e || !Array.isArray(e.ms)) continue;
    runs += e.runs || 0;
    e.ms.forEach((n, i) => { hist[i] = (hist[i] || 0) + n; });
  }
  return {
    mod: { runs: rows.length, denied: rows.filter((r) => r.denied).length, medianMs: median(rows.map((r) => r.ms)) },
    // A histogram knows the bucket only: the median is at most this.
    hook: { runs, medianMsAtMost: runs ? percentile(hist, 0.5) : null },
  };
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

if (require.main === module) {
  const dir = path.join(os.homedir(), '.claude');
  let rollup = null;
  try { rollup = JSON.parse(read(path.join(dir, 'devops-hook-telemetry-daily.json'))); } catch { /* none yet */ }
  const r = report(read(path.join(dir, 'devops-mods-checks.jsonl')), rollup);
  process.stdout.write(process.argv.includes('--json')
    ? `${JSON.stringify(r)}\n`
    : `list_sessions check\n  mod:  ${r.mod.runs} runs, median ${r.mod.medianMs === null ? '–' : `${r.mod.medianMs} ms`}, ${r.mod.denied} refused\n  hook: ${r.hook.runs} runs, median ≤ ${r.hook.medianMsAtMost === null ? '–' : `${r.hook.medianMsAtMost} ms`}\n`);
}

module.exports = { report, median, HOOK_KEY };
