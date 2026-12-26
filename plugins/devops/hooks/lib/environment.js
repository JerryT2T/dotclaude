'use strict';
/**
 * @module environment
 * @version 0.1.0
 * @plugin devops
 * @description The one place that knows WHERE a session runs and, in a cloud
 *   container, which clone it works on.
 *
 *   A claude.ai cloud container differs from the person's computer in ways the
 *   hooks were not written for (observed in a real thread, 2026-12-26):
 *   - it belongs to ONE session: no other session shares the checkout, so the
 *     worktree rule has no reason there and `git switch` is safe;
 *   - the session starts in the folder ABOVE the clone (`/home/claude`), so a
 *     walk upwards from the payload's `cwd` finds no repository;
 *   - the home folder is new, its language setting is the image's, not the
 *     person's.
 *
 *   Everything here is a no-op outside a container: `isCloud()` is false on the
 *   person's computer, also for a local Claude Projects thread, and every
 *   caller then keeps the code path it had.
 */

const fs = require('fs');
const path = require('path');

/** @returns {boolean} the session runs in a claude.ai cloud container */
function isCloud(env = process.env) {
  return env.CLAUDE_CODE_REMOTE === 'true';
}

/** @returns {boolean} the session belongs to a Claude Project (a thread or its chat), known before the first prompt */
function isProjectSession(env = process.env) {
  return env.CLAUDE_CODE_PROJECTS_SESSION === '1' || env.CLAUDE_CODE_ENTRYPOINT === 'remote_projects';
}

/**
 * A Claude Projects thread in a cloud container: plain text reaches nobody, the
 * thread's tools do. Known by the session's environment or its thread mark.
 */
function isCloudThread(hook, env = process.env) {
  if (!isCloud(env)) return false;
  return isProjectSession(env) || Boolean(hook && require('./project-thread').isThread(hook));
}

/** The most entries of a folder that are looked at for clones. */
const MAX_ENTRIES = 500;

/** Names of the git checkouts directly in `dir`, sorted; never throws. */
function reposBelow(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .slice(0, MAX_ENTRIES)
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .filter((e) => fs.existsSync(path.join(dir, e.name, '.git')))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * The repository a cloud session works on. Order: the one that contains `cwd`, the one
 * that contains the touched `file`, the ONLY one directly below `cwd`. Several below and
 * no file: `root` is null and `candidates` names them, nothing is guessed. Outside a
 * container always `{ root: null }`.
 *
 * @param {{ cwd?: string, file?: string, env?: object }} o
 * @returns {{ root: string|null, source: 'cwd'|'file'|'below'|null, candidates: string[] }}
 */
function cloudRepo({ cwd, file, env = process.env } = {}) {
  const none = { root: null, source: null, candidates: [] };
  if (!isCloud(env) || typeof cwd !== 'string' || !cwd) return none;
  const { findRepoRoot } = require('./project-root');
  const own = findRepoRoot(cwd);
  if (own) return { root: own, source: 'cwd', candidates: [] };
  if (typeof file === 'string' && path.isAbsolute(file)) {
    const root = findRepoRoot(path.dirname(file));
    if (root) return { root, source: 'file', candidates: [] };
  }
  const names = reposBelow(cwd);
  if (names.length === 1) return { root: path.join(path.resolve(cwd), names[0]), source: 'below', candidates: names };
  return { root: null, source: null, candidates: names };
}

/** Tool input fields whose value is a path. */
const PATH_FIELDS = ['file_path', 'notebook_path', 'path'];

/**
 * A hook payload whose `cwd` is the repository the call is about. Unchanged (the same
 * object) on the person's computer, inside a repository, when no single repository is
 * found, and for a call whose own text depends on the real folder: a shell command, or a
 * relative path. The runtime's folder stays readable as `cwd_session`.
 */
function anchorPayload(payload, env = process.env) {
  if (!isCloud(env) || !payload || typeof payload !== 'object' || typeof payload.cwd !== 'string') return payload;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  if (typeof input.command === 'string') return payload;
  const paths = PATH_FIELDS.map((k) => input[k]).filter((v) => typeof v === 'string' && v);
  if (paths.some((p) => !path.isAbsolute(p))) return payload;
  const { root, source } = cloudRepo({ cwd: payload.cwd, file: paths[0], env });
  if (!root || source === 'cwd') return payload;
  return { ...payload, cwd: root, cwd_session: payload.cwd };
}

module.exports = { isCloud, isProjectSession, isCloudThread, reposBelow, cloudRepo, anchorPayload };
