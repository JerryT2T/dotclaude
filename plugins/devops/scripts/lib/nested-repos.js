'use strict';
/**
 * @module nested-repos
 * @plugin devops
 * @description Git repos nested inside ~/.claude (a cloned skill, `git init` in
 *   a folder) for home-backup.js. `git add` cannot take them — it aborts on one
 *   without a commit and records only a gitlink otherwise — so the backup leaves
 *   these folders out and reports what it takes to get them back.
 */

const fs = require('fs');
const path = require('path');

/** A `.git` file (worktree, submodule) or a `.git` directory with a HEAD. */
function isRepo(dir) {
  try {
    const st = fs.lstatSync(path.join(dir, '.git'));
    return st.isFile() || (st.isDirectory() && fs.existsSync(path.join(dir, '.git', 'HEAD')));
  } catch {
    return false;
  }
}

/**
 * Outermost nested repo folders among the paths git would add or already holds
 * (so ignore rules apply), sorted. `listed` is `ls-files --cached --others`
 * output: an untracked repo shows as `dir/`, a tracked folder by its files.
 * @returns {{path:string, olderCopy:boolean}[]}
 */
function findNestedRepos(root, listed, tracked) {
  const known = new Map();
  const found = new Set();
  for (const entry of listed) {
    const parts = entry.replace(/\/$/, '').split('/');
    for (let i = 1; i <= parts.length; i++) {
      const rel = parts.slice(0, i).join('/');
      if (!known.has(rel)) known.set(rel, isRepo(path.join(root, rel)));
      if (known.get(rel)) { found.add(rel); break; }
    }
  }
  return [...found].sort().map((rel) => ({ path: rel, olderCopy: tracked.some((f) => f.startsWith(`${rel}/`)) }));
}

/** Remote URL without user, password, query or fragment. */
function stripCredentials(url) {
  const v = String(url || '').trim();
  if (!v) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    try {
      const u = new URL(v);
      if (/^https?:$/.test(u.protocol)) u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      return u.toString();
    } catch {
      return '(URL nicht lesbar, siehe .git/config)';
    }
  }
  // scp form `user@host:path` keeps the user name; `user:password@…` does not
  return v.replace(/^[^/@]*:[^/]*@/, '');
}

/** Origin and the work that exists only in this folder. */
function describeRepo(run, root, repo) {
  const dir = path.join(root, repo.path);
  // the ceiling keeps a broken nested .git from answering with ~/.claude's own repo
  const git = (...args) => run('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: dir, env: { GIT_CEILING_DIRECTORIES: path.dirname(dir) },
  });
  const status = git('status', '--porcelain');
  if (status.status !== 0) return { ...repo, origin: null, readable: false };
  const origin = git('config', '--get', 'remote.origin.url');
  const tips = git('rev-parse', '--verify', '-q', 'HEAD').status === 0 ? ['HEAD', '--branches'] : ['--branches'];
  const count = (...args) => {
    const r = git('rev-list', '--count', ...args);
    return r.status === 0 ? Number(r.stdout.trim()) || 0 : 0;
  };
  const stash = git('stash', 'list');
  return {
    ...repo,
    origin: origin.status === 0 ? stripCredentials(origin.stdout) : null,
    readable: true,
    noCommit: count(...tips) === 0,
    unpushed: count(...tips, '--not', '--remotes'),
    uncommitted: status.stdout.split('\n').filter(Boolean).length,
    stashes: stash.status === 0 ? stash.stdout.split('\n').filter(Boolean).length : 0,
  };
}

/** One report line (German, like the rest of the report). */
function describeLine(r) {
  const origin = r.origin ? `origin: ${r.origin}` : 'kein origin, existiert nur auf diesem Rechner';
  const open = !r.readable ? ['Zustand nicht lesbar'] : [
    r.noCommit && 'noch kein Commit',
    r.unpushed && `${r.unpushed} ungepushte Commit(s)`,
    r.uncommitted && `${r.uncommitted} uncommittete Änderung(en)`,
    r.stashes && `${r.stashes} Stash(es)`,
  ].filter(Boolean);
  return [
    `${r.path}  eigenes Git-Repo, nicht gesichert — ${origin}`,
    ...(open.length ? [`nur lokal: ${open.join(', ')}`] : []),
    ...(r.olderCopy ? ['eine ältere Kopie im Backup bleibt unverändert'] : []),
  ].join('; ');
}

module.exports = { findNestedRepos, describeRepo, describeLine, stripCredentials };
