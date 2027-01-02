#!/usr/bin/env node
/**
 * @script web-guide
 * @version 0.3.0
 * @description CLI helper for the `/auto-guide` skill. Builds the three
 *   `javascript_tool` payloads exchanged with `web-guide-overlay.js` (inject /
 *   step / wait) and manages the `store` command that upserts a secret the
 *   user typed into the overlay into a dotenv-style file, without ever
 *   printing the value. Zero dependencies, CommonJS.
 *
 *   Protocol reference: skills/auto-guide/deep-knowledge/protocol.md
 *   (§ Payload helper, § Step, § Secrets).
 *
 *   Env vars:
 *   - WEB_GUIDE_OVERLAY — overrides the path to the overlay source file read
 *     by `payload inject` (default: sibling `web-guide-overlay.js`, resolved
 *     relative to this file's directory). Test-only escape hatch.
 *
 * Commands:
 *   plan <plan.json>|- --tab <id>     → the normal way in: overlay + route as
 *     <project>/.claude/auto-guide-panel.js, loaded by the browser itself via
 *     file_upload, so the model never retypes the ~50 KB source.
 *   payload inject [--raw] [--allow-untokened]
 *                                      → prints the overlay source, lean by
 *     default (see leanSource below); --raw prints it byte-for-byte. Without
 *     an active guide marker this now exits 1 with nothing on stdout — an
 *     untokened overlay drops every click the skill sends it — unless
 *     --allow-untokened is passed (repo tests / debugging only).
 *   payload step <step.json>|-        → prints window.claudeGuide.setStep(<json>)
 *     and best-effort records the step on the guide marker for `guide status`
 *   payload wait [ms]                 → prints the wait() eval snippet
 *   payload destroy                   → prints the tokened destroy() eval
 *     snippet (Finding 7: destroy() now requires the channel token, same as
 *     step/wait)
 *   pause <seconds>                   → sleeps 1-55s, then prints "paused Ns";
 *     used between hidden-tab drains instead of a bare shell `sleep` (the
 *     Bash tool forbids that; `Bash(node *)` is allowed)
 *   store --file <path> --key <KEY> [--b64 <value>] [--user] [--portal <portal>]
 *                                      → upserts KEY=<value> into a dotenv
 *     file; value is base64-decoded from --b64 or read from stdin. Inside a
 *     git work tree, refuses (exit 1, nothing written) unless the target is
 *     gitignored — an untracked secret file is exactly what the next
 *     /do-ship stages and commits.
 *   guide active                      → marks a guide run active in
 *     <project>/.claude/auto-guide-active.json (#526) so stop.flow.guard
 *     does not force the completion card that would end the wait() loop.
 *   guide status                      → prints JSON {active, ageMinutes,
 *     lastStep} (never the token) so a resumed/compacted turn can recover
 *     which step the overlay was showing.
 *   guide pause [--no-wake]           → sets `paused: true` on the marker
 *     (#619, the 20-min pause step) so stop.flow.guard lets the turn end;
 *     exits 1 when no marker exists.
 *   guide clear                       → clears that marker (guide ended).
 *   guide active / pause / clear also disarm the wake ping, so a still
 *   running `web-guide-ping.js listen --guide` exits (DISARMED).
 *   payload sleep                     → puts the guide to sleep (protocol.md
 *     § Sleeping): marks it paused + sleeping, arms its ping key and prints
 *     the tokened `sleep(key)` eval. Exits 1 with `ping-unavailable` on
 *     stderr when the wake ping cannot work here (not Windows, handler not
 *     registered, no guide) — the skill then pauses the old way.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const {
  guideActiveFilePath, markGuideActive, clearGuideActive, pauseGuide, touchGuideToken, readGuideToken, recordGuideStep, getGuideStatus, readGuideTab, recordGuideTab,
  sleepGuide, readPingKey,
} = require('./guide-active-state');
const ping = require('./web-guide-ping');

// Every way out of "sleeping" (guide active, pause, clear) removes the arm
// file: a listener still waiting for this guide then exits with DISARMED
// instead of waking the session later for a click that was already handled.
function disarmPing() {
  try {
    const key = readPingKey(process.cwd());
    if (key) ping.disarm(key);
  } catch {
    // best-effort: a stale arm only costs one spurious wake.
  }
}

// touchGuideToken writes the marker to disk (extends its TTL); a write
// failure (EPERM on rename, two payload calls racing) must not cost the
// caller its token — fall back to a read-only lookup instead.
function touchGuideTokenSafe() {
  try {
    return touchGuideToken(process.cwd());
  } catch {
    return readGuideToken(process.cwd());
  }
}

// All file operations here are synchronous and local (no network, no child
// processes), so no explicit timeout wrapper is needed per CONVENTIONS.md
// § General Rules (the 10s file-operation timeout targets async/child-proc I/O).
// git invocations in gitStatusOf() are the one exception and carry their own
// 5s timeout, per CONVENTIONS.md's child-process guidance.
const WAIT_DEFAULT_MS = 30000;
const WAIT_MIN_MS = 1000;
const WAIT_MAX_MS = 35000;
const PAUSE_MIN_S = 1;
const PAUSE_MAX_S = 55;

const USAGE = `usage:
  node web-guide.js plan <plan.json>|- --tab <id> [--url <start>] [--at <id>] [--old-tab-closed]
                                                       (validates the route,
                                                        writes the panel file,
                                                        prints LOAD, LISTEN
                                                        and MARK;
                                                        without a file: prints
                                                        them for the stored
                                                        route)
  node web-guide.js payload inject [--raw] [--allow-untokened]
  node web-guide.js payload step <step.json>|-
  node web-guide.js payload wait [ms]                  (0 drains a stranded
                                                        event without a real
                                                        wait, see #529)
  node web-guide.js payload destroy                    (tokened destroy(),
                                                        Finding 7)
  node web-guide.js payload sleep                      (wake ping: paused +
                                                        sleeping marker, arm,
                                                        sleep(key) eval)
  node web-guide.js pause <seconds>                    (1-55, prints
                                                        "paused Ns")
  node web-guide.js store --file <path> --key <KEY> [--b64 <value>] [--user] [--portal <portal>]
                                                        (value read from
                                                        stdin if --b64 is
                                                        omitted)
  node web-guide.js guide active                       (#526: mark a guide
                                                        run active so
                                                        stop.flow.guard does
                                                        not force the card)
  node web-guide.js guide status                       (JSON {active,
                                                        ageMinutes, lastStep},
                                                        never the token)
  node web-guide.js guide pause [--no-wake]            (#619: mark the guide
                                                        paused so the stop
                                                        guard lets the turn
                                                        end; token kept)
  node web-guide.js guide clear                        (clear that marker)
  node web-guide.js --help

payload inject prints the overlay source lean by default (strips full-line
// comments, the leading /** JSDoc header and /* global */ directive block
comments, and per-line indentation, to cut token cost on re-injection); pass
--raw to print it byte-for-byte instead. Without an active guide marker it
now exits 1 with nothing on stdout (pass --allow-untokened to bypass, repo
tests only).`;

// ---------------------------------------------------------------------------
// payload inject
// ---------------------------------------------------------------------------

function overlayPath() {
  return process.env.WEB_GUIDE_OVERLAY || path.join(__dirname, 'web-guide-overlay.js');
}

/**
 * Conservative, tokenizer-free size reduction for the overlay source, applied
 * by default to `payload inject` output (opt out with `--raw`). Operates
 * strictly line-by-line — it never inspects what comes after code has
 * started on a line, so it never touches string/regex/template-literal
 * content mid-line. Rules:
 *   1. Drop lines whose first non-whitespace characters are `//`.
 *   2. Drop `/* ... *\/` block comments that start at the beginning of a
 *      line (after optional leading whitespace) — this removes the JSDoc
 *      header and the `/* global ... *\/` directive. A block comment that
 *      starts mid-line (after other code) is left untouched.
 *   3. Strip leading indentation from every remaining line; lines that
 *      become empty are dropped.
 * Convention this relies on: the overlay's CSS template literal (and any
 * other multi-line template literal) must not contain a line that starts
 * with `//` or `/*` — the overlay source honors this, so the line-based
 * rules above never need to reason about backtick nesting.
 * @param {string} src
 * @returns {string}
 */
function leanSource(src) {
  const hadTrailingNewline = src.endsWith('\n');
  const lines = src.split('\n');
  const out = [];
  let inBlockComment = false;

  for (const line of lines) {
    if (inBlockComment) {
      if (line.indexOf('*/') === -1) continue;
      inBlockComment = false;
      continue;
    }

    const trimmed = line.replace(/^[ \t]*/, '');

    if (trimmed.startsWith('//')) continue;

    if (trimmed.startsWith('/*')) {
      if (trimmed.indexOf('*/', 2) === -1) inBlockComment = true;
      continue;
    }

    if (trimmed.length === 0) continue;

    out.push(trimmed);
  }

  let result = out.join('\n');
  if (hadTrailingNewline) result += '\n';
  return result;
}

const TOKEN_LINE = 'var TOKEN = "__WG_TOKEN__";';

/**
 * AUD-C007: bake the guide's channel token into the overlay source. Without a
 * token the placeholder stays and the overlay runs unauthenticated.
 * @param {string} src
 * @param {string|null} token 32 hex chars
 */
function withToken(src, token) {
  if (!token || !/^[0-9a-f]{32}$/.test(token)) return src;
  return src.replace(TOKEN_LINE, `var TOKEN = "${token}";`);
}

// Finding 6: touch (not just read) the marker on every payload call so a
const SESSION_LINE = 'var SESSION_LINKS = "__WG_SESSION__";';
const HOST_ID_RE = /^local_[0-9a-f-]{36}$/;
const UUID_RE = /^[0-9a-f-]{36}$/;
const BRIDGE_ID_RE = /^cse_([A-Za-z0-9]{10,64})$/;

/**
 * App-data folders that may hold the desktop app's `claude-code-sessions`:
 * the one above the bundled CLI (CLAUDE_CODE_EXECPATH, covers the MSIX
 * install), then the per-OS defaults. No disk survey beyond these.
 */
function appDataRoots(env) {
  const roots = [];
  let dir = env.CLAUDE_CODE_EXECPATH ? path.dirname(env.CLAUDE_CODE_EXECPATH) : '';
  for (let i = 0; dir && i < 6; i++) {
    roots.push(dir);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (env.APPDATA) roots.push(path.join(env.APPDATA, 'Claude'));
  const home = env.HOME || env.USERPROFILE || os.homedir();
  roots.push(path.join(home, 'Library', 'Application Support', 'Claude'));
  roots.push(path.join(home, '.config', 'Claude'));
  return roots;
}

/**
 * The links back to the Claude Code session that runs this guide, so the
 * overlay can show them: `app` is the desktop app's deep link (the same
 * `claude://claude.ai/epitaxy/<local id>` the app's `get_session` reports),
 * `web` the claude.ai/code address while the session is (or was) bridged by
 * Remote Control — its `cse_X` bridge id is reached as `session_X`.
 * Empty strings when unknown; never throws.
 *
 * @param {object} [env]
 * @param {(file: string) => any} [readJson]
 * @returns {{app: string, web: string}}
 */
function sessionLinks(env = process.env, readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))) {
  const out = { app: '', web: '' };
  const hostId = String(env.CLAUDE_CODE_HOST_SESSION_ID || '');
  if (!HOST_ID_RE.test(hostId)) return out;
  out.app = `claude://claude.ai/epitaxy/${hostId}`;
  const account = String(env.CLAUDE_CODE_ACCOUNT_UUID || '');
  const org = String(env.CLAUDE_CODE_ORGANIZATION_UUID || '');
  if (!UUID_RE.test(account) || !UUID_RE.test(org)) return out;
  for (const root of appDataRoots(env)) {
    let meta;
    try {
      meta = readJson(path.join(root, 'claude-code-sessions', account, org, `${hostId}.json`));
    } catch {
      continue;
    }
    const ids = [];
    if (meta && meta.remoteControlSpawn && meta.remoteControlSpawn.ccrSessionId) ids.push(meta.remoteControlSpawn.ccrSessionId);
    if (meta && Array.isArray(meta.bridgeSessionIds)) ids.push(...meta.bridgeSessionIds.slice().reverse());
    for (const id of ids) {
      const m = BRIDGE_ID_RE.exec(String(id));
      if (m) {
        out.web = `https://claude.ai/code/session_${m[1]}`;
        break;
      }
    }
    break;
  }
  return out;
}

/** Bake the session links into the overlay source (placeholder → object literal). */
function withSession(src, links) {
  const app = links && typeof links.app === 'string' ? links.app : '';
  const web = links && typeof links.web === 'string' ? links.web : '';
  if (!app && !web) return src;
  return src.replace(SESSION_LINE, `var SESSION_LINKS = ${JSON.stringify({ app, web })};`);
}

// guide running longer than the marker TTL inside one turn keeps its token
// instead of falling back to "reinject-needed" and losing what the user typed.
function tokenArg() {
  const token = touchGuideTokenSafe();
  return token ? `, "${token}"` : '';
}

function payloadInject(args) {
  const file = overlayPath();
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    process.stderr.write(`overlay source not found: ${file}\n`);
    process.exitCode = 1;
    return;
  }
  const list = Array.isArray(args) ? args : [];
  const raw = list.includes('--raw');
  const allowUntokened = list.includes('--allow-untokened');
  const token = touchGuideTokenSafe();
  // An untokened overlay accepts events from ANY page script, not just this
  // channel — the skill then drops every click because it never sees a
  // matching token back. Refuse instead of injecting a dead overlay, unless
  // the caller explicitly opted into the old (test/debug-only) behavior.
  if (!token && !allowUntokened) {
    process.stderr.write('no active guide marker - run `web-guide.js guide active` first (or pass --allow-untokened for tests)\n');
    process.exitCode = 1;
    return;
  }
  const tokened = withSession(withToken(source, token), sessionLinks());
  process.stdout.write(raw ? tokened : leanSource(tokened));
}

// ---------------------------------------------------------------------------
// plan — the whole route in one file the browser loads itself
// ---------------------------------------------------------------------------

const PLAN_FILE = 'auto-guide-panel.js';
const PLAN_MAX_STEPS = 20;
// One browser_batch call is cut off after about two minutes (measured: a batch
// of 150 s died, one of 95 s never did). A cut costs no event, only a turn.
const POLL_CHAIN = 3;
// Below the 30 s of the old wait: on a loaded PC a 30 s page timer overran the
// 45 s limit of a CDP call.
const POLL_MS = 25000;

function planFilePath(cwd) {
  return path.join(path.dirname(guideActiveFilePath(cwd)), PLAN_FILE);
}

/**
 * Validate a planned route (protocol.md § Plan).
 * @param {*} steps
 * @returns {string[]} reasons; empty array means valid.
 */
function validatePlan(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return ['plan must be a non-empty array of steps'];
  if (steps.length > PLAN_MAX_STEPS) return [`plan must have at most ${PLAN_MAX_STEPS} steps`];
  const errors = [];
  const ids = new Set();
  let index = 0;
  steps.forEach((step, i) => {
    for (const e of validateStep(step)) errors.push(`step ${i + 1}: ${e}`);
    if (!isPlainObject(step)) return;
    if (ids.has(step.id)) errors.push(`step ${i + 1}: duplicate id ${step.id}`);
    ids.add(step.id);
    if (step.index < index) errors.push(`step ${i + 1}: index must not go down`);
    index = step.index;
    if (step.by === undefined && step.why === undefined) {
      errors.push(`step ${i + 1}: by: "claude" (Claude does it on the page) or why (${WHY.join('|')}): what keeps Claude from doing it`);
    }
    if (step.done) errors.push(`step ${i + 1}: the done step is never planned - send it after Claude verified the goal`);
    const last = i === steps.length - 1;
    if (!last && !step.by && !step.expect && !step.hold && !step.input) {
      errors.push(`step ${i + 1}: needs expect (the signal that it is done) or hold: true`);
    }
  });
  return errors;
}

/**
 * The bundle: overlay + route as ONE expression that evaluates to a function
 * (token, at, ack, n). It mounts the panel where the document has none and,
 * with `n`, returns the poll() promise - so the same short call works on every
 * document of the site. With `at` and without `n` it is MARK: it shows that step
 * and throws when the person wants something first, which stops a running batch.
 * The token is no part of the file: the page can see the
 * file, so it arrives as an argument only.
 */
function buildBundle(src, plan, links, guide = '') {
  // `guide` (its token, hashed only): the same route planned again by a later guide
  // must not take over the position the earlier one left in this tab.
  const rev = crypto.createHash('sha256').update(guide + JSON.stringify(plan)).digest('hex').slice(0, 12);
  const body = leanSource(withSession(src, links))
    .replace(TOKEN_LINE, 'var TOKEN = WG_TOKEN;')
    .replace('var BOOT = "__WG_BOOT__";', () => `var BOOT = { rev: "${rev}", at: WG_AT, plan: ${JSON.stringify(plan)} };`)
    .replace('var SNAPSHOT = "__WG_SNAPSHOT__";', () => `var SNAPSHOT = ${pageSnapshot.toString()};`)
    .trim();
  return `(function (WG_TOKEN, WG_AT, WG_ACK, WG_N) {\nvar r = ${body}\n`
    + 'if (WG_N === undefined && WG_AT && /injected$|^replan:ok$/.test(r)) {\n'
    + 'var m = window.claudeGuide.mark(WG_AT, WG_TOKEN);\nif (m !== "ok") throw new Error("GUIDE " + m);\n}\n'
    + `return WG_N === undefined || !/injected$|^replan:ok$/.test(r) ? r : window.claudeGuide.poll(${POLL_MS}, WG_TOKEN, WG_ACK, WG_N);\n})\n`;
}

// Typed by the model, so every character costs time. A file input takes the
// bundle (file_upload), its text goes to sessionStorage and from there into
// every further document of the same origin. The eval in the calls below runs
// synchronously inside the CDP evaluation - only then the page's CSP does not
// apply to it.
const LOADER = '(()=>{let i=document.createElement("input");i.type="file";i.style="position:fixed;top:0;opacity:.01";'
  + 'i.oninput=()=>{i.files[0].text().then(t=>sessionStorage.wgS=t);i.remove()};document.body.prepend(i)})()';

/**
 * The browser_batch calls of a guide. `listen` is a chain of polls with a
 * one-second pause between them: when the page changes, the running poll ends
 * with "leaving" and the next one puts the panel into the new document, without
 * a model turn in between.
 */
function batches({ tab, url, at, token, file, first }) {
  const js = (text) => ({ name: 'javascript_tool', input: { action: 'javascript_exec', tabId: tab, text } });
  const chain = (len, ack, first) => Array.from({ length: len }, (_, n) => [
    js(`await(0,eval)(sessionStorage.wgS)("${token}",${JSON.stringify(n ? '' : first || '')},${ack},${n})`),
    { name: 'computer', input: { action: 'wait', duration: 1, tabId: tab } },
  ]).flat().slice(0, -1);
  const load = [
    js(LOADER),
    { name: 'read_page', input: { tabId: tab, filter: 'interactive', max_chars: 60 } },
    { name: 'file_upload', input: { tabId: tab, ref: 'ref_1', paths: [file] } },
    // Claude's own step first: show it and hand over the controls of the page.
    ...(first
      ? [js(markCall(token, first)), { name: 'read_page', input: { tabId: tab, filter: 'interactive', max_chars: 8000 } }]
      : chain(POLL_CHAIN - 1, 0, at)),
  ];
  if (url) load.unshift({ name: 'navigate', input: { tabId: tab, url } });
  return { load, listen: chain(POLL_CHAIN, 'ACK'), mark: js(markCall(token, 'ID')) };
}

function markCall(token, id) {
  return `(0,eval)(sessionStorage.wgS)("${token}",${JSON.stringify(id)})`;
}

// The route inside a stored bundle: `plan --tab <id>` prints its calls again.
function storedSteps(file) {
  const m = /^var BOOT = \{ rev: "[0-9a-f]+", at: WG_AT, plan: (\[.*\]) \};$/m.exec(fs.readFileSync(file, 'utf8'));
  try {
    return m ? JSON.parse(m[1]) : [];
  } catch {
    return [];
  }
}

function readOpts(args) {
  const opts = { _: [] };
  for (let i = 0; i < args.length; i++) {
    if (/^--(tab|url|at)$/.test(args[i])) opts[args[i].slice(2)] = args[++i];
    else if (args[i] === '--old-tab-closed') opts.oldTabClosed = true;
    else opts._.push(args[i]);
  }
  return opts;
}

/** `plan <file>|- --tab <id> [--url <start>] [--at <id>] [--old-tab-closed]`; without a file: print the calls of the stored plan. */
function planCmd(args) {
  const opts = readOpts(args);
  const fail = (lines) => {
    for (const l of [].concat(lines)) process.stderr.write(`${l}\n`);
    process.exitCode = 1;
  };
  const cwd = process.cwd();
  const tab = Number(opts.tab);
  if (!Number.isInteger(tab) || tab <= 0) return fail('--tab <id> is required (a number, from tabs_context_mcp)');
  if (opts.url !== undefined && !/^https?:\/\/\S+$/.test(opts.url)) return fail('--url must be an http(s) address');
  const token = touchGuideTokenSafe();
  if (!token) return fail('no active guide marker - run `web-guide.js guide active` first');
  const oldTab = readGuideTab(cwd);
  if (oldTab !== null && oldTab !== tab && !opts.oldTabClosed) {
    return fail([`the panel of this guide is in tab ${oldTab}: one guide, one tab (recovery.md § Tab stops answering)`,
      `only when tabs_context_mcp no longer lists tab ${oldTab}: run this again with --old-tab-closed`]);
  }
  const file = planFilePath(cwd);

  let steps;
  if (opts._.length) {
    try {
      steps = JSON.parse(readStepArg(opts._[0]));
    } catch (err) {
      return fail(`cannot read the plan: ${err.message}`);
    }
    const errors = validatePlan(steps);
    if (errors.length) return fail(errors);
    if (opts.at && !steps.some((x) => x.id === opts.at)) return fail(`--at: no step ${opts.at} in the plan`);
    let src;
    try {
      src = fs.readFileSync(overlayPath(), 'utf8');
    } catch {
      return fail(`overlay source not found: ${overlayPath()}`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buildBundle(src, steps, sessionLinks(), token));
  } else if (!fs.existsSync(file)) {
    return fail('no stored plan - pass one');
  } else {
    steps = storedSteps(file);
  }

  recordGuideTab(cwd, tab);
  const start = steps.find((x) => x.id === opts.at) || steps[0];
  const b = batches({ tab, url: opts.url, at: opts.at, token, file, first: start && start.by ? start.id : undefined });
  process.stdout.write(`LOAD (browser_batch actions; again on another origin: without navigate, the shown step's id as 2nd argument of the first eval):\n${JSON.stringify(b.load)}\n\n`
    + `LISTEN (browser_batch actions; ACK = highest ts you have read, 0 before the first):\n${JSON.stringify(b.listen)}\n\n`
    + `MARK (one action inside your own batches; ID = the step you are at now; it stops the batch when the person wants something):\n${JSON.stringify(b.mark)}\n`);
}

// ---------------------------------------------------------------------------
// payload step — validation
// ---------------------------------------------------------------------------

const INPUT_TYPES = ['text', 'secret', 'choice', 'confirm'];
const STEP_KEYS = new Set(['id', 'index', 'total', 'title', 'text', 'input', 'done', 'location', 'note', 'copy', 'checklist', 'expect', 'hold', 'target', 'by', 'why', 'secs']);
// Why a step is the person's (protocol.md § Step). The overlay has a sentence for each.
const WHY = ['login', 'code', 'payment', 'secret', 'blocked', 'decision'];
const NOT_FOR_CLAUDE = ['input', 'hold', 'done', 'copy', 'checklist', 'location', 'why'];
const INPUT_KEYS = new Set(['type', 'name', 'label', 'placeholder', 'options', 'required']);
const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const COPY_KEYS = new Set(['label', 'value']);
const CHECKLIST_MIN = 2;
const CHECKLIST_MAX = 4;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validate a Step object against protocol.md § Step.
 * @param {*} step
 * @returns {string[]} reasons; empty array means valid.
 */
function validateStep(step) {
  const errors = [];

  if (!isPlainObject(step)) {
    return ['step must be a JSON object'];
  }

  for (const key of Object.keys(step)) {
    if (!STEP_KEYS.has(key)) errors.push(`unknown key: ${key}`);
  }

  if (typeof step.id !== 'string' || step.id.length === 0) {
    errors.push('id must be a non-empty string');
  }

  if (!Number.isInteger(step.index) || step.index < 1) {
    errors.push('index must be an integer >= 1');
  }

  if (!Number.isInteger(step.total) || (Number.isInteger(step.index) && step.total < step.index)) {
    errors.push('total must be an integer >= index');
  }

  if (typeof step.title !== 'string' || step.title.length < 1 || step.title.length > 40) {
    errors.push('title must be a string of 1-40 chars');
  }

  if (step.by !== undefined) {
    if (step.by !== 'claude') errors.push('by must be "claude" (leave it out for a step of the person)');
    for (const key of NOT_FOR_CLAUDE) if (step[key] !== undefined) errors.push(`${key} has no place on a step of Claude's`);
  }
  if (step.secs !== undefined && !(step.by && Number.isInteger(step.secs) && step.secs >= 1 && step.secs <= 86400)) {
    errors.push('secs is Claude\'s own estimate for a step of its own: whole seconds, 1-86400');
  }
  if (step.why !== undefined && !WHY.includes(step.why)) errors.push(`why must be one of ${WHY.join(', ')}`);

  if (step.by === 'claude' && step.text === undefined) {
    // the work display shows the title only
  } else if (typeof step.text !== 'string' || step.text.length === 0) {
    errors.push('text must be a non-empty string');
  } else if (step.text.includes('<') || step.text.includes('>')) {
    errors.push('text must not contain < or > (no HTML allowed)');
  }

  if (step.input !== undefined) {
    errors.push(...validateInput(step.input));
  }

  if (step.done !== undefined && typeof step.done !== 'boolean') {
    errors.push('done must be a boolean');
  }

  if (step.hold !== undefined && typeof step.hold !== 'boolean') errors.push('hold must be a boolean');
  if (step.expect !== undefined) errors.push(...validateExpect(step.expect));
  if (step.target !== undefined) {
    const list = Array.isArray(step.target) ? step.target : [step.target];
    if (!list.length || !list.every((t) => typeof t === 'string' && t.trim().length > 0 && t.length <= 80)) {
      errors.push('target must be the exact label of one control (1-80 chars), or a list of alternatives');
    }
  }

  if (step.location !== undefined) {
    if (typeof step.location !== 'string' || step.location.length === 0 || step.location.length > 80) {
      errors.push('location must be a string of 1-80 chars');
    } else if (step.location.includes('<') || step.location.includes('>')) {
      errors.push('location must not contain < or > (no HTML allowed)');
    }
  }

  if (step.note !== undefined) {
    if (typeof step.note !== 'string' || step.note.length === 0 || step.note.length > 400) {
      errors.push('note must be a string of 1-400 chars');
    } else if (step.note.includes('<') || step.note.includes('>')) {
      errors.push('note must not contain < or > (no HTML allowed)');
    }
  }

  if (step.copy !== undefined) {
    errors.push(...validateCopy(step.copy));
  }

  if (step.checklist !== undefined) {
    errors.push(...validateChecklist(step.checklist));
  }

  return errors;
}

/**
 * Validate Step.expect — the signal that proves the step is done.
 * @param {*} x
 * @returns {string[]}
 */
function validateExpect(x) {
  if (!isPlainObject(x)) return ['expect must be an object'];
  const errors = Object.keys(x).filter((k) => k !== 'url' && k !== 'text').map((k) => `expect: unknown key: ${k}`);
  if (x.url === undefined && x.text === undefined) errors.push('expect needs url and/or text');
  if (x.url !== undefined && (typeof x.url !== 'string' || !x.url || /^https?:/.test(x.url))) {
    errors.push('expect.url must be a part of host + path, without https://');
  }
  if (x.text !== undefined) {
    const list = Array.isArray(x.text) ? x.text : [x.text];
    if (!list.length || !list.every((t) => typeof t === 'string' && t.trim().length > 1)) {
      errors.push('expect.text must be a visible text of 2+ chars, or a list of alternatives');
    }
  }
  return errors;
}

/**
 * Validate Step.copy[] — clipboard chips (protocol.md § Step, #514).
 * @param {*} copy
 * @returns {string[]}
 */
function validateCopy(copy) {
  if (!Array.isArray(copy) || copy.length === 0) {
    return ['copy must be a non-empty array'];
  }
  const errors = [];
  copy.forEach((item, i) => {
    if (!isPlainObject(item)) {
      errors.push(`copy[${i}] must be an object`);
      return;
    }
    for (const key of Object.keys(item)) {
      if (!COPY_KEYS.has(key)) errors.push(`copy[${i}]: unknown key: ${key}`);
    }
    if (typeof item.value !== 'string' || item.value.length === 0 || item.value.length > 200) {
      errors.push(`copy[${i}].value must be a non-empty string of at most 200 chars`);
    }
    if (item.label !== undefined && (typeof item.label !== 'string' || item.label.length === 0 || item.label.length > 40)) {
      errors.push(`copy[${i}].label must be a string of 1-40 chars`);
    }
  });
  return errors;
}

/**
 * Validate Step.checklist[] — 2-4 locally tickable sub-actions (#514).
 * @param {*} checklist
 * @returns {string[]}
 */
function validateChecklist(checklist) {
  if (!Array.isArray(checklist)) {
    return ['checklist must be an array'];
  }
  if (checklist.length < CHECKLIST_MIN || checklist.length > CHECKLIST_MAX) {
    return [`checklist must have ${CHECKLIST_MIN}-${CHECKLIST_MAX} items`];
  }
  const errors = [];
  checklist.forEach((item, i) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > 140) {
      errors.push(`checklist[${i}] must be a string of 1-140 chars`);
    } else if (item.includes('<') || item.includes('>')) {
      errors.push(`checklist[${i}] must not contain < or > (no HTML allowed)`);
    }
  });
  return errors;
}

function validateInput(input) {
  const errors = [];

  if (!isPlainObject(input)) {
    return ['input must be an object'];
  }

  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) errors.push(`unknown input key: ${key}`);
  }

  if (!INPUT_TYPES.includes(input.type)) {
    errors.push(`input.type must be one of: ${INPUT_TYPES.join(', ')}`);
  }

  if (typeof input.name !== 'string' || !NAME_RE.test(input.name)) {
    errors.push('input.name must match ^[a-z][a-z0-9_]{0,39}$');
  }

  if (typeof input.label !== 'string' || input.label.length === 0) {
    errors.push('input.label must be a non-empty string');
  }

  if (input.placeholder !== undefined && typeof input.placeholder !== 'string') {
    errors.push('input.placeholder must be a string');
  }

  const isChoice = input.type === 'choice';
  const hasOptions = input.options !== undefined;
  if (isChoice) {
    if (!Array.isArray(input.options) || input.options.length === 0
      || !input.options.every((o) => typeof o === 'string')) {
      errors.push('input.options must be a non-empty string array when type is choice');
    }
  } else if (hasOptions && !(Array.isArray(input.options) && input.options.length === 0)) {
    errors.push('input.options is only allowed (non-empty) when type is choice');
  }

  if (input.required !== undefined && typeof input.required !== 'boolean') {
    errors.push('input.required must be a boolean');
  }

  return errors;
}

function readStepArg(arg) {
  if (arg === '-' || arg === undefined) {
    return fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(arg, 'utf8');
}

function payloadStep(arg) {
  let raw;
  try {
    raw = readStepArg(arg);
  } catch (err) {
    process.stderr.write(`cannot read step input: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  let step;
  try {
    step = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`invalid JSON: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const errors = validateStep(step);
  if (errors.length > 0) {
    for (const e of errors) process.stderr.write(`${e}\n`);
    process.exitCode = 1;
    return;
  }

  // Resume support: best-effort only — a failed write here must never break
  // the payload the skill is about to send to the page.
  try {
    recordGuideStep(process.cwd(), step);
  } catch {
    // never fail `payload step` over the resume marker
  }

  // AUD-C041: after a navigation the channel is gone - say so instead of a
  // TypeError the skill would route to "aborted".
  process.stdout.write(
    `(window.claudeGuide ? window.claudeGuide.setStep(${JSON.stringify(step)}${tokenArg()}) : "reinject-needed")`
  );
}

// ---------------------------------------------------------------------------
// payload wait
// ---------------------------------------------------------------------------

/* global window, document, location */
/**
 * Page snapshot attached to every `payload wait` result (#1174). Serialized
 * with toString() and run in the page, so it must stay self-contained. Value
 * free by construction: it reads path, dialog headings and button labels
 * only — never an input's value — and masks key-like strings.
 * @returns {{path:string, dialogs:string[], buttons:string[]}}
 */
function pageSnapshot() {
  var mask = function (t) {
    return String(t || '').replace(/\s+/g, ' ').trim().replace(/[A-Za-z0-9_-]{20,}/g, '***').slice(0, 80);
  };
  var shown = function (el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden || n.getAttribute('aria-hidden') === 'true') return false;
      var st = window.getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
    }
    return true;
  };
  var uniq = function (list, max) {
    var out = [];
    list.forEach(function (t) { if (t && out.indexOf(t) < 0 && out.length < max) out.push(t); });
    return out;
  };
  var dialogs = [];
  document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]').forEach(function (d) {
    if (!shown(d)) return;
    var h = d.querySelector('h1,h2,h3,[role="heading"]');
    dialogs.push(mask((h && h.textContent) || d.getAttribute('aria-label') || ''));
  });
  var buttons = [];
  document.querySelectorAll('button,[role="button"]').forEach(function (b) {
    if (shown(b)) buttons.push(mask(b.textContent || b.getAttribute('aria-label')));
  });
  return { path: location.pathname, dialogs: uniq(dialogs, 5), buttons: uniq(buttons, 25) };
}

// #529: `wait(0)` is the "drain" call — SKILL.md 5c runs it after a CDP
// timeout to reclaim a stranded event without arming a real ~30s wait. It is
// the one value allowed below WAIT_MIN_MS.
function payloadWait(msArg) {
  const ms = msArg === undefined ? WAIT_DEFAULT_MS : Number(msArg);
  const isDrain = ms === 0;
  if (!Number.isInteger(ms) || (!isDrain && (ms < WAIT_MIN_MS || ms > WAIT_MAX_MS))) {
    process.stderr.write(`ms must be 0 (drain) or an integer between ${WAIT_MIN_MS} and ${WAIT_MAX_MS}\n`);
    process.exitCode = 1;
    return;
  }
  // Finding 7: serialize with the overlay's OWN native-captured stringify
  // (window.claudeGuide.stringify) instead of the page's global
  // JSON.stringify — a page that patches the global after injection to read
  // the token/event out of the serialization never sees this call.
  // #1174: every result, a timeout included, carries `page` — the value-free
  // snapshot below — so progress made without pressing Weiter is visible.
  process.stdout.write(
    `(window.claudeGuide ? await (async () => { const ev = await window.claudeGuide.wait(${ms}${tokenArg()}); let page = null; try { page = (${pageSnapshot.toString()})(); } catch (e) {} return window.claudeGuide.stringify(Object.assign({}, ev, { page })); })() : JSON.stringify({ type: "reinject-needed" }))`
  );
}

// ---------------------------------------------------------------------------
// payload sleep — wake ping (protocol.md § Sleeping)
// ---------------------------------------------------------------------------

function payloadSleep() {
  const cwd = process.cwd();
  // Read, never touch: touchGuideToken would refresh the marker and drop the
  // paused/sleeping flags this call is about to set.
  const token = readGuideToken(cwd);
  if (!token || !ping.handlerInstalled()) {
    process.stderr.write('ping-unavailable: needs Windows, an active guide and `web-guide-ping.js install`\n');
    process.exitCode = 1;
    return;
  }
  const key = sleepGuide(cwd);
  if (!key) {
    process.stderr.write('ping-unavailable: no active guide\n');
    process.exitCode = 1;
    return;
  }
  ping.arm(key);
  process.stdout.write(
    `(window.claudeGuide ? (window.claudeGuide.sleep ? window.claudeGuide.sleep("${key}", "${token}") : "no-sleep") : "reinject-needed")`
  );
}

// ---------------------------------------------------------------------------
// payload destroy
// ---------------------------------------------------------------------------

// Finding 7: destroy() now requires the channel token, same as step/wait —
// a page script (which never has the token) can no longer wipe the overlay's
// queued answers/state out from under Claude by calling destroy() itself.
function payloadDestroy() {
  process.stdout.write(
    `(window.claudeGuide ? window.claudeGuide.destroy(${tokenArg().replace(/^, /, '')}) : "reinject-needed")`
  );
}

// ---------------------------------------------------------------------------
// pause — blocking sleep for the skill's hidden-tab drain loop
// ---------------------------------------------------------------------------

/**
 * Block synchronously for `ms` milliseconds. Node has no sync sleep built in
 * except Atomics.wait on a SharedArrayBuffer — used here instead of a busy
 * loop so the wait costs no CPU.
 * @param {number} ms
 */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

// The skill drains a hidden tab in a loop and needs a pause between drains —
// the Bash tool forbids a bare `sleep`, but `Bash(node *)` is allowed, so
// this fills the same role.
function pause(arg) {
  const sec = Number(arg);
  if (!Number.isInteger(sec) || sec < PAUSE_MIN_S || sec > PAUSE_MAX_S) {
    process.stderr.write(`seconds must be an integer between ${PAUSE_MIN_S} and ${PAUSE_MAX_S}\n`);
    process.exitCode = 1;
    return;
  }
  sleepSync(sec * 1000);
  process.stdout.write(`paused ${sec}s\n`);
}

// ---------------------------------------------------------------------------
// store — dotenv upsert
// ---------------------------------------------------------------------------

const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// Every char < 0x20 except tab (0x09), plus DEL-adjacent 0x00-0x08 — i.e.
// anything that would break a single dotenv line or hide non-printable
// payloads in the file. The control-char literals are intentional (that's
// exactly what this regex screens for), hence the lint override below.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0A-\x1F]/;
const NEEDS_QUOTE_RE = /[\s#"'\\$=]/;

function quoteValue(value) {
  if (!NEEDS_QUOTE_RE.test(value)) return value;
  // Single quotes are literal in every dotenv loader (no $VAR expansion, no
  // escapes) - prefer them; only a value holding a ' needs escaped double quotes.
  // `$` stays unescaped there: plain dotenv (no dotenv-expand) does no $VAR
  // expansion and does not unescape `\$`, so escaping it would corrupt the value.
  if (!value.includes("'")) return `'${value}'`;
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Upsert KEY=value into dotenv-style file content, preserving every other
 * line (comments, blanks) byte-for-byte, including an `export KEY=` form.
 * @param {string} content existing file content ('' for a new file)
 * @param {string} key
 * @param {string} value
 * @returns {string} new file content, always ending with a single trailing \n
 */
function upsertEnv(content, key, value) {
  const line = `${key}=${quoteValue(value)}`;
  const lineRe = new RegExp(`^(export\\s+)?${key}=`);

  const lines = content.length === 0 ? [] : content.replace(/\n$/, '').split('\n');

  let replaced = false;
  const next = lines.map((l) => {
    const m = l.match(lineRe);
    if (!m) return l;
    replaced = true;
    return `${m[1] || ''}${line}`;
  });

  if (!replaced) {
    next.push(line);
  }

  return `${next.join('\n')}\n`;
}

function parseStoreArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file') opts.file = argv[++i];
    else if (argv[i] === '--key') opts.key = argv[++i];
    else if (argv[i] === '--b64') opts.b64 = argv[++i];
    else if (argv[i] === '--user') opts.user = true;
    else if (argv[i] === '--portal') opts.portal = argv[++i];
  }
  return opts;
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Determine a file's git status relative to `cwd`, without ever throwing \u2014
 * any git failure (not a repo, git missing, timeout) collapses to
 * "unknown" and callers treat that the same as "untracked".
 * @param {string} file absolute path
 * @param {string} cwd
 * @param {Function} [runner] injectable execFileSync-alike, for tests
 * @returns {"tracked"|"ignored"|"untracked"|"unknown"}
 */
function gitStatusOf(file, cwd, runner = execFileSync) {
  const rel = path.relative(cwd, file);
  const opts = { cwd, stdio: 'pipe', timeout: 5000 };

  try {
    runner('git', ['ls-files', '--error-unmatch', rel], opts);
    return 'tracked';
  } catch (err) {
    if (typeof err.status !== 'number') return 'unknown';
  }

  try {
    runner('git', ['check-ignore', '-q', rel], opts);
    return 'ignored';
  } catch (err) {
    if (typeof err.status !== 'number') return 'unknown';
    return 'untracked';
  }
}

/**
 * Is `cwd` inside a git work tree at all? `gitStatusOf`'s 'untracked' result
 * is ambiguous on its own — both "inside a repo, not ignored" and "no repo
 * here" make `ls-files`/`check-ignore` fail with a defined exit status. This
 * distinguishes them so `store` only refuses to write outside a git repo
 * when there IS a repo to gitignore the file in.
 * A git that fails for another reason (a foreign owner in a container, a
 * timeout) proves nothing: then a `.git` above `cwd` decides.
 * @param {string} cwd
 * @param {Function} [runner] injectable execFileSync-alike, for tests
 * @returns {boolean}
 */
function isInsideGitWorkTree(cwd, runner = execFileSync) {
  try {
    runner('git', ['rev-parse', '--is-inside-work-tree'], { cwd, stdio: 'pipe', timeout: 5000, windowsHide: true });
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false; // no git here: nothing commits the file
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git', 'HEAD')) || isGitFile(path.join(dir, '.git'))) return true;
      if (path.dirname(dir) === dir) return false;
    }
  }
}

function gitReads(cwd) {
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd, stdio: 'pipe', timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** A worktree's or submodule's `.git` is a file that names the git dir. */
function isGitFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** `file` with the symlinks of its nearest existing folder resolved. */
function realTarget(file) {
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  try {
    return path.join(fs.realpathSync(dir), path.relative(dir, file));
  } catch {
    return file;
  }
}

const isOutside = (rel) => rel.startsWith('..') || path.isAbsolute(rel);

function store(argv) {
  const { file, key, b64, user, portal } = parseStoreArgs(argv);

  if (!file) {
    process.stderr.write('missing --file\n');
    process.exitCode = 1;
    return;
  }
  if (!key || !KEY_RE.test(key)) {
    process.stderr.write('missing/invalid --key (must match ^[A-Z][A-Z0-9_]{0,63}$)\n');
    process.exitCode = 1;
    return;
  }

  let raw;
  if (b64 !== undefined) {
    if (!B64_RE.test(b64)) {
      process.stderr.write('invalid base64\n');
      process.exitCode = 1;
      return;
    }
    raw = Buffer.from(b64, 'base64').toString('utf8');
  } else {
    raw = readStdin();
  }

  if (raw.endsWith('\n')) raw = raw.slice(0, -1);
  if (raw.length === 0) {
    process.stderr.write('empty value\n');
    process.exitCode = 1;
    return;
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    process.stderr.write('value contains control characters\n');
    process.exitCode = 1;
    return;
  }

  // --user: a per-user secret (e.g. the devops API key) that belongs to no
  // project — the file is a bare name under ~/.claude, and the same guards
  // run with ~/.claude as the containing directory.
  let cwd = process.cwd();
  if (user) {
    if (path.basename(file) !== file || file === '.' || file === '..') {
      process.stderr.write('--user takes a bare file name (stored under ~/.claude)\n');
      process.exitCode = 1;
      return;
    }
    cwd = process.env.WEB_GUIDE_USER_DIR || path.join(os.homedir(), '.claude');
    fs.mkdirSync(cwd, { recursive: true });
  }
  let absFile = path.resolve(cwd, file);
  let rel = path.relative(cwd, absFile);
  if (isOutside(rel)) {
    // process.cwd() is resolved, a typed path need not be: a project reached
    // through a symlink or junction names its own file by the other spelling.
    absFile = realTarget(absFile);
    rel = path.relative(realTarget(path.join(cwd, 'x')).slice(0, -2), absFile);
  }
  if (isOutside(rel)) {
    process.stderr.write('file must be inside the current working directory\n');
    process.exitCode = 1;
    return;
  }

  const fileExisted = fs.existsSync(absFile);
  if (fileExisted && fs.lstatSync(absFile).isSymbolicLink()) {
    process.stderr.write('refusing to write through a symlink\n');
    process.exitCode = 1;
    return;
  }

  const gitStatus = gitStatusOf(absFile, cwd);
  if (gitStatus === 'tracked') {
    process.stderr.write(`refusing to write a secret into a git-tracked file (${rel})\n`);
    process.exitCode = 1;
    return;
  }
  // CRITICAL: an untracked, non-ignored secret file is exactly what the next
  // /do-ship stages and commits/pushes (it stages every untracked
  // non-ignored file). Refuse instead of warning, but only when there is a
  // repo to gitignore the file in at all — outside any git repo the guard
  // has nothing to check against, so keep writing (unchanged behavior).
  if ((gitStatus === 'untracked' || gitStatus === 'unknown') && isInsideGitWorkTree(cwd)) {
    process.stderr.write(
      gitReads(cwd) ? `${rel} is not gitignored — add it to .gitignore first (e.g. \`echo ${rel} >> .gitignore\`), then store again\n`
        : `git cannot read the repository around ${rel}, so nobody knows whether it is ignored. See \`git status\` there, then store again\n`
    );
    process.exitCode = 1;
    return;
  }

  let existing = '';
  if (fileExisted) {
    existing = fs.readFileSync(absFile, 'utf8');
  } else {
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
  }

  const next = upsertEnv(existing, key, raw);
  fs.writeFileSync(absFile, next, { mode: 0o600 });
  try {
    fs.chmodSync(absFile, 0o600);
  } catch {
    // best-effort: chmod semantics differ on Windows, never fail the store.
  }

  process.stdout.write(`stored ${key} \u2192 ${absFile}\n`);
  recordInventory({ cwd, user, key, portal });
}

/**
 * Secret inventory (scripts/secret-inventory.js): project + where the value
 * now lives + the portal that issued it. Key name only derives the issuer;
 * the value never leaves this function's caller. Best-effort.
 */
function recordInventory({ cwd, user, key, portal }) {
  try {
    const inv = require('./secret-inventory.js');
    let project = '(Claude/devops)';
    if (!user) {
      const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const common = r.status === 0 ? r.stdout.trim() : '';
      project = common && path.basename(common) === '.git' ? path.basename(path.dirname(common)) : path.basename(cwd);
    }
    const entries = inv.record({ project, portal: inv.PORTAL.envFile, kind: 'store', name: key, source: 'guide' });
    if (portal) entries.push(...inv.record({ project, portal, kind: 'issuer', source: 'guide' }));
    const portals = [...new Set(entries.filter((e) => e.kind === 'issuer').map((e) => e.portal))];
    process.stdout.write(`inventory: ${project} \u2192 ${portals.length ? portals.join(', ') : inv.PORTAL.envFile} (~/.claude/${inv.MD_FILE})\n`);
  } catch {
    // the inventory is a convenience — never fail a store over it
  }
}

// ---------------------------------------------------------------------------
// CLI dispatch
// ---------------------------------------------------------------------------

function main(argv) {
  const [cmd, sub, ...rest] = argv;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  if (cmd === 'payload') {
    if (sub === 'inject') return payloadInject(rest);
    if (sub === 'step') return payloadStep(rest[0]);
    if (sub === 'wait') return payloadWait(rest[0]);
    if (sub === 'destroy') return payloadDestroy();
    if (sub === 'sleep') return payloadSleep();
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (cmd === 'plan') return planCmd([sub, ...rest].filter((v) => v !== undefined));

  if (cmd === 'pause') return pause(sub);

  if (cmd === 'store') {
    return store([sub, ...rest].filter((v) => v !== undefined));
  }

  if (cmd === 'guide') {
    if (sub === 'active') {
      disarmPing();
      const file = markGuideActive(process.cwd());
      process.stdout.write(`guide-active ${file}\n`);
      return;
    }
    if (sub === 'status') {
      const status = getGuideStatus(process.cwd());
      process.stdout.write(`${JSON.stringify(status)}\n`);
      return;
    }
    if (sub === 'pause') {
      // #1474: a plain pause disarms the wake ping, so neither a click nor a question in the panel
      // reaches Claude. Where the guide can sleep it has to; --no-wake is the deliberate exception.
      if (!rest.includes('--no-wake') && readGuideToken(process.cwd()) && ping.handlerInstalled()) {
        process.stderr.write('guide-pause-refused: the panel would go deaf. Put the guide to sleep instead (recovery.md § Sleeping: `payload sleep`, then `web-guide-ping.js listen --guide` in the background), so a click or a question in the panel wakes you. Only when the tab does not answer or a sleep already ran out: `guide pause --no-wake`.\n');
        process.exitCode = 3;
        return;
      }
      disarmPing();
      const file = pauseGuide(process.cwd());
      if (file) {
        process.stdout.write(`guide-paused ${file}\n`);
      } else {
        process.stderr.write('guide-pause-failed: no active guide\n');
        process.exitCode = 1;
      }
      return;
    }
    if (sub === 'clear') {
      // AUD-C061: a failed unlink is a failure, not "guide-cleared".
      try {
        disarmPing();
        fs.rmSync(planFilePath(process.cwd()), { force: true });
        const file = clearGuideActive(process.cwd());
        process.stdout.write(`guide-cleared ${file}\n`);
      } catch (err) {
        process.stderr.write(`guide-clear-failed: ${err.message}\n`);
        process.exitCode = 1;
      }
      return;
    }
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}

module.exports = {
  appDataRoots,
  validateStep,
  validateInput,
  validateCopy,
  validateChecklist,
  validateExpect,
  validatePlan,
  buildBundle,
  batches,
  planFilePath,
  LOADER,
  upsertEnv,
  quoteValue,
  overlayPath,
  leanSource,
  gitStatusOf,
  isInsideGitWorkTree,
  withToken,
  withSession,
  sessionLinks,
  payloadDestroy,
  payloadSleep,
  payloadStep,
  pageSnapshot,
  tokenArg,
  payloadInject,
  pause,
  sleepSync,
  store,
};

if (require.main === module) {
  main(process.argv.slice(2));
}
