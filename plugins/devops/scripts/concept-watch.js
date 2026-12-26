#!/usr/bin/env node
/**
 * @script concept-watch
 * @version 0.7.0
 * @plugin devops
 * @description The concept bridge's two detached watchers, as a script instead
 *   of a shell loop pasted into three documents.
 *
 *   `--mode pulse`  keepalive pulser — POSTs /heartbeat forever so the page's
 *                   connection indicator stays green. Never exits on a pending
 *                   submission a live waker handles, so `claude_ts` stays warm
 *                   through a long `implement`. It is also the waker's safety
 *                   net (the 15-min backstop cron is gone): when the waker's
 *                   beat file is stale and a submission sits unattended for two
 *                   polls, it exits `PULSER_EXIT reason=WAKER_MISSING` — the
 *                   wake — exactly once per version (see beatPath).
 *   `--mode watch`  pickup waker — polls /pending and exits the instant a
 *                   submission lands. The exit IS the signal: a detached Bash
 *                   task re-invokes Claude when it finishes, so the user never
 *                   has to announce a submission in chat (issue #276).
 *                   Since #363 it also OWNS the monitoring duties the per-minute
 *                   cron used to carry, token-free:
 *                     - self-cleanup gate: state file gone / foreign port /
 *                       concept HTML gone ⇒ POST /shutdown, exit with the reason;
 *                     - page liveness: the page is re-opened in the user's
 *                       browser when the user closed its last tab — no tab
 *                       registered and an unload beacon (POST /bye) after
 *                       the last poll. At most once per close. Silence never
 *                       reopens: a hidden Edge tab is throttled to one timer
 *                       wake-up per minute after 5 min and, with Sleeping
 *                       Tabs, to none at all, so a silent tab is still an
 *                       open tab (#397, and the duplicate tabs after it);
 *                     - structured exit on a submission —
 *                       `WAKER_EXIT reason=PENDING_SUBMISSION version=N action=…`
 *                       — so the woken Claude reads one line instead of
 *                       re-probing;
 *                     - `--hold-version N`: re-armed while the session still
 *                       works on submission N (a finalize), it does not exit
 *                       for N again and wakes only for a different version.
 *                   The cron is a sparse backstop only (every 15 min).
 *
 *   Why a script and not the inline `while true; do … sleep 20; done` loops
 *   this replaces:
 *     - The loops' first statement tested a RELATIVE `.claude/concept-active.json`
 *       while the docs mandate the state file at the project root, which is not
 *       always the task's cwd. Both watchers then exited STATE_GONE on their
 *       first iteration — the bug they exist to prevent. `--state` is absolute.
 *     - They were launched BEFORE the step that writes that state file, so a
 *       literal reading killed them at t=0. `--grace` waits for it instead.
 *     - The port guard was `grep -qE '"port"…\b'`; `\b` is a GNU extension, so
 *       on BSD/macOS grep it never matched and both watchers exited
 *       PORT_CHANGED immediately. The comparison is numeric here.
 *     - `allowed-tools` matches command prefixes, and a multi-line loop has no
 *       usable prefix — the only grant that covered it was a blanket one. A
 *       `node …` invocation is already covered.
 *
 *   Exit lines keep the `PULSER_EXIT reason=…` / `WAKER_EXIT reason=…` shape
 *   so the reason→action table in the auto-concept skill still applies verbatim,
 *   plus `STATE_NEVER_APPEARED` for a launch that outran its setup,
 *   `HTML_GONE` for a concept whose page was deleted (#363), and
 *   `DUPLICATE_PULSER` / `DUPLICATE_WAKER` for a watcher that stepped down in
 *   favour of a sibling on the same port, and `FOREIGN_BRIDGE port=N` when the
 *   bridge answering on the port reports a different `html_path` than the
 *   state file (another session's bridge reused the port after ours died):
 *   the watcher leaves without /shutdown and without a wake as PENDING. A
 *   cleanup exit (STATE_GONE / PORT_CHANGED / HTML_GONE) that finds a foreign
 *   bridge on the port skips the /shutdown and appends ` bridge=foreign`.
 *   A `PENDING_SUBMISSION` line carries `version=N action=<a>` after the reason.
 *   `OWNER_GONE` (the --owner-pid process ended) first POSTs /owner-gone, so the
 *   page says "write in the chat"; with a submission already waiting it reads
 *   `OWNER_GONE pending=true version=N action=<a>` (#1295). Then it also resumes
 *   the owning session once, headless (`--session <id>`, default
 *   $CLAUDE_CODE_SESSION_ID; scripts/governor/resume.js), and appends
 *   ` resumed=true` when it started it.
 *
 *   Robustness rules, each one a failure seen on a live bridge (2026-09-20):
 *     - a cleanup verdict (state gone / port changed / page gone) must hold
 *       for `--confirm` consecutive polls — a state-file or page rewrite is
 *       not the end of the concept;
 *     - the pulser never exits on request failures while a waker runs (with
 *       none, after `--dead-after` it exits SERVER_DEAD itself); the waker exits SERVER_DEAD only after `--dead-after` seconds
 *       of continuous failure. Requests wait up to `--timeout` (30 s) so a
 *       bridge that is merely slow under load still counts as alive;
 *     - two watchers of one kind on one port: the younger pulser and the
 *       OLDER waker step down (DUPLICATE_PULSER / DUPLICATE_WAKER).
 *
 *   Exit codes: 0 once it is running — the exit is a signal, not a failure, and
 *   even an internal error is reported as a reason line. Only invalid arguments
 *   exit 2, before any watching starts.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const conceptState = require('../hooks/lib/concept-state');

const DEFAULTS = {
  interval: 20,      // seconds — under the page's 90s HEARTBEAT_STALE_MS
  grace: 60,         // seconds to wait for the state file before giving up
  tolerate: 4,       // consecutive request failures before declaring the server dead
  // Seconds per request. 30, not 8: a ThreadingHTTPServer on a machine that
  // is also running four agents, a build and a grep over src/ answered
  // /heartbeat in 10–20 s (measured 2026-09-20 — a plain `wc -c` took two
  // minutes on that box). An 8 s deadline turned every such stretch into
  // four "failures" and a SERVER_DEAD on a server that was merely slow. With
  // 30 s the slow answer still lands and refreshes claude_ts, and the
  // worst-case cadence (timeout + interval = 50 s) stays under the page's
  // 90 s stale threshold.
  timeout: 30,
  // Consecutive polls a cleanup verdict (state file gone / port changed /
  // page gone) must hold before the watcher acts on it. Claude rewrites the
  // state file and the page mid-session (tmp + rename, `mv` from a scratch
  // dir), and on Windows both leave a window in which `existsSync` says no.
  // One such poll used to make the waker POST /shutdown on a live bridge —
  // the journal then shows a shutdown/restore pair minutes apart and the
  // user sees "nicht verbunden" until Claude relaunched. Three polls
  // (~1 min) is longer than any rewrite and still prompt for a real end.
  confirm: 3,
  // Watch mode only: seconds of CONTINUOUS request failure before the waker
  // exits SERVER_DEAD (on top of `tolerate`). A wake for a dead bridge makes
  // Claude relaunch it, which is right when the process is gone and wrong
  // when it is only busy — and the busy case is by far the common one.
  deadAfter: 300,
  // Watch mode: 0 switches the page reopen off; any positive value keeps it
  // on. It used to be the seconds of silence after which the page counted as
  // closed (180, then 900 for #397) — but Sleeping Tabs suspend a background
  // tab with no time limit, so every silence threshold eventually read a
  // sleeping tab as closed and opened a duplicate. Only the /bye beacon
  // decides now (see BYE_GRACE_MS); the number stays for CLI compatibility.
  liveness: 900,
  // Watch mode: `--hold-version N` — the session is still working on
  // submission N (a finalize: follow-ups, then the ship) and re-armed this
  // waker so that a NEWER submission ("Nachbessern") is picked up meanwhile.
  // /pending keeps reporting N until the close-out's /reset, so without the
  // hold a re-armed waker exits PENDING_SUBMISSION for N on its first poll and
  // nobody watches for the rest of the run. 0 = off (versions start at 1).
  holdVersion: 0,
  // `--owner-pid N`: the Claude Code process that owns this watcher (#1246).
  // The pulser is detached from the session, so when Claude is gone it kept
  // POSTing /heartbeat and the page claimed "setzt um" for hours. Both modes
  // exit OWNER_GONE once the pid no longer exists. 0 = unknown (no check).
  ownerPid: 0,
};

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown owner: assume alive
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// After the last known tab said /bye, wait this long before re-opening: a
// reload or an in-place navigation fires pagehide too, and the fresh load
// registers itself within seconds. A deliberate close still gets exactly one
// reopen — just not in the same second the user hit Ctrl+W. 120 s, not 60:
// a throttled background tab (Edge/Chrome intensive throttling) fires its
// timers once a minute or slower, so a tab that is merely late to register
// after a bye (a sibling tab's or a verification tab's) must get more than
// one throttle interval to move browser_ts past the bye (#1030 symptom 2).
const BYE_GRACE_MS = 120_000;
// Consecutive polls the closed verdict must hold before the single reopen.
const CLOSED_CONFIRM = 2;

function parseArgs(argv) {
  const out = { mode: '', port: 0, state: '', owner: '', ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!key) continue;
    const raw = argv[i + 1];
    // `--successor <parentId>`: this process is the detached heartbeat carrier
    // a pulser spawned on its WAKER_MISSING exit (see spawnSuccessor).
    if (key === 'successor') {
      out.successor = raw === undefined || raw.startsWith('--') ? 'unknown' : raw;
      if (out.successor !== 'unknown') i++;
      continue;
    }
    if (raw === undefined || raw.startsWith('--')) continue;
    i++;
    // `--dead-after 300` and `--deadAfter 300` are the same option.
    const name = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (name === 'mode' || name === 'state' || name === 'owner' || name === 'gateSession' || name === 'session') out[name] = raw;
    // hasOwn, not `in` — `in` walks the prototype chain, so `--toString 5`
    // would set junk on the options object.
    else if (Object.prototype.hasOwnProperty.call(DEFAULTS, name) || name === 'port') out[name] = Number(raw);
  }
  return out;
}

/**
 * #1273: a cleanup concept page's "Entfernen" is the delete confirmation. The bridge side (this waker, on the
 * submission it wakes for) copies it into the cleanup gate's tmp state, keyed by the session — never into a file the
 * model could write. Any failure leaves the gate closed, which only means the chat asks.
 */
async function relayCleanupDecisions(opts, io) {
  try {
    const r = await io.request(opts.port, '/decisions', 'GET', opts.timeout);
    if (!r || !r.ok) return;
    const payload = JSON.parse(r.body);
    if (!payload || payload.submitted !== true || !Array.isArray(payload.decisions)) return;
    (io.gateConfirm || require('../hooks/lib/cleanup-gate').confirmFromPage)(opts.gateSession, payload);
  } catch { /* the gate stays closed */ }
}

function validate(opts) {
  if (opts.mode !== 'pulse' && opts.mode !== 'watch') return 'mode must be "pulse" or "watch"';
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) return 'port must be 1-65535';
  // Enforced, not merely described: a relative path resolved against the task's
  // cwd is the exact defect this argument exists to prevent.
  if (!opts.state || !path.isAbsolute(opts.state)) return "state must be the ABSOLUTE path to the concept's state file (`state` of concept-open.js prepare)";
  if (!(opts.interval > 0) || !(opts.grace >= 0) || !(opts.tolerate > 0) || !(opts.timeout > 0)) {
    return 'interval/grace/tolerate/timeout must be positive numbers';
  }
  if (!(opts.liveness >= 0)) return 'liveness must be 0 (off) or a positive number of seconds';
  if (!Number.isInteger(opts.confirm) || opts.confirm < 1) return 'confirm must be a positive integer';
  if (!(opts.deadAfter >= 0)) return 'dead-after must be 0 or a positive number of seconds';
  if (!Number.isInteger(opts.holdVersion) || opts.holdVersion < 0) return 'hold-version must be 0 (off) or the positive _version being processed';
  return null;
}

/**
 * Identity of THIS watcher, `<startMs>-<pid>`, carried on every poll — the
 * pulser's `POST /heartbeat?pulser=<id>`, the waker's `GET /pending?waker=<id>`.
 * The server echoes the PREVIOUS poller's id back (`prev_pulser` /
 * `prev_waker`), which is how two watchers of one kind on one port find out
 * about each other without a lock file: every session start re-arms the
 * watchers (`ss.concept.resume`), but on Windows the old detached tasks
 * survive the session, so a bridge had three pulsers after two restarts
 * and — worse — two wakers, each of which woke a Claude for the same
 * submission (two `WAKER_EXIT reason=PENDING_SUBMISSION` lines 4 s apart).
 * The id sorts by start time. Which side yields differs by role:
 *   - pulsers are interchangeable → the YOUNGER one exits, the older keeps
 *     the beat and never sees a reason to stop;
 *   - a waker's exit wakes the session that launched it, and a second waker
 *     only ever appears because a NEWER session re-armed → the OLDER one
 *     exits (its owner is the superseded session), the younger stays.
 */
function pulserId(now = Date.now, pid = process.pid) {
  return `${now()}-${pid}`;
}

/** Start time encoded in a watcher id, or NaN for anything that is not one. */
function pulserStart(id) {
  return typeof id === 'string' && /^\d+-\d+$/.test(id) ? Number(id.split('-')[0]) : NaN;
}

// Consecutive polls that must name a sibling as the previous poller before
// a watcher steps down. Three, not one: the backstop cron tick polls without
// an id, and a sibling that is itself about to exit must not take this one
// down with it.
const DUPLICATE_AFTER = 3;

/**
 * Is this watcher still the right one for the concept on disk?
 * With `exists` given (watch mode), a state file whose `html_path` no longer
 * resolves — relative to the project root, the state file's grandparent — is
 * `html-gone`: the concept's page was deleted, the session is over (#363).
 * @returns {'ok'|'gone'|'port-changed'|'html-gone'}
 */
function checkState(statePath, port, exists, owner = '') {
  // Started with the shared path and a second concept took that file over: judge our own file.
  statePath = conceptState.resolve(statePath, { port, owner });
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    // Only "the file is not there" means the concept ended. A transient read
    // error — EBUSY/EPERM during a state rewrite on Windows, EMFILE under load
    // — must be tolerated exactly like the half-written JSON below, or the one
    // terminal verdict fires on a live concept.
    return err && err.code === 'ENOENT' ? 'gone' : 'ok';
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A half-written file during a state rewrite is not a dead concept.
    return 'ok';
  }
  if (!parsed || typeof parsed.port !== 'number') return 'gone';
  // Numeric, so no `"port": 8883` spacing dependency and no 8883-vs-88831 slip.
  if (parsed.port !== port) {
    // Another session's file (#417): not ours to judge, and never a reason to
    // POST /shutdown — the bridge's own liveness decides when this watcher
    // leaves. Only a file we own that names a different port means OUR
    // concept moved on.
    const fileOwner = typeof parsed.owner === 'string' ? parsed.owner : '';
    if (owner && fileOwner && fileOwner !== owner) return 'ok';
    return 'port-changed';
  }
  if (exists && typeof parsed.html_path === 'string' && parsed.html_path) {
    const root = path.dirname(path.dirname(statePath));
    if (!exists(path.join(root, parsed.html_path))) return 'html-gone';
  }
  return 'ok';
}

/**
 * Normalize a concept HTML path for comparison: absolute, real path when it
 * exists (junctions, 8.3 names), case-folded on Windows.
 */
function normHtml(p) {
  let out = path.resolve(p);
  try { out = fs.realpathSync.native(out); } catch { /* gone or unreadable: keep the resolved path */ }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * Is the bridge that answered someone else's (C1)? `serverHtml` is the
 * `html_path` the bridge reports on /heartbeat, /pending and /identity
 * (absolute); `stateHtml` is the state file's `html_path`, relative to the
 * project root (the state file's grandparent). Unknown on either side — an
 * older server, a state file without `html_path` — is never foreign: the
 * check only fires on positive evidence of a different concept.
 */
function isForeignBridge(serverHtml, statePath, stateHtml) {
  if (typeof serverHtml !== 'string' || !serverHtml) return false;
  if (typeof stateHtml !== 'string' || !stateHtml) return false;
  const root = path.dirname(path.dirname(statePath));
  return normHtml(serverHtml) !== normHtml(path.resolve(root, stateHtml));
}

/** The caller's state as an object, or null while it is missing / half-written. */
function readState(statePath, who) {
  return conceptState.read(conceptState.resolve(statePath, who));
}

/**
 * Re-open the concept page in the user's browser (#363). Detached and
 * fire-and-forget: a browser that refuses to start must not take the waker
 * down with it. The browser is the user's choice (hooks/lib/browser-choice.js,
 * Edge by default), named explicitly — the page is a localhost URL and `start`
 * alone would pick whatever handles http://. Null for the choice "in-app":
 * no process can open the Desktop app's pane, so nothing is re-opened. In-app
 * only because no browser was found falls back to the OS opener.
 */
function reopenCommand(url, platform = process.platform, browser = undefined) {
  const choice = require('../hooks/lib/browser-choice');
  // /min: the waker re-opens while the user may be working elsewhere; a
  // minimized window does not steal focus (best effort, Windows only).
  const b = browser === undefined ? choice.resolveBrowser({ platform }) : browser;
  const plan = choice.openCommand(b, url, { platform, minimized: true });
  // In-app only because no browser was found (not chosen): the waker has no pane, so the OS opener it is.
  return plan || (b && b.fallback ? choice.systemOpenCommand(url, platform) : null);
}

function reopen(url) {
  const { spawn } = require('child_process');
  try {
    const plan = reopenCommand(url);
    if (!plan) return;
    // windowsHide: opt-out spawnOptions() hides the cmd launcher; only a browser started directly shows its window
    spawn(plan.cmd, plan.args, require('../hooks/lib/browser-choice').spawnOptions(plan)).on('error', () => {}).unref();
  } catch { /* best effort */ }
}

function request(port, path, method, timeoutSec) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, timeout: timeoutSec * 1000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ ok: res.statusCode === 200, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, body: '' }); });
    req.on('error', () => resolve({ ok: false, body: '' }));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Waker beat file (replaces the 15-min backstop cron). The waker stamps
 * `{id, ts, woke_version}` next to the state file on every poll; the pulser —
 * a second, independent long-lived task — reads it. A pending submission with
 * no live waker (stale beat) and no earlier wake for that version means the
 * waker died without exiting through its own wake path, so the pulser exits
 * with a wake instead. `woke_version` is how a waker that DID wake the session
 * for version V stops the pulser from waking it a second time for V.
 */
function beatPath(statePath, port) {
  return path.join(path.dirname(statePath), `concept-waker-${port}.json`);
}
function readBeat(statePath, port) {
  try {
    const b = JSON.parse(fs.readFileSync(beatPath(statePath, port), 'utf8'));
    return b && typeof b === 'object' ? b : null;
  } catch { return null; }
}
function writeBeat(statePath, port, beat) {
  try { fs.writeFileSync(beatPath(statePath, port), JSON.stringify(beat)); } catch { /* best effort */ }
}
/** A beat older than this means the waker is not polling any more. */
function beatStaleMs(opts) {
  return Math.max(60_000, opts.interval * 1000 * 3 + opts.timeout * 1000);
}

/** Detached copy of this pulser (same args) that carries the heartbeat on after the wake exit. */
function spawnSuccessor(parentId = 'unknown') {
  const { spawn } = require('child_process');
  // Its output reaches nobody, so it runs as a quiet heartbeat carrier only:
  // no WAKER_MISSING, no further successor, yields to any other pulser.
  spawn(process.execPath, [...process.argv.slice(1), '--successor', String(parentId)], { cwd: require('os').homedir(), detached: true, stdio: 'ignore', windowsHide: true })
    .on('error', () => {}).unref();
}

function finish(tag, reason, detail = '') {
  // Synchronous write: the reason line IS the payload of the wake, and on
  // POSIX a piped stdout is async — `process.exit` right after an async write
  // can truncate it.
  const line = `${tag}_EXIT reason=${reason}${detail}\n`;
  try { fs.writeSync(1, line); }
  catch { process.stdout.write(line); }
  process.exit(0);
}

async function run(opts, deps = {}) {
  const io = { request, sleep, checkState, readState, readBeat, writeBeat, reopen, now: Date.now, exists: (p) => fs.existsSync(p), ...deps };
  const tag = opts.mode === 'pulse' ? 'PULSER' : 'WAKER';
  const watch = opts.mode === 'watch';
  const intervalMs = opts.interval * 1000;
  // A successor's stdout goes nowhere: it leaves silently.
  const emit = deps.emit || (opts.successor
    ? () => process.exit(0)
    : (reason, detail) => finish(tag, reason, detail));
  // Cleanup is the waker's job (#363): it shuts the bridge down before it
  // leaves, so a dead concept never keeps a server alive waiting for a cron.
  // Our concept's html_path, remembered from the last readable state file so
  // the identity check still works once the file is gone (STATE_GONE).
  let ourHtml = '';
  // A second concept opened in the same directory replaces the state file: a
  // file with another owner AND another port (#417, as in checkState) names
  // that concept's page, and read as ours it made our own live bridge look
  // foreign, so the watchers left and a submission reached nobody.
  const ownState = () => {
    const st = io.readState(opts.state, { port: opts.port, owner: opts.owner });
    const other = st && opts.owner && typeof st.owner === 'string' && st.owner && st.owner !== opts.owner && st.port !== opts.port;
    return other ? null : st;
  };
  const rememberHtml = () => {
    const st = ownState();
    if (st && typeof st.html_path === 'string' && st.html_path) ourHtml = st.html_path;
  };
  const foreign = (body) => isForeignBridge(body && body.html_path, opts.state, ourHtml);
  const leave = async (reason) => {
    if (watch) {
      // Never /shutdown a bridge that is not ours (C1): a foreign bridge that
      // reused the port after ours died is another session's live concept.
      // The side-effect-free /identity probe runs only when we know whose
      // bridge to expect; an older server answers 404 and keeps the legacy
      // behaviour.
      if (ourHtml) {
        const id = await io.request(opts.port, '/identity', 'GET', opts.timeout);
        let body = null;
        if (id.ok) { try { body = JSON.parse(id.body); } catch { /* legacy */ } }
        if (foreign(body)) return emit(reason, ' bridge=foreign');
      }
      await io.request(opts.port, '/shutdown', 'POST', opts.timeout);
    }
    return emit(reason);
  };

  // #1295: the owning Claude process ended (idle end of a Remote Control
  // session, archive, restart) — nothing is left that a submission could wake.
  // POST /owner-gone marks the bridge (the page then tells the user to write
  // in the chat instead of waiting) and answers, without stamping "picked up",
  // whether a submission already waits: then the exit line says so
  // (`OWNER_GONE pending=true version=N action=a`) instead of a silent
  // OWNER_GONE. A foreign bridge on our port is never marked.
  const ownerGone = async () => {
    rememberHtml();
    if (ourHtml) {
      const id = await io.request(opts.port, '/identity', 'GET', opts.timeout);
      let body = null;
      if (id.ok) { try { body = JSON.parse(id.body); } catch { /* legacy */ } }
      if (foreign(body)) return emit('OWNER_GONE');
    }
    const r = await io.request(opts.port, '/owner-gone', 'POST', opts.timeout);
    let b = {};
    try { b = JSON.parse(r.body) || {}; } catch { /* older bridge: 404 */ }
    if (r.ok && b.pending === true && !foreign(b)) {
      const version = Number.isInteger(b.version) ? ` version=${b.version}` : '';
      const action = typeof b.action === 'string' && /^[a-z-]+$/.test(b.action) ? ` action=${b.action}` : '';
      // Nothing is left to wake: start the owning session once more, headless (governor/resume.js).
      // Pulser and waker both get here; the per-(session, round) claim lets only the first one start it.
      let resumed = '';
      try {
        const res = (io.resumeConcept || require('./governor/resume').resumeConcept)({
          sessionId: opts.session, cwd: io.cwd ? io.cwd() : process.cwd(),
          version: Number.isInteger(b.version) ? b.version : 0, action: action ? b.action : '',
        });
        if (res && res.ok) resumed = ' resumed=true';
      } catch { /* best effort: the exit line and the page notice still go out */ }
      return emit('OWNER_GONE', ' pending=true' + version + action + resumed);
    }
    return emit('OWNER_GONE');
  };

  // The launch step used to run before the state file was written, which made
  // the very first check fatal. Wait it out instead.
  // Distinct from STATE_GONE on purpose. "The file vanished" means the concept
  // ended and nothing should be re-launched; "the file never showed up" means
  // the launch outran its setup, and re-launching is exactly right. Collapsing
  // the two would tell Claude to stand down on a live concept.
  const deadline = opts.grace * 1000;
  for (let waited = 0; !io.exists(conceptState.resolve(opts.state, { port: opts.port, owner: opts.owner })); waited += intervalMs) {
    if (waited >= deadline) return emit('STATE_NEVER_APPEARED');
    await io.sleep(Math.min(intervalMs, deadline - waited));
  }

  let fails = 0;
  let failingSince = 0;   // io.now() of the first failure in the current streak
  // Cleanup verdicts are debounced (DEFAULTS.confirm): the verdict must be
  // the SAME one on `confirm` consecutive polls. A different verdict (or
  // 'ok') in between resets the count — a rewrite window is a blip, not a
  // trend.
  let lastVerdict = 'ok';
  let verdictRuns = 0;
  const confirmed = (verdict) => {
    if (verdict === lastVerdict) verdictRuns += 1;
    else { lastVerdict = verdict; verdictRuns = 1; }
    return verdict !== 'ok' && verdictRuns >= opts.confirm;
  };
  // Who polled before me, per the server's echo (see pulserId).
  const myId = io.pulserId ? io.pulserId() : pulserId(io.now);
  const myStart = pulserStart(myId);
  let siblingRuns = 0;
  const siblingSeen = (prev, yieldTo) => {
    const prevStart = pulserStart(prev);
    const sibling = prev !== myId && Number.isFinite(prevStart)
      && (yieldTo === 'older' ? prevStart < myStart : prevStart > myStart);
    siblingRuns = sibling ? siblingRuns + 1 : 0;
    return siblingRuns >= DUPLICATE_AFTER;
  };
  // Page liveness (watch mode). The server reports on /pending:
  //   browser_ts     — last poll from ANY tab (legacy any-tab signal),
  //   browser_tabs   — tabs currently registered (polled within the server's
  //                    TAB_STALE_MS and no /bye yet)          — since #397,
  //   browser_bye_ts — last unload beacon                     — since #397.
  // The page counts as closed ONLY when no tab is registered AND a /bye
  // landed after the last poll, BYE_GRACE_MS ago — the user closed the last
  // tab. Silence never counts, however long: Edge's Sleeping Tabs suspend a
  // background tab completely (its heartbeat Worker included), the server
  // drops it from the registry after TAB_STALE_MS, and a silence rule then
  // read every sleeping tab as dead and opened a fresh one — 4 and 6 tabs
  // for two concepts after a few hours. A tab that dies without a beacon
  // (crash, kill) is not reopened; the completion card prints the URL.
  // Against a server without `browser_tabs` (older build) nothing reopens.
  // A reopen fires ONCE; the flag re-arms only after a tab is seen again, so
  // a browser closed on purpose gets one reopen, never a storm.
  let reopened = false;
  let closedRuns = 0;
  // Waker side: version this waker already woke the session for (kept across
  // a re-arm so a fresh waker does not erase the pulser's "already woken").
  const prevBeat = watch ? io.readBeat(opts.state, opts.port) : null;
  let wokeVersion = prevBeat && Number.isInteger(prevBeat.woke_version) ? prevBeat.woke_version : null;
  const beat = () => io.writeBeat(opts.state, opts.port, { id: myId, ts: io.now(), woke_version: wokeVersion, ...(opts.ownerPid > 0 ? { owner_pid: opts.ownerPid } : {}) });
  // Pulser side: consecutive polls that saw an unattended submission.
  let orphanRuns = 0;
  for (;;) {
    rememberHtml();
    // The owner is gone: stop pulsing so the page falls back to "not active",
    // and tell the bridge (#1295) — never in silence over a pending submission.
    if (opts.ownerPid > 0 && !(io.pidAlive || pidAlive)(opts.ownerPid)) return ownerGone();
    if (watch) beat();
    const state = io.checkState(opts.state, opts.port, watch ? io.exists : undefined, opts.owner);
    if (confirmed(state)) {
      if (state === 'gone') return leave('STATE_GONE');
      if (state === 'port-changed') return leave('PORT_CHANGED');
      if (state === 'html-gone') return leave('HTML_GONE');
    }

    const res = opts.mode === 'pulse'
      ? await io.request(opts.port, '/heartbeat?pulser=' + encodeURIComponent(myId), 'POST', opts.timeout)
      : await io.request(opts.port, '/pending?waker=' + encodeURIComponent(myId), 'GET', opts.timeout);

    // Pulser: wake the session for a submission nobody is waiting for. Only
    // looks when the waker's beat is stale or missing, so a healthy waker is
    // the sole /pending poller and the page's "picked up" stamp stays honest.
    if (!watch && res.ok) {
      const b = io.readBeat(opts.state, opts.port);
      const alive = b && Number.isFinite(b.ts) && io.now() - b.ts < beatStaleMs(opts);
      if (alive || opts.successor) orphanRuns = 0;
      else {
        const p = await io.request(opts.port, '/pending', 'GET', opts.timeout);
        let pb = {};
        try { pb = JSON.parse(p.body) || {}; } catch { /* legacy */ }
        const already = b && Number.isInteger(pb.version) && b.woke_version === pb.version;
        if (p.ok && pb.pending && !already && !foreign(pb)) {
          orphanRuns += 1;
          if (orphanRuns >= 2) {
            const version = Number.isInteger(pb.version) ? ` version=${pb.version}` : '';
            const action = typeof pb.action === 'string' && /^[a-z-]+$/.test(pb.action) ? ` action=${pb.action}` : '';
            // The exit IS the wake, but it must not end the keepalive: with
            // the only pulser gone, claude_ts stops and the page flips to
            // `lost` while Claude is mid-implement (#1119). Mark the version
            // as woken (keeping the beat's ts, so the beat stays stale and
            // the successor does not re-emit it), hand the heartbeat to a
            // detached successor, then emit.
            io.writeBeat(opts.state, opts.port, { ...(b || {}), woke_version: Number.isInteger(pb.version) ? pb.version : (b && b.woke_version) ?? null });
            // Only with an integer version: without one `already` can never
            // hold, and every successor would re-emit and respawn forever.
            if (Number.isInteger(pb.version)) {
              try { (io.spawnSuccessor || spawnSuccessor)(myId); } catch { /* the wake still goes out */ }
            }
            return emit('WAKER_MISSING', version + action);
          }
        } else orphanRuns = 0;
      }
    }

    if (res.ok) {
      fails = 0;
      failingSince = 0;
      let body = {};
      try { body = JSON.parse(res.body) || {}; } catch { /* legacy server / treat as not pending */ }
      // A foreign bridge on our port (C1): stay silent — no wake as PENDING,
      // no /shutdown, no further heartbeats keeping it warm — and let Claude
      // restart our concept on a fresh port.
      if (foreign(body)) return emit('FOREIGN_BRIDGE', ` port=${opts.port}`);
      if (!watch) {
        // Duplicate detection (see pulserId): the younger pulser yields.
        if (opts.successor) {
          // Yield to ANY other pulser at once (silent). The parent's own last
          // beat is echoed on our first polls and does not count.
          const prev = body.prev_pulser;
          if (Number.isFinite(pulserStart(prev)) && prev !== myId && prev !== opts.successor) return emit('DUPLICATE_PULSER');
        } else if (siblingSeen(body.prev_pulser, 'older')) return emit('DUPLICATE_PULSER');
      }
      if (watch) {
        // A pending submission outranks everything: it is the wake this
        // task exists for, and the duplicate that also wakes is the lesser
        // evil (Step 5a treats a second wake as stale). Otherwise the OLDER
        // waker yields to the session that re-armed — without /shutdown, the
        // bridge is the younger one's now.
        // --hold-version: the submission the session is working on is no
        // news. Only a different (newer) one wakes; until the close-out's
        // /reset this waker treats the held one like "nothing pending".
        const held = !!body.pending && opts.holdVersion > 0 && body.version === opts.holdVersion;
        const pending = !!body.pending && !held;
        if (!pending && siblingSeen(body.prev_waker, 'younger')) return emit('DUPLICATE_WAKER');
        if (pending) {
          if (opts.gateSession) await relayCleanupDecisions(opts, io);
          const version = Number.isInteger(body.version) ? ` version=${body.version}` : '';
          const action = typeof body.action === 'string' && /^[a-z-]+$/.test(body.action) ? ` action=${body.action}` : '';
          if (Number.isInteger(body.version)) { wokeVersion = body.version; beat(); }
          return emit('PENDING_SUBMISSION', version + action);
        }
        // The held version stays marked as woken, so the pulser's safety net
        // does not wake the session for it either if this waker dies.
        if (held && wokeVersion !== body.version) { wokeVersion = body.version; beat(); }
        // No page reopen while a close-out runs: a user who closed the tab
        // after "Abschließen" is done with it.
        if (opts.liveness > 0 && !held) {
          const seen = Number.isFinite(body.browser_ts) && body.browser_ts > 0 ? body.browser_ts : 0;
          const byeTs = Number.isFinite(body.browser_bye_ts) ? body.browser_bye_ts : 0;
          const closed = body.browser_tabs === 0
            && byeTs > seen && io.now() - byeTs >= BYE_GRACE_MS;
          closedRuns = closed ? closedRuns + 1 : 0;
          if (!closed) {
            reopened = false;
          } else if (!reopened && closedRuns >= CLOSED_CONFIRM) {
            if (ourHtml) {
              reopened = true;
              io.reopen(`http://localhost:${opts.port}/${ourHtml.replace(/^\/+/, '')}`);
            }
          }
        }
      }
    } else {
      // Tolerate transient blips — a single failed request (server busy, a
      // competing request) must not tear the watcher down, or the page goes
      // stale on every hiccup.
      fails += 1;
      if (!failingSince) failingSince = io.now();
      // The pulser NEVER gives up while the state file says the concept is
      // alive. Its exit used to be a second "relaunch the bridge" signal on
      // top of the waker's, and on a bridge that was only slow it left the
      // page red until someone re-armed it by hand — the concept's most
      // common failure. A bridge that is really gone is relaunched off the
      // waker's SERVER_DEAD (or by ss.concept.resume), on the same port, and
      // this pulser simply reconnects. It leaves when the state file does.
      if (watch && fails >= opts.tolerate && io.now() - failingSince >= opts.deadAfter * 1000) {
        return emit('SERVER_DEAD');
      }
      // Exception: no waker is running (between a pickup and the re-arm — an
      // `implement` round can take an hour). Nobody else would ever report the
      // dead bridge, and the page sat on "nicht verbunden" until the session
      // happened to look. Then the pulser is the only one left to say it.
      if (!watch && fails >= opts.tolerate && io.now() - failingSince >= opts.deadAfter * 1000) {
        const b = io.readBeat(opts.state, opts.port);
        const wakerAlive = b && Number.isFinite(b.ts) && io.now() - b.ts < beatStaleMs(opts);
        if (!wakerAlive) return emit('SERVER_DEAD');
      }
    }

    await io.sleep(intervalMs);
  }
}

module.exports = { pidAlive, spawnSuccessor, beatPath, readBeat, writeBeat, beatStaleMs, parseArgs, validate, checkState, readState, isForeignBridge, reopen, reopenCommand, run, pulserId, pulserStart, DEFAULTS, BYE_GRACE_MS, DUPLICATE_AFTER };

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  // Launched from a Bash tool the owner is not on the command line: fall back to the session's pid.
  if (!(opts.ownerPid > 0)) opts.ownerPid = parseInt(process.env.CLAUDE_PID, 10) || 0;
  // The owning session's id, for a resume once the owner is gone with a submission pending (#1295).
  if (!opts.session) opts.session = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
  const err = validate(opts);
  if (err) {
    process.stderr.write(`concept-watch: ${err}\n`);
    process.stderr.write('usage: concept-watch.js --mode pulse|watch --port <n> --state <abs path> [--owner <token>] [--owner-pid <n>] [--interval 20] [--grace 60] [--liveness 900] [--hold-version <n>] [--gate-session <id>] [--session <id>]\n');
    process.exit(2);
  }
  // A crash must still announce itself as a reason line, not as a stack trace:
  // the exit IS the wake, and an unhandled rejection would exit 1 with nothing
  // the reason → action table can key off.
  run(opts).catch(() => finish(opts.mode === 'pulse' ? 'PULSER' : 'WAKER', 'SERVER_DEAD'));
}
