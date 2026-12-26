#!/usr/bin/env node
/**
 * @hook stop.git.sync
 * @version 0.5.0
 * @event Stop
 * @plugin devops
 * @description Background git sync at turn end, triggered when the remote moved
 *   (model-free `git ls-remote`, 2-minute floor — no fixed 30-minute throttle). Replaces the former
 *   ten-minute git-sync cron as the in-session recurrence mechanism.
 *
 *   Stop is the better moment: the turn is over, so the merge does not land in
 *   the middle of a tool call the way the ten-minute cron could. It is not a
 *   guarantee — the child is detached and takes a second or two, so a merge can
 *   still overlap the START of the next turn. What keeps that safe is in
 *   scripts/git-sync.js, not here: it refuses to touch any path with
 *   uncommitted changes, and bails outright on a repo that is mid-merge,
 *   mid-rebase or detached. The child is detached and this hook returns
 *   immediately, so turn end is never delayed by a fetch.
 *
 *   Always exits 0 with no output. A sync that finds something writes a result
 *   file; prompt.git.sync delivers it on the next user turn. Never blocks the
 *   stop (exit 2), never prints — this hook is invisible by construction.
 */

require('../lib/plugin-guard');

const { execSync } = require('child_process');
const fs = require('fs');
const { claimSyncSlot, startBackgroundSync, remoteMoved, hasLeftover, FLOOR_MS } = require('../lib/git-sync-bg');
const { parseHookInput } = require('../lib/hook-input');

// The session's directory from the payload, not the hook process's: Desktop
// starts hooks of a worktree session in the repo root, which sits on main —
// the sync would bail there and never reach the worktree. Set once stdin ends.
let cwd = process.cwd();

function payloadCwd(raw) {
  const hook = parseHookInput(raw);
  const dir = hook && typeof hook.cwd === 'string' ? hook.cwd : '';
  try {
    if (dir && fs.statSync(dir).isDirectory()) return dir;
  } catch { /* gone */ }
  return null;
}

function git(cmd) {
  try {
    return execSync(`git ${cmd}`, { windowsHide: true,
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function maybeSync() {
  // Cheap gate first: this hook fires on EVERY turn end, and the throttle is a
  // single statSync — the git probes below cost ~100ms each on Windows and are
  // pure waste while the window is closed.
  if (!claimSyncSlot(cwd, { peek: true, throttleMs: FLOOR_MS })) return;

  // A ship spans several turns (approval questions, CI wait), so Stop fires
  // INSIDE the pipeline. A merge commit landing between ship's rebase and its
  // release would mean the tree that was tested is not the tree being shipped.
  try {
    if (require('../lib/ship-sentinel').isActive(cwd)) return;
  } catch { /* sentinel unreadable — a sync is not worth failing turn end over */ }

  // A sync that was cut off is cleaned up without asking the remote.
  if (hasLeftover(cwd)) {
    if (claimSyncSlot(cwd, { throttleMs: FLOOR_MS })) startBackgroundSync(cwd);
    return;
  }

  if (git('rev-parse --is-inside-work-tree') !== 'true') return;
  if (!git('remote')) return;

  // symbolic-ref, not rev-parse --abbrev-ref: the latter answers the literal
  // 'HEAD' on a detached HEAD, which would burn the 30-minute throttle slot on
  // a sync the child then refuses outright. These worktrees sit detached
  // between tasks, so that is the common state. The default branch syncs too
  // (#802): git-sync fast-forwards it and detects the default branch itself.
  const branch = git('symbolic-ref --quiet --short HEAD');
  if (!branch) return;

  // Claim the floor slot only now that the repo is known to be syncable: at most
  // one `git ls-remote` per floor window, however many turns end in it.
  if (!claimSyncSlot(cwd, { throttleMs: FLOOR_MS })) return;

  // Remote-moved trigger (replaces the fixed 30-minute cadence): one model-free
  // ls-remote; spawn only when the followed heads differ from the last
  // completed sync. Unreadable remote = unknown = no spawn.
  const { moved, signature } = remoteMoved(cwd, branch);
  if (!moved) return;

  startBackgroundSync(cwd, { signature });
}

// Drain stdin before working, like every other Stop hook here: Claude Code
// writes the hook payload to this process, and exiting before it is consumed
// gives the writer an EPIPE.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  cwd = payloadCwd(raw) || cwd;
  try { maybeSync(); } catch { /* a background sync must never break turn end */ }
  // Early warning (token-free, 30-min floor, detached): another branch already
  // on the remote touching the same region. Independent of the sync's gates.
  try { require('../lib/early-warning').maybeStart(cwd); } catch { /* advisory */ }
  process.exit(0);
});
