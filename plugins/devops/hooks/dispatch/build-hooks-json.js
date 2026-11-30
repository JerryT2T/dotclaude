#!/usr/bin/env node
'use strict';
/**
 * @module dispatch/build-hooks-json
 * @version 0.1.0
 * @plugin devops
 * @description Generates hooks/hooks.json from hooks/dispatch/manifest.json:
 *   one dispatcher entry per event (`node dispatch.js <Event>`), its matcher
 *   the union of the event's module matchers (omitted when any module matches
 *   everything), its timeout the event budget (largest module timeout) plus
 *   the dispatcher's headroom. Modules with `"dispatch": false` keep their own
 *   entry, exactly as in the manifest. The manifest's `modules` (function-hook
 *   modules, the engine's mod API) are copied as they stand. It also writes
 *   dispatch/lanes.json (dispatch/lanes.js: which modules may run in parallel).
 *
 *   CLI: node build-hooks-json.js          write hooks.json + lanes.json
 *        node build-hooks-json.js --check  exit 1 when either is stale
 */

const fs = require('fs');
const path = require('path');
const { unionMatcher } = require('./matcher');
const { computeLanes } = require('./lanes');
const { eventModules, FAST_DEFAULT_TIMEOUT_S } = require('./dispatch');

const HOOKS_JSON = path.join(__dirname, '..', 'hooks.json');
const MANIFEST = path.join(__dirname, 'manifest.json');
const LANES_JSON = path.join(__dirname, 'lanes.json');
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_TIMEOUT_S = 60;
const HEADROOM_S = 5;

/**
 * Fail-open entry (#922): when node is not installed the hook exits 0 with a
 * systemMessage instead of failing every tool call. POSIX-sh syntax (Claude
 * Code runs hook commands through Git Bash / sh).
 */
const NODE_MISSING_MSG = 'devops inactive: node/git missing';
function failOpen(command) {
  return `command -v node >/dev/null 2>&1 || { echo '{"systemMessage":"${NODE_MISSING_MSG}"}'; exit 0; }; ${command}`;
}

/**
 * #1268: a mid-session plugin update deletes the plugin dir a running session
 * still points at. Without dispatch.js the hook says so and exits 0, so it can
 * never block a tool call (not even on a guarded lane) - but only when $CLAUDE_PLUGIN_ROOT is set and its
 * parent directory exists. An empty or wrong root is a broken install: the guarded lane blocks as before.
 */
const UPDATED_MSG = 'devops was updated — restart the session';
function dispatchGone() {
  return `[ -f "\${CLAUDE_PLUGIN_ROOT}/hooks/dispatch/dispatch.js" ] || { [ -n "\${CLAUDE_PLUGIN_ROOT}" ] && [ -d "$(dirname "\${CLAUDE_PLUGIN_ROOT}")" ] && { echo '{"systemMessage":"${UPDATED_MSG}"}'; exit 0; }; }; `;
}

function dispatcherCommand(event, fast = false) {
  return failOpen(`${dispatchGone()}node "\${CLAUDE_PLUGIN_ROOT}/hooks/dispatch/dispatch.js" ${event}${fast ? ' --fast' : ''}`);
}

/**
 * The command of a guarded lane (one that runs a fail-closed guard): Claude
 * Code's `onFailure: "block"` (2.1.295) holds the call back when this command
 * cannot start, is killed at its timeout or ends with a code other than 0 or
 * 2. DEVOPS_GUARD_FAIL_OPEN (any value) is the way out for a broken
 * dispatcher: the shell then turns every such code into 0.
 */
function guardedCommand(event) {
  return failOpen(`${dispatchGone()}node "\${CLAUDE_PLUGIN_ROOT}/hooks/dispatch/dispatch.js" ${event} || { rc=$?; [ "$rc" != 2 ] && [ -n "$DEVOPS_GUARD_FAIL_OPEN" ] && exit 0; exit $rc; }`);
}

/** One dispatcher entry: the union of its modules' matchers, budget + headroom. */
function dispatcherEntry(event, mods, fast) {
  const budget = mods.reduce((m, d) => Math.max(m, d.timeout), 0);
  const guarded = !fast && mods.some((d) => d.onFailure === 'block');
  const hook = { type: 'command', command: guarded ? guardedCommand(event) : dispatcherCommand(event, fast), timeout: budget + HEADROOM_S };
  if (guarded) hook.onFailure = 'block';
  const entry = { hooks: [hook] };
  const matcher = unionMatcher(mods.map((d) => d.matcher));
  if (matcher) entry.matcher = matcher;
  return entry;
}

/** @returns {object} the hooks.json object */
function build(manifest) {
  const hooks = {};
  for (const [event, groups] of Object.entries(manifest.hooks || {})) {
    const dispatched = [];
    const fast = [];
    const separate = [];
    for (const g of groups) {
      const keep = (g.hooks || []).filter((h) => h.dispatch === false);
      if (keep.length) separate.push({ ...g, hooks: keep.map(({ dispatch: _dispatch, ...h }) => (typeof h.command === 'string' && h.command.startsWith('node ') ? { ...h, command: failOpen(h.command) } : h)) });
      for (const h of g.hooks || []) {
        if (h.dispatch === false) continue;
        const isFast = h.dispatch === 'fast';
        const timeout = typeof h.timeout === 'number' && h.timeout > 0 ? h.timeout : (isFast ? FAST_DEFAULT_TIMEOUT_S : DEFAULT_TIMEOUT_S);
        (isFast ? fast : dispatched).push({ matcher: g.matcher, timeout, onFailure: h.onFailure });
      }
    }
    const entries = [];
    if (dispatched.length) entries.push(dispatcherEntry(event, dispatched, false));
    if (fast.length) entries.push(dispatcherEntry(event, fast, true));
    entries.push(...separate);
    if (entries.length) hooks[event] = entries;
  }
  const out = { description: manifest.description, hooks };
  if (Array.isArray(manifest.modules) && manifest.modules.length) out.modules = manifest.modules.slice();
  return out;
}

/** hooks.json text: one hook object per line, like the hand-written file was. */
function serialize(obj) {
  const lines = ['{', `  "description": ${JSON.stringify(obj.description || '')},`, '  "hooks": {'];
  const events = Object.keys(obj.hooks);
  events.forEach((event, ei) => {
    lines.push(`    ${JSON.stringify(event)}: [`);
    obj.hooks[event].forEach((g, gi) => {
      lines.push('      {');
      const hs = g.hooks.map((h) => `          { ${Object.entries(h).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`);
      lines.push('        "hooks": [');
      lines.push(hs.join(',\n'));
      lines.push(`        ]${g.matcher !== undefined ? ',' : ''}`);
      if (g.matcher !== undefined) lines.push(`        "matcher": ${JSON.stringify(g.matcher)}`);
      lines.push(`      }${gi < obj.hooks[event].length - 1 ? ',' : ''}`);
    });
    lines.push(`    ]${ei < events.length - 1 ? ',' : ''}`);
  });
  if (Array.isArray(obj.modules) && obj.modules.length) {
    lines.push('  },', `  "modules": [${obj.modules.map((m) => JSON.stringify(m)).join(', ')}]`, '}', '');
  } else {
    lines.push('  }', '}', '');
  }
  return lines.join('\n');
}

function expectedText(manifestFile = MANIFEST) {
  return serialize(build(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))));
}

/** lanes.json text: per event the lanes, plus the pid-tmp writers behind them. */
function expectedLanesText(manifestFile = MANIFEST, pluginRoot = PLUGIN_ROOT) {
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const lanes = {};
  const writers = {};
  for (const event of Object.keys(manifest.hooks || {})) {
    for (const fast of [false, true]) {
      const mods = eventModules(manifest, event, pluginRoot).filter((m) => (fast ? m.fast : m.dispatch) && m.isolate !== 'process');
      if (!mods.length) continue;
      const r = computeLanes(mods, pluginRoot);
      lanes[fast ? `${event}:fast` : event] = r.lanes;
      for (const [name, ws] of Object.entries(r.writers)) if (ws.length) writers[name] = ws;
    }
  }
  const doc = {
    description: 'GENERATED by hooks/dispatch/build-hooks-json.js — do not edit. Modules in one lane run one after another; lanes run in parallel (see dispatch/lanes.js).',
    lanes,
    writers,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

if (require.main === module) {
  const files = [[HOOKS_JSON, expectedText()], [LANES_JSON, expectedLanesText()]];
  if (process.argv.includes('--check')) {
    let stale = false;
    for (const [file, want] of files) {
      let have = '';
      try { have = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing */ }
      if (have !== want) { stale = true; process.stderr.write(`${path.basename(file)} is stale\n`); }
    }
    if (stale) {
      process.stderr.write('run: node plugins/devops/hooks/dispatch/build-hooks-json.js\n');
      process.exit(1);
    }
    process.stdout.write('hooks.json and lanes.json are current\n');
  } else {
    for (const [file, want] of files) {
      fs.writeFileSync(file, want);
      process.stdout.write(`wrote ${file}\n`);
    }
  }
}

module.exports = {
  build, serialize, expectedText, expectedLanesText, dispatcherCommand, guardedCommand, failOpen, NODE_MISSING_MSG, HOOKS_JSON, LANES_JSON, MANIFEST, DEFAULT_TIMEOUT_S, HEADROOM_S,
};
