#!/usr/bin/env node
/**
 * @hook pre.merge.guard
 * @version 0.3.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Bash|PowerShell|Write
 * @description Never pick a side wholesale — on EVERY branch and worktree.
 *   Parallel work only survives a merge when conflicts are resolved hunk by
 *   hunk with both intents kept (deep-knowledge/merge-safety.md § Parallel
 *   Shipping Without Losses). A whole-side pick is how a teammate's work
 *   silently vanished. Blocked:
 *     - `git checkout --ours|--theirs`, `git restore --ours|--theirs`,
 *       `git merge-file --ours|--theirs|--union`
 *     - `-X ours|theirs` / `-Xours` / `--strategy-option=ours|theirs`
 *       on merge, pull, rebase, cherry-pick, revert, am
 *     - `-s ours` / `--strategy=ours` on the same commands
 *     - a Write tool call that replaces a file whose index entry is currently
 *       unmerged (`git ls-files -u -- <path>` non-empty). Edit stays allowed:
 *       it changes one hunk and keeps the rest.
 *     - a `git push` from the default branch while changes other people
 *       landed on origin/<default> since the knowledge anchor are missing in
 *       HEAD and undecided in the ledger (direct work on main never passes
 *       the ship's survival gate). Bypass: inline DEVOPS_ALLOW_UPSTREAM_LOSS=1.
 *   Exempt: `git checkout|restore --ours|--theirs [--] <paths>` when every
 *   path is a lockfile (package-lock.json, npm-shrinkwrap.json, yarn.lock,
 *   pnpm-lock.yaml, bun.lockb; any directory) or `.claude/project-map.md` —
 *   generated files that are regenerated after the merge. Any other path, a
 *   glob, `.`, no path or another option keeps the block.
 *   Exempt: `git merge -s ours <commit>` that drops nothing, i.e. the squash
 *   merge of the own branch (`isContainedMerge`).
 *   Supersedes the --ours/--theirs ban that pre.main.guard applied on main only.
 *
 *   Bypass (only when the user explicitly asks for a whole-side pick):
 *   inline `DEVOPS_ALLOW_SIDE_PICK=1` in the command, or the variable set in
 *   the hook environment. A Write over a conflicted file has no bypass: use
 *   Edit, or `git add` the hand-merged result through Edit. Fails open on any
 *   error (a probe that cannot run never blocks).
 */

require('../lib/plugin-guard');

const fs = require('fs');
const path = require('path');

const SIDE = String.raw`(?:ours|theirs)`;
const MERGING = String.raw`(?:merge|pull|rebase|cherry-pick|revert|am)`;
const ARG = String.raw`(?:\s+[^\n;&|]*)?`;

const MESSAGE_CMD = 'Never take a whole side (--ours/--theirs/-X ours|theirs/-s ours): it silently drops the other person\'s work. '
  + 'Resolve conflicts hunk by hunk with Edit and keep both intents; for a real either-or, ask the user '
  + '(visual -> concept page, logic -> text question; deep-knowledge/merge-safety.md). '
  + 'Only when the user explicitly asked for a whole-side pick: inline DEVOPS_ALLOW_SIDE_PICK=1.';

const MESSAGE_WRITE = 'hunkweise auflösen, beide Absichten behalten: this file is unmerged (conflicted), '
  + 'a Write replaces it wholesale and drops one side. Use Edit on the conflict hunks instead '
  + '(read both sides: git diff :1:<file> :2:<file>, git diff :1:<file> :3:<file>).';

let patterns = null;
function sidePatterns() {
  if (patterns) return patterns;
  const { gitCommandRe } = require('../lib/ship-guard-match');
  patterns = [
    gitCommandRe(String.raw`(?:checkout|restore)` + ARG + String.raw`\s--` + SIDE + String.raw`\b`),
    gitCommandRe(String.raw`merge-file` + ARG + String.raw`\s--(?:ours|theirs|union)\b`),
    gitCommandRe(MERGING + ARG + String.raw`\s(?:-X\s*|--strategy-option(?:=|\s+))` + SIDE + String.raw`\b`),
    gitCommandRe(MERGING + ARG + String.raw`\s(?:-s\s*|--strategy(?:=|\s+))ours\b`),
  ];
  return patterns;
}

/** True when `cmd` (Bash/PowerShell) takes a whole side. */
function takesWholeSide(cmd, opts) {
  const { matchesGitCommand } = require('../lib/ship-guard-match');
  return matchesGitCommand(cmd, sidePatterns(), opts);
}

/** Generated files that are regenerated after a merge, never hand-merged: lockfiles and the project map. */
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb']);

/** True when `p` names one generated file literally (no glob, pathspec magic, expansion or directory). */
function isGeneratedFile(p) {
  if (!p || /[*?[\]{}$`%]/.test(p) || /^:/.test(p)) return false;
  const f = p.replace(/\\/g, '/');
  return LOCKFILES.has(f.slice(f.lastIndexOf('/') + 1)) || /(?:^|\/)\.claude\/project-map\.md$/.test(f);
}

/**
 * True when `segment` is exactly `git checkout|restore --ours|--theirs [--] <paths>`
 * and every path is a generated file. Any other flag, option, wrapper or path → false.
 */
function isGeneratedSidePick(segment) {
  const t = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(segment));) t.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  if (!/^git(?:\.exe)?$/.test(t[0] || '') || !['checkout', 'restore'].includes(t[1])) return false;
  let side = false;
  const paths = [];
  for (const a of t.slice(2)) {
    if (a === '--ours' || a === '--theirs') side = true;
    else if (a === '--') continue;
    else if (/^-/.test(a)) return false;
    else paths.push(a);
  }
  return side && paths.length > 0 && paths.every(isGeneratedFile);
}

/**
 * `cmd` with every command segment blanked that only picks a side of generated
 * files (`git checkout --theirs package-lock.json`): they are regenerated, not
 * merged. Every other segment stays for the whole-side check.
 */
function withoutGeneratedPicks(cmd, opts) {
  const { maskQuotedToken } = require('../lib/ship-guard-match');
  const masked = maskQuotedToken(cmd, opts);
  if (masked.length !== cmd.length) return cmd;
  let out = '';
  let start = 0;
  const sep = /[\n;&|(){}\x60]/g;
  const take = (end) => {
    const seg = cmd.slice(start, end);
    out += isGeneratedSidePick(seg.trim()) ? ' '.repeat(seg.length) : seg;
  };
  for (let m; (m = sep.exec(masked));) {
    take(m.index);
    out += cmd[m.index];
    start = m.index + 1;
  }
  take(cmd.length);
  return out;
}

/** The one head of a `git merge -s ours` with nothing but harmless options, or null. */
function oursMergeHead(args) {
  if (args[0] !== 'git' || args[1] !== 'merge') return null;
  let ours = false;
  const heads = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === '-s' || a === '--strategy') { if (args[++i] !== 'ours') return null; ours = true; }
    else if (a === '-sours' || a === '--strategy=ours') ours = true;
    else if (a === '-m') i++;
    else if (/^(?:-q|--quiet|--no-edit|--no-ff|--message=[\s\S]*)$/.test(a)) continue;
    else if (/^[\w][\w./-]*$/.test(a)) heads.push(a);
    else return null;
  }
  return ours && heads.length === 1 ? heads[0] : null;
}

/**
 * Where a `git merge -s ours <head>` stands that runs first in `cmd` (only `cd`
 * and plain assignments before it, so the refs are the ones seen here), or null.
 */
function leadingOursMerge(cmd, cwd, { shell } = {}) {
  let result = null;
  let done = shell === 'powershell';
  let dir = cwd;
  require('../lib/shell-inner').eachCommand(cmd, shell, (c) => {
    if (done) return;
    const plain = !c.level && !c.parent && !c.subs.length && !c.heredocs.length && /^(?:[;\n]*|&&\n*)$/.test(c.before);
    if (plain && !c.args.length && c.env.every((w) => /^(?!GIT_)\w+=/.test(w))) return;
    if (plain && c.at === 0 && c.args[0] === 'cd' && c.args.length === 2 && /^[\w./][\w./@+-]*$/.test(c.args[1])) {
      dir = path.resolve(dir, c.args[1]);
      return;
    }
    done = true;
    const head = plain && c.at === 0 ? oursMergeHead(c.args) : null;
    if (head) result = { head, dir, start: c.a, end: c.b };
  });
  return result;
}

/**
 * True when `-s ours` with `head` drops nothing: a commit the own line made
 * since it left `head` (first parents only) had exactly the files of `head`.
 * That is the squash merge of the own branch. All of `head` was in HEAD then,
 * and what changed since was changed on the own line. An OLDER equal state does
 * not count: `head` may be the other side's revert back to it. Any git error or
 * unread answer → false.
 */
function isContainedMerge({ head, dir }) {
  const { gitOut } = require('../lib/git-timeout');
  const tree = String(gitOut(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${head}^{tree}`]) || '').trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return false;
  const own = gitOut(dir, ['log', '--first-parent', '--format=%T', 'HEAD', `^${head}`, '--']);
  return typeof own === 'string' && own.split('\n').some((t) => t.trim() === tree);
}

/** `cmd` with a leading `git merge -s ours` blanked that drops nothing. */
function withoutContainedMerge(cmd, cwd, opts) {
  try {
    const merge = leadingOursMerge(cmd, cwd, opts);
    if (!merge || !isContainedMerge(merge)) return cmd;
    return cmd.slice(0, merge.start) + ' '.repeat(merge.end - merge.start) + cmd.slice(merge.end);
  } catch {
    return cmd;
  }
}

/** True when `file` has unmerged index entries in the repo containing `cwd`. */
function isUnmerged(file, cwd) {
  const { gitOut } = require('../lib/git-timeout');
  const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  let stat;
  try { stat = fs.statSync(abs); } catch { return false; } // a new file cannot be unmerged
  if (!stat.isFile()) return false;
  const out = gitOut(path.dirname(abs), ['ls-files', '-u', '--', path.basename(abs)]);
  return typeof out === 'string' && out.trim() !== '';
}

/**
 * Two people committing directly on the default branch never pass a ship, so
 * the ship's survival gate never sees them. A `git push` from the default
 * branch runs the same check: every change other people landed on
 * origin/<default> since the knowledge anchor must still be in HEAD (moved is
 * fine), unless the ledger decided it. Returns the block message or null.
 * Fails open: no default branch, no anchor, any git error → null.
 */
function pushLosesUpstream(cmd, cwd, opts) {
  try {
    const { matchesGitCommand, gitCommandRe } = require('../lib/ship-guard-match');
    if (!matchesGitCommand(cmd, [gitCommandRe(String.raw`push\b`)], opts)) return null;
    if (/(?:^|[\s;&|])DEVOPS_ALLOW_UPSTREAM_LOSS=1\b/.test(cmd) || process.env.DEVOPS_ALLOW_UPSTREAM_LOSS === '1') return null;
    const { gitOut } = require('../lib/git-timeout');
    const branch = String(gitOut(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || '').trim();
    const base = require('../lib/anchor-recording').defaultBranch(cwd);
    if (!branch || !base || branch !== base) return null;
    const check = require('../lib/survival').checkBranch({ cwd, base, branch });
    if (!check || check.ok !== true || !check.lost.length) return null;
    const decisions = require('../lib/merge-decisions');
    const { open } = decisions.applyDecisions(decisions.readLedger(cwd), check.lost);
    if (!open.length) return null;
    const files = [...new Set(open.map((h) => h.file))].slice(0, 5).join(', ');
    return `push refused: ${open.length} change(s) other people landed on origin/${base} since your knowledge anchor are missing in HEAD (${files}). `
      + 'Restore each one hunk-wise (unseen-lost / moved), or decide it with the user and record it in .claude/merge-decisions.json '
      + '(visual -> concept page, logic -> text question; skills/do-ship/deep-knowledge/merge-decisions.md). '
      + 'Only when the user explicitly accepts the loss: inline DEVOPS_ALLOW_UPSTREAM_LOSS=1.';
  } catch {
    return null;
  }
}

/**
 * @param {object} hook parsed payload
 * @returns {{block: string}|null}
 */
function main(hook) {
  if (!hook) return null;
  const tool = hook.tool_name;
  const input = hook.tool_input || {};
  if (tool === 'Write') {
    const file = typeof input.file_path === 'string' ? input.file_path : '';
    if (!file) return null;
    return isUnmerged(file, hook.cwd || process.cwd()) ? { block: `[pre.merge.guard] ${MESSAGE_WRITE}` } : null;
  }
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const cmd = typeof input.command === 'string' ? input.command : '';
  if (!cmd) return null;
  const opts = { shell: require('../lib/shell-scan').shellOfTool(tool) };
  const lost = pushLosesUpstream(cmd, hook.cwd || process.cwd(), opts);
  if (lost) return { block: `[pre.merge.guard] ${lost}` };
  if (!/\b(?:ours|theirs|union)\b|-X|-s\b/.test(cmd)) return null;
  if (process.env.DEVOPS_ALLOW_SIDE_PICK === '1' || /(?:^|[\s;&|])DEVOPS_ALLOW_SIDE_PICK=1\b/.test(cmd)) return null;
  const block = { block: `[pre.merge.guard] ${MESSAGE_CMD}` };
  const rest = withoutGeneratedPicks(cmd, opts);
  if (!takesWholeSide(rest, opts)) return null;
  // git is asked only for a command that would be blocked
  return takesWholeSide(withoutContainedMerge(rest, hook.cwd || process.cwd(), opts), opts) ? block : null;
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main, takesWholeSide, isUnmerged, pushLosesUpstream };
