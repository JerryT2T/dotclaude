#!/usr/bin/env node
/**
 * @script git-sync
 * @version 0.10.0
 * @plugin devops
 * @description Core git sync logic — fetch remote, merge parent chain into
 *   current branch. Supports branch hierarchy (feat/auth/login merges
 *   main → feat → feat/auth). Trivial conflicts are resolved automatically.
 *   Ambiguous conflicts are aborted and reported for AI-based semantic
 *   resolution (see deep-knowledge/merge-safety.md).
 *   Standalone: called by prompt.git.sync hook and session-start cron.
 *   `--explain` (do-batch merge): every no-merge exit names its reason.
 *   A merge that dies mid-checkout (its timeout, or its own error) never
 *   stays half-applied: what it wrote is put back (hooks/lib/git-sync-recover.js).
 *   Uncommitted work the merge would touch is parked in a local wip(sync)
 *   commit, and taken out of it again when the merge does not land
 *   (hooks/lib/git-sync-park.js).
 *   A sync that never happened — a failed fetch, a failed behind-count probe,
 *   a diverged default branch — is "– skipped:", never "=".
 *   On the default branch itself it fast-forwards to its remote (#802), never
 *   merges: a main with unpushed local commits is skipped with that reason.
 */

const { execFileSync } = require('child_process');
const { existsSync, readFileSync, writeFileSync } = require('fs');
const { join } = require('path');
const {
  writeTimeoutMs, gitRunner, firstErrorLine, refusedFiles, headState, releaseKilledIndexLock, restoreIncomingTree,
} = require('../hooks/lib/git-sync-recover');
const { recoverKilled, finished, setAside, putBack, park, unpark } = require('../hooks/lib/git-sync-park');
const { guardIgnored } = require('../hooks/lib/git-ignored-overlap');
const { parseUnmerged, hasMarkerConflict, resolveText } = require('../hooks/lib/git-sync-conflicts');

let cwd = process.cwd();

// --explain: a caller that WAITS for the result (the do-batch merge) needs to
// tell "main is already in" from "the sync stepped aside". Without it, every
// guard below exits silently and a skipped sync reads as an up-to-date branch.
// The background spawner never passes it — silence stays its "nothing to say".
const EXPLAIN = process.argv.includes('--explain');

/** What a killed earlier sync left behind, as a report line; said on every way out. */
let leftover = '';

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
const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
if (!branch) quit('detached HEAD — check out a branch first');
// On the default branch itself the only parent is origin/MAIN, and it is only
// ever fast-forwarded (#802): a main with unpushed local commits is skipped,
// never merged — a merge commit on main is a decision, not a background sync.
const ON_MAIN = branch === MAIN;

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
const recovered = recoverKilled({ run: gitWrite, gitDir, noHooks: NO_HOOKS, branch, isBusy: repoBusy });
if (recovered && recovered.running) quit('another sync is running in this worktree');
if (recovered) leftover = `${recovered.ok ? '✓' : '✗'} earlier-sync → ${branch}: ${recovered.note}`;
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
 * Settle the conflicts of one file and stage it. False = it needs a reader;
 * what may be settled without one is decided in hooks/lib/git-sync-conflicts.js.
 * latin1 maps every byte to one character and back: a file in another encoding
 * keeps its bytes, where utf8 would write U+FFFD over them.
 */
function resolveFile(file, source) {
  try {
    const { content, ambiguous } = resolveText(readFileSync(join(cwd, file), 'latin1'), source);
    if (ambiguous) return false;
    writeFileSync(join(cwd, file), content, 'latin1');
  } catch {
    return false;
  }
  return gitWrite(['--literal-pathspecs', 'add', '--', file]).ok;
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

/**
 * A merge that failed without leaving a single conflicted file. That is a
 * FAILURE, not a conflict — reporting it as ⚠ used to hand the assistant the
 * full semantic-resolution procedure for an empty file list.
 *
 * Nor is it always "refused": a merge killed by the write timeout, or stopped
 * by its own error on a file it cannot write (a smudge filter, a Windows file
 * lock), dies mid-checkout with part of the incoming tree already on disk and
 * HEAD and index still on the old commit. That part is put back
 * (hooks/lib/git-sync-recover.js), so the worktree is never left half-merged,
 * and the reason says what actually happened.
 */
function undoFailedMerge({ source, count, merge, lock, preHead }) {
  const fail = reason => ({ source, commits: count, failed: true, reason });
  const why = merge.timedOut ? '' : firstErrorLine(merge.err);
  const cause = merge.timedOut
    ? `merge timed out after ${seconds(WRITE_TIMEOUT_MS)}`
    : `merge failed${why ? ` (${why})` : ''}`;
  // Everything from here runs under the write ceiling, reads included: the
  // machine that just outran the merge's budget would outrun 15 s here too,
  // and a repair that gives up leaves the half-applied tree behind.
  const topRes = gitWrite(['rev-parse', '--show-toplevel']);
  const top = topRes.ok ? topRes.out.trim() : '';
  const run = gitRunner({ cwd: top || cwd, timeoutMs: WRITE_TIMEOUT_MS, env: GIT_ENV });

  const head = headState(run, preHead, source);
  // Stopped after its ref update: the merge is in, only its epilogue was cut.
  if (head === 'completed') return { source, commits: count };
  if (head !== 'unchanged') {
    return fail(`${cause}, and HEAD ${head === 'moved' ? 'moved meanwhile' : 'is unreadable'} — worktree left as is`);
  }
  if (lock === 'held') return fail(`${cause} — another process holds index.lock, worktree left as is`);

  if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
    gitWrite(['merge', '--abort']);
    // Same check as the other two abort sites: an abort that did not unwind
    // leaves the worktree mid-merge, which the quiescence gate then reads as
    // "busy" and silences every future sync in this worktree.
    return fail(existsSync(join(gitDir, 'MERGE_HEAD'))
      ? 'merge refused with no conflicted files, and the worktree is still mid-merge — run `git merge --abort`'
      : `merge refused, no conflicted files${why ? ` — ${why}` : ''}`);
  }

  // Refused before the first write: nothing to put back, and the file git
  // names holds somebody's newer content. Never offer a command that drops it.
  const refused = merge.timedOut ? null : refusedFiles(merge.err);
  if (refused && refused.length) return fail(`not merged, ${listPaths(refused)} changed meanwhile or is in the way; the file is untouched`);

  if (!top) return fail(`${cause} — work tree root unreadable, check \`git status\``);
  const rec = restoreIncomingTree({ run, top, preHead, source });
  const undone = rec.restored.length + rec.removed.length;
  const lockNote = lock === 'removed' ? ', stale index.lock removed' : '';
  if (rec.error) return fail(`${cause} — could not check what it wrote (${rec.error}), check \`git status\``);
  if (rec.manual.length) {
    return fail(
      `${cause} mid-checkout — put ${undone} file(s) back${lockNote}; needs manual repair: ${listPaths(rec.manual)} ` +
      `(compare with \`git show ${source}:<path>\` and \`git show HEAD:<path>\`; neither matches, so it may hold your own newer edit)`
    );
  }
  if (undone) return fail(`${cause} mid-checkout — worktree restored to ${preHead.slice(0, 7)} (${undone} file(s)${lockNote}); the next sync retries`);
  if (merge.timedOut) return fail(`${cause} before it wrote anything${lockNote}; the next sync retries`);
  return fail(`merge refused, no conflicted files${why ? ` — ${why}` : ''}`);
}

/** survival.writeIntent for the current branch; a failure must never stop the sync. */
function writeIntentSnapshot() {
  try { require('../hooks/lib/survival.js').writeIntent(cwd, branch); } catch { /* verdicts lean to "decision" without it — safe */ }
}

// Try merging source into HEAD. Resolve trivial conflicts automatically,
// warn only for genuinely ambiguous conflicts that need semantic resolution.
// See deep-knowledge/merge-safety.md for the full resolution protocol.
function tryMerge(source, { ffOnly = false } = {}) {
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
  if (ignored.blocked) {
    return {
      source, commits: count, failed: true,
      reason: `not merged: it would overwrite local file(s) that are ignored by git and exist nowhere else: ${listPaths(ignored.blocked)}. ` +
        `Move or rename them (compare with \`git show ${source}:<path>\`), then merge again`,
    };
  }

  if (ffOnly && overlap.length) return { source, skipped: `uncommitted changes overlap the incoming merge: ${listPaths(overlap)}` };
  const result = mergeAroundWork(source, count, { ffOnly, overlap });
  finished(gitDir); // whatever could not be put back is named in the result
  ignored.restore();
  return result;
}

/**
 * The merge with the uncommitted work out of its way: what overlaps is parked
 * in a commit, what is staged beside it is set aside (hooks/lib/git-sync-park.js).
 */
function mergeAroundWork(source, count, { ffOnly, overlap }) {
  const landed = r => !r.skipped && !r.failed && !r.conflict;
  // A fast-forward leaves staged changes alone by itself.
  if (ffOnly) return mergeSource(source, count, { ffOnly });
  const blocked = notNow();
  if (blocked) return { source, skipped: blocked };

  // A refusal that left the index changed is news, not a quiet skip.
  const refused = r => (r.staged ? { source, commits: count, failed: true, reason: r.reason } : { source, skipped: r.reason });
  const opts = { run: gitWrite, top: cwd, gitDir, noHooks: NO_HOOKS, branch };
  const aside = setAside(opts);
  if (!aside.ok) return refused(aside);
  const restage = (o = {}) => {
    const { lost, older, ref } = putBack(aside, { ...o, isBusy: repoBusy });
    return {
      lost: lost.length ? `could not stage ${listPaths(lost)} again; the staged state is kept in ${ref}: \`git show ${ref}:<path>\`` : '',
      older: older.length ? `an older staged version of ${listPaths(older)} is kept in ${ref}` : '',
    };
  };

  const parked = overlap.length ? park({ ...opts, source, overlap }) : { ok: true, empty: true };
  if (!parked.ok) {
    const { lost } = restage();
    return refused({
      staged: parked.staged || Boolean(lost),
      reason: `uncommitted changes overlap the incoming merge: ${listPaths(overlap)} (${parked.reason})${lost ? ` — ${lost}` : ''}`,
    });
  }

  const result = mergeSource(source, count, { ffOnly });
  if (landed(result)) {
    const { lost, older } = restage({ parked: parked.blobs });
    return { ...result, parked: !parked.empty, stagedLost: lost, stagedOlder: older };
  }

  // The merge did not land, so the commit made for it has no reason to stay.
  const back = unpark(parked, { isBusy: repoBusy });
  if (back.ok && !parked.empty) writeIntentSnapshot(); // it pointed at the commit just taken back
  const { lost, older } = restage({ parked: back.ok ? null : parked.blobs });
  const trouble = [
    back.ok ? '' : `your uncommitted work stays parked in local commit ${parked.commit.slice(0, 7)} (${back.reason})`, lost, older,
  ].filter(Boolean).join('; ');
  if (trouble) {
    // A skip is silent in background mode; work that is not where it was is not.
    return result.skipped
      ? { source, commits: count, failed: true, reason: result.skipped, workNote: trouble }
      : { ...result, workNote: trouble };
  }
  if (parked.empty) return result;
  const saved = back.saved.length ? ` (${listPaths(back.saved)} was saved meanwhile and is left as saved)` : '';
  return { ...result, workNote: `your uncommitted work is back as it was${saved}` };
}

/** Why the index must not be written right now, or null. */
function notNow() {
  if (repoBusy()) return 'another git operation started meanwhile';
  if (shipInFlight()) return 'a /do-ship run started meanwhile';
  if (outOfTime()) return 'the caller\'s time budget is nearly spent — the next sync retries';
  return null;
}

/** The merge itself, onto a tree without overlapping changes. */
function mergeSource(source, count, { ffOnly }) {
  // The gates at the top of this file ran before a fetch per parent, and a
  // fetch takes seconds. A /do-ship or a rebase started in that window would be
  // invisible to them, so ask again with the index about to be written.
  const blocked = notNow();
  if (blocked) return { source, skipped: blocked };

  // What a merge that dies half-way is put back to, and when it started (an
  // index.lock written after this moment is the merge's own).
  const preHead = git(['rev-parse', 'HEAD']);
  if (!preHead) return { source, skipped: 'HEAD unreadable' };
  const startedAt = Date.now();

  // Both git calls that write run with hooks disabled: this process is
  // detached and has no console, so a repo hook that prompts cannot be
  // answered, and one that rejects — a commitlint `commit-msg` refusing git's
  // auto-generated "Merge remote-tracking branch …" subject is the obvious
  // case in a repo with this plugin's own conventions — would turn every clean
  // sync into a ✗ repeating for as long as main stays ahead. Hook policy
  // belongs to the commits the user makes, not to a background fast-forward of
  // their own default branch.
  // Snapshot the own tip BEFORE the integration: the survival check compares
  // the lost upstream hunks with what this branch itself changed (survival.js).
  if (!ffOnly) writeIntentSnapshot();
  // diff3 for this call whatever the user configured: resolveText needs the
  // base section, and zdiff3 moves lines both sides share out of the hunk while
  // the base keeps them, so "unchanged from base" would be read wrongly.
  const merge = gitWrite([...NO_HOOKS, '-c', 'merge.conflictstyle=diff3', 'merge', ...(ffOnly ? ['--ff-only'] : []), source, '--no-edit', '--quiet']);
  if (merge.ok) {
    return { source, commits: count };
  }
  // A child killed by the timeout could not remove its index.lock (Windows),
  // and every step below needs the index.
  const lock = releaseKilledIndexLock({ gitDir, startedAt, timedOut: merge.timedOut });

  // Merge conflicted — try resolving trivial conflicts
  const files = parseUnmerged(gitRead(['ls-files', '--unmerged', '-z']).out);

  if (files.length === 0) return undoFailedMerge({ source, count, merge, lock, preHead });

  const ambiguousFiles = files.filter(f => !hasMarkerConflict(f) || !resolveFile(f.file, source)).map(f => f.file);

  if (ambiguousFiles.length > 0) {
    // Some conflicts couldn't be resolved — abort and warn
    gitWrite(['merge', '--abort']);

    // Verify the abort actually unwound the merge. Deliberately NOT
    // `status --porcelain`: that reports untracked files and any unrelated
    // work in progress, so a single scratch file next to a real conflict used
    // to downgrade the ⚠ to ✗ — and ✗ is classified as an error, which means
    // the conflict procedure never reached the assistant for the one case this
    // whole feature exists to handle.
    if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
      return { source, commits: count, failed: true, reason: 'merge --abort did not unwind the merge' };
    }

    return {
      source,
      commits: count,
      conflict: true,
      files: ambiguousFiles,
      partialResolve: files.length - ambiguousFiles.length,
    };
  }

  // All conflicts resolved — complete the merge. The commit is checked, not
  // assumed: a consumer repo's pre-commit hook runs here too, in a detached,
  // console-less process, and a hook that fails (or blocks on a prompt until
  // the write timeout) leaves MERGE_HEAD in place. Reporting ✓ then would hand
  // the user's next `git commit` a merge commit they never made.
  const commitStartedAt = Date.now();
  const commit = gitWrite([...NO_HOOKS, 'commit', '--no-edit']);
  if (!commit.ok || existsSync(join(gitDir, 'MERGE_HEAD'))) {
    // Unwind before giving up. Returning with MERGE_HEAD still in place would
    // leave the worktree mid-merge, and the quiescence gate at the top of this
    // file would then silence every future sync in it — the failure path
    // wedging the whole feature shut, in the one place nobody looks. A commit
    // killed by its timeout left its index.lock, which would block the abort.
    releaseKilledIndexLock({ gitDir, startedAt: commitStartedAt, timedOut: commit.timedOut });
    gitWrite(['merge', '--abort']);
    const stuck = existsSync(join(gitDir, 'MERGE_HEAD'));
    return {
      source,
      commits: count,
      failed: true,
      reason: stuck
        ? 'conflicts resolved but the merge commit failed — the worktree is still mid-merge, run `git merge --abort`'
        : 'conflicts resolved but the merge commit failed — the merge was rolled back',
    };
  }
  return { source, commits: count, autoResolved: files.length };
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
    if (result.stagedLost) messages.push(`✗ ${parent} → ${branch}: merged, but ${result.stagedLost}`);
  }
}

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
