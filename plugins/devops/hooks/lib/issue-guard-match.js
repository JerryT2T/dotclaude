/**
 * @module issue-guard-match
 * @version 0.4.0
 * @description Pure matcher for pre.issue.guard — decides whether a Bash or
 *   PowerShell command contains a REAL issue write that must instead go
 *   through the auto-issue skill (formerly setup-issue), the single
 *   owner of every issue write (deep-knowledge/plugin-behavior.md "Issue
 *   Creation & Editing — Always Delegate"). Two write shapes:
 *     - `gh issue create` / `gh issue edit`;
 *     - `gh api …/issues[/N][/labels|/assignees]` that writes: an explicit
 *       `-X`/`--method` POST|PATCH|PUT|DELETE, or — without an explicit
 *       method — any `-f`/`-F`/`--field`/`--raw-field`/`--input` (gh then
 *       sends a POST). `-X GET` with fields is a read.
 *   Not an issue write: POST/DELETE on `…/issues/N/assignees` alone. It is how
 *   a pull request is assigned (PRs share the issues endpoint) and touches
 *   neither title, body nor labels.
 *
 *   The command is read by lib/shell-scan.js (as ship-guard-match, #198):
 *   quoted text, comments and here-doc bodies are no commands, so `gh issue
 *   create` in prose (an issue body, a commit message, a grep pattern) does
 *   not count; a substitution, `bash -c '…'` and a here-doc fed to a shell do.
 *   Env assignments, wrappers, a path to the binary (`/usr/bin/gh`, `gh.exe`)
 *   and gh's global flags (`-R owner/repo`) before or after `issue` / `api`
 *   are stepped over. Line continuations are part of the command.
 *
 *   Marker: auto-issue appends `# via auto-issue` to every issue write it
 *   runs. The marker only counts on the SAME command segment as the gh call —
 *   the shell comment that ends that very command (before the next
 *   separator or newline); for a call inside `$(…)` or `bash -c '…'` also the
 *   comment that ends the command around it. Every write in a command must carry its own
 *   marker. A marker inside quotes never counts. The marker alone is not
 *   enough: pre.issue.guard also requires auto-issue (or the old name setup-issue) to have
 *   been invoked in the current turn.
 */

const { commandMask } = require('./shell-scan');
const { ghVerbRe, ghApiRe, ghCalls, isApiWrite } = require('./ship-guard-match');

const WRITE_RE = ghVerbRe('issue', ['create', 'edit']);

/** `gh api` at a command position: the rest of the segment decides. */
const API_RE = ghApiRe(['issue', 'create', 'edit', 'api']);

/** An issue (or its labels/assignees) endpoint — not comments, not timeline. */
const API_ISSUE_PATH_RE =
  /(?:^|\s)\/?repos\/[^\s/]+\/[^\s/]+\/issues(?:\/\d+(?:\/(?:labels|assignees)(?:\/[^\s/?]+)?)?)?(?:\?\S*)?(?=\s|$)/i;

const ASSIGNEES_PATH_RE = /\/issues\/\d+\/assignees(?:\?\S*)?$/i;
const METHOD_FLAG_RE = /(?:^|\s)(?:-X|--method)[\s=]*([A-Za-z]+)/g;

/** Every issue path of the segment is the assignees list, every method POST or DELETE. */
function isAssignOnly(args) {
  const paths = args.match(new RegExp(API_ISSUE_PATH_RE.source, 'gi')) || [];
  return paths.length > 0 && paths.every((p) => ASSIGNEES_PATH_RE.test(p)) &&
    [...args.matchAll(METHOD_FLAG_RE)].every((m) => /^(?:POST|DELETE)$/i.test(m[1]));
}

/** The marker auto-issue appends to every issue write it performs. The
 *  pre-PR-2 skill wrote `# via setup-issue`; both stay valid so an old
 *  extension or a cached skill body still passes. */
const MARKER_RE = /#\s*via\s+(?:auto|setup)-issue\b/i;

/** Does the comment that ends this command (or the command around it) carry the marker? */
function isMarked(command, masks) {
  // the body follows on new lines, so a marker behind the here-doc operator does not end the command
  if (command.heredocs.length) return false;
  for (let c = command; c; c = c.parent) {
    const { unit } = c;
    if (!unit.comments.length) continue;
    if (!masks.has(unit)) masks.set(unit, commandMask(unit));
    const sep = /[\n;|&]/g;
    sep.lastIndex = c.b - unit.start;
    const end = sep.exec(masks.get(unit));
    const until = end ? unit.start + end.index : unit.end;
    const own = unit.comments.find((x) => x.start >= c.a && x.start <= until);
    if (own && MARKER_RE.test(unit.src.slice(own.start, own.end))) return true;
  }
  return false;
}

/** Is this `gh api` line (quotes removed, no comment) an issue write? */
function isApiIssueWrite(args) {
  return API_ISSUE_PATH_RE.test(args) && isApiWrite(args) && !isAssignOnly(args);
}

/**
 * Every real issue write in the command, in order, with whether its own
 * command carries the marker.
 * @param {string} cmd raw command
 * @param {{shell?: string}} [opts]
 * @returns {{verb:string, marked:boolean}[]}
 */
function findIssueWrites(cmd, opts) {
  if (!cmd || typeof cmd !== 'string') return [];
  const masks = new Map();
  const out = [];
  for (const { line, command } of ghCalls(cmd, opts)) {
    const m = [...line.matchAll(WRITE_RE)][0];
    if (m) out.push({ verb: m[1].toLowerCase(), marked: isMarked(command, masks) });
    else if (line.search(API_RE) !== -1 && isApiIssueWrite(line)) out.push({ verb: 'api', marked: isMarked(command, masks) });
  }
  return out;
}

/**
 * @param {string} cmd raw command
 * @returns {boolean} true for a real issue write (quoted occurrences
 *   excluded), marked or not.
 */
function isRawIssueWriteCommand(cmd) {
  return findIssueWrites(cmd).length > 0;
}

/**
 * Does EVERY issue write in the command carry its own same-segment marker?
 * False when there is no write at all.
 * @param {string} cmd
 * @returns {boolean}
 */
function hasSetupIssueMarker(cmd) {
  const writes = findIssueWrites(cmd);
  return writes.length > 0 && writes.every(w => w.marked);
}

/**
 * A write without its own marker.
 * @param {string} cmd
 * @returns {boolean}
 */
function isUnmarkedIssueWrite(cmd) {
  return findIssueWrites(cmd).some(w => !w.marked);
}

/** GitHub MCP tools that create or edit an issue (`issue_write` in the
 *  current github-mcp-server, `create_issue` / `update_issue` in older ones),
 *  under any connector namespace (`mcp__plugin_github_github__issue_write`). */
const MCP_ISSUE_WRITE_RE = /^mcp__.*github.*__(?:issue_write|create_issue|update_issue)$/i;

function isMcpIssueWriteTool(name) {
  return typeof name === 'string' && MCP_ISSUE_WRITE_RE.test(name);
}

module.exports = {
  findIssueWrites,
  isRawIssueWriteCommand,
  hasSetupIssueMarker,
  isUnmarkedIssueWrite,
  isApiIssueWrite,
  isMcpIssueWriteTool,
  MARKER_RE,
  MCP_ISSUE_WRITE_RE,
};
