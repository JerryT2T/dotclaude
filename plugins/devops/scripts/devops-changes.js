#!/usr/bin/env node
'use strict';
/**
 * @script devops-changes
 * @version 0.1.0
 * @plugin devops
 * @description What devops has written into the person's files, and the way back (#1488).
 *     node devops-changes.js show [--cwd <repo>]
 *     node devops-changes.js undo <id|all> [--cwd <repo>]
 *   Found by content, so changes of older versions count too: the person's ~/.claude/settings.json, and
 *   .gitignore and git config of the repo at --cwd. `undo` also stores "no" (autoChanges.<id>), else the next
 *   session start would write it again. `merge.conflictstyle` was written by versions before this script and
 *   could as well be the person's own: `undo all` leaves it, only its own id removes it.
 *   Exit 0 on success, 1 on a usage or write error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { CHANGES, answer, readLog } = require('../hooks/lib/auto-changes');
const { BLOCK_START, removeBlock } = require('../hooks/lib/runtime-ignores');
const { findRepoRoot } = require('../hooks/lib/project-root');
const { writeFileAtomic } = require('../hooks/lib/atomic-write');
const { setValue } = require('../hooks/lib/devops-config');
const { KEY } = require('../hooks/session-start/ss.thinking.display');

const RULE = 'Edit(~/.claude/devops-concepts/**)';
const OWN_ID = 'conflictStyle';

const settingsFile = (home) => path.join(home, '.claude', 'settings.json');
function readSettings(home) {
  try { return JSON.parse(fs.readFileSync(settingsFile(home), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`${settingsFile(home)} cannot be read, nothing was changed: ${e.message}`);
  }
}
const ownLine = (s) => String((s.statusLine && s.statusLine.command) || '').includes('devops-statusline');
const git = (root, ...args) => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const ignoreText = (root) => { try { return fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); } catch { return ''; } };

/** @returns {{id:string, file:string, there:boolean, answer:string|null, at:string|null, what:string}[]} */
function inspect({ home = os.homedir(), cwd = process.cwd() } = {}) {
  const s = readSettings(home);
  const root = findRepoRoot(cwd);
  const log = readLog(home);
  const settings = settingsFile(home).replace(/\\/g, '/');
  const ignore = root && path.join(root, '.gitignore').replace(/\\/g, '/');
  const row = (id, file, there) => ({ id, file, there, answer: answer(id, { home }), at: (log.find((c) => c.id === id && c.file === file) || {}).at || null, what: CHANGES[id].de });
  const rows = [
    row('permissions', settings, Boolean(s.permissions && Array.isArray(s.permissions.allow) && s.permissions.allow.includes(RULE))),
    row('statusline', settings, ownLine(s)),
    row('thinkingDisplay', settings, Boolean(s.env && s.env[KEY] === '0')),
  ];
  if (root) {
    rows.push(row('gitignore', ignore, ignoreText(root).includes(BLOCK_START)));
    if (git(root, 'config', '--local', '--get', 'merge.conflictstyle') === 'diff3') {
      rows.push({ id: OWN_ID, file: `${root.replace(/\\/g, '/')} (git config)`, there: true, answer: null, at: null, what: 'merge.conflictstyle = diff3, von devops oder von dir' });
    }
  }
  return rows;
}

function takeBack(id, { home, cwd }) {
  const root = findRepoRoot(cwd);
  if (id === OWN_ID) { git(root, 'config', '--local', '--unset', 'merge.conflictstyle'); return; }
  if (id === 'gitignore') {
    const file = path.join(root, '.gitignore');
    const old = ignoreText(root);
    const next = removeBlock(old);
    fs.writeFileSync(file, old.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next);
    return;
  }
  const s = readSettings(home);
  if (id === 'permissions') s.permissions.allow = s.permissions.allow.filter((r) => r !== RULE);
  if (id === 'statusline') delete s.statusLine;
  if (id === 'thinkingDisplay') {
    delete s.env[KEY];
    if (!Object.keys(s.env).length) delete s.env;
  }
  writeFileAtomic(settingsFile(home), JSON.stringify(s, null, 2) + '\n');
}

/** @returns {string[]} the ids taken back; "no" is stored for every id asked for */
function undo(id, { home = os.homedir(), cwd = process.cwd() } = {}) {
  const ids = id === 'all' ? Object.keys(CHANGES) : [id];
  if (!ids.every((i) => CHANGES[i] || i === OWN_ID)) throw new Error(`unknown id "${id}", valid: all, ${[...Object.keys(CHANGES), OWN_ID].join(', ')}`);
  const there = inspect({ home, cwd }).filter((r) => r.there).map((r) => r.id);
  const done = [];
  const logged = new Set(readLog(home).map((c) => c.id));
  for (const i of ids) {
    if (CHANGES[i]) setValue(`autoChanges.${i}`, 'no', 'global', cwd, { home });
    // The switch for the full texts can be the person's own: "all" takes only a noted one, its own id always.
    if (i === 'thinkingDisplay' && id === 'all' && !logged.has(i)) continue;
    if (there.includes(i)) { takeBack(i, { home, cwd }); done.push(i); }
  }
  return done;
}

function main(argv, opts = {}) {
  const at = argv.indexOf('--cwd');
  const cwd = at >= 0 ? argv[at + 1] : opts.cwd || process.cwd();
  const o = { ...opts, cwd };
  if (argv[0] === 'show') {
    const said = { yes: 'erlaubt', no: 'abgelehnt', ask: 'noch nicht entschieden' };
    return inspect(o).map((r) => `${r.there ? '● eingetragen' : '○ nicht da'} · ${r.id} · ${r.what}\n  ${r.file}${r.at ? ` · seit ${r.at.slice(0, 10)}` : ''}${r.answer ? ` · ${said[r.answer]}` : ''}`).join('\n');
  }
  if (argv[0] === 'undo' && argv[1]) {
    const done = undo(argv[1], o);
    return done.length ? `zurückgenommen: ${done.join(', ')} (kommt nicht wieder)` : 'nichts davon war eingetragen; es kommt auch nicht mehr dazu';
  }
  throw new Error('usage: devops-changes.js show | undo <id|all> [--cwd <repo>]');
}

if (require.main === module) {
  try { process.stdout.write(main(process.argv.slice(2)) + '\n'); } catch (e) {
    process.stderr.write(`devops-changes: ${e.message}\n`);
    process.exit(1);
  }
}

module.exports = { inspect, undo, main };
