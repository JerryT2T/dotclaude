#!/usr/bin/env node
/**
 * @script cloud-rules
 * @version 0.6.0
 * @plugin devops
 * @description The managed `.claude/rules/devops.md` of a repo: the few working
 *   rules a session follows WITHOUT the plugin. Claude Code loads the repo's
 *   root `.claude/rules/` in local sessions and in cloud threads of a Claude
 *   Project (which load repo CLAUDE.md, rules, skills and agents, but run no
 *   repo hooks and load no `.mcp.json` servers), so the file is the one place
 *   that reaches both — nothing migrates when a project or a cloud thread
 *   appears later. It also makes a cloud thread announce itself ("Cloud thread.").
 *
 *     check [repo] [--json]   exit 1 when the file is missing, outdated or carries the block twice
 *     write [repo]            the current block in the file — idempotent; text outside the
 *                             markers is kept, the file is created when absent
 *
 *   Two plugin versions on one repo (stable here, alpha there) would rewrite the
 *   block back and forth: it carries a revision, and a higher one than ours stays.
 *
 *   Never called on its own for an established repo: a new repo gets it from
 *   ss.project.setup, an established one from its next ship (ship_preflight
 *   adds it to the ship's diff). Pure fs; the repo root comes from
 *   hooks/lib/project-root.js. Switch: devops-config `cloud.rulesFile`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { findRepoRoot } = require('../hooks/lib/project-root');

const REL_PATH = '.claude/rules/devops.md';
const BLOCK_START = '<!-- >>> devops (managed) >>> -->';
const BLOCK_END = '<!-- <<< devops (managed) <<< -->';
/** The budget of the whole file: a rules file is read on every session start. */
const MAX_LINES = 40;

/** Raise it with EVERY change to BODY: a plugin leaves a block with a higher revision alone. */
const REVISION = 7;
const REVISION_RE = /^Written by the devops plugin \(revision (\d+)\)/m;

const BODY = [
  '# Working rules (devops plugin)',
  '',
  `Written by the devops plugin (revision ${REVISION}) and kept current by it. Your own text goes outside the markers.`,
  '',
  '## Branches',
  '- Never work on `main`, `master` or the default branch. Branch off it as `<type>/<topic>`',
  '  (a Claude Project thread: `claude/thread-<slug>`) and reach `main` only through a pull request.',
  '- One task, one branch. Do not switch a checkout other work is using; use a worktree instead.',
  '',
  '## Commits',
  '- `<type>(<scope>): <subject>` with type feat, fix, refactor, perf, test, docs, chore or style.',
  '  Subject: at most 72 characters, imperative, no trailing period. The body says why, not what.',
  '- One commit per finished logical unit; `wip(<scope>): <what>` as a checkpoint. A bug fix is its own commit.',
  '',
  '## Version and changelog',
  '- The version number and CHANGELOG belong to the ship step. A work commit never bumps them.',
  '- A cloud session cannot push tags; `.github/workflows/tag-on-version.yml` sets the release tag after the merge: look',
  '  with `git ls-remote --tags origin`, report the tag, ask for nothing. Only without that file pass on the tag commands.',
  '',
  '## Result format (when no devops plugin renders the completion card)',
  '- End every task with one plain-text reply: a heading `✨✨✨ <title> ✨✨✨`, then a line that starts',
  '  with a status icon (👉 needs you, 🟩 done or info, 🟥 failed), then at most 3 numbered points:',
  '  what works now, what was tested and how, what is open (branch and PR link in the last point).',
  '',
  '## Where a thread runs',
  '- A Claude Project thread (a `<wake …><project …>` prompt) in a cloud container (`CLAUDE_CODE_REMOTE=true`): end the FIRST',
  '  reply with one line that it runs in the cloud. No block "Where threads run" in the project instructions: also ask the',
  '  coordinator to start the next threads with "Work locally" on a device that has this repo. Do the work. Else say nothing.',
  '- The rest needs the person\'s computer: push the branch, name it in the last reply with what is left and why it',
  '  only works there, and offer "continue locally". On a yes ask the coordinator for it; it starts once a device is online.',
  '',
  '## Claude Project thread without the devops plugin',
  '- Only when no skill named `devops:…` is loaded and the prompt is a Claude Project thread (`<wake …><project …>`):',
  '  end the FIRST reply with one line that the devops plugin is not active here and is enabled once for the',
  '  claude.ai account (claude.ai > Plugins), not per project. Anywhere else, say nothing.',
  '- Such a thread is finished and only waits for the ship: ONE decision card Ship / Not now (in the person\'s language) in the',
  '  project chat; no card tool: ask the coordinator for it. Something needs rework: no ship question, ask in the thread.',
  '- A rule about how devops behaves goes to an issue on the plugin repo (JerryT2T/dotclaude), never to project memory.',
];

/** The managed block, LF endings, no trailing newline. */
function renderBlock() {
  return [BLOCK_START, ...BODY, BLOCK_END].join('\n');
}

/** 0 for a block from before there were revisions. */
function revisionOf(block) {
  const m = REVISION_RE.exec(block);
  return m ? Number(m[1]) : 0;
}

/**
 * [first, last] line of every complete block. A start marker that meets the next
 * one before its end is no block: the text between them is the owner's.
 */
function blockRanges(lines) {
  const out = [];
  let start = -1;
  lines.forEach((l, i) => {
    if (l.trim() === BLOCK_START) start = i;
    else if (l.trim() === BLOCK_END && start !== -1) { out.push([start, i]); start = -1; }
  });
  return out;
}

/**
 * Put the current block into `text` (LF). Absent → appended after the existing
 * content (or the whole file); present → replaced in place, unless a newer plugin
 * wrote it (higher revision); a second copy is dropped.
 * @param {string} text
 * @returns {string}
 */
function applyBlock(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const ranges = blockRanges(lines);
  let block = renderBlock();
  for (const [a, b] of ranges) {
    const found = lines.slice(a, b + 1).join('\n');
    if (revisionOf(found) > revisionOf(block)) block = found;
  }
  let result;
  if (ranges.length) {
    const out = [];
    let at = 0;
    ranges.forEach(([a, b], n) => {
      out.push(...lines.slice(at, a));
      if (n === 0) out.push(block);
      at = b + 1;
    });
    result = [...out, ...lines.slice(at)].join('\n');
  } else {
    result = lines.join('\n').replace(/\s+$/, '');
    result = result ? `${result}\n\n${block}` : block;
  }
  return result.replace(/\n+$/, '') + '\n';
}

/** @returns {{ok:boolean, issues:string[]}} */
function checkText(text) {
  if (text === null || text === undefined) return { ok: false, issues: ['missing'] };
  const lf = String(text).replace(/\r\n/g, '\n');
  const blocks = blockRanges(lf.split('\n')).length;
  const issues = [];
  if (blocks === 0) issues.push('no-block');
  else if (blocks > 1) issues.push('duplicate');
  if (blocks >= 1 && applyBlock(lf) !== lf.replace(/\n*$/, '\n')) issues.push('outdated');
  return { ok: issues.length === 0, issues };
}

function rulesFile(repo) {
  const root = findRepoRoot(path.resolve(repo || process.cwd()));
  return root ? { root, file: path.join(root, ...REL_PATH.split('/')) } : null;
}

function readOrNull(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/**
 * @param {string} repo any path inside the work tree
 * @returns {{root:string|null, file:string|null, ok:boolean, issues:string[]}}
 */
function check(repo) {
  const t = rulesFile(repo);
  if (!t) return { root: null, file: null, ok: false, issues: ['no-repo'] };
  return { root: t.root, file: t.file, ...checkText(readOrNull(t.file)) };
}

/**
 * Write the current block. Idempotent: a current file is not touched.
 * @param {string} repo any path inside the work tree
 * @returns {{root:string|null, file:string|null, changed:boolean, created:boolean, rel:string}}
 */
function write(repo) {
  const t = rulesFile(repo);
  if (!t) return { root: null, file: null, changed: false, created: false, rel: REL_PATH };
  let old = null;
  try { old = fs.readFileSync(t.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; } // locked is not absent: it holds the repo's own rules too
  const next = applyBlock(old || '');
  const current = old !== null && old.replace(/\r\n/g, '\n') === next;
  if (current) return { root: t.root, file: t.file, changed: false, created: false, rel: REL_PATH };
  fs.mkdirSync(path.dirname(t.file), { recursive: true });
  fs.writeFileSync(t.file, old !== null && old.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next);
  return { root: t.root, file: t.file, changed: true, created: old === null, rel: REL_PATH };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const json = rest.includes('--json');
  const repo = rest.find((a) => !a.startsWith('--'));
  if (cmd === 'write') {
    const r = write(repo);
    console.log(json ? JSON.stringify(r) : r.root ? `${r.changed ? (r.created ? 'created' : 'updated') : 'current'}: ${r.file}` : 'not inside a git work tree');
    return r.root ? 0 : 1;
  }
  if (cmd === 'check') {
    const r = check(repo);
    console.log(json ? JSON.stringify(r) : r.ok ? `ok: ${r.file}` : `${r.issues.join(', ')}${r.file ? `: ${r.file} — fix: node "${__filename.replace(/\\/g, '/')}" write "${r.root}"` : ''}`);
    return r.ok ? 0 : 1;
  }
  console.error('usage: cloud-rules.js check|write [repo] [--json]');
  return 2;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { REL_PATH, BLOCK_START, BLOCK_END, MAX_LINES, REVISION, renderBlock, applyBlock, checkText, check, write };
