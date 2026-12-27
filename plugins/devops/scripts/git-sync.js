#!/usr/bin/env node
/**
 * @script git-sync
 * @version 0.11.0
 * @plugin devops
 * @description Core git sync logic — fetch remote, merge parent chain into
 *   current branch. Supports branch hierarchy (feat/auth/login merges
 *   main → feat → feat/auth). Trivial conflicts are resolved automatically.
 *   Ambiguous conflicts are aborted and reported for AI-based semantic
 *   resolution (see deep-knowledge/merge-safety.md).
 *   Standalone: called by prompt.git.sync hook and session-start cron.
 *   `--explain` (do-batch merge): every no-merge exit names its reason.
 *   The merge is computed beside the worktree and only its result lands, in one
 *   step under git's index lock (hooks/lib/git-sync-land.js): commits, staged
 *   files and saves made meanwhile stay what they are. Uncommitted versions of
 *   files the merge writes become a local wip(sync) commit below it.
 *   A sync that never happened — a failed fetch, a failed behind-count probe,
 *   a diverged default branch — is "– skipped:", never "=".
 *   On the default branch itself it fast-forwards to its remote (#802), never
 *   merges: a main with unpushed local commits is skipped with that reason.
 */

const { execFileSync } = require('child_process');
const { existsSync, writeFileSync } = require('fs');
const { join } = require('path');
const { writeTimeoutMs, gitRunner, firstErrorLine } = require('../hooks/lib/git-sync-recover');
const { parkCommit, mergeCommits, land, recoverKilled, isRunning } = require('../hooks/lib/git-sync-land');
const { recoverOldJournal } = require('../hooks/lib/git-sync-old-journal');
const { guardIgnored } = require('../hooks/lib/git-ignored-overlap');

let cwd = process.cwd();

// --explain: a caller that WAITS for the result (the do-batch merge) needs to
// tell "main is already in" from "the sync stepped aside". Without it, every
// guard below exits silently and a skipped sync reads as an up-to-date branch.
// The background spawner never passes it — silence stays its "nothing to say".
const EXPLAIN = process.argv.includes('--explain');

/** What a killed earlier sync left behind, as a report line; said on every way out. */
let leftover = '';
/** Set when a landing could not remove its own index.lock. */
let lockLeft = '';

/**
 * Exit quietly — or, under --explain, say why nothing was merged.
 * `=` marks a state with nothing to merge; `– skipped:` a sync that stepped
 * aside although the branch may well be behind.
 */
function quit(reason, { nothingToDo = false } = {}) {
  if (leftover) emit(leftover);
  if (EXPLAIN) {
    process.stdout.write(`[git-sync] ${nothingToDo ? `= ${reason}` : `– skipped: ${reason}`}\n`);
  }
  process.exit(0);
}

// argv-form + windowsHide, NEVER a shell string: this script runs as a DETACHED,
// console-less child (git-sync-bg.js). From such a parent every execSync string
// goes through a fresh cmd.exe that cannot inherit a console, and Windows
// Terminal's default-terminal delegation surfaces each one as a visible,
// focus-stealing window — one per git call, measured on this machine.
//
// Per-call budget: 15 s by default. DEVOPS_GIT_SYNC_TIMEOUT_MS raises it for a
// caller that knows the machine is loaded — the integration suites set it,
// because under parallel test load a real merge outran 15 s and the sync
// reported ✗ for a merge that was fine (#475). Clamped to 1 s … 5 min.
const GIT_TIMEOUT_MS = (() => {
  const n = Number(process.env.DEVOPS_GIT_SYNC_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, 1000), 300000) : 15000;
})();

// Every git call below runs with the C locale (AUD-C059). `isMissingUpstream`
// and `firstErrorLine` match git's stderr against its ENGLISH wording
// ("couldn't find remote ref", "fatal:"/"error:"). A session whose git speaks
// the OS locale (German on this machine, per LANG/LC_ALL inherited from the
// parent shell) never matches that text: every fetch of a not-yet-existing
// parent then reads as a genuine failure instead of the quiet "no such
// branch upstream" it is, and the batch-collect turn is told main's state is
// UNBEKANNT on every single sync. `LC_ALL` overrides every other locale
// category (LANG, LC_MESSAGES, …); `LANGUAGE` additionally overrides gettext's
// translation search on systems where it is set. Both to `C` — plain,
// untranslated — pins git's stderr to the English text this file parses.
const GIT_ENV = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' };

// Fetches (network, credential manager on Windows) get their own budget,
// separate from local reads (AUD-C060). See the arithmetic comment above
// `FETCH_TIMEOUT_MS` below — this default (no caller override) has no outer
// kill racing it: nobody waits on the background spawner, so it can afford
// the ~30 s a loaded Windows credential manager sometimes takes (see
// mcp-server/ship/lib/git.js). A caller under an outer deadline — batch-collect
// — sets DEVOPS_GIT_SYNC_FETCH_TIMEOUT_MS lower to keep the whole run under it.
const FETCH_TIMEOUT_MS = (() => {
  const n = Number(process.env.DEVOPS_GIT_SYNC_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(n, 1000), 300000) : 30000;
})();

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd,
      env: GIT_ENV,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

// Everything below runs from the top of the work tree. The spawner hands over
// whatever directory the session sits in, and from a subdirectory git answers
// in two dialects: `diff` prints paths from the root, `ls-files` only what is
// below the current directory, relative to it. The overlap check then missed
// files, and a conflicted path was looked up in the wrong directory.
cwd = git(['rev-parse', '--show-toplevel']) || cwd;

// Writes get their own, much longer ceiling (5 min unless
// DEVOPS_GIT_SYNC_WRITE_TIMEOUT_MS says otherwise). On 2026-09-26 the 15 s read
// budget killed a fast-forward mid-checkout on a loaded machine: half the
// incoming tree on disk, HEAD and index on the old commit, a stale index.lock.
// Nobody waits on this detached process, so a slow merge costs nothing; a
// killed one costs the user's worktree. The result keeps stderr and whether
// the timeout fired — the failure path below needs both.
const WRITE_TIMEOUT_MS = writeTimeoutMs(process.env, GIT_TIMEOUT_MS);
const gitWrite = gitRunner({ cwd, timeoutMs: WRITE_TIMEOUT_MS, env: GIT_ENV });

// A caller that kills this process itself (do-batch waits 45 s) passes its
// deadline (epoch ms). A merge starts only while the merge AND one recovery
// write (commit, abort or restore) still fit before it — otherwise the outer
// kill could land mid-merge or mid-restore, whatever the per-call budgets say.
const DEADLINE_MS = (() => {
  const n = Number(process.env.DEVOPS_GIT_SYNC_DEADLINE_MS);
  return Number.isFinite(n) && n > 0 ? n : null;
})();
const MERGE_HEADROOM_MS = 2 * WRITE_TIMEOUT_MS + 3000;
const outOfTime = () => DEADLINE_MS !== null && DEADLINE_MS - Date.now() < MERGE_HEADROOM_MS;

// Reads whose FAILURE matters (the behind-count probe): git() folds a
// failure into null, and null used to read as "0 behind" — a timed-out probe
// then reported "= already in" for a sync that never ran. Local only — no
// network — so it stays on the short read budget, not the fetch one.
const gitRead = gitRunner({ cwd, timeoutMs: GIT_TIMEOUT_MS, env: GIT_ENV });

// Fetches specifically (network): their own budget (FETCH_TIMEOUT_MS), so a
// slow credential manager cannot eat the local-read budget meant for cheap
// plumbing calls, and a caller under a hard deadline (batch-collect) can bound
// fetch time independently of everything else. See FETCH_TIMEOUT_MS above.
const gitFetch = gitRunner({ cwd, timeoutMs: FETCH_TIMEOUT_MS, env: GIT_ENV });

/** One-line cause of a failed read: its timeout, else git's own error line. */
/** `timeoutMs` is the runner's own budget — a fetch reports FETCH_TIMEOUT_MS. */
function readFailure(res, timeoutMs = GIT_TIMEOUT_MS) {
  if (res.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)} s`;
  return firstErrorLine(res.err) || 'git error';
}

/** A fetch refused because the branch does not exist upstream — not a failure. */
function isMissingUpstream(res) {
  return !res.timedOut && /couldn't find remote ref|could not find remote ref/i.test(res.err);
}

// Only run in a git repo
if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') {
  quit('not a git work tree', { nothingToDo: true });
}

// An unfinished merge/rebase/cherry-pick/revert/bisect owns the index. A merge
// attempted on top of one fails without conflicts of its own, and the recovery
// path below would then pick up THAT operation's conflicted files, rewrite them
// and commit them — turning a background convenience into data loss. Wait.
const gitDir = git(['rev-parse', '--absolute-git-dir']);
if (!gitDir) quit('git dir unreadable');

/**
 * Prefix for the writing calls that would run the repo's commit hooks.
 *
 * Deliberately `core.hooksPath` rather than `--no-verify`: `git merge` only
 * learned `--no-verify` in 2.36 (Apr 2022), and on an older git — Ubuntu 20.04
 * ships 2.25, Debian bullseye 2.30 — the flag is an "unknown option" that
 * fails the merge, lands in the no-conflicted-files branch, and reports
 * `✗ merge refused` every window forever. Pointing hooksPath at a directory
 * that cannot exist works back to 2.9 and covers `pre-merge-commit` too.
 */
const NO_HOOKS = ['-c', `core.hooksPath=${join(gitDir, 'devops-git-sync-no-hooks')}`];

const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];

/** A NUL-separated path list from a `-z` call. Never without -z: git then
 *  quotes a non-ASCII name ("gr\\303\\266\\303\\237e.txt", core.quotepath). */
const paths = out => out.split('\0').filter(Boolean);

/**
 * True while some other operation owns the index.
 *
 * The marker files alone are only a proxy. `git stash pop` — the everyday case
 * — leaves conflicts with NO marker at all, and so do `merge --squash`,
 * `checkout -m` and `revert -n`. The invariant that actually matters is
 * "the index holds unmerged entries", so ask for that directly and keep the
 * markers for the states that have a clean index (a paused rebase, a bisect).
 */
function repoBusy() {
  if (IN_PROGRESS.some(marker => existsSync(join(gitDir, marker)))) return true;
  const unmerged = git(['ls-files', '--unmerged']);
  return unmerged === null || unmerged !== '';
}

/**
 * True while /do-ship owns this worktree.
 *
 * The spawning hooks check this too, but they check it at spawn time — and the
 * dangerous child is the one spawned by the Stop just BEFORE the user types
 * /do-ship: its gates have already passed and its merge would land inside the
 * pipeline's rebase. Asking again here, immediately before the index is
 * written, closes that window.
 */
function shipInFlight() {
  try {
    return require('../hooks/lib/ship-sentinel').isActive(cwd);
  } catch {
    // Fails OPEN, unlike repoBusy() which fails closed — and the asymmetry is
    // deliberate. A failed repo probe means "I cannot see the state", and
    // writing the index blind is unsafe. A require() throw means the helper is
    // not installed: a static packaging condition, not an unknown state.
    // Failing closed here would let a partial plugin cache silence the sync in
    // every repo, permanently and invisibly.
    return false;
  }
}

if (shipInFlight()) quit('a /do-ship run owns this worktree');
// The current branch, null on a detached HEAD.
const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
const LAND = {
  top: cwd, gitDir, branch, noHooks: NO_HOOKS, writeTimeout: seconds(WRITE_TIMEOUT_MS), writeTimeoutMs: WRITE_TIMEOUT_MS,
  runner: env => gitRunner({ cwd, timeoutMs: WRITE_TIMEOUT_MS, env: { ...GIT_ENV, ...env } }),
};
// Before every "nothing to merge" exit: what a killed sync left (its index.lock
// above all) blocks this worktree with or without a remote or a branch.
const recovered = recoverKilled(LAND, { isBusy: repoBusy });
if (recovered && recovered.report) leftover = `✗ index-lock → ${branch || 'HEAD'}: ${recovered.report}`;
if (recovered && recovered.running) quit(recovered.why);
if (recovered) leftover = `${recovered.ok ? '✓' : '✗'} earlier-sync → ${branch || 'HEAD'}: ${recovered.note}`;
if (recovered && recovered.stop) quit('an earlier sync is not cleaned up yet');
// The same for a sync of a version before the plugin update.
const older = recoverOldJournal(LAND, { isBusy: repoBusy, isRunning });
if (older && older.running) quit(older.why);
if (older) leftover = [leftover, `${older.ok ? '✓' : '✗'} earlier-sync → ${branch || 'HEAD'}: ${older.note}`].filter(Boolean).join(' | ');
if (older && older.stop) quit('an earlier sync is not cleaned up yet');

const remotes = (git(['remote']) || '').split('\n').filter(Boolean);
if (!remotes.length) quit('no remote configured', { nothingToDo: true });
// A fork checkout has both `origin` and `upstream`; picking the first line
// alphabetically would sync a branch against somebody else's default branch.
const origin = remotes.includes('origin') ? 'origin' : remotes[0];

// The default branch is asked for, not assumed. A hardcoded 'main' makes the
// whole sync a silent no-op in a `master` repo — the same class of quiet
// nothing-happens this version exists to remove.
const MAIN = (() => {
  const head = git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${origin}/HEAD`]);
  const candidates = [];
  // origin/HEAD is a local symlink written at clone time. It happily keeps
  // pointing at a branch that has since been renamed or deleted, so it is a
  // hint to be verified, not an answer.
  if (head && head.startsWith(`${origin}/`)) candidates.push(head.slice(origin.length + 1));
  candidates.push('main', 'master');
  for (const candidate of candidates) {
    if (git(['rev-parse', '--verify', '--quiet', `refs/remotes/${origin}/${candidate}`])) return candidate;
  }
  return 'main';
})();

// Detached HEAD → `rev-parse --abbrev-ref HEAD` answers the literal "HEAD",
// which is not MAIN and used to sail straight through. Merging onto a detached
// HEAD writes a commit nothing points at (lost at the next checkout) and
// rewrites the working tree of someone who is inspecting an old commit. The
// worktrees here sit detached between tasks, so this is the common state, not
// an exotic one.
if (!branch) quit('detached HEAD — check out a branch first');
// On the default branch itself the only parent is origin/MAIN, and it is only
// ever fast-forwarded (#802): a main with unpushed local commits is skipped,
// never merged — a merge commit on main is a decision, not a background sync.
const ON_MAIN = branch === MAIN;

if (repoBusy()) quit('a merge/rebase/cherry-pick is in progress or the index has unmerged entries');

// Ensure diff3 is set for meaningful conflict markers
const conflictStyle = git(['config', '--get', 'merge.conflictstyle']);
if (conflictStyle !== 'diff3' && conflictStyle !== 'zdiff3') {
  git(['config', 'merge.conflictstyle', 'diff3']);
}

// Build parent chain from branch name hierarchy.
// For "feat/auth/login" → [main, feat, feat/auth]
function getParentChain(branchName) {
  const parts = branchName.split('/');
  const parents = [MAIN];
  for (let i = 1; i < parts.length; i++) {
    parents.push(parts.slice(0, i).join('/'));
  }
  return parents;
}

/**
 * Uncommitted paths that the incoming merge would also touch, as
 * { overlap, dirty } — `dirty` is every uncommitted path — or
 * { unreadable: reason }.
 *
 * A background merge must never fight the user's work in progress. git refuses
 * such a merge anyway ("Your local changes to the following files would be
 * overwritten by merge"), but it refuses BEFORE producing any conflicted file
 * — landing in the same no-conflicted-files branch as a genuine failure, where
 * it is indistinguishable from one. Detecting the overlap up front keeps that
 * case silent: the tree is dirty right now, the next sync window finds the same
 * commits and merges them once the work is committed.
 */
function dirtyOverlap(source) {
  // Three plain path lists — worktree-vs-index, index-vs-HEAD, and untracked.
  // Deliberately NOT `status --porcelain`: its "XY path" columns start with a
  // space for unstaged changes, and git() trims its output, so any fixed-offset
  // parse of it silently reads the path one character short.
  //
  // Untracked files count: a merge that ADDS a file which already exists
  // untracked is refused by git without producing a single conflicted file —
  // the one shape that reaches the "merge refused" branch and would then repeat
  // its ✗ every thirty minutes until the user happens to delete the file.
  const probes = [
    gitRead(['diff', '--name-only', '-z']),
    gitRead(['diff', '--name-only', '-z', '--cached']),
    gitRead(['ls-files', '--others', '--exclude-standard', '-z']),
  ];
  // A probe that FAILED is not the same as one that found nothing (''),
  // and "unknown" must read as "busy, not now" rather than "clean" — a guard
  // that fails open is not a guard. In practice the case this catches is the
  // 15s timeout above (a slow or network-mounted repo), NOT a contended
  // index.lock: `git diff` skips its opportunistic index refresh when the lock
  // is held and still exits 0.
  if (probes.some(p => !p.ok)) return { unreadable: 'worktree state unreadable' };

  const dirty = new Set(probes.flatMap(p => paths(p.out)));
  if (!dirty.size) return { overlap: [], dirty };

  // --no-renames so a rename lists BOTH paths: with rename detection on, git
  // prints only the destination, and a dirty copy of the *old* path would slip
  // past the guard straight into a refused merge.
  // Also fails when the two sides share no merge base (an orphan branch) — a
  // merge there would be a surprise, so treating it as "not now" is right.
  const incoming = gitRead(['diff', '--name-only', '-z', '--no-renames', `HEAD...${source}`]);
  if (!incoming.ok) return { unreadable: 'incoming diff unreadable' };
  return { overlap: paths(incoming.out).filter(f => dirty.has(f)), dirty };
}

function seconds(ms) {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

/** At most `max` paths, then a count — a ✗ line stays one readable line. */
function listPaths(paths, max = 8) {
  return paths.length <= max ? paths.join(', ') : `${paths.slice(0, max).join(', ')} and ${paths.length - max} more`;
}

/** survival.writeIntent for the current branch; a failure must never stop the sync. */
function writeIntentSnapshot(rev) {
  try { require('../hooks/lib/survival.js').writeIntent(cwd, branch, rev); } catch { /* verdicts lean to "decision" without it — safe */ }
}

// Try merging source into HEAD. Resolve trivial conflicts automatically,
// warn only for genuinely ambiguous conflicts that need semantic resolution.
// See deep-knowledge/merge-safety.md for the full resolution protocol.
function tryMerge(source, { ffOnly = false, attempt = 1 } = {}) {
  const probe = gitRead(['rev-list', '--count', `HEAD..${source}`]);
  // A failed probe is not "0 behind" — it is "unknown", and says so.
  if (!probe.ok) return { source, skipped: `behind-count probe failed (${readFailure(probe)})` };
  const count = parseInt(probe.out.trim(), 10);
  if (!Number.isFinite(count)) return { source, skipped: `behind-count probe unreadable (${JSON.stringify(probe.out.trim().slice(0, 40))})` };
  if (count === 0) return null; // already up to date

  // Work in progress on a file the merge would rewrite. Skipping starved long
  // sessions (the dirty tree never gets clean while the user works), so the
  // work is PARKED in a local WIP commit and the merge runs. On the default
  // branch (fast-forward only) a WIP commit would make main diverge: skip there.
  const { overlap, dirty, unreadable } = dirtyOverlap(source);
  if (unreadable) return { source, skipped: `cannot tell whether uncommitted changes overlap the incoming merge: ${unreadable}` };

  // Ignored files are in none of those lists, and git overwrites them silently.
  const ignored = guardIgnored({ run: gitRead, top: cwd, source, dirty });
  if (ignored.error) return { source, skipped: `cannot tell whether the merge would overwrite ignored files: ${ignored.error}` };
  const overwrites = (files, rev) => ({
    source, commits: count, failed: true,
    reason: `not merged: it would overwrite local file(s) that are ignored by git and exist nowhere else: ${listPaths(files)}. ` +
      `Move or rename them (compare with \`git show ${rev}:<path>\`), then merge again`,
  });
  if (ignored.blocked) return overwrites(ignored.blocked, source);

  if (ffOnly && overlap.length) return { source, skipped: `uncommitted changes overlap the incoming merge: ${listPaths(overlap)}` };
  const failed = (reason, extra) => ({ source, commits: count, failed: true, reason, ...extra });
  const blocked = notNow();
  if (blocked) return { source, skipped: blocked };

  // Everything up to land() happens in the object database (hooks/lib/git-sync-land.js):
  // no way out before it leaves a trace in HEAD, index or worktree.
  const head = git(['rev-parse', '--verify', '--quiet', 'HEAD']);
  const theirs = git(['rev-parse', '--verify', '--quiet', `${source}^{commit}`]);
  if (!head || !theirs) return { source, skipped: 'HEAD unreadable' };
  // Somebody merged it since the count above: a merge commit would add nothing.
  if (gitRead(['merge-base', '--is-ancestor', theirs, head]).ok) return null;
  const parked = parkCommit(LAND, { head, overlap, source });
  if (!parked.ok) return { source, skipped: `uncommitted changes overlap the incoming merge: ${listPaths(overlap)} (${parked.reason})` };
  const { ours } = parked;

  let target = theirs;
  let autoResolved = 0;
  if (!gitWrite(['merge-base', '--is-ancestor', ours, theirs]).ok) {
    if (ffOnly) return { source, skipped: 'a local commit was made meanwhile — not merging' };
    const merged = mergeCommits(LAND, { ours, theirs, source });
    if (merged.conflicts) {
      return {
        source, commits: count, conflict: true, files: merged.conflicts, partialResolve: merged.resolved,
        workNote: overlap.length ? `your uncommitted changes to ${listPaths(overlap)} are untouched; git does not merge over them, so commit them first` : '',
      };
    }
    if (!merged.ok) return failed(merged.reason);
    target = merged.commit;
    autoResolved = merged.autoResolved;
  }

  // Asked again for what is really written: a merge can put an incoming file
  // elsewhere (a folder this branch renamed).
  const guard = () => guardIgnored({ run: gitRead, top: cwd, head: ours, source: target, dirty });
  const written = guard();
  if (written.error) return { source, skipped: `cannot tell whether the merge would overwrite ignored files: ${written.error}` };
  if (written.blocked) return overwrites(written.blocked, target.slice(0, 12));
  // git overwrites an ignored file without a word, so one that appeared while
  // the merge was computed is looked for once more, right before the checkout.
  const isBusy = () => {
    const now = guard();
    const same = now.identical && now.identical.join('\0') === written.identical.join('\0');
    return notNow() || (same ? null : 'ignored files changed meanwhile');
  };
  const landed = land(LAND, { head, ours, target, overlap, identical: written.identical, source, isBusy });
  if (landed.lockLeft) lockLeft = landed.lockLeft;
  if (landed.ok) {
    // The survival check compares lost upstream hunks with what this branch
    // itself had before the integration (survival.js).
    if (!ffOnly) writeIntentSnapshot(ours);
    return {
      source, commits: count, autoResolved, parked: ours !== head,
      stagedOlder: landed.older.length ? `an older staged version of ${listPaths(landed.older)} is kept in ${landed.ref}` : '',
    };
  }
  written.restore(); // undoing a checkout deletes them with the rest of what it added
  // Not a change of this moment: the overlap check above goes by the incoming
  // names, and the merge writes this file under the name this branch gave it.
  const edited = (landed.refused || []).filter(f => dirty.has(f) && !overlap.includes(f));
  if (edited.length) return failed(`not merged: the merge writes ${listPaths(edited)} (renamed or moved on this branch), which has uncommitted changes; commit them, then the next sync merges. Nothing was changed`);
  // Somebody committed, staged or saved while the merge was computed: that
  // work counts, so compute again on top of it.
  if ((landed.moved || landed.refused) && attempt < 3) return tryMerge(source, { ffOnly, attempt: attempt + 1 }) || { source, skipped: 'merged by somebody else meanwhile' };
  if (landed.moved) return { source, skipped: landed.moved };
  return failed(landed.refused
    ? `not merged, ${listPaths(landed.refused) || 'a local file'} changed meanwhile or is in the way; the file is untouched`
    : landed.reason);
}

/** Why the index must not be written right now, or null. */
function notNow() {
  if (repoBusy()) return 'another git operation started meanwhile';
  if (shipInFlight()) return 'a /do-ship run started meanwhile';
  if (outOfTime()) return 'the caller\'s time budget is nearly spent — the next sync retries';
  return null;
}

/**
 * The default branch's own sync: fast-forward to its remote, or step aside.
 * Local commits not on the remote mean main has diverged — skipped with a
 * reason, never merged (#802). `--ff-only` also covers a commit made between
 * this probe and the merge: git refuses instead of writing a merge commit.
 */
function tryFastForward(source) {
  const ahead = gitRead(['rev-list', '--count', `${source}..HEAD`]);
  if (!ahead.ok) return { source, skipped: `ahead-count probe failed (${readFailure(ahead)})` };
  const n = parseInt(ahead.out.trim(), 10);
  if (!Number.isFinite(n)) return { source, skipped: `ahead-count probe unreadable (${JSON.stringify(ahead.out.trim().slice(0, 40))})` };
  if (n > 0) {
    // Say only when it matters: a diverged main that is not behind has nothing to sync.
    const behind = gitRead(['rev-list', '--count', `HEAD..${source}`]);
    if (behind.ok && (parseInt(behind.out.trim(), 10) || 0) === 0) return null;
    return { source, skipped: `${MAIN} has ${n} unpushed local commit(s) — not merging` };
  }
  return tryMerge(source, { ffOnly: true });
}

// Fetch each parent of this branch into its REMOTE-TRACKING ref, and merge
// from that ref — never from the local branch.
//
// v0.3.x merged the local `main` and kept it current with `git fetch origin
// main:main`. git refuses that fetch whenever `main` is checked out in ANY
// worktree:
//   fatal: refusing to fetch into branch 'refs/heads/main' checked out at '...'
// which is exactly the standard layout here — primary worktree parked on main,
// feature work in linked worktrees. git() swallows the error, so the sync went
// on to compare HEAD against a local `main` frozen at whatever was last pulled
// by hand, `rev-list --count HEAD..main` answered 0, and the sync stayed silent
// for weeks while origin/main moved. refs/remotes/<origin>/<x> is never checked
// out and can therefore always be updated.
const sources = [];
/** source → why its fetch failed: its tracking ref is stale, "=" would lie. */
const staleFetch = new Map();
/** --explain lines for parents whose fetch failed with no ref to fall back on. */
const fetchSkips = [];
for (const p of getParentChain(branch)) {
  const tracking = `refs/remotes/${origin}/${p}`;
  // A parent candidate other than MAIN is a path SEGMENT of the current
  // branch name (getParentChain("claude/foo/bar") → [MAIN, "claude",
  // "claude/foo"]) — never necessarily a branch of its own. git cannot hold
  // refs/heads/claude next to refs/heads/claude/foo (or the same under
  // refs/remotes/<origin>/…) — one occupies the namespace the other needs —
  // so a segment nothing has ever fetched or checked out before can only be
  // exactly that: a namespace prefix, not a branch. Fetching it wastes a full
  // network round trip (AUD-C060) to learn what the ref layout already
  // proves. A segment that DOES already have a local branch or a
  // remote-tracking ref from an earlier run is a real parent branch (the
  // hierarchy feature's normal case, e.g. "feat/auth" under
  // "feat/auth/login") and is fetched as before — silently skipping it would
  // stop merging its real commits.
  if (p !== MAIN) {
    const hasLocal = git(['rev-parse', '--verify', '--quiet', `refs/heads/${p}`]) !== null;
    const hasTracking = git(['rev-parse', '--verify', '--quiet', tracking]) !== null;
    if (!hasLocal && !hasTracking) continue; // quiet: not a "fetch failed" — never a real candidate
  }
  const f = gitFetch(['fetch', origin, `+refs/heads/${p}:${tracking}`, '--quiet']);
  const missing = !f.ok && isMissingUpstream(f);
  // A stale-ref parent that lost its earlier tracking ref (rare — a fetch
  // cannot delete one it does not write) or whose fetch failed with none ever
  // written falls back to the same "no tracking ref" report as before.
  if (git(['rev-parse', '--verify', '--quiet', tracking]) === null) {
    if (!f.ok && !missing) fetchSkips.push(`– skipped: fetch of ${p} failed (${readFailure(f, FETCH_TIMEOUT_MS)}) — no tracking ref`);
    continue;
  }
  if (!f.ok && !missing) staleFetch.set(`${origin}/${p}`, readFailure(f, FETCH_TIMEOUT_MS));
  sources.push(`${origin}/${p}`);
}

if (!sources.length) {
  if (fetchSkips.length) quit(fetchSkips.map(l => l.replace(/^– skipped: /, '')).join(' | '));
  quit('no parent branch exists upstream', { nothingToDo: true });
}

// Best effort, never load-bearing: keep the local main ref in step for repos
// where nothing has it checked out. Fails silently in the layout above.
// Capped at 5 s regardless of FETCH_TIMEOUT_MS: this fetch is pure convenience
// (the merges below read origin/MAIN, never local MAIN), so it must never be
// the call that pushes a deadline-bound caller (batch-collect) over its
// budget — see the arithmetic comment on SYNC_WRITE_TIMEOUT_MS in
// prompt.batch.collect.js.
// On MAIN itself git refuses it (checked out here) — the fast-forward below is the update.
if (!ON_MAIN) gitRunner({ cwd, timeoutMs: Math.min(FETCH_TIMEOUT_MS, 5000), env: GIT_ENV })(['fetch', origin, `${MAIN}:${MAIN}`, '--quiet']);

// Merge each parent into current branch (root → closest parent)
const messages = [...(leftover ? [leftover] : []), ...(EXPLAIN ? fetchSkips : [])];
/** Parents whose merge landed (commits came in) — input of the survival check. */
const mergedResults = [];
let anySkipped = fetchSkips.length > 0;
for (const parent of sources) {
  const result = ON_MAIN ? tryFastForward(parent) : tryMerge(parent);
  const stale = staleFetch.get(parent);
  const staleNote = stale ? `fetch of ${parent.slice(origin.length + 1)} failed (${stale}) — stale ref` : '';
  if (!result) {
    if (EXPLAIN) {
      messages.push(stale
        ? `– ${parent} → ${branch}: skipped: ${staleNote}, ${parent} may be ahead`
        : `= ${parent} already in ${branch}`);
    }
    continue;
  }
  if (stale && EXPLAIN && !result.skipped) {
    messages.push(`– ${parent} → ${branch}: skipped: ${staleNote} — merged what the old ref had, more may be pending`);
  }
  if (!result.skipped && !result.failed && !result.conflict) mergedResults.push({ parent, merged: true });
  if (result.skipped) {
    anySkipped = true;
    // Background mode stays silent: the next window finds the same commits.
    if (EXPLAIN) messages.push(`– ${parent} → ${branch}: skipped: ${result.skipped}`);
    continue;
  }

  if (result.failed) {
    messages.push(`✗ ${parent} → ${branch}: ${result.reason || 'merge failed (unknown error)'}${result.workNote ? ` — ${result.workNote}` : ''}`);
  } else if (result.conflict) {
    const partialNote = result.partialResolve
      ? ` (${result.partialResolve} conflict(s) auto-resolved)`
      : '';
    messages.push(
      `⚠ ${parent} → ${branch}: ${result.files.length} file(s) with ambiguous conflicts — ` +
      `merge aborted${partialNote}. Resolution required:\n` +
      `  ${result.files.join(', ')}` +
      (result.workNote ? `\n  Note: ${result.workNote}` : '')
    );
  } else {
    const parkNote = result.parked ? ' (uncommitted work parked in a local wip(sync) commit)' : '';
    const resolvedNote = result.autoResolved ? `, ${result.autoResolved} conflict(s) auto-resolved` : '';
    const olderNote = result.stagedOlder ? ` (${result.stagedOlder})` : '';
    messages.push(`✓ ${parent} → ${branch}: ${result.commits} commit(s)${resolvedNote}${parkNote}${olderNote}`);
  }
}

if (lockLeft) messages.push(`✗ index-lock → ${branch}: ${lockLeft}`);

/**
 * Survival check after each merged parent: hunks other people landed on the
 * parent that the merged tree no longer contains go to .claude/merge-queue.json
 * (replaced per run, ledger-decided hunks dropped). Never blocks, never throws.
 */
function recordSurvival(results) {
  try {
    if (ON_MAIN) return;
    const merged = results.filter(r => r.merged);
    if (!merged.length) return;
    const survival = require('../hooks/lib/survival.js');
    const queueLib = require('../hooks/lib/merge-queue.js');
    const decisions = require('../hooks/lib/merge-decisions.js');
    const ledger = decisions.readLedger(cwd);
    const queues = [];
    for (const r of merged) {
      const base = r.parent.slice(origin.length + 1);
      const check = survival.checkBranch({ cwd, base, branch });
      const q = queueLib.buildQueue({ branch, base, check, ledger });
      if (q) queues.push(q);
    }
    if (!queues.length) return;
    const q = queues.reduce((a, b) => ({
      ...a, restore: [...a.restore, ...b.restore], open: [...a.open, ...b.open],
      survivedCount: a.survivedCount + b.survivedCount, resolvedCount: a.resolvedCount + b.resolvedCount,
      truncated: a.truncated || b.truncated,
    }));
    // Replace per run: nothing lost = no file (and an earlier queue is dropped),
    // so a clean sync never leaves an untracked .claude/ behind.
    if (q.open.length || q.restore.length) queueLib.writeQueue(cwd, q);
    else queueLib.clearQueue(cwd);
  } catch { /* the survival check is advisory here; the ship gate runs it again */ }
}
recordSurvival(mergedResults);

// Record the remote state this run was started for — only when it ran through
// (a skipped parent is retried at the next floor window, see git-sync-bg).
if (!anySkipped && process.env.DEVOPS_GIT_SYNC_TIP_FILE && process.env.DEVOPS_GIT_SYNC_TIP) {
  try { writeFileSync(process.env.DEVOPS_GIT_SYNC_TIP_FILE, process.env.DEVOPS_GIT_SYNC_TIP, 'utf8'); } catch { /* retried next window */ }
}

if (messages.length) emit(messages.join(' | '));

function emit(text) {
  const line = `[git-sync] ${text}\n`;

  // Background mode (hooks/lib/git-sync-bg.js): the caller detached this process
  // and is not reading stdout — it polls a result file on the next user turn.
  // Write it atomically (tmp + rename) so a mid-sync read can never see a
  // partial line, and write it ONLY when there is something to report: the
  // absence of the file is what "nothing happened, stay silent" means.
  const resultFile = process.env.DEVOPS_GIT_SYNC_RESULT_FILE;
  if (resultFile) {
    try {
      const tmp = `${resultFile}.tmp`;
      writeFileSync(tmp, line, 'utf8');
      require('fs').renameSync(tmp, resultFile);
    } catch {
      // Result file unwritable — fall through to stdout so the output is not lost
      process.stdout.write(line);
    }
  } else {
    process.stdout.write(line);
  }
}
