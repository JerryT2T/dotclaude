'use strict';
/**
 * @module devops-config
 * @version 0.4.0
 * @plugin devops
 * @description Plugin settings a user can change in plain words, per project
 *   or for every project on the machine.
 *
 *   The user tells Claude ("in diesem Projekt nie automatisch aufräumen",
 *   "Cleanup-Hinweis erst ab 80 Branches, überall") and Claude writes the
 *   value with `scripts/devops-config.js` — no skill involved;
 *   deep-knowledge/devops-config.md is the runbook. Only the keys in SCHEMA
 *   exist. Anything else is rejected, so a typo never silently changes nothing.
 *
 *   Resolution per key: project > global > default.
 *     project  <main-checkout>/.claude/devops-config.json — anchored at the
 *              MAIN checkout of the clone, so every worktree reads the same
 *              file (the copy the Desktop app seeds into a new worktree is
 *              never consulted). Per clone, never committed: it is listed in
 *              runtime-ignores.js, the managed block of the repo's
 *              .gitignore.
 *     global   ~/.claude/devops-config.json — every project on this machine.
 *
 *   Both files hold the same shape: { "<section>": { "<key>": value } }.
 *   Reads never throw: an unreadable or malformed file counts as absent. A
 *   hand-edited value in the wrong JSON type ("false", "80") is read the way
 *   `set` parses it — ignoring it fell back to the default, so
 *   `"autoClean": "false"` still cleaned. Anything unreadable falls through
 *   to the next layer.
 *   Pure fs — no git spawn (the main checkout is found via the `.git` file
 *   and `commondir` of a linked worktree).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findRepoRoot, samePath, gitCommonDir } = require('./project-root');

const FILE_NAME = 'devops-config.json';

/**
 * Every setting that exists. `min`/`max` bound integers; `doc` is the one-line
 * meaning `scripts/devops-config.js list` prints.
 */
const SCHEMA = Object.freeze({
  cleanup: Object.freeze({
    autoClean: Object.freeze({
      type: 'boolean', default: true,
      doc: 'After a successful ship, remove old leftovers that provably landed on their own (only once the age gate opens).',
    }),
    autoCleanGateDays: Object.freeze({
      type: 'integer', default: 3, min: 1, max: 3650,
      doc: 'The automatic cleanup only runs once a removable leftover is older than this many days.',
    }),
    autoCleanMinAgeDays: Object.freeze({
      type: 'integer', default: 3, min: 1, max: 3650,
      doc: 'The automatic cleanup removes leftovers older than this; younger ones only via the cleanup page.',
    }),
    autoCleanKeepNewest: Object.freeze({
      type: 'integer', default: 5, min: 0, max: 100000,
      doc: 'Keep at most this many landed leftovers; older ones beyond it go whatever their age (0 = off).',
    }),
    autoCleanMaxGB: Object.freeze({
      type: 'integer', default: 10, min: 0, max: 100000,
      doc: 'All worktrees together above this many GB: idle ones lose their build caches (node_modules, target, Unity Library), then landed session worktrees above it their checkout, oldest first; branches and work stay (0 = off).',
    }),
    remoteStaleDays: Object.freeze({
      type: 'integer', default: 14, min: 1, max: 3650,
      doc: 'Remote-only branches without any PR whose last commit is older than this many days are listed on the ship card (never deleted).',
    }),
    nudge: Object.freeze({
      type: 'boolean', default: true,
      doc: 'After a successful ship or promote, suggest the cleanup page when too much piles up.',
    }),
    nudgeThreshold: Object.freeze({
      type: 'integer', default: 50, min: 1, max: 100000,
      doc: 'Suggest the cleanup page when more than this many branches/worktrees lie around.',
    }),
    nudgeCooldownDays: Object.freeze({
      type: 'integer', default: 7, min: 0, max: 3650,
      doc: 'Days of silence after a suggestion (0 = suggest after every ship above the threshold).',
    }),
  }),
  // The user's own way of reading, the same in every project.
  card: Object.freeze({
    size: Object.freeze({
      type: 'enum', values: Object.freeze(['full', 'minimal']), default: 'full', globalOnly: true,
      doc: 'Completion card: "full" (default) = result, checks, budget and decision; "minimal" = title, a pointer to the chat text above, what waits for you, and the buttons. The answer is then written as chat text (for reading aloud). A card always ends the work. Also in the devops Home pane (Einstellungen).',
    }),
  }),
  // What devops writes by itself into files of the person (hooks/lib/auto-changes.js).
  autoChanges: Object.freeze(Object.fromEntries([
    ['permissions', 'Permission rule in ~/.claude/settings.json that lets Claude write its own concept files without asking.'],
    ['statusline', 'Status line in ~/.claude/settings.json, when none is set; it keeps the usage figures current.'],
    ['thinkingDisplay', 'Setting in ~/.claude/settings.json that shows Claude\'s texts in full instead of as a summary.'],
    ['gitignore', 'Managed block for Claude\'s runtime files in the .gitignore of a repo, and .claude/rules/devops.md in a new repo.'],
  ].map(([key, doc]) => [key, Object.freeze({
    type: 'enum', values: Object.freeze(['ask', 'yes', 'no']), default: 'ask', globalOnly: true,
    doc: `${doc} "yes" = made without a word, "no" = never, "ask" (no answer yet) = ${key === 'gitignore' ? 'offered, not made' : 'made and named once'}.`,
  })]))),
  concept: Object.freeze({
    roundAgent: Object.freeze({
      type: 'boolean', default: true,
      doc: 'auto-concept: write each follow-up round (2+) in a sub-agent, so the session context stays small over many rounds.',
    }),
    place: Object.freeze({
      type: 'enum', values: Object.freeze(['artifact', 'computer']), default: 'artifact', globalOnly: true,
      doc: 'Where a concept asked for in a Claude Project thread opens: "artifact" (default) = a page on claude.ai, also for the phone; "computer" = the live page in Edge on your computer, and the claude.ai page only when no computer is online. Outside a thread it is always the live page.',
    }),
  }),
  cloud: Object.freeze({
    rulesFile: Object.freeze({
      type: 'boolean', default: true,
      doc: 'Keep the managed .claude/rules/devops.md (branch, commit, ship and result rules for sessions without the plugin) in a repo: written by project setup in a new repo, added to the ship diff of an established one (scripts/cloud-rules.js).',
    }),
    autoUpdate: Object.freeze({
      type: 'boolean', default: true, globalOnly: true,
      doc: 'When the claude.ai copy of devops lags behind the installed plugin, the session starts the cloud update itself (once per version, one updater at a time) as part of a turn that runs anyway, instead of only telling you.',
    }),
  }),
  sessionEnd: Object.freeze({
    autosave: Object.freeze({
      type: 'enum', values: Object.freeze(['push', 'local', 'off']), default: 'local',
      doc: 'Session worktree with unsaved work and no open PR when a turn ends: "local" (default) = snapshot to a local parked/autosave/<name> branch, "push" = also push it (never force), "off" = nothing. Your branch, index and files are never touched.',
    }),
    autosaveWaitSeconds: Object.freeze({
      type: 'integer', default: 8, min: 1, max: 40,
      doc: 'How long the end of a turn waits for the autosave. A save that takes longer finishes in a background process; the turn ends with a one-line notice and the session must not be archived before it is done.',
    }),
  }),
  deployParity: Object.freeze({
    enabled: Object.freeze({
      type: 'boolean', default: true,
      doc: 'Before a ship merges, build the commit the way the deploy host will (clean checkout, fresh install).',
    }),
    timeoutSec: Object.freeze({
      type: 'integer', default: 600, min: 30, max: 7200,
      doc: 'Time budget in seconds for the deploy-parity install + build; running out reads as inconclusive, never as failed.',
    }),
  }),
  workspace: Object.freeze({
    ownWorktree: Object.freeze({
      type: 'boolean', default: false,
      doc: 'New work started in the main checkout goes straight into its own worktree, even when that checkout holds pending changes — no session-start question. Set automatically the first time a session of this project enters a worktree.',
    }),
  }),
  ship: Object.freeze({
    archiveAfterShip: Object.freeze({
      type: 'boolean', default: true,
      doc: 'Desktop app: archive the session right after the card of a successful, merged ship (never with keep or pending work).',
    }),
  }),
  learn: Object.freeze({
    crossRepoRoute: Object.freeze({
      type: 'enum', values: Object.freeze(['ask', 'issue', 'session']), default: 'ask',
      doc: 'A /do-learn rule that belongs in another repo with recent activity: "ask" (default) = ask where it goes, "issue" = file the issue there without asking, "session" = ask (new session / hand-off). Within one session the first answer is reused.',
    }),
  }),
  apiCredit: Object.freeze({
    enabled: Object.freeze({
      type: 'boolean', default: false, globalOnly: true,
      doc: 'Opt-in: read-only side work (sweeps, research, reviews, audits) runs on the Claude API credit of the linked Console org first (scripts/claude-api-agent.js, claude-api-safe.js), the plan as the fallback. Claude Code itself always stays on the plan.',
    }),
    webGuide: Object.freeze({
      type: 'boolean', default: false, globalOnly: true,
      doc: 'Opt-in: when apiCredit.enabled is on and no API key is stored, offer the one-time auto-guide through the Claude Console (workspace, spend limit, key).',
    }),
    contextEditing: Object.freeze({
      type: 'boolean', default: true,
      doc: 'Context editing in the API agent loop: clears old tool results beyond 100k prompt tokens (keep 3, clear at least 60k); falls back to off if the API rejects the beta. Env DEVOPS_API_CONTEXT_EDITING=0 disables.',
    }),
  }),
  // Machine-level opt-ins: a scheduled pure-node job, no model tokens. Global
  // only — a per-project value would mean nothing to a job that runs once per
  // machine.
  homeBackup: Object.freeze({
    enabled: Object.freeze({
      type: 'boolean', default: false, globalOnly: true,
      doc: 'Opt-in: a daily pure-node job commits the allowlisted part of ~/.claude to a private GitHub repo — only after a secret and private-data scan finds nothing (scripts/home-backup.js).',
    }),
    repo: Object.freeze({
      type: 'string', default: '', globalOnly: true, pattern: /^[A-Za-z0-9-]+\/(?!\.+$)[A-Za-z0-9._-]+$/,
      doc: 'The private backup repo as <owner>/<name>, e.g. Jerry0022/claude-home.',
    }),
    target: Object.freeze({
      type: 'enum', default: 'github', globalOnly: true, values: Object.freeze(['github', 'folder', 'rclone', 'command']),
      doc: 'Where the backup goes: github = the private repo, folder = a local/NAS/Google-Drive-for-Desktop folder, rclone = an rclone remote (Google Drive, OneDrive, S3, SFTP …), command = your own command.',
    }),
    path: Object.freeze({
      type: 'string', default: '', globalOnly: true,
      doc: 'target folder: the backup folder (local disk, NAS share, a synced Google Drive folder). One dated full copy per day lands in it.',
    }),
    remote: Object.freeze({
      type: 'string', default: '', globalOnly: true, pattern: /^[A-Za-z0-9_.-]+:[^\s]*$/,
      doc: 'target rclone: the rclone remote and folder, e.g. gdrive:claude-home-backup.',
    }),
    command: Object.freeze({
      type: 'string', default: '', globalOnly: true,
      doc: 'target command: a shell command that receives the snapshot folder in HOME_BACKUP_DIR (see deep-knowledge/home-backup.md).',
    }),
    keepDays: Object.freeze({
      type: 'integer', default: 14, min: 1, max: 365, globalOnly: true,
      doc: 'Versions kept: the newest state plus older ones, at most one per day, from this many different days; older ones are deleted automatically (after a successful delivery).',
    }),
    keepWeeks: Object.freeze({
      type: 'integer', default: 4, min: 0, max: 52, globalOnly: true,
      doc: 'Weekly anchors on top of keepDays: the first state of each of the last N ISO weeks is kept too. 0 = off.',
    }),
    onRoutineChange: Object.freeze({
      type: 'enum', default: 'ask', globalOnly: true, values: Object.freeze(['ask', 'auto', 'off']),
      doc: 'When a recurring routine is created or changed: ask = offer a backup once per session, auto = back up silently right away, off = only the daily run.',
    }),
    portalInventory: Object.freeze({
      type: 'boolean', default: true, globalOnly: true,
      doc: 'The backup run refreshes ~/.claude/key-portals.json/.md once a day: per project, which portals hold or issued a secret (GitHub Actions, Vercel, local env files, Windows credentials …) — never a value or a name (scripts/secret-inventory.js).',
    }),
    inventoryRoots: Object.freeze({
      type: 'list', default: Object.freeze([]), globalOnly: true,
      doc: 'Comma-separated folders whose repos the secret inventory scans (the folder and its direct children). Empty: wipWatch.roots, else every project Claude Code has worked in.',
    }),
  }),
  // Machine-wide: which browsers exist is a fact of the machine. The values
  // mirror SETTING_VALUES in ./browser-choice.js (a test keeps both in step).
  browser: Object.freeze({
    default: Object.freeze({
      type: 'enum', default: 'auto', globalOnly: true,
      values: Object.freeze(['auto', 'edge', 'chrome', 'firefox', 'brave', 'vivaldi', 'opera', 'in-app']),
      doc: 'Browser for the pages devops opens for you (concept pages, re-opened files, guides): auto = Edge when installed, else the first installed browser, else in-app; in-app = the Desktop app\'s browser pane. A browser that is not installed falls back like auto. Also in the devops Home pane (Einstellungen).',
    }),
  }),
  // Account-wide: a Claude Project belongs to the account, not to a repo. The
  // values mirror VALUES in ./thread-location.js (a test keeps both in step).
  threadLocation: Object.freeze({
    default: Object.freeze({
      type: 'enum', default: 'local-first', globalOnly: true,
      values: Object.freeze(['local-first', 'local-only', 'cloud-first', 'ask']),
      doc: 'Where Claude Project threads start: local-first = on your computer, a question only where the cloud pays off or the computer is offline; local-only = never in the cloud; cloud-first = in the cloud, on your computer what needs it; ask = ask each time. An unanswered question starts by the setting after 3 minutes. A request to the coordinator in the project instructions, not enforced. Also in the devops Home pane (Einstellungen).',
    }),
    projects: Object.freeze({
      type: 'list', default: Object.freeze([]), globalOnly: true,
      doc: 'Per-project exceptions to threadLocation.default: comma-separated chan_<id>=<value> entries (value as in threadLocation.default). Entries with an unknown value or a malformed id are ignored. Write with scripts/thread-location.js set <value> --project <id>.',
    }),
  }),
  // Same values as VALUES in ./thread-effort.js and the cloud profile (a test keeps them in step).
  threadEffort: Object.freeze({
    mode: Object.freeze({
      type: 'enum', default: 'by-task', globalOnly: true,
      values: Object.freeze(['off', 'by-task']),
      doc: 'Effort of a new Claude Project thread: by-task = the project chat is asked to choose high, medium or low by the task; off = the model default. The default needs no file; off reaches the project chat only through the repo (.claude/devops-cloud.json, scripts/cloud-profile.js write, then commit). A request, not enforced.',
    }),
  }),
  frustratedMode: Object.freeze({
    suggest: Object.freeze({
      type: 'boolean', default: true,
      doc: 'Let the prompt detector ask Claude to judge a stuck session and offer an analysis (channel-gated feature; see deep-knowledge/frustrated-mode.md where available).',
    }),
  }),
  shutdown: Object.freeze({
    busyProcesses: Object.freeze({
      type: 'list', default: Object.freeze([]), globalOnly: true,
      doc: 'Comma-separated process-name or command-line fragments (case-insensitive). While one runs, an autonomous run does not power the PC off (waits up to 6 h, then leaves it on). Lock files in %LOCALAPPDATA%\\dotclaude\\busy\\*.lock holding a live PID count too.',
    }),
  }),
  disk: Object.freeze({
    minFreeGB: Object.freeze({
      type: 'integer', default: 20, min: 0, max: 100000, globalOnly: true,
      doc: 'devops Home shows a line when a drive that holds projects has less than this many GB free, with what fills it (0 = off; scripts/disk-space.js).',
    }),
  }),
  wipWatch: Object.freeze({
    enabled: Object.freeze({
      type: 'boolean', default: false, globalOnly: true,
      doc: 'Opt-in: a weekly pure-node job looks for unlanded branches, dirty or broken worktrees and old stashes under the roots and notifies only when it finds something (scripts/wip-watch.js).',
    }),
    roots: Object.freeze({
      type: 'list', default: Object.freeze([]), globalOnly: true,
      doc: 'Comma-separated folders whose git repos the WIP watch scans (one level deep plus the folder itself). Empty: every project Claude Code has worked in.',
    }),
    day: Object.freeze({
      type: 'enum', default: 'sun', globalOnly: true, values: Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
      doc: 'Weekday of the weekly WIP-watch run.',
    }),
    discardAfterWeeks: Object.freeze({
      type: 'integer', default: 8, min: 1, max: 520, globalOnly: true,
      doc: 'A dirty worktree untouched for longer than this many weeks is suggested for discarding instead of securing.',
    }),
  }),
});

/** `section.key` for every setting, in SCHEMA order. */
function listKeys() {
  const out = [];
  for (const [section, keys] of Object.entries(SCHEMA)) {
    for (const key of Object.keys(keys)) out.push(`${section}.${key}`);
  }
  return out;
}

/**
 * The SCHEMA entry for `section.key`, or null.
 * @param {string} fullKey
 */
function specOf(fullKey) {
  if (typeof fullKey !== 'string') return null;
  const [section, key, extra] = fullKey.split('.');
  if (extra !== undefined || !section || !key) return null;
  const sec = Object.prototype.hasOwnProperty.call(SCHEMA, section) ? SCHEMA[section] : null;
  if (!sec || !Object.prototype.hasOwnProperty.call(sec, key)) return null;
  return { section, key, spec: sec[key] };
}

/** Is `value` valid for `spec`? */
function isValid(spec, value) {
  if (spec.type === 'boolean') return typeof value === 'boolean';
  if (spec.type === 'string') return typeof value === 'string' && (value === '' || !spec.pattern || spec.pattern.test(value));
  if (spec.type === 'enum') return typeof value === 'string' && spec.values.includes(value);
  if (spec.type === 'list') {
    return Array.isArray(value) && value.length > 0
      && value.every((v) => typeof v === 'string' && v.trim() !== '' && !v.includes(','));
  }
  if (spec.type === 'integer') {
    return Number.isInteger(value)
      && (spec.min === undefined || value >= spec.min)
      && (spec.max === undefined || value <= spec.max);
  }
  return false;
}

const TRUE_WORDS = ['true', 'on', 'yes', 'ja', 'an', '1'];
const FALSE_WORDS = ['false', 'off', 'no', 'nein', 'aus', '0'];

/**
 * `raw` as the typed value `spec` wants, or undefined: a valid value as is,
 * a string (or number) parsed the way `set` parses it, anything else
 * undefined.
 */
function readValue(spec, raw) {
  if (isValid(spec, raw)) return raw;
  if (spec.type === 'string') return typeof raw === 'string' && isValid(spec, raw.trim()) ? raw.trim() : undefined;
  if (spec.type === 'enum') {
    if (typeof raw !== 'string') return undefined;
    // the whole word first ("local"), then its 3-letter form ("Monday" → "mon")
    const word = raw.trim().toLowerCase();
    if (isValid(spec, word)) return word;
    const short = word.slice(0, 3);
    return isValid(spec, short) ? short : undefined;
  }
  if (spec.type === 'list') {
    if (typeof raw !== 'string') return undefined;
    const items = raw.split(',').map((v) => v.trim()).filter(Boolean);
    return isValid(spec, items) ? items : undefined;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const text = String(raw).trim().toLowerCase();
  let value;
  if (spec.type === 'boolean') {
    if (TRUE_WORDS.includes(text)) value = true;
    else if (FALSE_WORDS.includes(text)) value = false;
  } else if (spec.type === 'integer' && /^-?\d+$/.test(text)) {
    value = Number(text);
  }
  return value !== undefined && isValid(spec, value) ? value : undefined;
}

/**
 * Parse a CLI/user string into the typed value for `fullKey`.
 * @returns {boolean|number|string|string[]}
 * @throws {Error} unknown key or invalid value — the message names the fix
 */
function parseValue(fullKey, raw) {
  const hit = specOf(fullKey);
  if (!hit) throw new Error(`unknown setting "${fullKey}" — valid: ${listKeys().join(', ')}`);
  const { spec } = hit;
  const value = readValue(spec, raw);
  if (value === undefined) {
    const range = {
      integer: `an integer${spec.min !== undefined ? ` ≥ ${spec.min}` : ''}${spec.max !== undefined ? ` and ≤ ${spec.max}` : ''}`,
      string: spec.pattern ? `text matching ${spec.pattern}` : 'text',
      enum: `one of ${(spec.values || []).join(', ')}`,
      list: 'a comma-separated list of non-empty entries',
    }[spec.type] || 'true or false';
    throw new Error(`invalid value "${raw}" for ${fullKey} — expected ${range}`);
  }
  return value;
}

/**
 * The main checkout of the clone that contains `cwd` — for a linked worktree
 * the directory whose `.git` is the shared common dir. Falls back to the
 * enclosing work tree, and to `cwd` itself outside any repo. A repo rooted at
 * the home directory (dotfiles) never anchors project state (as projectRoot).
 * @param {string} [cwd]
 * @returns {string}
 */
function mainCheckoutRoot(cwd) {
  let start = path.resolve(cwd || process.cwd());
  let root = findRepoRoot(start);
  if (!root) {
    // Cloud container: the session starts above its only clone (lib/environment.js).
    root = require('./environment').cloudRepo({ cwd: start }).root;
    if (!root) return start;
    start = root;
  }
  try {
    if (samePath(root, os.homedir()) && !samePath(start, root)) return start;
  } catch { /* no home dir — keep the repo root */ }
  const common = gitCommonDir(root);
  return common && path.basename(common) === '.git' ? path.dirname(common) : root;
}

/**
 * Absolute paths of both config files for `cwd`.
 * @param {string} [cwd]
 * @param {{home?:string}} [opts]
 */
function configPaths(cwd, opts = {}) {
  const home = opts.home || os.homedir();
  return {
    project: path.join(mainCheckoutRoot(cwd), '.claude', FILE_NAME),
    global: path.join(home, '.claude', FILE_NAME),
  };
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Effective settings for `cwd`, with the layer each value came from.
 * @param {string} [cwd]
 * @param {{home?:string}} [opts]
 * @returns {{values:Object, sources:Object<string,'project'|'global'|'default'>, files:{project:string, global:string}}}
 */
function load(cwd, opts = {}) {
  const files = configPaths(cwd, opts);
  const layers = [['project', readJson(files.project)], ['global', readJson(files.global)]];
  const values = {};
  const sources = {};
  for (const [section, keys] of Object.entries(SCHEMA)) {
    values[section] = {};
    for (const [key, spec] of Object.entries(keys)) {
      let value = spec.default;
      let source = 'default';
      for (const [name, data] of layers) {
        if (spec.globalOnly && name === 'project') continue; // machine-wide: a committed project file must not set it
        const sec = data && data[section];
        const read = sec && typeof sec === 'object' ? readValue(spec, sec[key]) : undefined;
        if (read !== undefined) {
          value = read;
          source = name;
          break;
        }
      }
      values[section][key] = value;
      sources[`${section}.${key}`] = source;
    }
  }
  return { values, sources, files };
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** The file before a change to it: {} when there is none. A broken one throws, or every other setting in it would be gone. */
function readForWrite(file) {
  const data = readJson(file);
  if (!data && fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim()) {
    throw new Error(`${file} is not valid JSON, so nothing was changed: correct it first (a hand edit?)`);
  }
  return data || {};
}

/**
 * Store `raw` for `fullKey` in one layer.
 * @param {string} fullKey `section.key`
 * @param {*} raw string or already-typed value
 * @param {'project'|'global'} scope
 * @param {string} [cwd]
 * @param {{home?:string}} [opts]
 * @returns {{file:string, key:string, value:boolean|number}}
 * @throws {Error} unknown key, invalid value or scope
 */
function setValue(fullKey, raw, scope, cwd, opts = {}) {
  if (scope !== 'project' && scope !== 'global') throw new Error('scope must be "project" or "global"');
  const value = parseValue(fullKey, raw);
  const { section, key, spec } = specOf(fullKey);
  if (spec.globalOnly && scope !== 'global') throw new Error(`${fullKey} is machine-wide — use --global`);
  const file = configPaths(cwd, opts)[scope];
  const data = readForWrite(file);
  if (!data[section] || typeof data[section] !== 'object') data[section] = {};
  data[section][key] = value;
  writeJson(file, data);
  return { file, key: fullKey, value };
}

/**
 * Remove `fullKey` from one layer (the next layer or the default applies).
 * @returns {{file:string, key:string, removed:boolean}}
 */
function unsetValue(fullKey, scope, cwd, opts = {}) {
  if (scope !== 'project' && scope !== 'global') throw new Error('scope must be "project" or "global"');
  const hit = specOf(fullKey);
  if (!hit) throw new Error(`unknown setting "${fullKey}" — valid: ${listKeys().join(', ')}`);
  const file = configPaths(cwd, opts)[scope];
  const data = readForWrite(file);
  const sec = data && data[hit.section];
  if (!sec || !Object.prototype.hasOwnProperty.call(sec, hit.key)) return { file, key: fullKey, removed: false };
  delete sec[hit.key];
  if (Object.keys(sec).length === 0) delete data[hit.section];
  writeJson(file, data);
  return { file, key: fullKey, removed: true };
}

module.exports = {
  SCHEMA, FILE_NAME,
  listKeys, specOf, parseValue,
  mainCheckoutRoot, configPaths, load, setValue, unsetValue,
};
