#!/usr/bin/env node
/**
 * @script thread-location
 * @version 0.5.0
 * @plugin devops
 * @description Where Claude Project threads start (hooks/lib/thread-location.js):
 *   the global value, the per-project exceptions, and the text block for the
 *   project instructions. The devops Home pane's Einstellungen tab reads
 *   `list --json` and writes with `set`.
 *
 *   Usage:
 *     node thread-location.js list [--json]
 *     node thread-location.js set <local-first|local-only|cloud-first|ask|inherit> [--project <chan_id>] [--json]
 *     node thread-location.js block [--project <chan_id>] [--json]
 *     node thread-location.js request [--project <chan_id>] [--json]
 *     node thread-location.js name <chan_id> <name…> [--json]
 *
 *   `request` prints the message a thread sends the coordinator so it writes the
 *   devops text and the location block into the project instructions itself.
 *
 *   `inherit` (only with --project) removes that project's exception.
 *   `block` prints the text for the value in effect. `name` gives a project the name the Home pane shows (the
 *   wake envelope carries only the id; without a name the project's own name from
 *   a thread's transcript, else the folder of its first local thread stands in).
 *   A name also puts a project on the list that never ran a thread here. Exit 0 on success, 1 on a usage or validation
 *   error, 126 when the feature `project-threads` is not on this channel.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../hooks/lib/thread-location');
const { featureAllowed } = require('../hooks/lib/features');
const { isCloud } = require('../hooks/lib/environment');
const { lost } = require('../hooks/lib/cloud-profile');

const LABELS = { 'local-first': 'Local first', 'local-only': 'Local only', 'cloud-first': 'Cloud first', ask: 'Ask each time' };

/** The ids devops has seen or the user named (+ names) from ~/.claude/devops-thread-seen.json. */
function seenProjects(o = {}) {
  try {
    require('../hooks/lib/thread-seen').resolveNames(o.home || os.homedir());
    const d = JSON.parse(fs.readFileSync(path.join(o.home || os.homedir(), '.claude', 'devops-thread-seen.json'), 'utf8'));
    const names = d && d.projectNames && typeof d.projectNames === 'object' ? d.projectNames : {};
    const ids = d && d.projects && typeof d.projects === 'object' ? Object.keys(d.projects) : [];
    return { ids: [...ids, ...Object.keys(names)], names };
  } catch {
    return { ids: [], names: {} };
  }
}

function listData(o = {}) {
  const stored = lib.read(o);
  const seen = seenProjects(o);
  const ids = [...new Set([...seen.ids, ...Object.keys(stored.projects)])].filter(lib.isProjectId);
  return {
    values: lib.VALUES.map((id) => ({ id, label: LABELS[id] })),
    default: lib.DEFAULT,
    global: stored.global,
    blockVersion: lib.BLOCK_VERSION,
    projects: ids.map((id) => {
      const e = lib.effective(id, o);
      return { id, name: typeof seen.names[id] === 'string' ? seen.names[id] : '', value: e.value, source: e.source };
    }),
  };
}

function setLocation(value, project, o = {}) {
  lib.set(value, { project }, o);
  return listData(o);
}

function blockData(project, o = {}) {
  const e = lib.effective(project, o);
  return { value: e.value, source: e.source, marker: lib.marker(e.value), block: lib.block(e.value, o) };
}

/**
 * Give a project its display name (the Home pane's per-project lines).
 * @throws {Error} malformed id or empty name
 */
function nameProject(project, name, o = {}) {
  if (!lib.isProjectId(project)) throw new Error(`malformed project id "${project}" — expected chan_<id>`);
  const seen = require('../hooks/lib/thread-seen');
  if (!seen.setProjectName(project, name, { home: o.home || os.homedir() })) throw new Error('the name is empty or could not be stored');
  return listData(o);
}

function fail(msg) {
  process.stderr.write(`[thread-location] ${msg}\n`);
  process.exit(1);
}

function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith('--') && a !== '--project'));
  let project;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project') {
      project = argv[++i];
      if (!project || project.startsWith('--')) fail('--project needs a project id (chan_…)');
    } else if (!argv[i].startsWith('--')) rest.push(argv[i]);
  }
  const [cmd, arg] = rest;
  const json = flags.has('--json');
  const out = (s) => process.stdout.write(s + '\n');
  try {
    if (cmd === 'list') {
      const d = listData();
      if (json) out(JSON.stringify(d));
      else {
        out(`thread location: ${d.global} (default ${d.default})\nvalues: ${d.values.map((v) => v.id).join(', ')}`);
        for (const p of d.projects) out(`${p.id}${p.name ? ` (${p.name})` : ''}: ${p.value} [${p.source}]`);
      }
    } else if (cmd === 'set') {
      if (!arg) fail(`usage: set <${[...lib.VALUES, lib.INHERIT].join('|')}> [--project <chan_id>] (valid values: ${lib.VALUES.join(', ')}; inherit only with --project)`);
      if (arg.toLowerCase() === lib.INHERIT && !project) fail(`"inherit" needs --project <chan_id>; valid global values: ${lib.VALUES.join(', ')}`);
      if (isCloud()) {
        if (project) fail(lost(`a per-project thread location (${project})`));
        const note = require('./cloud-profile').save(`threadLocation=${arg.toLowerCase()}`);
        out(json ? JSON.stringify({ ...listData(), note }) : note);
        return;
      }
      const d = setLocation(arg, project);
      if (json) out(JSON.stringify(d));
      else out(project ? `${project}: ${lib.effective(project).value}` : `threadLocation.default = ${d.global}`);
    } else if (cmd === 'block') {
      if (project && !lib.isProjectId(project)) fail(`malformed project id "${project}" — expected chan_<id>`);
      const d = blockData(project);
      if (!d.block) fail(`no text block for "${d.value}" in deep-knowledge/project-instructions-snippet.md`);
      if (json) out(JSON.stringify(d));
      else out(d.block);
    } else if (cmd === 'request') {
      if (project && !lib.isProjectId(project)) fail(`malformed project id "${project}" — expected chan_<id>`);
      const value = lib.effective(project).value;
      const msg = lib.coordinatorRequest(value);
      if (!msg) fail(`no devops text or block for "${value}" in deep-knowledge/project-instructions-snippet.md`);
      if (json) out(JSON.stringify({ value, stamp: lib.stamp(value), message: msg }));
      else out(msg);
    } else if (cmd === 'name') {
      // every word after the id, also one that starts with "--" (only a trailing --json is the flag)
      const words = argv.slice(argv.indexOf(arg) + 1);
      if (words[words.length - 1] === '--json') words.pop();
      const text = words.join(' ');
      if (!arg || !text) fail('usage: name <chan_id> <name…> [--json]');
      if (isCloud()) fail(lost('a project name'));
      const d = nameProject(arg, text);
      if (json) out(JSON.stringify(d));
      else out(`${arg}: ${(d.projects.find((p) => p.id === arg) || { name: text }).name}`);
    } else {
      fail('usage: list [--json] | set <value|inherit> [--project <chan_id>] [--json] | block [--project <chan_id>] [--json] | request [--project <chan_id>] [--json] | name <chan_id> <name…> [--json]');
    }
  } catch (e) {
    fail(e.message);
  }
}

if (require.main === module) {
  if (!featureAllowed('project-threads')) process.exit(126);
  main();
}

module.exports = { listData, setLocation, blockData, nameProject, seenProjects };
