#!/usr/bin/env node
'use strict';
/**
 * @script cloud-profile
 * @version 0.2.0
 * @plugin devops
 * @description Writes this computer's channel, delegation, language, thread location and thread effort into
 *   the repo (`.claude/devops-cloud.json`, hooks/lib/cloud-profile.js), so cloud threads of
 *   that repo behave like the computer. On request only, never by a hook.
 *
 *     show  [repo]   the committed profile and what this computer would write
 *     check [repo]   exit 1 when the file is missing or differs from this computer
 *     write [repo] [key=value …]   write it; `key=` leaves a key out
 *
 * In a cloud container `write` starts from the committed file, not from the container's own
 * (empty) settings, and only the given keys change.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../hooks/lib/cloud-profile');
const { projectRoot, findRepoRoot } = require('../hooks/lib/project-root');
const { isCloud, cloudRepo } = require('../hooks/lib/environment');

/** The values in effect on this computer; keys the user never set stay out (language) or carry their default. */
function localValues({ home = os.homedir(), root } = {}) {
  const features = require('../hooks/lib/features');
  const out = { channel: features.currentChannel({ home }) };
  // Machine-wide switch only: a project's own delegation.json is committed and reaches the cloud itself.
  out.delegation = require('../hooks/lib/delegation').readDelegation({ cwd: home, home, env: {} }).mode;
  const lang = require('../hooks/lib/locale').configuredLocale({ home });
  if (lang) out.language = lang;
  out.threadLocation = require('../hooks/lib/thread-location').read({ home, cwd: root }).global;
  // Only a value the person set: the default needs no file.
  const config = require('../hooks/lib/devops-config').load(root, { home });
  if (config.sources['threadEffort.mode'] === 'global') out.threadEffort = config.values.threadEffort.mode;
  if (config.sources['concept.place'] === 'global') out.conceptPlace = config.values.concept.place;
  return P.clean(out);
}

/** `key=value` arguments onto `values`; throws on an unknown key or value. */
function applyArgs(values, args) {
  const out = { ...values };
  for (const arg of args) {
    const [key, value = ''] = arg.split('=');
    if (!P.KEYS[key]) throw new Error(`unknown key "${key}", valid: ${Object.keys(P.KEYS).join(', ')}`);
    if (value === '') { delete out[key]; continue; }
    if (!P.KEYS[key].includes(value)) throw new Error(`invalid value "${value}" for ${key}, valid: ${P.KEYS[key].join(', ')}`);
    out[key] = value;
  }
  return out;
}

function main(argv, { home = os.homedir(), log = console.log, env = process.env, cwd = process.cwd() } = {}) {
  const [cmd = 'show', ...rest] = argv;
  // A cloud session starts in the folder above its clone.
  const repo = rest.find((a) => !a.includes('=')) || cloudRepo({ cwd, env }).root || cwd;
  if (!findRepoRoot(repo)) { log(`not a git repository: ${path.resolve(repo)}`); return 2; }
  const root = projectRoot(repo);
  const file = path.join(root, P.REL_PATH);
  const local = localValues({ home, root });
  if (cmd === 'show') {
    log(`committed: ${JSON.stringify(P.readFile(root))}\nthis computer: ${JSON.stringify(local)}`);
    return 0;
  }
  if (cmd === 'check') {
    const same = fs.existsSync(file) && P.render(P.readFile(root)) === P.render(local);
    log(same ? 'cloud profile is current' : `cloud profile is missing or differs: ${P.REL_PATH}`);
    return same ? 0 : 1;
  }
  if (cmd === 'write') {
    let text;
    const base = isCloud(env) ? P.readFile(root) : local;
    try { text = P.render(applyArgs(base, rest.filter((a) => a.includes('=')))); } catch (e) { log(e.message); return 2; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    log(`wrote ${file}\n${text}`);
    return 0;
  }
  log('usage: cloud-profile.js show|check|write [repo] [key=value …]');
  return 2;
}

/**
 * Cloud container: `key=value` (`key=` removes) into the clone's committed profile, for the
 * settings scripts. @returns {string} what to tell the person @throws {Error} no clone, bad value
 */
function save(pair, { cwd = process.cwd(), env = process.env } = {}) {
  const root = cloudRepo({ cwd, env }).root || findRepoRoot(cwd);
  if (!root) throw new Error('cloud session: run this inside the repository that should keep the setting');
  const out = [];
  if (main(['write', root, pair], { log: (s) => out.push(s), env }) !== 0) throw new Error(out.join('\n'));
  const file = path.join(root, P.REL_PATH);
  return pair.endsWith('=')
    ? `${pair.slice(0, -1)} removed from ${file} — commit it`
    : `${pair} written to ${file} — commit it (the container's ~/.claude is lost)`;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, localValues, applyArgs, save };
