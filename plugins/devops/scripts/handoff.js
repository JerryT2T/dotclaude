#!/usr/bin/env node
'use strict';
/**
 * @script handoff
 * @version 0.1.0
 * @plugin devops
 * @description One note that lets another thread go on with this work, from the cloud to the
 *   person's computer and back. The branch travels through GitHub, the note names what git
 *   cannot say: what is left, why it stops here, what was tested.
 *
 *     write --left "<rest>" --why "<reason>" [--tests "<state>"] [--push]
 *         prints the note; in a Claude Project's cloud thread also stored for the other threads
 *     check --branch <name> [--commit <sha>]
 *         the receiving side: is it there, did it move, was it merged meanwhile
 *     consent on|off     allow this public repository's work branches to be pushed (computer only)
 *
 *   Pushing: never the default branch, never forced, not with a secret in the outgoing commits.
 *   A cloud container pushes by itself (its disk is temporary). The computer pushes only with
 *   `--push`, into a public repository only after `consent on`.
 *   Exit 0: done. Exit 1: something is missing, named in `needs`. Exit 2: wrong call.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { git, isProtected, defaultBranch, inProgress, isSecretPath, SECRET_CONTENT } = require('../hooks/lib/wip-commit');
const { isCloud, cloudRepo } = require('../hooks/lib/environment');
const { ghCommand } = require('./lib/gh');

const SHARED = process.env.DEVOPS_PROJECT_FILES || '/mnt/project-files';
const CONSENT = 'devops.handoffPush';

function ghJson(args, cwd) {
  try {
    return JSON.parse(execFileSync(...ghCommand(args), { cwd, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return null; }
}

/** Files and lines that must not leave, in the commits the remote does not have yet. */
function secretsIn(cwd, range) {
  const commits = range.replace('...', '..');
  // Every commit, not the end result: a removed file is still in the history. -z: git quotes a path with an umlaut.
  // -c: what a merge commit itself brings in; log shows nothing for merges by default.
  const names = git(['log', '-c', '--name-only', '-z', '--no-renames', '--diff-filter=AM', '--format=', commits], cwd);
  const added = git(['log', '-c', '-p', '--no-color', '--no-textconv', '--format=', commits], cwd);
  if (added === null || names === null) return ['(outgoing commits not readable)'];
  const hits = [...new Set(names.split('\0').map((n) => n.trim()).filter(Boolean))].filter(isSecretPath);
  if (added.split('\n').some((l) => l.startsWith('+') && SECRET_CONTENT.test(l))) hits.push('(a line that looks like a key)');
  return hits;
}

const tipOf = (cwd, branch) => ((git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], cwd) || '').split(/\s/)[0] || '');

/** @returns {{ pushed: boolean, why?: string }} */
function push(cwd, branch, { cloud, asked, isPublic = () => { const r = ghJson(['repo', 'view', '--json', 'isPrivate'], cwd); return !r || r.isPrivate !== true; } }) {
  const head = git(['rev-parse', 'HEAD'], cwd);
  if (tipOf(cwd, branch) === head) return { pushed: true };
  if (!cloud && !asked) return { pushed: false, why: 'not pushed: repeat with --push once the person agreed' };
  if (!cloud && git(['config', '--bool', CONSENT], cwd) !== 'true' && isPublic()) {
    return { pushed: false, why: 'public repository (or not known to be private): ask the person once, then `handoff.js consent on`' };
  }
  const base = defaultBranch(cwd) || 'main';
  const from = git(['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`], cwd) ? `origin/${branch}` : `origin/${base}`;
  const secrets = secretsIn(cwd, `${from}...HEAD`);
  if (secrets.length) return { pushed: false, why: `possible secret in the outgoing commits: ${secrets.slice(0, 5).join(', ')}` };
  try {
    execFileSync('git', ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { cwd, timeout: 120000, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    return { pushed: true };
  } catch (e) {
    return { pushed: false, why: `push refused: ${String(e.stderr || e.message).trim().split('\n').pop().slice(0, 200)}` };
  }
}

function write(cwd, o, { env = process.env, shared = SHARED, isPublic } = {}) {
  const cloud = isCloud(env);
  const needs = [];
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd);
  if (!branch) return { ok: false, needs: ['no branch is checked out here'] };
  if (isProtected(branch, cwd)) return { ok: false, needs: [`${branch} is the default branch: move the work onto its own branch first`] };
  const mid = inProgress(cwd);
  if (mid) needs.push(`a git operation is unfinished (${mid})`);
  const dirty = (git(['status', '--porcelain'], cwd) || '').split('\n').filter(Boolean);
  if (dirty.length) needs.push(`${dirty.length} uncommitted file(s): commit them first, they do not travel`);
  if (!o.left) needs.push('--left: what is still to do');
  if (!o.why) needs.push('--why: why it cannot go on here');
  const sent = push(cwd, branch, { cloud, asked: o.push, isPublic });
  if (!sent.pushed) needs.push(sent.why);

  const url = (git(['config', '--get', 'remote.origin.url'], cwd) || '').replace(/^https?:\/\/[^@/]*@/, 'https://').replace(/\.git$/, '');
  const [pr] = ghJson(['pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,url'], cwd) || [];
  const note = [
    `# Handoff: ${branch}`, '',
    `- Repository: ${url}`,
    `- Branch: ${branch}`,
    `- Commit: ${git(['rev-parse', 'HEAD'], cwd)}`,
    `- Pull request: ${pr ? `${pr.url} (${pr.state})` : 'none known'}`,
    `- From: ${cloud ? 'cloud' : 'computer'}, ${new Date().toISOString().slice(0, 16)}Z`, '',
    '## Left to do', '', o.left || '(missing)', '', '## Why it stops here', '', o.why || '(missing)', '', '## Tested', '', o.tests || 'nothing stated: treat it as untested', '',
    '## On the other side', '', `Fetch the branch, run \`handoff.js check --branch ${branch} --commit ${git(['rev-parse', '--short=12', 'HEAD'], cwd)}\` and go on. Whatever this note says about a pull request or a ship: GitHub decides, not the note.`, '',
  ].join('\n');
  let file = null;
  if (cloud && !needs.length && fs.existsSync(shared)) {
    const repo = path.basename(url) || path.basename(cwd);
    file = path.join(shared, 'devops', 'handoff', `${repo}-${branch.replace(/[^\w.-]+/g, '-')}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, note);
  }
  return { ok: needs.length === 0, needs, branch, file, note };
}

/** What GitHub says now about a branch another thread left. */
function check(cwd, { branch, commit }) {
  if (!branch) return { ok: false, needs: ['--branch'] };
  const listed = git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], cwd);
  if (listed === null) return { ok: false, needs: ['origin does not answer: the state is unknown'] };
  const tip = listed.split(/\s/)[0] || null;
  const prs = ghJson(['pr', 'list', '--head', branch, '--state', 'all', '--limit', '5', '--json', 'number,state,url,headRefOid,mergedAt'], cwd);
  const pr = prs && (prs.find((p) => p.state === 'OPEN') || prs[0]);
  const same = tip && commit ? tip.startsWith(commit) : null;
  let say;
  if (pr && pr.state === 'MERGED' && (!tip || tip === pr.headRefOid)) say = `already merged with ${pr.url}: start from the default branch, do not go on with this branch`;
  else if (!tip) say = 'the branch is not on GitHub (deleted or never pushed)';
  else if (same === false) say = 'the branch moved since the note: read the newer commits first';
  else say = 'the branch is there: fetch it and go on';
  return { ok: Boolean(tip) && say.startsWith('the branch is there'), branch, tip, moved: same === null ? null : !same, pr: prs === null ? 'unknown' : pr || null, say };
}

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(left|why|tests|branch|commit)$/.exec(argv[i]);
    if (m) { o[m[1]] = argv[++i]; continue; }
    if (argv[i] === '--push') { o.push = true; continue; }
    if (argv[i].startsWith('--')) throw new Error(`unknown flag ${argv[i]}`);
    o._.push(argv[i]);
  }
  return o;
}

function main(argv, cwd = process.cwd()) {
  const [cmd, ...rest] = argv;
  const o = parse(rest);
  const dir = cloudRepo({ cwd }).root || git(['rev-parse', '--show-toplevel'], cwd);
  if (!dir) return { code: 1, out: { ok: false, needs: ['run it inside the repository'] } };
  if (cmd === 'write') { const r = write(dir, o); return { code: r.ok ? 0 : 1, out: r }; }
  if (cmd === 'check') { const r = check(dir, o); return { code: r.ok ? 0 : 1, out: r }; }
  if (cmd === 'consent' && ['on', 'off'].includes(o._[0])) {
    git(['config', '--local', CONSENT, o._[0] === 'on' ? 'true' : 'false'], dir);
    return { code: 0, out: { ok: true, consent: o._[0] } };
  }
  return { code: 2, out: 'usage: handoff.js write --left <text> --why <text> [--tests <text>] [--push] | check --branch <name> [--commit <sha>] | consent on|off' };
}

if (require.main === module) {
  try {
    const { code, out } = main(process.argv.slice(2));
    if (out && out.note) { const { note, ...meta } = out; console.log(`${JSON.stringify(meta, null, 2)}\n\n${note}`); } else console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
    process.exitCode = code;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}

module.exports = { write, check, push, secretsIn, main };
