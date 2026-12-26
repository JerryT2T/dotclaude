#!/usr/bin/env node
/**
 * @hook ss.git.check
 * @version 0.12.0
 * @event SessionStart
 * @plugin devops
 * @description Check for stale changes AND workspace setup issues at session
 *   start. The unpushed check counts the current branch only.
 *   Silent when clean. Outputs structured CTAs when issues are found.
 *
 *   Findings are emitted unconditionally and instruct the assistant to carry
 *   them into its final report; the AskUserQuestion block is layered on top for
 *   sessions that can prompt. A scheduled/headless run therefore still reports
 *   what was found instead of dropping it with the skipped question (#268).
 *   Composition lives in ../lib/git-check-output.js.
 *
 *   Workspace check (current repo only):
 *     - On main/master without worktree → high-priority warning. The main
 *       checkout may be shared by several sessions, so the remedy is the
 *       session's own worktree (EnterWorktree), never switching the shared
 *       checkout's branch. Clean checkout → a standing rule, no question;
 *       uncommitted/unpushed work there → AskUserQuestion (it may be the
 *       user's WIP or another session's) — only until the project's handling
 *       is decided (devops-config `workspace.ownWorktree`, set on the first
 *       EnterWorktree by post.worktree.enter); after that the standing rule.
 *       Text: lib/git-check-output.js.
 *     - Detached HEAD without worktree → high-priority warning (commits
 *       would not belong to any branch), same remedy.
 *     - Not in worktree on feature branch → mild note: continuing that
 *       branch is fine, new work moves into its own worktree.
 *     - In worktree on main → silent (prompt.worktree.branch-guard handles).
 *
 *   Two phases (lib/deferred-results, DEVOPS_DEFERRED_PHASE):
 *     - hook path (sync): the workspace rule alone, read from `.git` without a
 *       process (lib/git-fs), so the deterministic worktree rule is never
 *       delayed. It then starts a detached worker of itself. This phase used to
 *       make 13 git spawns at about a second each and hit its budget in 4 of 7
 *       starts, which lost the rule altogether.
 *     - 'bg' worker: everything that needs git — `git fetch`, the unpushed count
 *       against fresh refs, uncommitted files, stashes, README staleness. Only a
 *       finding is printed (stored, shown with the next user prompt); on a
 *       main/detached checkout the workspace block is repeated with it, so the
 *       "pending work there -> ask" branch still applies.
 *     - 'inline': both, as before (tests).
 *
 *   After a compaction the rule alone comes again: the session is mid-work, so
 *   the unpushed commits the worker finds are its own and its question was
 *   answered at the start. A resume keeps the context, so an unchanged rule is
 *   not repeated there.
 *
 *   Bypass for workspace check (stale check still runs):
 *     - DEVOPS_ALLOW_MAIN=1 silences only the main-branch case (its
 *       semantic scope), not detached-HEAD or feature-branch-no-worktree
 *     - .claude/.ship-in-progress sentinel exists (ship pipeline active)
 */

require('../lib/plugin-guard');
const { isActive: sentinelActive } = require('../lib/ship-sentinel');
const { runOnce } = require('../lib/run-once');
const { compose } = require('../lib/git-check-output');
const gitFs = require('../lib/git-fs');
const { isLinkedWorktree } = require('../lib/linked-worktree');

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// CONVENTIONS: 15s for git operations. Unbounded execSync here was the single
// worst offender in the SessionStart boot window (#324) — `git fetch` against
// an unreachable remote (VPN off, laptop on a captive portal) blocked this hook
// for the OS-level TCP timeout while three MCP servers were racing a 30 s
// connect budget on the same machine. A bounded call fails fast and silently;
// the findings it feeds are advisory, never worth stalling a session for.
const GIT_TIMEOUT_MS = 15_000;

function run(cmd, cwd, timeout = GIT_TIMEOUT_MS) {
  try {
    return execSync(cmd, { windowsHide: true, cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout }).trim();
  } catch {
    return '';
  }
}

/**
 * Is `dir` inside a git work tree?
 *
 * Strict `=== 'true'` on purpose: `rev-parse --is-inside-work-tree` PRINTS
 * "false" and exits 0 when cwd is inside a `.git` directory or a bare repo,
 * so an exit-code-only check would misclassify both as a normal work tree.
 */
function isGitRepo(dir) {
  return run('git rev-parse --is-inside-work-tree', dir) === 'true';
}

/** Does this repo have any remote configured? */
function hasRemote(dir) {
  return run('git remote', dir) !== '';
}

/**
 * Is there provably no `origin` — the same test ship_preflight's repo-mode
 * uses for `git-no-remote`? A failed or timed-out probe is NOT "no origin":
 * it keeps the default /do-ship CTA instead of claiming the repo is local-only.
 */
function lacksOrigin(dir) {
  try {
    const names = execSync('git remote', { windowsHide: true, cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS });
    return !names.split(/\r?\n/).map(s => s.trim()).includes('origin');
  } catch {
    return false;
  }
}

/**
 * Plugin-source-repo only: warn (at most once per cooldown) when README.md is
 * older than the skill/hook/agent roster it documents — a sign the docs were
 * not refreshed after roster changes. Returns a note string or null.
 */
function readmeStaleness(dir) {
  if (!fs.existsSync(path.join(dir, 'plugins', 'devops', 'skills'))) return null;
  const lastCommit = (paths) => {
    const ts = run(`git log -1 --format=%ct -- ${paths}`, dir);
    return ts ? parseInt(ts, 10) : 0;
  };
  const readmeTime = lastCommit('README.md');
  const rosterTime = lastCommit('plugins/devops/skills plugins/devops/hooks plugins/devops/agents');
  if (!readmeTime || !rosterTime || rosterTime <= readmeTime) return null;
  // Throttle to once per 8h so it nudges during active dev without nagging.
  if (!runOnce('ss-git-readme-stale', null, { cooldownMs: 8 * 60 * 60 * 1000 })) return null;
  return '📝 README.md is older than the skills/hooks/agents roster — run `node plugins/devops/scripts/gen-readme-sections.mjs` to refresh counts & lists (prose: deep-knowledge/readme-standards.md).';
}

function checkRepo(dir) {
  const issues = [];
  // Not a repo at all → nothing here is meaningful. Without this the git
  // calls below merely return '' and the function is accidentally silent;
  // the explicit gate also stops the pointless `git fetch` spawn.
  if (!isGitRepo(dir)) return issues;

  const inWorktree = isLinkedWorktree(dir);
  const remote = hasRemote(dir);

  // Fetch remote refs so unpushed detection is accurate.
  // Without this, commits already merged via GitHub PRs appear "unpushed"
  // because local refs/remotes/* are stale.
  if (remote) run('git fetch --quiet', dir);

  // Uncommitted files (scoped to this worktree automatically by git)
  const status = run('git status --porcelain', dir);
  if (status) {
    const lines = status.split('\n').filter(Boolean);
    issues.push({
      type: 'uncommitted',
      count: lines.length,
      label: `${lines.length} uncommitted file(s)`,
      // No origin → nothing to push, PR or merge; the CTA says "commit locally" (#500).
      noRemote: lacksOrigin(dir),
    });
  }

  // Unpushed commits — only meaningful when there IS somewhere to push.
  // With no remote, `git log --not --remotes` subtracts an empty set and
  // reports EVERY commit in the repo as "unpushed", so a 500-commit local
  // repo announced "500 unpushed commit(s)" every session and offered a CTA
  // to push to a remote that does not exist.
  // Guarded as a BLOCK, not an early return — the stash check below is still
  // meaningful in a repo without a remote.
  if (remote) {
    // Current branch (HEAD) only, in the main checkout as in a linked worktree.
    // `--branches` counted every undecorated commit of every abandoned local
    // branch (157 "unpushed" on an in-sync main) and sent /do-ship after work
    // that is not this session's. Other local branches are the orphan nudge's
    // business (ss.orphan.nudge -> /auto-cleanup).
    const unpushed = run('git log HEAD --not --remotes --oneline', dir);
    const count = unpushed ? unpushed.split('\n').filter(Boolean).length : 0;
    if (count > 0) {
      issues.push({ type: 'unpushed', count, label: `${count} unpushed commit(s)` });
    }
  }

  // Stashes — repo-wide, skip in worktree context (not actionable there)
  if (!inWorktree) {
    const stashes = run('git stash list', dir);
    if (stashes) {
      const lines = stashes.split('\n').filter(Boolean);
      issues.push({
        type: 'stash',
        count: lines.length,
        label: `${lines.length} stash entr${lines.length === 1 ? 'y' : 'ies'}`,
      });
    }
  }

  return issues;
}

function checkWorkspace(dir) {
  // Not a repo → there is no workspace to have an opinion about. Without this
  // gate currentBranch() returns null for BOTH "detached HEAD" and "no repo
  // at all", and the branch below reported a confident high-severity
  // "Detached HEAD in repo root" in every non-git project — plus a forced
  // AskUserQuestion that hijacked the first turn of the session.
  const tree = gitFs.workTree(dir);
  if (!tree) return null;
  if (sentinelActive(dir)) return null;
  if (tree.linked) return null;
  // `ref` without `branch`: HEAD cannot tell (reftable), so git has to.
  const branch = tree.branch || (tree.ref ? run('git symbolic-ref --quiet --short HEAD', dir) : '') || null;
  if (!branch) {
    // Detached HEAD in repo root — always high severity (risky state).
    return { type: 'detached-no-worktree', branch: 'detached HEAD', severity: 'high' };
  }
  const onMain = branch === 'main' || branch === 'master';
  // DEVOPS_ALLOW_MAIN scopes to the main-branch case only — its semantic
  // meaning is "I'm allowed to work on main", not a global mute.
  if (onMain && process.env.DEVOPS_ALLOW_MAIN === '1') return null;
  return {
    type: onMain ? 'on-main-no-worktree' : 'no-worktree',
    branch,
    severity: onMain ? 'high' : 'low',
  };
}

// ---------------------------------------------------------------------------
// Cleanup stale session temp files (older than 24h)
// ---------------------------------------------------------------------------
const os = require('os');
// 'bg' = detached worker (everything that needs git), 'inline' = both phases in one run, else the hook path.
const PHASE = process.env.DEVOPS_DEFERRED_PHASE === 'bg' ? 'bg' : process.env.DEVOPS_DEFERRED_PHASE === 'inline' ? 'inline' : 'sync';
if (PHASE !== 'sync') try {
  const tmpDir = os.tmpdir();
  const PREFIX = 'dotclaude-devops-';
  const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
  const now = Date.now();
  const entries = fs.readdirSync(tmpDir).filter(f => f.startsWith(PREFIX));
  for (const entry of entries) {
    try {
      const full = path.join(tmpDir, entry);
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > MAX_AGE_MS) {
        fs.unlinkSync(full);
      }
    } catch {}
  }
} catch {}

// Determine repos to check
// The session's directory, not the hook process's: Desktop starts hooks of a
// worktree session in the repo root (see hook-input sessionCwd).
// Only as the hook entry point: imported by a test, a sync stdin read blocks forever.
const sessionInput = require.main === module ? require('../lib/hook-input').sessionCwd() : { cwd: process.cwd(), hook: null };
const cwd = sessionInput.cwd;
const hookSession = sessionInput.hook && sessionInput.hook.session_id;
const source = (sessionInput.hook && sessionInput.hook.source) || '';
const repos = [{ label: 'current repo', dir: cwd }];

// Optional additional repos from reference.md
const refPath = path.join(
  process.env.HOME || process.env.USERPROFILE || '',
  '.claude', 'scheduled-tasks', 'stale-changes-check', 'reference.md'
);
if (PHASE !== 'sync' && fs.existsSync(refPath)) {
  const content = fs.readFileSync(refPath, 'utf8');
  const lines = content.split('\n');
  for (const line of lines) {
    const m = line.match(/^-\s+(.+)/);
    if (!m) continue;
    const raw = m[1].trim().replace(/^~/, process.env.HOME || process.env.USERPROFILE || '~');
    const resolved = path.resolve(raw);
    if (resolved !== cwd && fs.existsSync(resolved)) {
      repos.push({ label: path.basename(resolved), dir: resolved });
    }
  }
}

// Collect issues
const dirty = [];
for (const repo of PHASE === 'sync' ? [] : repos) {
  const issues = checkRepo(repo.dir);
  if (issues.length > 0) {
    dirty.push({ label: repo.label, dir: repo.dir, issues });
  }
}

let workspace = checkWorkspace(cwd);
const cloud = require('../lib/environment').isCloud();
// A cloud container's clone on a working branch is where the work belongs: nothing to say.
if (cloud && workspace && workspace.type === 'no-worktree') workspace = null;
// The worker only reports the network-dependent finding; the workspace block is
// repeated with it solely so a main checkout holding unpushed work gets the ask.
if (PHASE === 'bg' && dirty.length === 0) workspace = null;
const staleNote = PHASE === 'sync' ? null : readmeStaleness(cwd);

// Several clones and a start folder above them: say so instead of guessing one.
if (cloud && PHASE !== 'bg') {
  const { candidates } = require('../lib/environment').cloudRepo({ cwd });
  if (candidates.length > 1) {
    process.stdout.write(`[devops] This session starts above ${candidates.length} repositories (${candidates.join(', ')}). ` +
      'Work with absolute paths, or `cd` into the one the task is about: project settings, skill overrides and ship ' +
      'detection apply only inside a repository. Edits on `main` are blocked in each of them.\n');
  }
}

// Output. Composition lives in hooks/lib/git-check-output.js so it is
// unit-testable and so the "findings are never coupled to the ask" invariant
// (#268) has one home.
if (dirty.length > 0 || workspace || staleNote) {
  let ownWorktree = false;
  try { ownWorktree = require('../lib/devops-config').load(cwd).values.workspace.ownWorktree === true; } catch { /* undecided */ }
  const out = compose({ dirty, workspace, staleNote, cwd, ownWorktree, cloud });
  const text = out.join('\n');
  let known = false;
  if (PHASE === 'sync' && hookSession) {
    const turnState = require('../lib/turn-state');
    known = source === 'resume' && turnState.get(hookSession, 'workspaceRuleSent') === text;
    if (!known) try { turnState.set(hookSession, 'workspaceRuleSent', text); } catch { /* the rule comes once more */ }
  }
  if (text && !known) process.stdout.write(text);
}

// Hook path: everything that needs git runs detached, its finding arrives with
// the next user prompt. Every repo of reference.md is covered there.
if (PHASE === 'sync' && source !== 'compact' && require.main === module) {
  try {
    require('../lib/deferred-results').deferOrRun({
      name: 'git-check', script: __filename,
      input: sessionInput.hook ? JSON.stringify(sessionInput.hook) : '',
    });
  } catch { /* fail open: the finding is advisory */ }
}
