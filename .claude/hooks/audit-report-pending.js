#!/usr/bin/env node
/**
 * Opens a pending plugin-audit report in the next session.
 *
 * A ship starts the audit in the background (do-ship reference.md, "Add after
 * Step 5b"). It runs for about an hour, so the session that started it often
 * ends first (a restart for the new plugin version is enough). The completion
 * notice then reaches no one, and `audit.js --trigger ship` leaves
 * `report-pending.json` behind. Before this hook, only plugin-audit/SKILL.md
 * said "the next session opens it", and a skill is not loaded by itself, so the
 * report never opened (2026-12-17, v0.441.3).
 *
 * Trigger: SessionStart (startup, resume, clear, compact). While the pending
 * file names a run directory with results.json, every session start tells the
 * model to run plugin-audit steps 2-5; `audit.js --record` clears the file.
 * Plugin developers only: lives outside plugins/, never reaches a consumer.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** The instruction for a pending report, or null when nothing is due. */
function pendingNotice(stateDir, now = Date.now()) {
  let info;
  try {
    info = JSON.parse(fs.readFileSync(path.join(stateDir, 'report-pending.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!info || typeof info.dir !== 'string') return null;
  if (!fs.existsSync(path.join(info.dir, 'results.json'))) return null;
  const created = Date.parse(info.createdAt);
  if (Number.isFinite(created) && now - created > MAX_AGE_MS) return null;
  // Already recorded (a --record from a copy of the run dir leaves the marker behind).
  try {
    const last = JSON.parse(fs.readFileSync(path.join(stateDir, 'last.json'), 'utf8'));
    if (last && last.ranAt && last.ranAt === info.createdAt) return null;
  } catch { /* no last.json: not recorded */ }
  return [
    `[plugin-audit] A finished audit of v${info.version || '?'} is waiting for its report: ${info.dir}`,
    'Before the user\'s request, WITHOUT asking: run .claude/skills/plugin-audit/SKILL.md steps 2-5 for that directory',
    '(currency agent, synthesis agent, report.js, open the concept page via auto-concept Step 3, then audit.js --record).',
    'Skip a step whose output file already exists there. In a Claude Projects thread, post the page link in the thread.',
  ].join('\n');
}

function main() {
  let cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    if (input.cwd) cwd = input.cwd;
  } catch { /* no stdin: use the project dir */ }
  let dir;
  try {
    dir = require(path.join(__dirname, '..', 'skills', 'plugin-audit', 'scripts', 'lib', 'state.js')).stateDir(cwd);
  } catch {
    return;
  }
  const notice = pendingNotice(dir);
  if (!notice) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notice } }));
}

if (require.main === module) main();

module.exports = { pendingNotice, MAX_AGE_MS };
