#!/usr/bin/env node
/**
 * @script backlog-scan
 * @version 0.1.0
 * @plugin devops
 * @description Counts the GitHub issues of one repo and decides whether the
 *   backlog piled up against its monthly norm (lib/backlog-metric.js). Writes
 *   or replaces that repo's entry in ~/.claude/backlog-report.json:
 *     { repos: [{ path, slug, at, open, avg30, days, opened30, closed30, due }] }
 *   path = the main checkout (worktrees match by path prefix, as in
 *   orphan-report.json). Two `gh issue list` calls (open issues, issues closed
 *   in the last 30 days); no other network, no writes besides the report.
 *   Started detached by ss.orphan.nudge when this repo's entry is older than
 *   6 h; read by the start nudge, the mod band and the completion card.
 *   A repo without a GitHub remote, without gh or with issues turned off gets
 *   an entry with `error` and due:false, so it is not retried on every start.
 *
 *   Usage: node scripts/backlog-scan.js [--repo <path>] [--report <file>] [--json]
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { backlogMetric, WINDOW_DAYS } = require('./lib/backlog-metric');
const { ghCommand } = require('./lib/gh');

const GH_TIMEOUT = 30_000;
const LIMIT = '1000';

function reportPath() {
  return process.env.DEVOPS_BACKLOG_REPORT || path.join(os.homedir(), '.claude', 'backlog-report.json');
}

function norm(p) {
  const n = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: GH_TIMEOUT, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The main checkout of the repo `cwd` belongs to (a worktree resolves to its main checkout). */
function mainCheckout(cwd) {
  try {
    const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd).trim();
    if (common && path.basename(common) === '.git') return path.dirname(common).replace(/\\/g, '/');
  } catch { /* not a repo or an old git */ }
  try {
    return run('git', ['rev-parse', '--show-toplevel'], cwd).trim().replace(/\\/g, '/');
  } catch {
    return '';
  }
}

/** One repo's entry; `gh` is injectable for tests. */
function scanRepo(repo, { now = Date.now(), gh = (args) => run(...ghCommand(args), repo) } = {}) {
  const at = new Date(now).toISOString();
  try {
    const slug = JSON.parse(gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner || '';
    const since = new Date(now - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    const open = JSON.parse(gh(['issue', 'list', '--state', 'open', '--limit', LIMIT, '--json', 'createdAt']));
    const closed = JSON.parse(gh(['issue', 'list', '--state', 'closed', '--search', `closed:>=${since}`, '--limit', LIMIT, '--json', 'createdAt,closedAt']));
    return { path: repo, slug, at, ...backlogMetric({ open, closed, now }) };
  } catch (e) {
    return { path: repo, at, due: false, error: String((e && e.message) || e).split('\n')[0].slice(0, 160) };
  }
}

function readReport(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    return r && Array.isArray(r.repos) ? r : { repos: [] };
  } catch {
    return { repos: [] };
  }
}

/** Replaces the entry of `entry.path`, atomically and under a lock: sessions of several repos scan at once. */
function writeEntry(file, entry) {
  const { withStateLock, writeJsonAtomic } = require('./burn-plan.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withStateLock(file, () => {
    const r = readReport(file);
    r.repos = r.repos.filter((x) => x && norm(x.path) !== norm(entry.path));
    r.repos.push(entry);
    writeJsonAtomic(file, r);
  });
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const repo = mainCheckout(arg('--repo') || process.cwd());
  if (!repo) process.exit(0);
  const entry = scanRepo(repo);
  writeEntry(arg('--report') || reportPath(), entry);
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(entry, null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { scanRepo, writeEntry, readReport, reportPath, mainCheckout };
