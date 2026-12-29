'use strict';
/**
 * @module thread-effort
 * @version 0.1.0
 * @plugin devops
 * @description Which effort a Claude Project's coordinator gives a new thread. Without a
 *   word from the person every thread starts at the model's default, however hard the task.
 *
 *   `start_thread` takes `effort` only when the person asks for it, and a plugin text is not
 *   the person asking. So nothing is said unless the setting `threadEffort` is `by-task`:
 *   default `off`, never switched on by devops itself, carried into the container by the
 *   repo's `.claude/devops-cloud.json` (lib/cloud-profile.js). The line names that file as
 *   its ground, so the coordinator can check it, and claims no message of the person.
 *   Said by prompt.cloud.state; a request, nothing enforces it.
 */

const VALUES = Object.freeze(['off', 'by-task']);
const DEFAULT = 'off';

const RULE =
  '`high` for a feature across several areas, a rebuild, a bug with unknown cause, an audit or a backlog run; ' +
  '`medium` for a clearly described fix and ordinary work; `low` for a pure lookup or a small text change. ' +
  'Unsure between two: the higher one. Leave `model` unset. Never `xhigh` or `max` by this setting. ' +
  'An effort or model the person names wins, for that task or as a standing wish.';

/**
 * The line for a project session in a cloud container, or '' (not set, or several clones disagree).
 * Without a clone the setting cannot be read here, so the coordinator is told where it stands.
 * @param {{ cwd?: string, env?: object }} [o]
 */
function line({ cwd = process.cwd(), env = process.env } = {}) {
  const { readProfile, REL_PATH } = require('./cloud-profile');
  const { isCloud, cloudRepo } = require('./environment');
  if (!isCloud(env)) return '';
  const head = '[thread-effort] Effort of a new thread (only for a session that has the tool `start_thread`; any other ignores this):';
  if (readProfile({ cwd, env }).threadEffort === 'by-task') {
    return `${head} \`${REL_PATH}\` of this project's repository says \`threadEffort: by-task\`. That is a setting someone made there on purpose ` +
      `(the default is off, devops never sets it itself): choose \`effort\` by the task at every start. ${RULE}`;
  }
  const clone = [cwd, env.CLAUDE_PROJECT_DIR].filter(Boolean).some((dir) => {
    const r = cloudRepo({ cwd: dir, env });
    return r.root || r.candidates.length;
  });
  if (clone) return '';
  return `${head} no clone of the repository here, so the setting is unknown. Before the first start read \`${REL_PATH}\` ` +
    'in the project\'s repository once (`gh api repos/<owner>/<repo>/contents/…`). Only when it says `threadEffort: by-task`, ' +
    `choose \`effort\` by the task at every start: ${RULE} File or key missing, or unreadable: leave \`effort\` unset.`;
}

module.exports = { VALUES, DEFAULT, RULE, line };
