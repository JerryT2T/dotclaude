#!/usr/bin/env node
'use strict';
/**
 * concept-open.js - the mechanical part of opening a concept page, in two phases.
 *
 *   prepare --cwd <session cwd> --html <rel html> [--slug <s>]
 *     Picks a registry-safe port, claims it, writes the concept's own state file
 *     <cwd>/.claude/concept-active.<page>.json (fresh owner token; hooks/lib/concept-state.js), captures the drift baseline and prints
 *     {port, owner, state, url, launch:{server,pulser,waker}} as JSON.
 *     The three launch commands MUST be started by the model as Bash-tool
 *     background tasks (run_in_background: true); a child spawned here would
 *     die with this call (bridge-server.md step 2).
 *
 *   verify --state <abs state file> [--minimized]
 *     Heartbeat round-trip (claude_ts must advance), 200 gate on the page URL,
 *     then opens the user's browser (hooks/lib/browser-choice.js; Edge by default,
 *     Windows: start "" msedge <url>) unless a tab is already
 *     registered on the bridge (/pending browser_tabs > 0): then {already_open:true}. Prints {ok:true,url} or
 *     {ok:false,error} and exits 1. The choice "in-app" opens nothing and prints
 *     {ok:true,url,open_in:"pane"}: the caller opens the URL in the Desktop app's
 *     browser pane. CONCEPT_OPEN_NO_BROWSER=1 skips the open. --minimized (or
 *     CONCEPT_OPEN_MINIMIZED=1) opens it without taking focus (#1293): Windows
 *     `start "" /min`, macOS `open -g`; for a session that must not pull the user
 *     out of a fullscreen game or a presentation, instead of not opening at all.
 *
 *   close --state <abs state file> | --port <n>  [--finished '<json>' | --finished-file <path>]
 *         [--pr <n>] [--version <vX.Y.Z>] [--ack-wait-s 20] [--no-shutdown]
 *     The deterministic finish signal (#1175): /reset, /progress finalize:done,
 *     /status {phase:closed, finished}, wait (bounded) for the tab's /closed-ack,
 *     then /shutdown. Exits 1 and prints {ok:false,error} when /status does not
 *     echo phase "closed" - run it BEFORE any file move or state-file removal.
 *
 *   release --state <abs state file> [--owner <token>]
 *     Forgets a closed concept: its state file and its waker beat. Another
 *     session's concept (owner token, #417) and the other open concepts stay.
 *
 *   pause --state <abs state file> [--owner <token>]
 *     Sets paused_at (#555, pause-resume.md). Same owner rule.
 *
 *   open-url --url <https url> [--minimized]
 *     Opens one https URL (a published artifact) in Edge - no bridge. For a
 *     thread on this computer; a cloud session (CLAUDE_CODE_REMOTE=true) has no
 *     browser and answers {ok:true,opened:false}. Same Edge launcher as verify.
 *
 * Every sibling script is resolved from this file's directory.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const choice = require('../hooks/lib/browser-choice');
const conceptState = require('../hooks/lib/concept-state');

const DIR = __dirname;
const fwd = (p) => String(p).replace(/\\/g, '/');
const q = (p) => `"${fwd(p)}"`;

function runNode(script, args) {
  return spawnSync(process.execPath, [path.join(DIR, script), ...args], { encoding: 'utf8', timeout: 60000, windowsHide: true });
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const next = argv[i + 1];
    o[argv[i].slice(2)] = next !== undefined && !next.startsWith('--') ? argv[++i] : true;
  }
  return o;
}

function buildLaunch({ port, cwd, html, state, owner, inApp = false }) {
  const watch = (mode) => `node ${q(path.join(DIR, 'concept-watch.js'))} --mode ${mode} --port ${port} --state ${q(state)} --owner ${owner}`;
  return {
    // The in-app pane chosen: its tab is the person's, so the bridge must not read its user agent as a probe.
    server: `python ${q(path.join(DIR, 'concept-server.py'))} ${port} ${q(cwd)} --html ${q(html)}${inApp ? ' --in-app-browser' : ''}`,
    pulser: watch('pulse'),
    waker: watch('watch'),
  };
}

/** True when the person's browser choice is the Desktop app's pane (deps.browser overrides, for tests). */
function inAppChosen(deps = {}) {
  try {
    const b = deps.browser || choice.resolveBrowser();
    return Boolean(b) && b.id === choice.IN_APP;
  } catch { return false; }
}

function prepare(opts, deps = {}) {
  const run = deps.runNode || runNode;
  if (!opts.cwd || !opts.html || opts.html === true) throw new Error('prepare needs --cwd <dir> and --html <relative path>');
  const cwd = path.resolve(opts.cwd);
  const html = fwd(opts.html);
  if (path.isAbsolute(html) || html.split('/').includes('..')) throw new Error(`--html must be relative to --cwd, got ${html}`);
  if (!fs.existsSync(path.join(cwd, html))) throw new Error(`concept HTML not found: ${path.join(cwd, html)}`);

  const pick = run('concept-port-registry.js', ['pick', cwd]);
  const port = Number(String(pick.stdout || '').trim());
  if (pick.status !== 0 || !Number.isInteger(port) || port <= 0) {
    throw new Error(`port pick failed: ${String(pick.stderr || pick.stdout || 'no output').trim()}`);
  }
  const claim = run('concept-port-registry.js', ['can-claim', String(port), cwd]);
  if (claim.status !== 0) throw new Error(`port ${port} is owned by another live session - re-run prepare`);

  const owner = crypto.randomBytes(4).toString('hex');
  const slug = opts.slug || path.basename(html, '.html').replace(/^\d{4}-\d{2}-\d{2}-/, '');
  const state = fwd(conceptState.open(cwd, { port, html_path: html, slug, owner, started_at: new Date().toISOString() }));

  // Never blocks: no remote / no repo just means no baseline (gate skips).
  const cap = run('concept-drift.js', ['--capture', '--state', state]);
  let baseline;
  try { baseline = JSON.parse(String(cap.stdout || '')); } catch { baseline = undefined; }

  // A concept page pins the knowledge anchor at the state BEFORE the concept
  // (hooks/lib/knowledge-anchor.js pinEarlier: moves back only, never forward).
  // Never blocks: no repo / no remote just means no pin.
  try {
    const { baseFor } = require('../hooks/lib/anchor-recording');
    const base = baseFor(cwd);
    if (base) require('../hooks/lib/knowledge-anchor').pinEarlier(cwd, { base, reason: 'concept-open' });
  } catch { /* the anchor is advisory */ }

  return {
    port, owner, state, url: `http://localhost:${port}/${html}`,
    launch: buildLaunch({ port, cwd, html, state, owner, inApp: inAppChosen(deps) }),
    baseline,
  };
}

function req(method, url, timeout = 3000) {
  return new Promise((resolve) => {
    const r = http.request(url, { method, timeout }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, body: '' }); });
    r.on('error', () => resolve({ status: 0, body: '' }));
    r.end();
  });
}

async function claudeTs(base) {
  const r = await req('GET', `${base}/heartbeat`);
  if (r.status !== 200) return null;
  try { return Number(JSON.parse(r.body).claude_ts) || 0; } catch { return null; }
}

// How long the open may report a launcher failure before it counts as done. The
// launcher normally exits at once (Windows `start`, macOS `open`); on Linux the
// browser itself can stay in the foreground for its whole life.
const OPEN_SETTLE_MS = 5000;

/** #1293: open without taking focus — the flag, or CONCEPT_OPEN_MINIMIZED=1 for a project that never may. */
function wantsMinimized(opts, env = process.env) {
  return opts.minimized === true || opts.minimized === 'true' || env.CONCEPT_OPEN_MINIMIZED === '1';
}

function openBrowser(url, { command = null, settleMs = OPEN_SETTLE_MS, browser = null, minimized = false } = {}) {
  if (!command && process.env.CONCEPT_OPEN_NO_BROWSER === '1') return null;
  let cmd; let args; let options = { stdio: 'ignore', detached: true, windowsHide: true };
  if (command) { [cmd, ...args] = command; }
  else {
    // The user's browser (devops Home → Einstellungen); in-app has no process to start.
    const plan = choice.openCommand(browser || choice.resolveBrowser(), url, { minimized });
    if (!plan) return null;
    ({ cmd, args } = plan);
    options = choice.spawnOptions(plan);
  }
  return new Promise((resolve) => {
    // windowsHide: opt-out spawnOptions() hides the cmd launcher; only a browser started directly shows its window
    const c = spawn(cmd, args, options);
    // The child is unref'd so a long-lived browser cannot hold this process, and
    // an unref'd child alone does not keep the event loop alive: without this
    // timer node exits with 0 before 'exit' fires, so the caller's result is never
    // printed and opened_for_run is never written.
    const settle = setTimeout(() => resolve(null), settleMs);
    const done = (result) => { clearTimeout(settle); resolve(result); };
    c.on('error', (e) => done(`could not open the browser (${cmd}): ${e.message}`));
    c.on('exit', (code) => done(code ? `${cmd} exited with ${code}` : null));
    c.unref();
  });
}

const strArg = (v) => (typeof v === 'string' && v ? v : undefined);

/** `release` / `pause`: one concept's state, never another session's. */
function settle(cmd, opts) {
  const state = strArg(opts.state);
  if (!state) return { ok: false, error: `${cmd} needs --state <abs path>` };
  if (!conceptState.isStateFile(state)) return { ok: false, error: `not a concept state file: ${state}` };
  const who = { owner: strArg(opts.owner), port: Number(strArg(opts.port)) || undefined };
  const res = cmd === 'pause' ? conceptState.pause(state, who) : conceptState.remove(state, who);
  // Already gone is what a release wants; a pause without a state would be lost silently.
  return { ok: cmd === 'pause' ? res.paused : res.removed || res.reason === 'gone', ...res };
}

async function verify(opts, deps = {}) {
  const open = deps.openBrowser || openBrowser;
  const waitMs = deps.waitMs === undefined ? 20000 : deps.waitMs;
  if (!opts.state || opts.state === true) return { ok: false, error: 'verify needs --state <abs path>' };
  const statePath = conceptState.resolve(opts.state, { owner: strArg(opts.owner) });
  const st = conceptState.read(statePath);
  if (!st) return { ok: false, error: `cannot read state file ${opts.state}` };
  if (!st.port || !st.html_path) return { ok: false, error: `state file lacks port/html_path: ${opts.state}` };
  const base = `http://localhost:${st.port}`;
  const url = `${base}/${st.html_path}`;

  // The bridge may still be booting: wait for the first heartbeat answer.
  const deadline = Date.now() + waitMs;
  let pre = await claudeTs(base);
  while (pre === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    pre = await claudeTs(base);
  }
  if (pre === null) return { ok: false, error: `bridge on port ${st.port} does not answer /heartbeat - is the server task running?` };
  await req('POST', `${base}/heartbeat`);
  const post = await claudeTs(base);
  if (post === null || post <= pre) {
    return { ok: false, error: `bridge on port ${st.port} did not advance claude_ts (${pre} -> ${post})` };
  }
  const page = await req('GET', url);
  if (page.status !== 200) {
    return { ok: false, error: `concept URL ${url} -> HTTP ${page.status} (expected 200); the server cwd must contain ${st.html_path}`, url };
  }
  // One open per bridge run: a second verify (a retry, a look at the result) must
  // not add a tab. A restarted bridge has a new pid and opens again; a tab
  // closed on a live bridge is the waker's to reopen (concept-watch.js).
  const who = await req('GET', `${base}/identity`);
  let run = 0;
  try { run = Number(JSON.parse(who.body).pid) || 0; } catch { /* no id: run 0 */ }
  if (run && st.opened_for_run === run) return { ok: true, url, already_open: true };
  // A tab already registered with the bridge (/pending browser_tabs) is reused:
  // a fresh open would activate Edge and steal focus. Reports already_open.
  const pend = await req('GET', `${base}/pending`);
  let tabs = 0;
  try {
    const pb = JSON.parse(pend.body);
    tabs = Number(pb.browser_tabs) || 0;
    // The registry carries tab ids only, never a page path, but the bridge
    // reports the html_path it serves. Another concept's bridge on a reused
    // port holds tabs of THAT page: they do not show ours, so open as before.
    const norm = (x) => String(x).split('\\').join('/').replace(/^\/+/, '');
    if (typeof pb.html_path === 'string' && pb.html_path) {
      const a = norm(pb.html_path), b = norm(st.html_path);
      if (a !== b && !a.endsWith('/' + b) && !b.endsWith('/' + a)) tabs = 0;
    }
  } catch { /* older bridge: no registry */ }
  if (tabs > 0) return { ok: true, url, already_open: true };
  // In-app (devops Home → Einstellungen, or no browser installed): no process
  // can open the Desktop app's pane, so the caller does. Not recorded as opened:
  // until the pane tab registers with the bridge, a repeated verify says so again.
  const browser = deps.browser || (deps.openBrowser ? null : choice.resolveBrowser());
  if (browser && browser.id === choice.IN_APP && process.env.CONCEPT_OPEN_NO_BROWSER !== '1') return { ok: true, url, open_in: 'pane' };
  const minimized = wantsMinimized(opts, deps.env || process.env);
  const err = await open(url, { browser, minimized });
  if (err) return { ok: false, error: err, url };
  try { conceptState.write(statePath, { ...(conceptState.read(statePath) || st), opened_for_run: run }); } catch { /* the page is open; only a later verify would repeat it */ }
  return { ok: true, url };
}

function post(url, body, timeout = 5000) {
  return new Promise((resolve) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const r = http.request(url, { method: 'POST', timeout, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: b, json: j }); });
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, body: '', json: null }); });
    r.on('error', () => resolve({ status: 0, body: '', json: null }));
    r.end(data);
  });
}

async function close(opts, deps = {}) {
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let port = opts.port && opts.port !== true ? Number(opts.port) : 0;
  if (!port && opts.state && opts.state !== true) {
    const st = conceptState.read(conceptState.resolve(opts.state, { owner: strArg(opts.owner) }));
    if (!st) return { ok: false, error: `cannot read state file ${opts.state}` };
    port = Number(st.port) || 0;
  }
  if (!port) return { ok: false, error: 'close needs --state <abs state file> or --port <n>' };
  let finished = { state: 'closed' };
  try {
    if (opts['finished-file'] && opts['finished-file'] !== true) finished = JSON.parse(fs.readFileSync(opts['finished-file'], 'utf8'));
    else if (opts.finished && opts.finished !== true) finished = JSON.parse(opts.finished);
  } catch (e) { return { ok: false, error: `--finished is not valid JSON: ${e.message}` }; }
  if (!finished || typeof finished !== 'object' || Array.isArray(finished)) return { ok: false, error: '--finished must be a JSON object' };
  const base = `http://localhost:${port}`;
  const ver = opts.version && opts.version !== true ? String(opts.version) : null;
  const pr = opts.pr && opts.pr !== true ? Number(opts.pr) || null : null;
  // The page's "Gelandet: …" line reads version / pr from `finished` (templates-submit-js-3).
  if (ver && finished.version === undefined) finished.version = ver;
  if (pr && finished.pr === undefined) finished.pr = pr;

  // 1. /reset (a pending-submission gate answers 428: this round truly ends here).
  let rs = await post(`${base}/reset`, {});
  if (rs.status === 428) rs = await post(`${base}/reset`, { no_round: 'closeout' });
  if (rs.status === 0) return { ok: false, error: `bridge on port ${port} does not answer /reset` };
  if (rs.status >= 400) return { ok: false, error: `/reset failed (HTTP ${rs.status})` };
  // 2. checkpoint, 3. the done phase with the result.
  const pg = await post(`${base}/progress`, { action: 'finalize:done', step: 'closed', status: 'done', artifacts: { pr, version: ver } });
  if (!pg.json || pg.json.ok !== true) return { ok: false, error: `/progress finalize:done failed (HTTP ${pg.status})` };
  const st = await post(`${base}/status`, { phase: 'closed', finished });
  if (!st.json || st.json.phase !== 'closed') return { ok: false, error: `/status did not echo phase "closed" (HTTP ${st.status}: ${st.body.slice(0, 120)}) - the page would stay on the spinner` };
  // 4. wait for the tab (skipped without an open tab).
  let acked = false;
  const waitMs = (Number(opts['ack-wait-s']) || 20) * 1000;
  const pend = await req('GET', `${base}/pending`);
  let tabs = 1;
  try { const t = JSON.parse(pend.body).browser_tabs; if (typeof t === 'number') tabs = t; } catch { /* older bridge: assume a tab */ }
  if (tabs > 0) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      const a = await req('GET', `${base}/closed-ack`);
      try { if (JSON.parse(a.body).ack === true) { acked = true; break; } } catch { /* retry */ }
      await sleep(500);
    }
  }
  // 5. shutdown.
  let shutdown = false;
  if (!opts['no-shutdown']) shutdown = (await post(`${base}/shutdown`)).status === 200;
  return { ok: true, port, acked, tabs, shutdown };
}

/** Open a published artifact URL in Edge (thread on this computer); never throws. */
async function openUrl(opts, deps = {}) {
  const url = typeof opts.url === 'string' ? opts.url : '';
  if (!/^https:\/\/[^\s"'<>^&|]+$/.test(url)) return { ok: false, error: 'open-url needs a plain https url' };
  if ((deps.env || process.env).CLAUDE_CODE_REMOTE === 'true') return { ok: true, opened: false, reason: 'cloud session: no local browser', url };
  const minimized = wantsMinimized(opts, deps.env || process.env);
  const err = await (deps.openBrowser || openBrowser)(url, { minimized });
  return err ? { ok: false, error: err, url } : { ok: true, opened: true, url, ...(minimized ? { minimized } : {}) };
}

module.exports = { prepare, verify, close, settle, buildLaunch, parseArgs, openBrowser, openUrl, wantsMinimized };

if (require.main === module) {
  (async () => {
    const [cmd, ...rest] = process.argv.slice(2);
    const opts = parseArgs(rest);
    try {
      if (cmd === 'prepare') {
        process.stdout.write(JSON.stringify(prepare(opts)) + '\n');
      } else if (cmd === 'verify') {
        const res = await verify(opts);
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(res.ok ? 0 : 1);
      } else if (cmd === 'open-url') {
        const res = await openUrl(opts);
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(res.ok ? 0 : 1);
      } else if (cmd === 'close') {
        const res = await close(opts);
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(res.ok ? 0 : 1);
      } else if (cmd === 'release' || cmd === 'pause') {
        const res = settle(cmd, opts);
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(res.ok ? 0 : 1);
      } else {
        process.stderr.write('usage: concept-open.js prepare --cwd <dir> --html <rel> | release|pause --state <abs path> [--owner <token>] | verify --state <abs path> [--minimized] | open-url --url <https url> [--minimized] | close --state <abs path>|--port <n> [--finished <json>]\n');
        process.exit(2);
      }
    } catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
      process.exit(1);
    }
  })();
}
