#!/usr/bin/env node
/**
 * @script devops-setup
 * @version 0.1.0
 * @plugin devops
 * @description The writer behind the setup guide (skills/auto-setup). Run only
 *   AFTER the user answered the matching question — never silently.
 *     node devops-setup.js check
 *     node devops-setup.js language <de|en>
 *     node devops-setup.js quiet
 *     node devops-setup.js delegation <auto|ask|off> --global|--project
 *     node devops-setup.js changes <all|none|id,id…>   what devops may write by itself (lib/auto-changes.js)
 *   The API-credit keys go through devops-config.js, not here.
 *   In a cloud container ~/.claude is lost with the container: language and
 *   `--global` delegation go into the repo's .claude/devops-cloud.json (commit it),
 *   `--project` into the clone, `quiet` is refused.
 *   Exit 0 on success, 1 on a usage or write error (message on stderr).
 */

'use strict';

const path = require('path');
const setup = require('../hooks/lib/devops-setup');
const { isCloud, cloudRepo } = require('../hooks/lib/environment');
const { findRepoRoot } = require('../hooks/lib/project-root');

/** The clone a cloud write goes into; throws when none or several are possible. */
function cloneRoot(cwd, env) {
  const root = cloudRepo({ cwd, env }).root || findRepoRoot(cwd);
  if (!root) throw new Error('cloud session: run this inside the repository that should keep the setting');
  return root;
}

function run(argv, { env = process.env, cwd = process.cwd() } = {}) {
  const [cmd, arg] = argv;
  const cloud = isCloud(env);
  switch (cmd) {
    case 'check': return JSON.stringify(setup.checkPrereqs());
    case 'language': {
      if (cloud) return require('./cloud-profile').save(`language=${arg}`, { cwd, env });
      const r = setup.setLanguage(arg); return `language = ${r.value} (${r.file})`;
    }
    case 'quiet': {
      if (cloud) throw new Error('quiet is skipped in the cloud: the output style lives in ~/.claude, which is lost with the container');
      const r = setup.installQuiet(path.resolve(__dirname, '..'));
      const how = r.copied ? 'installed' : r.keptCustom ? 'kept your customized copy' : 'already installed';
      return `outputStyle = Quiet (${how}) — start a new session`;
    }
    case 'delegation': {
      const scope = argv.includes('--project') ? 'project' : argv.includes('--global') ? 'global' : null;
      if (!scope) throw new Error('delegation needs --global or --project');
      if (cloud && scope === 'global') {
        if (!setup.DELEGATION_MODES.includes(arg)) throw new Error(`mode must be one of: ${setup.DELEGATION_MODES.join(', ')}`);
        return require('./cloud-profile').save(`delegation=${arg}`, { cwd, env });
      }
      const r = setup.setDelegation(arg, { scope, cwd: cloud ? cloneRoot(cwd, env) : cwd });
      return `delegation = ${r.mode} (${r.file})`;
    }
    case 'changes': {
      if (cloud) throw new Error('changes is skipped in the cloud: a container has no settings of yours');
      const { IDS } = require('../hooks/lib/auto-changes');
      const yes = arg === 'all' ? IDS : arg === 'none' ? [] : String(arg || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!arg || yes.some((id) => !IDS.includes(id))) throw new Error(`changes needs all, none or a list of: ${IDS.join(', ')}`);
      const { setValue } = require('../hooks/lib/devops-config');
      for (const id of IDS) setValue(`autoChanges.${id}`, yes.includes(id) ? 'yes' : 'no', 'global', cwd);
      return IDS.map((id) => `${id} = ${yes.includes(id) ? 'yes' : 'no'}`).join('\n');
    }
    default:
      throw new Error('usage: devops-setup.js check | language <de|en> | quiet | delegation <auto|ask|off> --global|--project | changes <all|none|ids>');
  }
}

if (require.main === module) {
  try {
    process.stdout.write(run(process.argv.slice(2)) + '\n');
  } catch (e) {
    process.stderr.write(`devops-setup: ${e.message}\n`);
    process.exit(1);
  }
}

module.exports = { run };
