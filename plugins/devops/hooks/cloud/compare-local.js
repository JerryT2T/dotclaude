#!/usr/bin/env node
'use strict';
/**
 * @script cloud/compare-local
 * @version 0.1.0
 * @plugin devops
 * @description Does this checkout's plugin still say the same as another checkout's on the
 *   person's computer? Runs one set of hook events (no CLAUDE_CODE_REMOTE) against both plugin
 *   trees in identical worlds and compares the replies byte for byte, paths and ids normalised.
 *   `node plugins/devops/hooks/cloud/compare-local.js <other checkout> [stable|alpha]` exits 1 on a
 *   difference. One channel per call lets two calls run side by side.
 */

const path = require('path');
const { createWorld, wake } = require('./cloud-sim');

const PROMPTS = ['ship it', 'bitte prüfe das und mach dann weiter', 'fix the devops plugin hook please', 'ja', wake('ship it'), wake('bitte prüfe das und mach weiter')];

function record(pluginRoot, channel) {
  const out = {};
  for (const where of ['repo', 'start', 'branch', 'worktree']) {
    const w = createWorld({ remote: false, pluginRoot, channel, files: { '.claude/delegation.json': '{"mode":"ask"}' } });
    try {
      const wt = path.join(w.repo, '.claude', 'worktrees', 'x');
      if (where === 'branch') w.git(w.repo, 'switch', '-q', '-c', 'feat/x');
      if (where === 'worktree') w.git(w.repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
      const opts = { cwd: where === 'start' ? w.start : where === 'worktree' ? wt : w.repo };
      const norm = (r) => [r.code, r.stdout, r.stderr].join('\n--\n')
        .split(w.base.replace(/\\/g, '/')).join('<base>').split(JSON.stringify(w.base).slice(1, -1)).join('<base>').split(w.base).join('<base>')
        .split(pluginRoot.replace(/\\/g, '/')).join('<plugin>').split(JSON.stringify(pluginRoot).slice(1, -1)).join('<plugin>').split(pluginRoot).join('<plugin>')
        .split(w.session).join('<session>').split(w.session.replace(/[^a-z0-9]/g, '').slice(0, 8)).join('<sid>')
        .replace(/start-[0-9a-f]{10}/g, 'start-<hash>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
      const put = (k, r) => { out[`${channel || 'stable'} ${where} ${k}`] = norm(r); };
      put('SessionStart', w.run('SessionStart', { source: 'startup' }, opts));
      PROMPTS.forEach((p, i) => put(`prompt ${i}`, w.prompt(p, opts)));
      put('edit main', w.edit(path.join(w.repo, 'README.md'), opts));
      put('edit outside', w.edit(path.join(w.start, 'x.md'), opts));
      put('commit', w.bash('git commit -m x', opts));
      put('commit -C', w.bash(`git -C "${w.repo}" commit -m x`, opts));
      put('gh pr create', w.bash('gh pr create --title x', opts));
      put('push force', w.bash('git push --force', opts));
      put('grep', w.run('PreToolUse', { tool_name: 'Grep', tool_input: { pattern: 'x' } }, { ...opts, fast: true }));
      put('skill', w.run('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'devops:do-ship' } }, opts));
      put('post edit', w.run('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(w.repo, 'README.md') }, tool_response: {} }, opts));
      put('far cron', w.run('PreToolUse', { tool_name: 'CronCreate', tool_input: { cron: '0 0 1 1 *', recurring: false, prompt: 'AUTONOMOUS_RESUME: x' } }, opts));
      put('devops status', w.prompt('devops status', opts));
      put('gh issue list', w.bash('gh issue list', opts));
      put('stop', w.run('Stop', { stop_hook_active: false }, opts));
      put('compact', w.run('SessionStart', { source: 'compact' }, opts));
    } finally { w.dispose(); }
  }
  return out;
}

function main() {
  const other = process.argv[2];
  if (!other) { console.error('usage: compare-local.js <other checkout> [stable|alpha]'); process.exit(2); }
  let bad = 0;
  let n = 0;
  const only = process.argv[3];
  for (const channel of only ? [only === 'stable' ? undefined : only] : [undefined, 'alpha']) {
    const a = record(path.join(path.resolve(other), 'plugins', 'devops'), channel);
    const b = record(path.resolve(__dirname, '..', '..'), channel);
    for (const k of Object.keys(a)) {
      n++;
      if (a[k] === b[k]) continue;
      bad++;
      const la = a[k].split('\n');
      const lb = b[k].split('\n');
      const i = la.findIndex((l, j) => l !== lb[j]);
      console.log(`DIFFERENT ${k}\n  - ${String(la[i]).slice(0, 600)}\n  + ${String(lb[i]).slice(0, 600)}`);
    }
  }
  console.log(`${n - bad} of ${n} replies identical`);
  process.exit(bad ? 1 : 0);
}

if (require.main === module) main();
