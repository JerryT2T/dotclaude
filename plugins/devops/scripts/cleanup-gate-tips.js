#!/usr/bin/env node
/**
 * @script cleanup-gate-tips
 * @version 0.1.0
 * @plugin devops
 * @description Records the local branch tips of the cleanup concept page being
 *   built into the cleanup gate's tmp state (#1273). The bridge's page
 *   confirmation ("Entfernen") only counts while the branch still sits on this
 *   tip; a moved tip asks again.
 *
 *   node cleanup-gate-tips.js --session <id> [--repo <dir>] [--version <page version>]
 *
 *   `--session` defaults to $CLAUDE_CODE_SESSION_ID / $CLAUDE_SESSION_ID.
 *   The first write per page version wins: a later run cannot re-pin a newer tip
 *   under a confirmation (`--version` starts a rebuilt page afresh).
 *   Prints `{"recorded": N}`; exit 1 without a session id or a readable repo.
 */
'use strict';

const { execFileSync } = require('child_process');

function listTips(repo) {
  const out = execFileSync('git', ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const tips = {};
  for (const line of out.split('\n')) {
    const i = line.lastIndexOf(' ');
    if (i > 0) tips[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return tips;
}

/** `{ remote: { branch: sha } }` of the remote-tracking refs (what a `push --delete` is compared with). */
function listRemoteTips(repo) {
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const remotes = git('remote').split('\n').map(r => r.trim()).filter(Boolean).sort((x, y) => y.length - x.length);
  const out = {};
  for (const line of git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/remotes').split('\n')) {
    const i = line.lastIndexOf(' ');
    if (i <= 0) continue;
    const name = line.slice(0, i);
    const remote = remotes.find(r => name.startsWith(`${r}/`));
    if (!remote || name.endsWith('/HEAD')) continue;
    (out[remote] = out[remote] || {})[name.slice(remote.length + 1)] = line.slice(i + 1).trim();
  }
  return out;
}

function main(argv, env = process.env) {
  const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const session = arg('session') || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || '';
  if (!session) { process.stderr.write('cleanup-gate-tips: no session id\n'); return 1; }
  let tips;
  try { tips = listTips(arg('repo') || process.cwd()); } catch { process.stderr.write('cleanup-gate-tips: cannot read the repo\n'); return 1; }
  const { recordPageTips } = require('../hooks/lib/cleanup-gate');
  const repo = arg('repo') || process.cwd();
  let top = null; let remoteTips = {};
  try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim(); } catch { /* unpinned: the gate asks */ }
  try { remoteTips = listRemoteTips(repo); } catch { /* local tips only */ }
  recordPageTips(session, tips, { repo: top, remoteTips, version: arg('version') });
  process.stdout.write(`${JSON.stringify({ recorded: Object.keys(tips).length })}\n`);
  return 0;
}

module.exports = { listTips, listRemoteTips, main };
if (require.main === module) process.exit(main(process.argv.slice(2)));
