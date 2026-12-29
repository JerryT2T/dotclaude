#!/usr/bin/env node
/**
 * @hook pre.main.guard
 * @version 0.10.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description Prevent accidental writes on local main/master.
 *
 *   origin's default branch under another name (`trunk`) counts like main
 *   everywhere below: refs/remotes/origin/HEAD, no network; unknown → main/master only.
 *
 *   Blocks Bash commands that would mutate main when HEAD is on main/master:
 *     git commit, git merge, git rebase, git cherry-pick,
 *     git push (any form except the remote deletes below), git reset --hard,
 *     git revert, git apply, git am
 *   The forms that change nothing or only step back from a started operation
 *   pass (lib/git-reach.js harmlessWrite): `git clean -n`, `git restore
 *   --staged`, `git apply --check`, `git merge|rebase|cherry-pick|revert|am
 *   --abort`, in exactly these shapes.
 *
 *   Blocks from EVERY branch a push whose destination is main, master or the
 *   default branch of the remote (`origin main`, `HEAD:main`, `:main`,
 *   `--delete main`, `--all`, `--mirror`, a bare push that is configured to go
 *   there). A dry run, a tag or another branch stays free; a destination only the shell
 *   knows (`HEAD:$B`) is not read.
 *
 *   A switch to main inside the command (`git switch main && git commit`,
 *   `git checkout main && git merge x`) counts for the git writes after it in
 *   the same work tree, until the command switches away again. A checkout that
 *   started on main stays on main for this check, whatever the command switches to.
 *
 *   Bypass conditions (any one of them → exit 0):
 *     - The directory the command acts on is not inside a git repo
 *     - HEAD is NOT main/master
 *     - The repo has no commit at all (project setup: the first commit has
 *       nothing to branch off), and the push of that single first commit while
 *       no remote-tracking branch exists. Never a force push or delete.
 *     - A write to a repo the session does not sit in, when that repo is new
 *       (unborn main), lies in a session scratchpad, or is pushed for the
 *       first time (no remote-tracking branch yet)
 *     - Sentinel file .claude/.ship-in-progress exists (ship pipeline active)
 *     - DEVOPS_ALLOW_MAIN=1 in environment
 *
 *   Allowed on main: a push that names tags only (`git push origin refs/tags/v1`,
 *   lib/git-reach.js pushesTagsOnly).
 *
 *   Allowed on main: deleting remote branches that are not the default
 *   branch (`git push <remote> --delete|-d <ref>...`, `git push <remote>
 *   :<ref>`) — it writes neither local nor remote main. Protected
 *   (case-insensitive): main, master and the default branch of every remote
 *   named (refs/remotes/<remote>/HEAD, else `git ls-remote --symref` with a
 *   3 s timeout, else init.defaultBranch); none resolves → block (fail closed). Every push in the command must be such a pure delete (no
 *   --force/--mirror/--all/--prune, plain ref names only); any other write
 *   command chained in (`&& git commit`) still blocks. Bash only: a
 *   PowerShell command keeps the plain block.
 *
 *   Shell wrappers are unwrapped (lib/shell-inner.js, up to 3 levels): the
 *   inner command of `bash|sh|zsh|dash|ksh -c '…'` (also `-lc`), `cmd /c …`,
 *   `pwsh|powershell -c|-Command …` and the body of a here-doc fed to a bare
 *   shell (`bash <<'EOF'`, `bash -s <<EOF`) is judged like a plain command,
 *   with the directory in effect at the wrapper and its own `cd`s (which do
 *   not leak out). A here-doc that is content (`cat > f <<EOF`) is not.
 *   Also followed: `$(…)` and backticks, in quotes and unquoted here-docs too,
 *   `cat <<EOF | bash`, `echo '…' | bash`, `bash <<< '…'`, `eval '…'`, `iex '…'`
 *   and `wsl git …`. Not seen: `ssh host '…'`, a script file, a git alias.
 *
 *   Read-only git commands (status, log, diff, fetch, branch listing) pass
 *   through untouched.
 *
 *   The remedy depends on where the block happens (lib/branch-fix.js): in
 *   the repo's MAIN checkout — possibly shared by several sessions — the
 *   session moves into its own worktree instead of switching the shared
 *   checkout's branch; in a linked worktree `git switch -c` stays the fix.
 *
 *   Every git probe goes through lib/git-timeout.js's gitOut — GIT_TIMEOUT_MS
 *   per call; before, these calls had no timeout at all. A failed or hung
 *   probe reads as "not a repo" / "no branch" / "no origin", as a failure
 *   always did.
 */

// A lib that fails to load (half-written during a plugin update, version skew)
// makes this hook a silent no-op instead of a hook error on every Bash call
// (AUD-028).
let gitOut, gitRun, hasNoCommits, isFirstCommitOnly, insideSafe, sentinelActive, isLinkedWorktree, gitCommonDir, samePath, isFastForwardOfMain, branchFix, foreignFix, threadWorktreeFor, ownWorktreeDecided, BYPASS, isCloud, gitCommandRe, gitSegments, unattributedGitWrite, WORD_END, remoteDeleteTargets, shellOfTool, harmlessWrite, discardsWork, pushDestinations, pushesTagsOnly, switchTarget, originDefault, isProtectedBranch, onFreeBranch;
try {
  require('../lib/plugin-guard');
  ({ gitCommandRe, gitSegments, unattributedGitWrite, isFastForwardOfMain, WORD_END, remoteDeleteTargets } = require('../lib/ship-guard-match'));
  ({ shellOfTool } = require('../lib/shell-scan'));
  ({ harmlessWrite, discardsWork, pushDestinations, pushesTagsOnly, switchTarget } = require('../lib/git-reach'));
  ({ gitOut, gitRun } = require('../lib/git-timeout'));
  ({ hasNoCommits, isFirstCommitOnly } = require('../lib/empty-repo'));
  ({ insideSafe } = require('../lib/thread-rights'));
  ({ isActive: sentinelActive } = require('../lib/ship-sentinel'));
  ({ isLinkedWorktree, gitCommonDir, samePath } = require('../lib/project-root'));
  ({ branchFix, foreignFix, threadWorktreeFor, ownWorktreeDecided, BYPASS } = require('../lib/branch-fix'));
  ({ isCloud } = require('../lib/environment'));
  ({ originDefault, isProtectedBranch, onFreeBranch } = require('../lib/git-fs'));
} catch (err) {
  // Silent to the user and the model (exit 0), but not traceless: the line
  // lands in the hook log, so a persistent load error can be found (AUD-068).
  process.stderr.write(`[pre.main.guard] off — a lib failed to load: ${(err && err.message) || err}\n`);
  process.exit(0);
}

// Matched at every command position of the (quote-masked) command, so a
// chained `git add -A && git commit`, `git -C <dir> commit` and
// `git -c k=v commit` are caught; a commit message or echo that merely
// mentions "git commit" is not (lib/ship-guard-match.js).
const WRITE_PATTERNS = [
  'commit', 'merge', 'rebase', 'cherry-pick', 'revert', String.raw`reset\s+(?:\S+\s+)*--ha(?:rd?)?`,
  'apply', 'am', 'restore', String.raw`checkout\s+(?:--ours|--theirs|--patch|-p)`,
  'clean', String.raw`stash\s+(?:pop|drop|apply|clear)`, 'update-ref',
].map(rest => gitCommandRe(rest + WORD_END));
// push is separate: a pure remote-branch delete is allowed on main (see header).
const PUSH_PATTERN = gitCommandRe('push' + WORD_END);
WRITE_PATTERNS.push(gitCommandRe(String.raw`checkout(?:\s+[^\n;&|]*)?\s--(?=\s)`));

/** Does this git call (a gitSegments entry) match one of the patterns? */
const matches = (seg, res) => res.some(re => re.test(seg.line));

// The setup push in its one plain shape. Allow-list, not a force-flag search: a
// variable, `-c remote.*.push=+…`, an abbreviated option or another refspec
// leaves a "push" behind and keeps the block.
const SETUP_PUSH = /(^|&&|;|\n)[ \t\r]*git(?:\s+-C\s+(?:"[^"$`]*"|[\w./:\\-]+))?\s+push(?:\s+(?:-u|--set-upstream))?\s+origin\s+([\w./-]+)(?:\s+2>&1)?\s*(?=$|&&|;|\n)/g;
// The probe sees the repo BEFORE the command runs, so a chain is bounded here:
// at most one commit and no other write (merge, reset, pull, ...).
const PULL_PATTERN = gitCommandRe('pull' + WORD_END);
const isOneCommit = (segments) => !unattributedGitWrite(segments, [...WRITE_PATTERNS, PULL_PATTERN])
  && !segments.some(s => matches(s, [...WRITE_PATTERNS.slice(1), PULL_PATTERN]))
  && segments.filter(s => matches(s, WRITE_PATTERNS.slice(0, 1))).length <= 1;
const onlySetupPush = (cmd, cwd) => !/push|\$|`/i.test(cmd.replace(SETUP_PUSH, (all, start, branch) => (isProtectedBranch(cwd, branch) ? start : all)));

function currentBranch(cwd) {
  return gitOut(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
}

/** Is `word` of `git checkout <word>` a file, not a branch? */
function isTrackedFile(cwd, word) {
  try { if (!require('fs').existsSync(require('path').resolve(cwd, word))) return false; } catch { return false; }
  return gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${word}^{commit}`]) === null;
}

function isGitRepo(cwd) {
  return gitOut(cwd, ['rev-parse', '--is-inside-work-tree']) !== null;
}

/**
 * Does this repo have an `origin` remote?
 *
 * The block itself stays correct without one — "don't work directly on main"
 * is about branch hygiene, not about the remote. But the SUGGESTED FIX was
 * `git fetch origin && git switch -c <topic> origin/main`, which in a
 * local-only repo fails twice over ("'origin' does not appear to be a git
 * repository", then "invalid reference: origin/main"). The user was left
 * blocked with an escape hatch that could not be executed.
 */
function hasRemote(cwd) {
  return gitOut(cwd, ['remote', 'get-url', 'origin']) !== null;
}

const LS_REMOTE_TIMEOUT_MS = 3000;

/** The default branch the clone knows for `remote` (refs/remotes/<remote>/HEAD), or null. No network. */
const remoteHeads = new Map();
function remoteHeadOf(cwd, remote) {
  const key = `${cwd}\n${remote}`;
  if (!remoteHeads.has(key)) {
    const head = gitOut(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
    remoteHeads.set(key, head && head.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : null);
  }
  return remoteHeads.get(key);
}

const isMain = (branch) => /^(?:main|master)$/i.test(branch || '');

/**
 * The protected branch one `git push` call writes to in the repo at `dir`, or
 * null. `branch` is the branch HEAD is on when the call runs.
 */
function protectedPushTarget(argv, dir, branch) {
  const { remote, all, refs, bare, dryRun } = pushDestinations(argv, branch);
  if (dryRun) return null;
  if (all) return 'main';
  const direct = refs.find(r => r.matches ? r.matches('main') || r.matches('master') : isMain(r.name));
  if (direct) return direct.name || 'main';
  if (bare) {
    // where a push without a refspec goes is configuration (push.default, upstream, remote.*.push)
    const target = gitOut(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']);
    const name = target ? target.slice(target.indexOf('/') + 1) : null;
    if (!name) return null;
    return isMain(name) || name === remoteHeadOf(dir, target.slice(0, target.indexOf('/'))) ? name : null;
  }
  if (!refs.length) return null;
  const def = remoteHeadOf(dir, remote || 'origin');
  return def && refs.some(r => r.matches ? r.matches(def) : r.name.toLowerCase() === def.toLowerCase()) ? def : null;
}

/**
 * The default branch of `remote`: refs/remotes/<remote>/HEAD, else (it is unset
 * when the remote was added without a fetch of its HEAD, #1275) the HEAD symref
 * a short `git ls-remote --symref` reports, else init.defaultBranch. null when
 * nothing resolves — the caller then fails closed.
 */
function defaultBranchOf(cwd, remote) {
  if (gitOut(cwd, ['remote', 'get-url', remote]) === null) return null; // not a configured remote
  const head = remoteHeadOf(cwd, remote);
  if (head) return head;
  try {
    const out = gitRun(cwd, ['ls-remote', '--symref', remote, 'HEAD'], LS_REMOTE_TIMEOUT_MS);
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(out);
    if (m) return m[1];
  } catch { /* offline, timeout, unknown remote → next fallback */ }
  return gitOut(cwd, ['config', '--get', 'init.defaultBranch']);
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); } catch { process.exit(0); }

  const tool = hook.tool_name || '';
  if (tool !== 'Bash' && tool !== 'PowerShell') process.exit(0);

  const cmd = (hook.tool_input || {}).command || '';
  if (!cmd) process.exit(0);

  // Cheap exit: no word "git" anywhere (quoted wrapper commands and here-docs
  // included) → nothing to check. The real decision is made per segment below.
  if (!/git/i.test(cmd)) process.exit(0);

  const cwd = hook.cwd || process.cwd();

  if (process.env.DEVOPS_ALLOW_MAIN === '1') process.exit(0);

  // Each git write is checked against the directory IT acts on (`git -C`,
  // `cd <dir> &&`, `pushd`, `Set-Location`), not only the session's start
  // folder: a session started in a non-repo folder such as P:\Projects used to
  // pass every write. An unreadable directory falls back to the cwd, as before.
  const targets = new Map();
  const remoteCache = new Map();
  /** Is `name` a configured remote of the repo at `dir`? No answer (timeout, no repo) reads as no. */
  const remoteOf = (dir) => (name) => {
    if (!remoteCache.has(dir)) {
      const out = gitOut(dir, ['remote']);
      remoteCache.set(dir, out === null ? [] : out.split(/\r?\n/).map(l => l.trim()).filter(Boolean));
    }
    return remoteCache.get(dir).includes(name);
  };
  const segments = gitSegments(cmd, cwd, { shell: shellOfTool(tool) });
  const heads = followSwitches(segments);
  const pushes = [];
  for (const seg of segments) {
    const dir = seg.dir || cwd;
    const push = matches(seg, [PUSH_PATTERN]) && !pushesTagsOnly(seg.argv);
    const other = (matches(seg, WRITE_PATTERNS) && !harmlessWrite(seg.argv)) || discardsWork(seg.argv, (word) => isTrackedFile(dir, word));
    const head = heads.step(seg, dir);
    if (push) pushes.push({ dir, argv: seg.argv, head });
    if (!other && !push) continue;
    // Post-ship cleanup: a pure fast-forward of main/master to its remote is no own work on main.
    const isDefault = (name) => name === originDefault(dir) && name === (head === undefined ? currentBranch(dir) : head);
    if (isFastForwardOfMain(seg.argv, remoteOf(dir), isDefault)) continue;
    const prev = targets.get(dir) || { otherWrite: false, onMain: null };
    const switched = isMain(head) ? 'main' : isProtectedBranch(dir, head) ? head : null;
    targets.set(dir, { otherWrite: prev.otherWrite || other, onMain: prev.onMain || switched });
  }
  // A write no attributed segment accounts for (exotic syntax): the session's folder is checked too,
  // also when other segments were attributed or a fast-forward was seen.
  const strayOther = unattributedGitWrite(segments, WRITE_PATTERNS);
  if (strayOther || unattributedGitWrite(segments, [PUSH_PATTERN])) {
    const prev = targets.get(cwd) || { otherWrite: false, onMain: null };
    targets.set(cwd, { otherWrite: prev.otherWrite || strayOther, onMain: prev.onMain });
  }

  for (const [dir, { otherWrite, onMain }] of targets) checkDir({ hook, tool, cmd, segments, cwd: dir, otherWrite, onMain });
  for (const { dir, argv, head } of pushes) checkPush({ hook, cmd, segments, cwd: dir, argv, head, otherWrite: targets.has(dir) && targets.get(dir).otherWrite });
  process.exit(0);
});

/**
 * Follows `git switch` / `git checkout <branch>` through the command. `step`
 * returns the branch a call runs on when an earlier call of the command
 * switched its work tree, else undefined (the repo's own HEAD counts). Without
 * any switch in the command nothing is probed.
 */
function followSwitches(segments) {
  const any = segments.some(s => switchTarget(s.argv) !== undefined);
  const tops = new Map();
  const state = new Map(); // work tree → { branch, previous }
  const topOf = (dir) => {
    if (!tops.has(dir)) tops.set(dir, gitOut(dir, ['rev-parse', '--show-toplevel']) || dir);
    return tops.get(dir);
  };
  return {
    step(seg, dir) {
      if (!any) return undefined;
      const top = topOf(dir);
      const now = state.get(top);
      const to = switchTarget(seg.argv);
      if (to !== undefined) {
        const branch = now ? now.branch : currentBranch(dir);
        let next = to;
        if (to === '-') {
          next = now ? now.previous : gitOut(dir, ['rev-parse', '--abbrev-ref', '@{-1}']);
        }
        state.set(top, { branch: next, previous: branch });
      }
      return now ? now.branch : undefined;
    },
  };
}

/** Does the write act on another repository than the one the session sits in (or sits in none)? */
function isForeign(sessionCwd, dir) {
  const own = sessionCwd ? gitCommonDir(sessionCwd) : null;
  const target = gitCommonDir(dir);
  return Boolean(target && !(own && samePath(own, target)));
}

/** Is a ship running that covers a write in the repo at `cwd`? */
function shipCovers(hook, cwd) {
  if (sentinelActive(cwd)) return true;
  // The ship pipeline of THIS session's checkout also covers a write in another
  // worktree of the SAME repository (same git common dir) — never another repo.
  if (hook.cwd && sentinelActive(hook.cwd)) {
    const own = gitCommonDir(hook.cwd);
    const target = gitCommonDir(cwd);
    if (own && target && samePath(own, target)) return true;
  }
  return false;
}

/** Is `cwd` a repo being set up, where a write or push to main is normal work? */
function isSetup({ hook, cmd, segments, cwd, otherWrite }) {
  // A repo the session does not sit in: creating one (git init, first commit, first
  // push) and a scratchpad repo are normal work, not a write on somebody's main.
  if (isForeign(hook.cwd, cwd)) {
    if (gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return true;
    if (/[\\/]scratchpad(?:[\\/]|$)/i.test(cwd) && insideSafe(cwd, hook.cwd)) return true;
    if (!otherWrite && hasRemote(cwd) && !gitOut(cwd, ['for-each-ref', '--count=1', 'refs/remotes'])) return true;
  }

  // A repo without any commit (or with only the setup commit, not yet pushed)
  // has nothing to branch off: project setup may create and push it (#1237).
  // Only the plain `git push [-u] origin main`: a force push or delete could hit an existing remote main.
  return onlySetupPush(cmd, cwd) && ((isOneCommit(segments) && hasNoCommits(cwd)) || (!otherWrite && hasRemote(cwd) && isFirstCommitOnly(cwd)));
}

/** Exits 2 when a push in the command lands on main or the default branch of its remote, whatever branch HEAD is on. */
function checkPush({ hook, cmd, segments, cwd, argv, head, otherWrite }) {
  const target = protectedPushTarget(argv, cwd, head === undefined ? () => currentBranch(cwd) : () => head);
  if (!target || !isGitRepo(cwd) || shipCovers(hook, cwd) || isSetup({ hook, cmd, segments, cwd, otherWrite })) return;
  process.stderr.write(
    `[pre.main.guard] BLOCKED: this push writes '${target}' on the remote.\n` +
    `[pre.main.guard] Rule: Never push to '${target}' directly, from any branch. Land via /do-ship.\n` +
    `[pre.main.guard] Fix: push the work branch itself (\`git push -u origin <branch>\`) and ship it. A tag or another branch may be pushed.\n` +
    `[pre.main.guard] ${BYPASS}\n`
  );
  process.exit(2);
}

/** Exits 2 with the reason when a write in `cmd` acting on `cwd` lands on main/master of its repo. */
function checkDir({ hook, tool, cmd, segments, cwd, otherWrite, onMain }) {
  if (!onMain && onFreeBranch(cwd)) return; // the usual case, read from .git without a process
  if (!isGitRepo(cwd)) return;
  if (shipCovers(hook, cwd)) return;

  const current = currentBranch(cwd);
  const started = isProtectedBranch(cwd, current);
  if (!started && !onMain) return;
  const branch = started ? current : onMain; // the protected branch the command itself switched to
  if (isSetup({ hook, cmd, segments, cwd, otherWrite })) return;
  const foreign = isForeign(hook.cwd, cwd);

  // Only a push matched: a pure delete of non-default remote branches is fine.
  // Bash syntax only — PowerShell parses arguments differently, so it keeps
  // the plain block. Each named remote's default branch must be readable
  // (refs/remotes/<remote>/HEAD); unknown → block (fail closed).
  if (!otherWrite && tool === 'Bash') {
    const t = remoteDeleteTargets(cmd, { shell: 'bash' });
    if (t) {
      const protectedRefs = new Set(['main', 'master']);
      let known = true;
      for (const remote of t.remotes) {
        const def = defaultBranchOf(cwd, remote);
        if (!def) { known = false; break; }
        protectedRefs.add(def.toLowerCase());
      }
      if (known && !t.refs.some(r => protectedRefs.has(r.toLowerCase()))) return;
    }
  }

  // Without an origin the remote-based fix is not executable — offer the
  // local-only equivalent instead of a command that is guaranteed to fail.
  const remote = hasRemote(cwd);
  const rule = remote
    ? `Never commit/merge/push directly on ${branch}. Work on a branch derived from origin/${branch} and land via /do-ship.`
    : `Never commit directly on ${branch}. Work on a feature branch and land it via /do-ship.`;
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const threadWorktree = threadWorktreeFor(hook, top || cwd);
  const fix = foreign && !threadWorktree && !hook.agent_id && !isCloud() ? foreignFix({ branch, remote, repo: top || cwd }) : branchFix({
    branch,
    remote,
    repo: top || cwd,
    // Unknown top level → treat as the shared main checkout: the safe remedy.
    mainCheckout: !(top && isLinkedWorktree(top)),
    subagent: Boolean(hook.agent_id),
    ownWorktree: ownWorktreeDecided(top || cwd),
    threadWorktree,
  });

  process.stderr.write(
    `[pre.main.guard] BLOCKED: Write operation on local '${branch}' is not allowed.\n` +
    `[pre.main.guard] Rule: ${rule}\n` +
    fix.map(l => `[pre.main.guard] ${l}\n`).join('') +
    `[pre.main.guard] ${BYPASS}\n`
  );
  process.exit(2);
}
