#!/usr/bin/env node
/**
 * @hook prompt.cloud.state
 * @version 0.2.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Cloud container only (manifest `only: "cloud"`).
 *   1. A thread wakes up hours later while GitHub went on: the state of the branch's pull
 *      request is read again at a prompt (at most every 5 minutes) and said when it changed.
 *   2. An open task list (scripts/task-queue.js) of an earlier container is named once.
 *   3. The [budget] line once a usage reading is there, and again when the class or the
 *      ten-percent step of the week changed. Only the stored reading: a prompt never waits for a
 *      model call (lib/budget.js maybeRefreshUsage starts it detached).
 *   4. "devops status" → scripts/cloud-status.js.
 *   5. A project session: how much effort a new thread gets, unless the setting is off
 *      (lib/thread-effort.js). Once per session and again after a compaction. Here, not at the
 *      session start: that reply is at its size limit, one more line pushes the rules into a file.
 */

const path = require('path');

const EVERY_MS = 5 * 60 * 1000;
const STATUS = /^\s*devops[\s-]+(?:cloud[\s-]+)?status\s*[?.!]*\s*$/i;
const script = (name) => `node "${path.resolve(__dirname, '..', '..', 'scripts', name).replace(/\\/g, '/')}"`;

function prState(cwd, branch) {
  const { execFileSync } = require('child_process');
  const { ghCommand } = require('../../scripts/lib/gh');
  try {
    const [pr] = JSON.parse(execFileSync(...ghCommand(['pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,headRefOid']), {
      cwd, encoding: 'utf8', timeout: 6000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }));
    return pr || { state: 'none' };
  } catch { return null; } // unknown: nothing is said and nothing recorded
}

function usageLine(sessionId, S) {
  try {
    const B = require('../lib/budget');
    const b = B.readBudget({ sessionId });
    if (!b.fromCli || b.weeklyPct == null || b.announce) return null; // `announce`: prompt.knowledge.dispatch says it
    const FLAG = 'dotclaude-devops-cloud-usage';
    const key = `${b.cls}:${Math.floor(b.weeklyPct / 10)}`;
    const last = S.readSessionFile(FLAG, sessionId, { exact: true });
    if (last && last.content === key) return null;
    S.writeSessionFile(S.sessionFile(FLAG, sessionId), key);
    return B.budgetLine(b);
  } catch { return null; }
}

function effortLine(hook) {
  try {
    if (!require('../lib/environment').isProjectSession()) return null;
    const T = require('../lib/turn-state');
    const text = require('../lib/thread-effort').line({ cwd: hook.cwd });
    if (!text || T.get(hook.session_id, 'threadEffortSent') === text) return null;
    try { T.set(hook.session_id, 'threadEffortSent', text); } catch { /* it comes once more */ }
    return text;
  } catch { return null; }
}

function main(hook, { now = Date.now(), read = prState } = {}) {
  const S = require('../lib/session-id');
  const { git, isProtected } = require('../lib/wip-commit');
  const out = [];
  if (STATUS.test(String(hook.prompt || ''))) out.push(`[cloud-status] Run ${script('cloud-status.js')} --session ${hook.session_id} and give its five lines to the person unchanged.`);

  const cwd = hook.cwd;
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, { timeout: 2000 });
  if (branch && !isProtected(branch, cwd)) {
    const FLAG = 'dotclaude-devops-cloud-pr';
    let last = {};
    try { last = JSON.parse(S.readSessionFile(FLAG, hook.session_id, { exact: true }).content); } catch { /* start over */ }
    if (last.branch !== branch) last = {};
    if (!last.at || now - last.at >= EVERY_MS) {
      const pr = read(cwd, branch);
      if (pr) {
        const key = `${pr.number || ''}:${pr.state}`;
        if (last.key !== undefined ? last.key !== key : pr.state === 'MERGED' || pr.state === 'CLOSED') {
          out.push(pr.state === 'MERGED'
            ? `[cloud-state] On GitHub, PR #${pr.number} of ${branch} is MERGED. Whatever this thread remembered as open is outdated. New work starts from the default branch (same branch name, reset onto it), as a new PR.`
            : `[cloud-state] On GitHub, the pull request of ${branch} is now: ${pr.number ? `#${pr.number} ${pr.state}` : 'none'}. Go by this, not by the earlier turns.`);
        }
        S.writeSessionFile(S.sessionFile(FLAG, hook.session_id), JSON.stringify({ branch, key, at: now }));
      }
    }
  }

  const Q = require('../../scripts/task-queue');
  const q = Q.read(Q.fileFor(cwd));
  if (Q.isOpen(q, now)) {
    const FLAG = 'dotclaude-devops-cloud-queue';
    if (S.readSessionFile(FLAG, hook.session_id, { exact: true }) === null) {
      S.writeSessionFile(S.sessionFile(FLAG, hook.session_id), String(q.started));
      const left = q.tasks.filter((t) => t.state === 'open' || t.state === 'running').length;
      out.push(`[cloud-queue] A task list of this repo is open: ${left} left, until ${new Date(q.deadline).toISOString()}. It belongs to the thread that started it: go on with ${script('task-queue.js')} next only when the person asks for it or this thread started it.`);
    }
  }
  const usage = usageLine(hook.session_id, S);
  if (usage) out.push(usage);
  const effort = effortLine(hook);
  if (effort) out.push(effort);
  return out.length ? { context: out.join('\n') } : null;
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    if (require('../lib/environment').isCloud()) require('../lib/hook-input').runHook((h) => main(h), { event: 'UserPromptSubmit' });
  } catch { /* fail open */ }
}

module.exports = { main };
