#!/usr/bin/env node
/**
 * @hook prompt.git.sync
 * @version 1.3.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Delivers the result of a background git sync — nothing else.
 *
 *   BREAKING (v1.0.0): no longer RUNS the sync. It used to shell out to
 *   git-sync.js synchronously (30s timeout) on the user's prompt, and printed
 *   a `✓ skipped (throttled, last sync 4m ago)` line on every other prompt —
 *   noise about not having done anything. Both are gone: syncing is started
 *   detached by ss.git.sync / stop.git.sync, and this hook only picks up what
 *   the child left behind.
 *
 *   Silent unless the sync merged commits (✓), hit ambiguous conflicts (⚠) or
 *   failed (✗). stdout on UserPromptSubmit becomes turn context, which is
 *   exactly the right channel for the ⚠ case — the assistant resolves the
 *   conflict inside the turn the user is already in, instead of a cron waking
 *   it up in a turn of its own.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const { execSync } = require('child_process');
const { takeResult, renderContext, resultBranch, resultFile } = require('../lib/git-sync-bg');

// The session's directory, not the hook process's: Desktop starts hooks of a
// worktree session in the repo root (see hook-input sessionCwd). The result
// file is keyed by the worktree the sync ran in, so reading it under the
// root's key delivered nothing — every ✓ and ⚠ stayed in %TEMP%.
const session = { cwd: process.cwd(), hook: null };

function currentBranch() {
  try {
    return execSync('git symbolic-ref --quiet --short HEAD', {
      cwd: session.cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * True when nothing waits for this worktree (dispatch/idle.js): neither a sync
 * result nor an early warning. Takes nothing.
 */
function idle(hook) {
  let cwd = process.cwd();
  try { if (typeof hook.cwd === 'string' && fs.statSync(hook.cwd).isDirectory()) cwd = hook.cwd; } catch { /* gone */ }
  return !fs.existsSync(resultFile(cwd)) && !fs.existsSync(require('../lib/early-warning').resultFile(cwd));
}

function run() {
  // Only as the hook entry point: imported, a sync stdin read blocks forever.
  Object.assign(session, require('../lib/hook-input').sessionCwd());
  const cwd = session.cwd;

  // While /do-batch collect mode is active, do not TAKE the result.
  // takeResult() consumes the file, and the payload leaves via stdout — i.e. as
  // turn context. A collected prompt is erased and produces no turn, so the
  // result would be consumed into nothing and a ⚠ conflict would never reach
  // anyone. Hooks in one event group run in PARALLEL and are not short-circuited
  // by a sibling's block, so the collect hook cannot prevent this for us.
  // Nothing is lost: the result file stays put and is delivered by the first
  // prompt that is not collected.
  try {
    // willBeCollected also covers an "Open in default browser:" prompt (blocked by
    // prompt.flow.open-url) — taking the result there would drop the notice.
    if (session.hook && require('../lib/batch-state').willBeCollected(session.hook)) process.exit(0);
    if (require('../lib/batch-state').isCollecting(cwd, session.hook && session.hook.session_id)) process.exit(0);
  } catch { /* batch state unreadable — deliver as usual */ }

  const result = takeResult(cwd);

  // Early warning from branches already on the remote (hooks/lib/early-warning.js):
  // delivered on its own, whether or not a sync result is pending.
  let warning = null;
  try { warning = require('../lib/early-warning').takeWarning(cwd); } catch { /* advisory */ }
  if (!result) {
    if (warning) process.stdout.write(warning);
    process.exit(0);
  }

  // Desktop reuses worktrees across sessions with a new branch each time: a
  // result left by the previous branch's sync is about a tree that is gone.
  // Consumed above, so it is dropped, not re-offered.
  const target = resultBranch(result);
  if (target) {
    const branch = currentBranch();
    if (branch && branch !== target) {
      if (warning) process.stdout.write(warning);
      process.exit(0);
    }
  }

  const lines = renderContext(result);

  // One extra line when the sync's survival check found upstream work that is
  // missing from this branch (hooks/lib/merge-queue.js). Only alongside a merge
  // result: the queue is rewritten by exactly those runs.
  if (result.kind === 'synced') {
    try {
      const mq = require('../lib/merge-queue');
      const queue = mq.readQueue(cwd);
      const line = queue && (!queue.branch || queue.branch === currentBranch()) ? mq.renderQueueLine(queue) : null;
      if (line) lines.push('', line);
    } catch { /* the queue is advisory context */ }
  }

  if (warning) lines.push('', warning);

  process.stdout.write(lines.join('\n'));
  process.exit(0);
}

if (require.main === module) run();

module.exports = { idle };
