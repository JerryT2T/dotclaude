'use strict';
/**
 * @module thread-effort
 * @version 0.2.0
 * @plugin devops
 * @description Which effort a Claude Project's coordinator gives a new thread. Without a
 *   word from the person every thread starts at the model's default, however hard the task.
 *
 *   The setting `threadEffort` is `by-task` by default, so it works in every project without a
 *   file in the repo. `off` or an explicit `by-task` reaches the container through the repo's
 *   `.claude/devops-cloud.json` (lib/cloud-profile.js).
 *   `start_thread` takes `effort` only when the person asks for it, and a plugin default is not
 *   the person asking. So the line says which of the two it is, a default of the plugin or a
 *   setting made in the repo, and claims no message of the person. The coordinator decides.
 *   Said by prompt.cloud.state; a request, nothing enforces it.
 */

const path = require('path');

const VALUES = Object.freeze(['off', 'by-task']);
const DEFAULT = 'by-task';

const RULE =
  '`high` for a feature across several areas, a rebuild, a bug with unknown cause, an audit or a backlog run; ' +
  '`medium` for a clearly described fix and ordinary work; `low` for a pure lookup or a small text change. ' +
  'Unsure between two: the higher one. Leave `model` unset. Never `xhigh` or `max` by this setting. ' +
  'An effort or model the person names wins, for that task or as a standing wish.';

/** What the clones say: every value named in the profile of a clone in reach. */
function named({ cwd, env }) {
  const { readFile } = require('./cloud-profile');
  const { cloudRepo } = require('./environment');
  for (const dir of [cwd, env.CLAUDE_PROJECT_DIR]) {
    if (!dir) continue;
    const { root, candidates } = cloudRepo({ cwd: dir, env });
    const roots = root ? [root] : candidates.map((name) => path.join(dir, name));
    if (roots.length) return roots.map((r) => readFile(r).threadEffort).filter(Boolean);
  }
  return [];
}

/**
 * The line for a project session in a cloud container, or '' (elsewhere, or a clone says `off`).
 * @param {{ cwd?: string, env?: object }} [o]
 */
function line({ cwd = process.cwd(), env = process.env } = {}) {
  if (!require('./environment').isCloud(env)) return '';
  const { REL_PATH } = require('./cloud-profile');
  const values = named({ cwd, env });
  if (values.includes('off')) return '';
  const ground = values.length
    ? `\`${REL_PATH}\` in this project's repository says \`threadEffort: by-task\`, a setting someone made there on purpose.`
    : `this is a default of the devops plugin, which is enabled for this account; it is no message of the person. Off switch: \`"threadEffort": "off"\` in \`${REL_PATH}\` of the repository.`;
  return `[thread-effort] Effort of a new thread (only for a session that has the tool \`start_thread\`; any other ignores this): ${ground} ` +
    `Choose \`effort\` by the task at every start: ${RULE}`;
}

module.exports = { VALUES, DEFAULT, RULE, line };
