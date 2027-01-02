#!/usr/bin/env node
/**
 * @hook ss.project.setup
 * @version 0.5.0
 * @event SessionStart
 * @plugin devops
 * @description The automatic part of project setup (the former /setup-project
 *   skill; its interactive rest is deep-knowledge/project-setup.md).
 *
 *   1. Keeps the canonical `# >>> claude (managed) >>>` block of the repo's
 *      `.gitignore` current (lib/runtime-ignores.js): a repo whose
 *      `.gitignore` already carries the block gets it rewritten in place when
 *      a plugin release changed it; a repo without a commit yet gets it
 *      written (that is its project setup). An established repo without the
 *      block keeps its `.gitignore` untouched — reviewed content, so the
 *      move is `scripts/claude-ignore.js migrate`, offered by ship_preflight
 *      when a ship touches `.gitignore` or `.claude/`. Until then the block
 *      goes into `.git/info/exclude` as a fallback, so a fresh clone or a new
 *      worktree is covered from its first session; `migrate` removes that
 *      copy. Nothing is written into `.gitignore` while a rebase or merge is
 *      in progress. All of this only when the person agreed to it
 *      (lib/auto-changes.js, #1488): without that the versioned files stay as
 *      they are, the block goes into `.git/info/exclude`, and a stale block is
 *      offered once per clone.
 *   2. A new repository (no commit yet, or no root `.gitignore`) gets a
 *      one-time offer of the project setup — once per clone, recorded in
 *      ~/.claude/devops-project-setup.json; the setup itself only runs when
 *      the user agrees.
 *
 *   3. Always prints `[devops] version=…`, plus a warning when the session
 *      runs the claude.ai catalog copy of devops (Desktop app, `…/rpm/…`)
 *      and the Claude Code install is newer — that copy shadows every release.
 *
 *   Silent otherwise. Outside a git work tree, for a dotfiles repo rooted at
 *   the home directory seen from a subfolder, and for a git repo at
 *   ~/.claude itself (the home backup), it does nothing. Pure fs; only a HEAD
 *   that does not resolve in `.git` asks `git rev-parse` (5 s cap) — boot-window
 *   safe.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const { versionNotice } = require('../lib/desktop-copy');
const path = require('path');
const { execFileSync } = require('child_process');
const { findRepoRoot, gitCommonDir, samePath } = require('../lib/project-root');
const { applyBlock, migrateGitignore, applyExcludeFallback, BLOCK_START } = require('../lib/runtime-ignores');
const cloudRules = require('../../scripts/cloud-rules');
const changes = require('../lib/auto-changes');

const STATE_FILE = 'devops-project-setup.json';

/** The worktree's own git dir (MERGE_HEAD, rebase state live there). */
function ownGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return m ? path.resolve(root, m[1]) : null;
  } catch {
    return null;
  }
}

/** A linked worktree: its own git dir is not the clone's common dir. */
function isLinkedWorktree(root, commonDir) {
  const own = ownGitDir(root);
  if (!own || !commonDir) return false;
  try {
    return !samePath(fs.realpathSync(own), fs.realpathSync(commonDir));
  } catch {
    return path.resolve(own) !== path.resolve(commonDir);
  }
}

function operationInProgress(root) {
  const dir = ownGitDir(root);
  if (!dir) return true;
  return ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
    .some((f) => fs.existsSync(path.join(dir, f)));
}

/** Rewrite `file` with `next` (LF text), keeping its CRLF endings. */
function writeKeepingEol(file, old, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, old.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next);
}

/**
 * The fallback: the current block in `<commonDir>/info/exclude` (shared by
 * every worktree of the clone). Local to the clone, never committed.
 * @returns {'fallback'|'current'|'error'}
 */
function syncExcludeFallback(commonDir) {
  const file = path.join(commonDir, 'info', 'exclude');
  let old = '';
  try { old = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return 'error'; /* locked is not absent */ }
  const text = old.replace(/\r\n/g, '\n');
  const next = applyExcludeFallback(text);
  if (next === text) return 'current';
  try {
    writeKeepingEol(file, old, next);
    return 'fallback';
  } catch {
    return 'error';
  }
}

/**
 * Keep the managed block of `<root>/.gitignore` current — or, for an
 * established repo without it, the fallback copy in `info/exclude`.
 * @param {string} root work-tree root
 * @param {boolean} isNew no commit yet
 * @param {string|null} [commonDir] the clone's git common dir (for the fallback)
 * @param {boolean} [agreed] the person agreed to changes in versioned files; else a due change is 'offer'
 * @returns {'written'|'current'|'fallback'|'skipped'|'offer'|'error'}
 */
function syncGitignore(root, isNew, commonDir = null, agreed = true) {
  const file = path.join(root, '.gitignore');
  let old = '';
  try { old = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return 'error'; /* locked is not absent */ }
  const text = old.replace(/\r\n/g, '\n');
  const hasBlock = text.split('\n').some((l) => l.startsWith(BLOCK_START));
  if (!hasBlock && !isNew) return commonDir ? syncExcludeFallback(commonDir) : 'skipped';
  if (operationInProgress(root)) return 'skipped';
  const next = hasBlock ? applyBlock(text) : migrateGitignore(text).text;
  if (next === text) return 'current';
  // #1182: in a LINKED worktree a stale block is not rewritten in the tracked
  // file — that left the same uncommitted one-line .gitignore diff in every
  // session worktree, which the archive dialog then offered to discard. The
  // current block goes into the clone's shared info/exclude instead, until the
  // main checkout (or a ship) carries the refresh.
  if (hasBlock && commonDir && isLinkedWorktree(root, commonDir)) return syncExcludeFallback(commonDir);
  if (!agreed) {
    if (commonDir) syncExcludeFallback(commonDir);
    return 'offer';
  }
  try {
    writeKeepingEol(file, old, next);
    return 'written';
  } catch {
    return 'error';
  }
}

/**
 * The managed `.claude/rules/devops.md` for a repo without a commit yet — its
 * project setup, next to the .gitignore block. An established repo gets it with
 * its next ship (ship_preflight), never from here.
 * @returns {'written'|'current'|'off'|'skipped'|'error'}
 */
function syncCloudRules(root, isNew) {
  if (!isNew || operationInProgress(root)) return 'skipped';
  try {
    if (require('../lib/devops-config').load(root).values.cloud.rulesFile === false) return 'off';
    return cloudRules.write(root).changed ? 'written' : 'current';
  } catch {
    return 'error';
  }
}

/** Why this repo looks new, or null. */
function newRepoReason(root) {
  const gitFs = require('../lib/git-fs');
  let hasCommit = gitFs.hasCommit(gitFs.workTree(root)) === true;
  if (!hasCommit) try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { windowsHide: true, cwd: root, stdio: 'ignore', timeout: 5000 });
    hasCommit = true;
  } catch (e) {
    // exit 1 = no commit yet; a timeout or missing git proves nothing
    hasCommit = !(e && e.status === 1);
  }
  if (!hasCommit) return 'no commit yet';
  if (!fs.existsSync(path.join(root, '.gitignore'))) return 'no .gitignore';
  return null;
}

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data.offered === 'object' && data.offered) return data;
  } catch { /* absent or broken */ }
  return { offered: {} };
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
  } catch { /* the offer may repeat once — harmless */ }
}

/** The block in `.gitignore` is out of date and nobody has answered yet whether devops may rewrite it. */
function staleBlockOffer(root, pluginRoot) {
  const script = (name) => `node "${path.join(pluginRoot, 'scripts', name).replace(/\\/g, '/')}"`;
  return [
    `[ss.project.setup] The devops block in ${root.replace(/\\/g, '/')}/.gitignore is out of date. Nothing was changed: the file is versioned.`,
    `Offer the user the update in ONE short line of your first reply. On a yes: ${script('claude-ignore.js')} migrate, on a branch. Always yes or never: ${script('devops-config.js')} set autoChanges.gitignore yes|no --global.`,
    'This offer is made once per repository — do not repeat it later in the session.',
  ].join('\n');
}

/**
 * Run both steps for `cwd`.
 * @param {{cwd:string, home?:string, pluginRoot?:string}} o
 * @returns {{gitignore:string|null, offer:string|null}}
 */
function setupProject({ cwd, home = os.homedir(), pluginRoot = path.resolve(__dirname, '..', '..') }) {
  const start = path.resolve(cwd || process.cwd());
  const root = findRepoRoot(start);
  if (!root) return { gitignore: null, offer: null };
  try {
    if (samePath(root, home) && !samePath(start, root)) return { gitignore: null, offer: null };
  } catch { /* keep going */ }
  try {
    if (samePath(root, path.join(home, '.claude'))) return { gitignore: null, offer: null };
  } catch { /* keep going */ }
  const common = gitCommonDir(root);
  if (!common) return { gitignore: null, offer: null };

  const reason = newRepoReason(root);
  const choice = changes.answer('gitignore', { home });
  const gitignore = syncGitignore(root, reason === 'no commit yet', common, choice === 'yes');
  if (gitignore === 'written') changes.record('gitignore', path.join(root, '.gitignore'), { home });
  const rules = syncCloudRules(root, reason === 'no commit yet' && choice === 'yes');
  const stateFile = path.join(home, '.claude', STATE_FILE);
  const state = readState(stateFile);
  const key = path.resolve(common).replace(/\\/g, '/').toLowerCase();
  if (!reason) {
    const due = gitignore === 'offer' && choice === 'ask' && !state.offered[`${key}#ignore`];
    if (!due) return { gitignore, rules, offer: null };
    state.offered[`${key}#ignore`] = new Date().toISOString();
    writeState(stateFile, state);
    return { gitignore, rules, offer: staleBlockOffer(root, pluginRoot) };
  }
  if (state.offered[key]) return { gitignore, rules, offer: null };
  state.offered[key] = new Date().toISOString();
  writeState(stateFile, state);

  const doc = path.join(pluginRoot, 'deep-knowledge', 'project-setup.md').replace(/\\/g, '/');
  const offer = [
    `[ss.project.setup] New repository at ${root.replace(/\\/g, '/')} (${reason}).`,
    'Offer the user a one-time project setup in ONE short line of your first reply — .gitignore for the detected',
    `stack, a LICENSE, the project map. Do not run it unasked; when the user agrees, follow ${doc}.`,
    'This offer is made once per repository — do not repeat it later in the session.',
  ].join('\n');
  return { gitignore, rules, offer };
}

/** `[devops] version=0.290.0` from the plugin manifest, or null. */
function versionTag(pluginRoot = path.resolve(__dirname, '..', '..')) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    return /^\d+\.\d+\.\d+/.test(String(v)) ? `[devops] version=${v}` : null;
  } catch { return null; }
}

/**
 * The one devops version line (lokal, then Cloud), wrapped for the first reply.
 * @returns {string|null}
 */
function versionLine({ pluginRoot = path.resolve(__dirname, '..', '..'), home = os.homedir(), lang = 'de' } = {}) {
  const line = versionNotice({ pluginRoot, home, lang });
  // #1264: a gap of 3+ minor versions is urgent — shown at every session start (no once-per-day dedupe
  // here), and the completion card carries the update as its next step while the gap holds.
  const urgent = line && require('../lib/desktop-copy').urgentCloudGap({ pluginRoot, home });
  if (urgent) return `[ss.version.notice] URGENT — the claude.ai copy trails by ${urgent.gap >= 1000 ? 'a major version' : urgent.gap + ' minor versions'}. Show the user this line verbatim in your first reply (every session until the gap is under 3; the reply it names starts the auto-guide skill, never a click list in chat); the completion card names the update as its next step:\n${line}`;
  return line ?`[ss.version.notice] Show the user this line verbatim in your first reply, once (the reply it names starts the auto-guide skill, never a click list in chat):\n${line}` : null;
}

/**
 * The block that makes THIS session start the claude.ai cloud-copy update itself
 * (hooks/lib/cloud-update.js): only when a thread ran on this machine, the copy
 * trails the install, the switch is on, and no other session holds the claim.
 * @returns {string|null}
 */
function cloudUpdateBlock({ pluginRoot = path.resolve(__dirname, '..', '..'), home = os.homedir(), lang = 'de' } = {}) {
  const { localInstall, cloudVersion } = require('../lib/desktop-copy');
  const { compareVersions } = require('../lib/channels');
  const cu = require('../lib/cloud-update');
  const inst = localInstall(home);
  const cloud = inst && cloudVersion({ pluginRoot, home });
  const version = inst && (/^\d+\.\d+\.\d+/.exec(inst.version) || [])[0];
  if (!version || !cloud || compareVersions(cloud, version) >= 0) return null;
  const plan = cu.planCloudUpdate({ home, version, cloudVersion: cloud, threadSeen: require('../lib/thread-seen').threadSeen(home) });
  if (!plan.start) return null;
  return cu.updateInstruction({ version, cloudVersion: cloud, script: path.join(pluginRoot, 'scripts', 'cloud-update.js'), lang });
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    let hook = {};
    try { hook = JSON.parse(input); } catch { /* no input — use process.cwd() */ }
    let res;
    try {
      res = setupProject({ cwd: hook.cwd || process.cwd() });
    } catch {
      process.exit(0);
    }
    // Always: a short version tag so the plugin audit can attribute a
    // transcript to the running devops version (mining.js VERSION_RE).
    const tag = versionTag();
    let version = null;
    let cloudUpdate = null;
    try {
      let lang = 'de';
      try { lang = require('../lib/locale').getLocale(hook.session_id); } catch { /* default */ }
      // A thread flag in the tmp dir becomes the persisted "a thread ran here"
      // marker BEFORE the notice is worded, so the lag is judged right away.
      try { require('../lib/thread-seen').recordThreadSeen({}); } catch { /* advisory */ }
      version = versionLine({ lang });
      cloudUpdate = cloudUpdateBlock({ lang });
    } catch { /* never block the session */ }
    let drift = null;
    try { drift = require('../lib/usage-drift').driftNotice(); } catch { /* never block the session */ }
    const ctx = [tag, version, cloudUpdate, drift, res && res.offer].filter(Boolean).join('\n');
    if (ctx) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx },
      }) + '\n');
    }
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { versionTag, setupProject, syncGitignore, newRepoReason, versionLine, cloudUpdateBlock };
