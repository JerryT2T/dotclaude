#!/usr/bin/env node
/**
 * @hook ss.concept.resume
 * @version 0.14.0
 * @event SessionStart
 * @plugin devops
 * @description Recover an open concept session after a Claude restart, and age out
 *   orphan concept stores (7 days, a kept spec 30 days — sweepConceptStores).
 *   Reads the state file of every open concept (hooks/lib/concept-state.js; written
 *   by /auto-concept Step 3), each on its own: probes its bridge, and instructs
 *   Claude to re-arm everything that watches it — the two detached background
 *   tasks (keepalive pulser, pickup waker; no backstop cron since it woke the
 *   model every 15 min for nothing) — plus pick up
 *   any unprocessed submission immediately. All three are session-scoped and
 *   die with the prior session; re-arming only the cron left the resumed
 *   session watching on a path that fires just while the REPL is idle, so a
 *   submission could rot in the bridge while the page still showed a green
 *   indicator (issue #276). A bridge that died with the session is relaunched
 *   on the same port whether or not a submission is pending (#348) — the
 *   server is a background Bash task too, and it used to stay dead until
 *   someone noticed the red indicator.
 *
 *   Trust model: a concept state file is treated as a per-project
 *   state file, NOT as authenticated control input. We accept that anyone
 *   with write access to the project tree can author it, but we do NOT let
 *   `html_path` steer Claude at arbitrary paths — it must be a clean
 *   relative path under `docs/concepts/` and end in `.html`. The file is
 *   also gitignored so a malicious branch cannot smuggle one in via PR.
 *
 *   Parallel sessions: a concept whose waker belongs to another LIVING Claude
 *   process (the beat file's `owner_pid`) is that session's and is left alone.
 *   A watcher of an older plugin copy records no process; then both sessions
 *   may process the same submission, and the bridge's optimistic /reset (409
 *   on version mismatch) prevents data loss but not duplicate Step 5 work.
 *
 *   Size: one concept takes 2.1 to 2.5 KB, and the reply shares the harness limit
 *   (lib/context-cap.js) with every other start hook. Submissions come first and in
 *   full, the rest as one line each with its steps in a file (`fold`).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const conceptState = require('../lib/concept-state');

// The session's directory, not the hook process's: Desktop starts hooks of a
// worktree session in the repo root (see hook-input sessionCwd).
// Only as the hook entry point: imported by a test, a sync stdin read blocks forever.
const sessionInput = require.main === module ? require('../lib/hook-input').sessionCwd() : { cwd: process.cwd(), hook: null };
const sessionCwd = sessionInput.cwd;

/**
 * The project root that owns the open concept (#1245). Normally the session cwd.
 * A session started in a parent folder (no repo) or a repo root has no state
 * file of its own when the concept runs in a linked worktree below it
 * (`<base>/.claude/worktrees/<wt>/` or `<base>/<repo>/.claude/worktrees/<wt>/`),
 * so look there: every worktree with a state file counts, the most recently
 * written first. Bounded scan.
 * @returns {string[]} never empty: `base` itself when nothing is open
 */
function findConceptRoots(base) {
  const has = d => Math.max(0, ...conceptState.list(d).map(e => e.mtimeMs));
  if (conceptState.any(base)) return [base];
  const subdirs = d => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(d, e.name)); } catch { return []; } };
  const candidates = [];
  const wtsOf = repo => subdirs(path.join(repo, '.claude', 'worktrees'));
  candidates.push(...wtsOf(base));
  for (const repo of subdirs(base).slice(0, 200)) {
    if (path.basename(repo).startsWith('.')) continue;
    candidates.push(...wtsOf(repo));
  }
  const found = candidates.map(c => [c, has(c)]).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]).map(([c]) => c);
  return found.length ? found : [base];
}
const findConceptRoot = (base) => findConceptRoots(base)[0];
const roots = findConceptRoots(sessionCwd);
const cwd = roots[0];
const STATE_PATH = conceptState.legacyPath(cwd);

// Age-out: if a state file is older than 24h and the server is gone,
// we just delete the orphan. Real concept sessions almost never run that long.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
// A waker writes its beat on every poll (20 s); older, it may be a leftover.
const BEAT_FRESH_MS = 90 * 1000;

/**
 * Validate the html_path field. Constraints:
 *   - relative (no drive letter, no leading / or \)
 *   - no traversal segments (`..`)
 *   - lives under `docs/concepts/`
 *   - ends in `.html`
 * The hook injects this string into stdout instructions that Claude will
 * act on, so we tighten the allowed shape to make sure a forged state
 * file cannot point Claude at arbitrary repository files.
 */
function isValidHtmlPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 256) return false;
  if (/^[a-zA-Z]:[\\/]/.test(p)) return false; // windows drive
  if (p.startsWith('/') || p.startsWith('\\')) return false; // absolute posix
  const norm = p.replace(/\\/g, '/');
  if (norm.split('/').includes('..')) return false; // traversal
  if (!norm.startsWith('docs/concepts/')) return false;
  if (!norm.endsWith('.html')) return false;
  return true;
}

/**
 * The concept page's own URL. The bridge serves the page only at its path;
 * the bare root `/` was a 404 before #1323. Pure.
 */
function pageUrl(state) {
  const rel = String(state.html_path || '').replace(/\\/g, '/');
  return `http://localhost:${state.port}/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

/** True when `obj` is a state file this hook can act on. Pure. */
function isValidState(obj) {
  if (!obj || typeof obj.port !== 'number') return false;
  if (!Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) return false;
  if (!isValidHtmlPath(obj.html_path)) return false;
  if (obj.slug !== undefined && typeof obj.slug !== 'string') return false;
  if (obj.slug && !/^[a-zA-Z0-9._-]{1,80}$/.test(obj.slug)) return false;
  // `owner` (#417) is echoed into --owner arguments; keep it a plain token.
  if (obj.owner !== undefined && (typeof obj.owner !== 'string' || !/^[a-zA-Z0-9._-]{1,40}$/.test(obj.owner))) return false;
  // `paused_at` (#555) is an ISO timestamp written by the auto-concept pause.
  if (obj.paused_at !== undefined && !(typeof obj.paused_at === 'string' && Number.isFinite(Date.parse(obj.paused_at)))) return false;
  return true;
}

/** The user paused this concept (#555): bridge and watchers are stopped on
 *  purpose, the page and its decisions wait for "weiter mit dem Concept". */
function isPaused(state) {
  return Boolean(state && typeof state.paused_at === 'string' && Number.isFinite(Date.parse(state.paused_at)));
}

/**
 * The open concepts of `root`. A file that PARSES but fails the schema is
 * deleted on the way out: nothing can ever resume it, and left alone it
 * outlives every session — the completion card read one such corpse (an
 * absolute `html_path` from before #284) as "a concept owns the session
 * title" for a month. A file that does not parse is left alone: it may be
 * mid-write by a bridge starting up right now.
 */
function readStates(root) {
  return conceptState.list(root).filter((e) => isValidState(e.state) || (conceptState.remove(e.path), false))
    .map((e) => ({ ...e, root }));
}

/** Is this concept another living Claude process's? Its waker's beat names the process. */
function servedElsewhere(entry, now = Date.now()) {
  const me = parseInt(process.env.CLAUDE_PID, 10);
  if (!me) return false; // cannot tell our own watchers from another session's
  const b = conceptState.readBeat(entry.root, entry.state.port);
  if (!b || !(b.owner_pid > 0) || b.owner_pid === me) return false;
  try { process.kill(b.owner_pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  if (now - b.ts < BEAT_FRESH_MS) return true;
  // The waker ends with the submission it picked up, so the beat ages while its session works on
  // the round. That session still owns the page if its record is older than the beat: a pid that
  // was handed to a new process has a younger one, or none.
  if (!(now - b.ts < STALE_AFTER_MS)) return false;
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', `${b.owner_pid}.json`), 'utf8'));
    return Number.isFinite(rec.startedAt) && rec.startedAt <= b.ts;
  } catch { return false; }
}

/**
 * The close-out finished (`finalize:done` in the journal, after this open) but
 * the state file stayed: the session ended before it removed it, or an older
 * plugin copy removed only the shared one. Nothing is left to resume.
 */
function isClosed(state, store) {
  const last = store.progress[store.progress.length - 1];
  if (store.unprocessed || !last || last.action !== 'finalize:done') return false;
  return !(Date.parse(last.ts) < Date.parse(state.started_at));
}

/**
 * Directory of the durable store for a concept (#284): the rule the server
 * uses too (`storeName` in hooks/lib/concept-state.js).
 */
function storeDirFor(htmlPath, root = cwd) {
  return conceptState.storeDir(root, htmlPath);
}

/**
 * Read whatever the bridge managed to persist, WITHOUT needing it to be alive.
 *
 * This is the half that did not exist before. The hook used to probe
 * `/heartbeat` and give up when it failed, because there was nothing on disk
 * to fall back to — which is precisely why a submission lost to a usage-limit
 * watchdog reap was unrecoverable and, worse, invisible.
 *
 * @returns {{unprocessed:boolean, version:number|null, marker:object|null,
 *            lastCheckpoint:object|null, progress:object[], attachments:number,
 *            storeDir:string, present:boolean, lastActivityAt:string|null,
 *            hasDraft:boolean}}
 */
function readStore(storeDir) {
  const empty = {
    unprocessed: false, version: null, marker: null, lastCheckpoint: null,
    progress: [], attachments: 0, storeDir, present: false,
    lastActivityAt: null, hasDraft: false,
  };
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(path.join(storeDir, 'state.json'), 'utf8'));
  } catch { /* absent, damaged or locked */ }
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(storeDir, 'UNPROCESSED'), 'utf8'));
  } catch { /* absent = clean teardown */ }
  // The marker alone still says that a submission waits: the server rebuilds it from the journal.
  const lostState = !state || typeof state !== 'object';
  if (lostState && !marker) return empty;
  if (lostState) state = { version: marker.version };

  // `submitted: true` in the persisted payload is the authoritative signal.
  // The marker file is corroborating evidence of HOW the process died
  // (watchdog reap / crash vs. a clean exit), not the source of truth — a
  // marker write can fail on a full disk while the fsynced payload is fine.
  let unprocessed = lostState;
  if (!lostState) try {
    const payload = JSON.parse(state.decisions);
    unprocessed = payload && payload.submitted === true;
  } catch { /* unparseable payload — treat as nothing pending */ }

  const progress = [];
  try {
    const raw = fs.readFileSync(path.join(storeDir, 'journal.jsonl'), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && rec.type === 'progress') progress.push(rec);
      } catch { /* skip a torn final line */ }
    }
  } catch { /* no journal yet */ }

  let attachments = 0;
  try {
    attachments = fs.readdirSync(path.join(storeDir, 'attachments')).length;
  } catch { /* none */ }

  // Last activity (#426): the newest of state.json's `saved_at`, every draft
  // snapshot's `ts`, and the journal's tail — each with the file mtime as the
  // fallback. `started_at` in concept-active.json only says when the concept
  // was OPENED; a concept that saved a draft last night is not abandoned
  // because it was opened the day before. `hasDraft` is true when a snapshot
  // holds a typed note (a `text:` key with content — the server's own
  // DRAFT_RECOVER_PREFIX): that is the irreplaceable half of the blob and
  // makes the concept live whatever its age.
  const times = [];
  const addTime = (iso) => { const t = Date.parse(iso); if (Number.isFinite(t)) times.push(t); };
  const addMtime = (file) => { try { times.push(fs.statSync(file).mtimeMs); } catch { /* absent */ } };
  if (typeof state.saved_at === 'string') addTime(state.saved_at); else addMtime(path.join(storeDir, 'state.json'));
  addMtime(path.join(storeDir, 'journal.jsonl'));
  let hasDraft = false;
  try {
    const draftsDir = path.join(storeDir, 'drafts');
    for (const name of fs.readdirSync(draftsDir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(draftsDir, name);
      try {
        const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (snap && typeof snap.ts === 'string' && Number.isFinite(Date.parse(snap.ts))) addTime(snap.ts); else addMtime(file);
        const blob = snap && snap.state && typeof snap.state === 'object' ? snap.state : {};
        if (Object.keys(blob).some((k) => k.startsWith('text:') && typeof blob[k] === 'string' && blob[k].trim())) hasDraft = true;
      } catch { addMtime(file); /* torn snapshot — the mtime still counts as activity */ }
    }
  } catch { /* no drafts dir */ }
  const lastActivityAt = times.length ? new Date(Math.max(...times)).toISOString() : null;

  return {
    unprocessed,
    version: typeof state.version === 'number' ? state.version : null,
    marker,
    lastCheckpoint: progress.length ? progress[progress.length - 1] : null,
    progress,
    attachments,
    storeDir,
    present: true,
    lastActivityAt,
    hasDraft,
  };
}

/**
 * The verification mandate. The user's rule is auto-resume, but auto-resume
 * that trusts a checkpoint is how you double-ship: the checkpoint records what
 * a previous run *believed* it had done, and it died precisely because
 * something went wrong. So the checkpoint is only ever a place to LOOK.
 * Reality — git, gh — decides what actually happened, and the resumed run
 * continues from the observed state.
 */
function buildVerificationMandate(store) {
  const cp = store.lastCheckpoint;
  const lines = [
    `RECOVERY (concept bridge, store ${store.storeDir}): an unprocessed submission ` +
    `(version ${store.version}) survived a teardown` +
    (store.marker && store.marker.reason ? ` — cause: ${store.marker.reason}` : '') +
    `. The user's work was preserved on disk; do NOT ask them to redo it.`,
  ];
  if (cp) {
    lines.push(
      `A previous run got as far as: action=${cp.action || '?'}, step=${cp.step || '?'}, ` +
      `status=${cp.status || '?'}, artifacts=${JSON.stringify(cp.artifacts || {})}.`
    );
    // The LAST checkpoint alone is a trap for a multi-part action: a
    // `finalize` that died after its ship part looks exactly like a
    // stand-alone ship, so a resumed run verifies the release, calls the job
    // done, and never runs the cleanup part — leaving the concept files, the
    // durable store and concept-active.json behind. Emit the full trail and
    // name the remaining parts explicitly.
    if (store.progress.length > 1) {
      lines.push(
        `Full checkpoint trail (oldest first): ` +
        store.progress
          .map((p) => `${p.action || '?'}/${p.step || '?'}=${p.status || '?'}`)
          .join(', ') + '.'
      );
    }
    if (store.progress.some((p) => String(p.action || '').startsWith('finalize'))) {
      lines.push(
        `This was a close-out (\`finalize\`): it has FOUR parts in fixed order — ` +
        `issues, implement (the follow-ups routed to "jetzt umsetzen", built through ` +
        `the devops role agents), ship, then Step 6 cleanup. Re-read the submission ` +
        `payload for \`issues\`/\`implement\`/\`ship\`/\`disposition\` and finish every ` +
        `part the trail does not already show as done. Finishing only the part the ` +
        `last checkpoint names is the failure mode this trail exists to prevent.`
      );
    }
  } else {
    lines.push(`No progress checkpoint was written — the previous run died before it started processing.`);
  }
  lines.push(
    `VERIFY BEFORE YOU ACT — the checkpoint says where to look, never what to trust. ` +
    `Establish the real state first: for a branch, \`git rev-parse --verify <branch>\` and \`git log\`; ` +
    `for a PR, \`gh pr view <n> --json state,mergedAt\`; for issues, \`gh issue view <n>\`; ` +
    `for code changes, read the files. THEN resume from what you observed, not from the checkpoint: ` +
    `never re-create a branch/PR/issue that exists, never re-merge a merged PR, never re-run a ` +
    `completed step. Checkpoint each further step via POST /progress as you go.`
  );
  if (store.attachments > 0) {
    lines.push(
      `${store.attachments} attachment(s) are in ${path.join(store.storeDir, 'attachments')} — ` +
      `read the referenced images with the Read tool when processing the comments.`
    );
  }
  return lines.join(' ');
}

/**
 * Fire-and-forget POST /shutdown. We don't wait for the response — even on
 * Windows with PID recycling, the server's listening socket is on the port
 * we know, and the watchdog already handles the no-response case. Best-effort
 * graceful termination; the watchdog is the safety net.
 */
function postShutdown(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/shutdown', method: 'POST', timeout: timeoutMs },
      (res) => { res.resume(); res.on('end', resolve); }
    );
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.end();
  });
}

/**
 * Is this concept abandoned? Measured from the LAST ACTIVITY — the later of
 * `started_at` (when it was opened) and the durable store's newest save /
 * draft / journal write — not from the open alone (#426): a multi-day review
 * with a draft from last night was pruned silently on day two because the
 * open was more than 24 h ago. A store holding a typed note is never stale.
 * @param {object} state — concept-active.json
 * @param {object} [store] — readStore() result (optional: no store → age of the open)
 */
function isStale(state, store) {
  // A paused concept is parked, not abandoned (#555): the pause may last a week.
  if (isPaused(state)) return false;
  if (store && store.hasDraft) return false;
  const stamps = [state.started_at, store && store.lastActivityAt]
    .map((s) => (typeof s === 'string' ? Date.parse(s) : NaN))
    .filter(Number.isFinite);
  if (!stamps.length) return false;
  return (Date.now() - Math.max(...stamps)) > STALE_AFTER_MS;
}

/**
 * GET http://localhost:{port}{pathname}, returns parsed JSON or null.
 * Short timeout — if the server is dead the connect should fail fast on
 * localhost and we don't want to block SessionStart on a slow probe.
 */
function probe(port, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: pathname, timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/**
 * A `node "<script>"` prefix that still resolves after an in-session `/do-ship`.
 *
 * A cron outlives a plugin rebuild. `ss.plugin.update.rebuildCache` writes the
 * new version under a fresh `.../devops/<version>/` directory and removes the
 * old one, so an absolute path baked into a cron prompt dangles from that
 * moment on and every tick fails MODULE_NOT_FOUND — once a minute, silently,
 * for the rest of the session. Same reasoning and same shape as
 * `ss.git.sync`: in the versioned cache layout, resolve from the HIGHEST
 * version directory at run time and fall back to the literal path if the
 * glob comes up empty. Several version directories coexist in practice
 * (0.145.1, 0.147.0, 0.148.0 were all present at once), and a plain
 * `head -1` on the lexical listing picked the oldest — a stale tick script
 * next to hooks already running the newest. `sort -V` orders 0.9 < 0.10.
 * A dev/marketplace checkout has no version directory, so it just uses the
 * literal path.
 */
function resolveScript(name, baseDir = __dirname) {
  const literal = path.resolve(baseDir, '..', '..', 'scripts', name);
  const versionDir = path.resolve(baseDir, '..', '..');
  if (!/^\d+\.\d+\.\d+/.test(path.basename(versionDir))) return `node "${literal}"`;
  const parent = path.dirname(versionDir).replace(/\\/g, '/');
  return `f="$(ls -d "${parent}"/*/scripts/${name} 2>/dev/null | sort -V | tail -1)"; node "\${f:-${literal.replace(/\\/g, '/')}}"`;
}

/**
 * The combined heartbeat + auto-poll cron body. Canonical definition lives in
 * `skills/auto-concept/deep-knowledge/bridge-server.md` § step 3; this mirrors it so
 * a resumed session re-arms exactly what the original session had.
 *
 * The body used to spell out all three steps inline — 1128 characters of gate,
 * heartbeat, `curl | python -c` probe and pending-branch procedure. Claude Code
 * renders a cron's whole prompt as its card in the background tasks panel, so
 * that one card filled the panel and hid every other task. The procedure did
 * not shrink; it moved into `scripts/concept-tick.js`, which prints an
 * instruction only on the ticks that need one and stays silent otherwise.
 *
 * Two phrasings here are load-bearing and must not be "tidied up":
 *   - It has to START with `Silently run`. `prompt.flow.silent-turn` classifies
 *     a cron tick as a silent turn only when the prompt OPENS with a silence
 *     marker; anything in front of it (a `Concept bridge, port N — ` lead-in,
 *     say) makes every tick look like a real user turn, and the completion-card
 *     reminder plus the stop-hook enforcement fire once a minute.
 *   - It has to contain the literal `port ${port}`. The cleanup path sweeps
 *     orphaned crons via CronList "every cron whose prompt mentions
 *     `port {port}`" once the state file — and with it `cron_id` — is gone.
 *     `--port ${port}` alone does not match that phrasing.
 */
function buildCronBody(port, statePath = STATE_PATH, owner = '') {
  return (
    `Silently run via Bash: ${resolveScript('concept-tick.js')} ` +
    `--port ${port} --state "${statePath}"${owner ? ` --owner "${owner}"` : ''} ` +
    `— this services the concept bridge on port ${port}. ` +
    `No output → produce NO output (silent tick). ` +
    `Any output IS your instruction for this tick: follow it exactly.`
  );
}

/**
 * The two detached background tasks from `bridge-server.md` § step 3, now a
 * single script in two modes rather than a shell loop duplicated across three
 * documents.
 *
 * Background Bash tasks are session-scoped exactly like crons, so a restart
 * kills them too — and this hook used to re-arm only the cron. That left a
 * resumed session with the failure mode from issue #276: the cron is idle-only
 * and lags by minutes, so a submission could sit unread while the page still
 * showed a green indicator.
 *
 * The state path is passed ABSOLUTE. The shell version tested a relative
 * `.claude/concept-active.json` against the task cwd, which is not always the
 * project root the state file lives in — both watchers then exited STATE_GONE
 * on their first iteration.
 *
 * @param {number} port
 * @param {string} statePath absolute path to the concept's state file
 */
function buildBackgroundTasks(port, statePath, owner = '') {
  const script = path.join(__dirname, '..', '..', 'scripts', 'concept-watch.js');
  const invoke = (mode) =>
    `node "${script}" --mode ${mode} --port ${port} --state "${statePath}"${owner ? ` --owner "${owner}"` : ''}`;
  return { pulser: invoke('pulse'), waker: invoke('watch') };
}


/**
 * The instruction text handed to the resumed Claude session.
 * @param {{port:number, html_path:string, slug?:string}} state
 * @param {'pending'|'idle'|'unknown'} pendingState
 */
function buildResumeInstructions(state, pendingState, statePath = STATE_PATH, store = null) {
  const bg = buildBackgroundTasks(state.port, statePath, state.owner || '');
  const server = path.join(__dirname, '..', '..', 'scripts', 'concept-server.py');
  const lines = [];

  lines.push(
    `An open /auto-concept session was found in this project ` +
    `(port ${state.port}, html_path ${state.html_path}, slug ${state.slug || '?'}). ` +
    `The bridge server is alive, but everything that watched it is gone — background Bash tasks ` +
    `are session-scoped just like crons. Re-arm both now. There is NO polling cron any more (every cron fire ` +
    `was a model turn that found nothing to do): the waker wakes you on a submission, and the pulser wakes you ` +
    `(PULSER_EXIT reason=WAKER_MISSING) if the waker died while a submission was pending.`
  );
  // #1406: the probe is a snapshot. A bridge that ends between it and the first
  // command left the session re-arming watchers around a dead port.
  lines.push(
    `FIRST check it still answers: curl -s http://localhost:${state.port}/heartbeat. Connection refused → the bridge ` +
    `ended after this check: relaunch it on the SAME port before anything below: ` +
    `\`python "${server}" ${state.port} "${conceptState.rootOf(statePath)}" --html "${state.html_path}"${inAppFlag()}\` ` +
    `(Bash tool, run_in_background: true — no trailing &, no nohup).`
  );
  if (state.cron_id) {
    lines.push(
      `(a) LEGACY cron: the state file still names cron_id ${state.cron_id} from an older version — CronDelete it ` +
      `(ignore "not found"), then remove \`cron_id\` from the state file. Do NOT create a new cron.`
    );
  }
  lines.push(
    `(b) Keepalive pulser — launch as a background Bash task (run_in_background: true). Without it ` +
    `the page's connection indicator goes red within 90s and nothing backs up the waker: ${bg.pulser}`
  );
  lines.push(
    `(c) PRIMARY pickup path, the pickup waker — launch as a background Bash task ` +
    `(run_in_background: true). It exits the moment a submission lands and wakes you, with no user ` +
    `chat message required, and MUST be re-launched after every processing round: ${bg.waker}`
  );

  if (pendingState === 'pending') {
    lines.push(
      `IMMEDIATELY ALSO process the pending submission BEFORE waiting on any of the above: ` +
      `curl -s http://localhost:${state.port}/decisions, parse, then run auto-concept SKILL.md Step 5 ` +
      `(bake the submitted round + write the next round fragment + concept-build.js build for ${state.html_path} — step2-build.md, never a hand edit of the page — then POST /reload, conditional /reset with the captured _version). ` +
      `The user already submitted and is waiting — do not delay this on a schedule.`
    );
    // A checkpoint means a PREVIOUS run already started processing this very
    // submission and died partway. Re-running it blind is how a half-finished
    // ship becomes a double ship, so the verification mandate applies here
    // just as it does to a dead-bridge recovery.
    if (store && store.lastCheckpoint) {
      lines.push(buildVerificationMandate(store));
    }
  } else if (pendingState === 'unknown') {
    lines.push(
      `The /pending probe was inconclusive (timeout, non-200, or malformed JSON). ` +
      `Do NOT assume idle. Fetch /decisions once now: curl -s http://localhost:${state.port}/decisions. ` +
      `If submitted=true, run Step 5 immediately (bake + fragment + build for ${state.html_path}, /reload, conditional /reset). ` +
      `If submitted=false, the waker from (c) catches any later submission.`
    );
  } else {
    lines.push(
      `No submission is pending right now. Once (b) and (c) are running the waker picks up the next ` +
      `submission within ~20s on its own — the user does not have to announce it in chat.`
    );
  }

  return lines.join(' ');
}

/**
 * Instructions for the case the hook could not handle at all before: the
 * bridge process is GONE, but the user's submission is on disk.
 *
 * The old code path exited 0 here. That silence is the bug the user actually
 * hit — Claude ran out of budget, the watchdog reaped the bridge 30 min later,
 * and the next session had no idea anything had ever been submitted.
 */
/** ` --in-app-browser` when the person chose the Desktop app's pane: its tab is theirs, not a probe (concept-server.py). */
function inAppFlag() {
  try {
    const choice = require('../lib/browser-choice');
    return choice.resolveBrowser().id === choice.IN_APP ? ' --in-app-browser' : '';
  } catch { return ''; }
}

function buildDeadBridgeRecovery(state, store, statePath = STATE_PATH) {
  const server = path.join(__dirname, '..', '..', 'scripts', 'concept-server.py');
  const bg = buildBackgroundTasks(state.port, statePath, state.owner || '');
  return [
    buildVerificationMandate(store),
    `The bridge process itself is gone. Relaunch it on the SAME port so the open tab and the ` +
    `state file stay valid — it restores the pending submission from the store automatically: ` +
    `\`python "${server}" ${state.port} "${conceptState.rootOf(statePath)}" --html "${state.html_path}"${inAppFlag()}\` ` +
    `(Bash tool, run_in_background: true — no trailing &, no nohup).`,
    `Then confirm the recovery with \`curl -s http://localhost:${state.port}/recovery\`, ` +
    `re-arm the keepalive pulser (${bg.pulser}) and the pickup waker (${bg.waker}), ` +
    `and process the recovered submission.`,
    // A submission that arrived just before a pause (#555) outranks the pause:
    // once the bridge runs again, the state file must stop claiming it is paused.
    ...(isPaused(state)
      ? [`The concept was paused (paused_at ${state.paused_at}); the relaunch ends the pause — delete \`paused_at\` ` +
         `from ${statePath} (read-modify-write) once the bridge answers.`]
      : []),
  ].join(' ');
}

/**
 * A dead bridge with NOTHING pending (#348). The bridge server, the keepalive
 * pulser and the pickup waker are all session-scoped and die with every
 * Claude restart — observed three times in one concept. The page then shows
 * "Claude nicht verbunden" until someone notices and relaunches all three by
 * hand on the same port. This branch used to exit silently unless a
 * submission was on disk; now the resumed session relaunches the bridge on
 * the recorded port whether or not anything is pending, so the page
 * reconnects on its own.
 */
function buildDeadBridgeRelaunch(state, statePath = STATE_PATH) {
  const server = path.join(__dirname, '..', '..', 'scripts', 'concept-server.py');
  const bg = buildBackgroundTasks(state.port, statePath, state.owner || '');
  return [
    `An open /auto-concept session was found in this project (port ${state.port}, html_path ${state.html_path}, ` +
    `slug ${state.slug || '?'}), but the bridge does not answer /heartbeat — the previous Claude session took ` +
    `the server and both watchers with it. Nothing is pending on disk, but the open page may hold a round the user ` +
    `submitted after the bridge ended; it re-sends that by itself once the bridge answers. Relaunch the bridge now, on the SAME ` +
    `port so the open tab and the state file stay valid: ` +
    `\`python "${server}" ${state.port} "${conceptState.rootOf(statePath)}" --html "${state.html_path}"${inAppFlag()}\` ` +
    `(Bash tool, run_in_background: true — no trailing &, no nohup). If it exits because the port is already ` +
    `bound, another session brought the bridge back — skip the relaunch and only re-arm the watchers.`,
    `Then verify the heartbeat round-trips (POST /heartbeat, then GET /heartbeat must return a non-zero ` +
    `claude_ts), re-arm the keepalive pulser (${bg.pulser}) and the pickup waker (${bg.waker}) as background ` +
    `Bash tasks (run_in_background: true) — no backstop cron${state.cron_id ? `; CronDelete the legacy cron ${state.cron_id} if it is still listed` : ''}. The page reconnects on its own ` +
    `once the heartbeat is back — the user does not have to reload.`,
    `Finally rewrite ${statePath} in place (read-modify-write, keep every other field): \`started_at\` = now ` +
    `(ISO), \`server_pid\` = the relaunched bridge's PID, and drop \`cron_id\` if present. Until then ` +
    `the file still describes the dead bridge, and a state opened more than 24 h ago reads as abandoned (#563).`,
  ].join(' ');
}

/**
 * A paused concept (#555): one line, no relaunch. The user stopped the bridge
 * and its watchers on purpose; relaunching them at every session start or
 * compact would undo the pause while nobody is there. The model resumes only
 * when the user's prompt continues the concept.
 */
function buildPausedHint(state) {
  return `Paused /auto-concept page in this project (slug ${state.slug || '?'}, port ${state.port}, ` +
    `html_path ${state.html_path}, paused at ${state.paused_at}). Do NOT relaunch the bridge or re-arm watchers now. ` +
    `Only when the user's prompt continues this concept ("weiter mit dem Concept", "Concept fortsetzen"), follow ` +
    `auto-concept § Resume from pause; any other prompt leaves the pause alone.`;
}

/**
 * The resume offer (#1239): an unfinished concept with nothing pending and no
 * bridge (dead, or paused on purpose) is no longer relaunched silently where
 * the devops mod can ask. The hook writes this file; the mod shows one band
 * above the input — Fortsetzen / Später / Abschließen — and nothing relaunches
 * before the person picks. Without the mod (feature `claude-mods` closed) the
 * old paths stay: the #348 relaunch, the #555 paused hint.
 */
const OFFER_PATH = path.join(cwd, '.claude', 'concept-resume-offer.json');

/** A thread's person never sees the band, so an orphaned bridge is relaunched there without asking (#1406). */
function inThread(hook) {
  try {
    const pt = require('../lib/project-thread');
    return !!hook && (pt.isMarked(hook.session_id) || pt.transcriptSaysThread(hook.transcript_path));
  } catch { return false; }
}

function modsAllowed() {
  try { return require('../lib/features').featureAllowed('claude-mods') === true; } catch { return false; }
}

/** Title and newest round of the page on disk; never throws. Pure on its input string. */
function pageFacts(html) {
  const s = String(html || '');
  const t = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(s);
  let round = 0;
  const re = /data-iteration="(\d{1,4})"/g;
  let m;
  while ((m = re.exec(s))) round = Math.max(round, Number(m[1]));
  return { title: t ? t[1].trim() : '', round };
}

function buildResumeOffer(state, store, html) {
  const facts = pageFacts(html);
  const last = [state.paused_at, store && store.lastActivityAt, state.started_at]
    .map((x) => Date.parse(x || '')).filter(Number.isFinite).sort((a, b) => b - a)[0];
  return {
    slug: state.slug || path.basename(state.html_path, '.html'),
    title: facts.title || state.slug || path.basename(state.html_path, '.html'),
    round: facts.round || null,
    last_at: Number.isFinite(last) ? new Date(last).toISOString() : null,
    paused: isPaused(state),
    port: state.port,
    html_path: state.html_path,
    written_at: new Date().toISOString(),
  };
}

function writeResumeOffer(offer, file = OFFER_PATH) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(offer, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    return true;
  } catch { return false; }
}

function deleteResumeOffer(file = OFFER_PATH) {
  try { fs.unlinkSync(file); } catch { /* none */ }
}

/**
 * What the model reads when the band asks instead of it relaunching (#1239).
 * The band shows one concept; a further one (`band: false`) is asked in chat.
 */
function buildOfferHint(state, offer, statePath = STATE_PATH, { band = true } = {}) {
  const slug = offer.slug;
  const server = path.join(__dirname, '..', '..', 'scripts', 'concept-server.py');
  const bg = buildBackgroundTasks(state.port, statePath, state.owner || '');
  const relaunch =
    `relaunch the bridge on the SAME port: \`python "${server}" ${state.port} "${conceptState.rootOf(statePath)}" --html "${state.html_path}"${inAppFlag()}\` ` +
    `(Bash tool, run_in_background: true; a bound port means another session brought it back), verify the heartbeat ` +
    `round-trips, re-arm the keepalive pulser (${bg.pulser}) and the pickup waker (${bg.waker}) as background tasks, and ` +
    `rewrite ${statePath} in place: \`started_at\` = now, \`server_pid\` = the new PID, drop \`cron_id\`.`;
  return [
    `Unfinished /auto-concept "${offer.title}" (slug ${slug}, round ${offer.round || '?'}, ` +
    `${offer.paused ? `paused at ${state.paused_at}` : 'bridge gone with the previous session'}, nothing pending). ` +
    (band
      ? `The devops band above the input asks the person: Fortsetzen / Später / Abschließen. `
      : `The band above the input already asks about another open concept, so your first reply offers this one in one line: Fortsetzen / Später / Abschließen. `) +
    `Do NOT relaunch the bridge or re-arm watchers now${band ? ', and do not mention it in a reply' : ''} — except in a Claude ` +
    `Projects thread (the person reads only the thread, never the band): there ` +
    (offer.paused
      ? 'your first reply offers the same three choices in one line.'
      : 'do the relaunch below at once, before the task of the prompt: the open page may hold a submitted round.'),
    `Only when the person's prompt is "Konzept ${slug} fortsetzen" (the band's button) or otherwise continues this concept: ` +
    `delete ${OFFER_PATH}, then: ${relaunch}` +
    `${offer.paused ? ` Delete \`paused_at\` from ${statePath} in the same rewrite.` : ''} ` +
    `Read any submission the bridge recovers first, then open the page in the person's browser as in ` +
    `auto-concept Step 3 (step3-open-browser.md, the page URL ${pageUrl(state)} — never the bare root ` +
    `http://localhost:${state.port}/) and end with the waiting card.`,
    `When the prompt is "Konzept ${slug} abschließen": delete ${OFFER_PATH} and run the auto-concept close-out ` +
    `(Step 6, its disposition question) for this concept. Any other prompt leaves the concept alone.`,
  ].join(' ');
}

/** Orphan store age-out: 7 days, 30 for a spec kept after code landed (#936). */
const ORPHAN_STORE_MS = 7 * 24 * 60 * 60 * 1000;
const KEPT_SPEC_MS = 30 * 24 * 60 * 60 * 1000;

/** Store names of the pages in folders below docs/concepts/: a store name alone does not lead back to its page. */
function nestedStores(root) {
  const out = new Set();
  const walk = (rel, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory() && depth < 4) walk(`${rel}/${e.name}`, depth + 1);
      else if (depth && /\.html$/i.test(e.name)) out.add(conceptState.storeName(`${rel}/${e.name}`));
    }
  };
  walk('docs/concepts', 0);
  return out;
}

/**
 * The orphan sweep of auto-concept Step 6a (`step6-closeout.md` § Orphan
 * sweep), run at every session start so a kept spec's 30 days end by
 * themselves — the card carries no reminder of it. A store is swept only when
 * its concept page is gone, it holds no UNPROCESSED submission, it is not the
 * active concept's store, and its `state.json` (else the folder) is older
 * than the window. File operations only; never throws.
 * @param {string|string[]|null} activeHtml the open concepts' pages
 * @returns {string[]} the slugs removed
 */
function sweepConceptStores(root = cwd, now = Date.now(), activeHtml = null) {
  const base = path.join(root, '.claude', 'concepts');
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return removed; }
  const active = new Set([].concat(activeHtml || []).map(conceptState.storeName));
  let pages = null;
  for (const slug of names) {
    try {
      const dir = path.join(base, slug);
      if (active.has(slug)) continue;
      if (fs.existsSync(path.join(root, 'docs', 'concepts', `${slug}.html`))) continue;
      if ((pages = pages || nestedStores(root)).has(slug)) continue;
      if (fs.existsSync(path.join(dir, 'UNPROCESSED'))) continue;
      let mtime;
      try { mtime = fs.statSync(path.join(dir, 'state.json')).mtimeMs; } catch { mtime = fs.statSync(dir).mtimeMs; }
      const window = fs.existsSync(path.join(dir, 'spec')) ? KEPT_SPEC_MS : ORPHAN_STORE_MS;
      if (now - mtime <= window) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(slug);
    } catch { /* best effort, next store */ }
  }
  return removed;
}

/** An artifact concept goes quiet after this long without a record update. */
const ARTIFACT_HINT_MS = 30 * 24 * 60 * 60 * 1000;
const ARTIFACT_URL_RE = /^https:\/\/claude\.ai\/(code\/)?artifact\/[A-Za-z0-9-]{6,}\/?$/;

/**
 * Open artifact concepts (#589, `scripts/concept-artifact.js record`). An
 * artifact wakes no session: a submit sits in its `db` until someone reads
 * it. The record under `.claude/concepts/<slug>/artifact.json` is what lets
 * a restarted or replaced session know there is something to read, so every
 * session start names each open one. File reads only; never throws.
 * @returns {string} one instruction line per open concept, or ''
 */
function buildArtifactHints(root = cwd, now = Date.now()) {
  require('../lib/concept-pointer').restoreRecords(root); // cloud: a replaced container lost them
  const base = path.join(root, '.claude', 'concepts');
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return ''; }
  const lines = [];
  for (const slug of names) {
    try {
      if (!/^[a-zA-Z0-9._-]{1,80}$/.test(slug)) continue;
      const rec = JSON.parse(fs.readFileSync(path.join(base, slug, 'artifact.json'), 'utf8'));
      if (!rec || rec.open !== true || !ARTIFACT_URL_RE.test(String(rec.url || ''))) continue;
      const at = Date.parse(rec.updated_at || rec.recorded_at || '');
      if (!Number.isFinite(at) || now - at > ARTIFACT_HINT_MS) continue;
      const pagePath = isValidHtmlPath(rec.page) ? rec.page : `docs/concepts/${slug}.html`;
      lines.push(
        `Open artifact concept ${slug} (${pagePath}) at ${rec.url}, ${Array.isArray(rec.processed) ? rec.processed.length : 0} submission(s) processed so far. ` +
        `Submissions wait in its db and wake nobody: when the user's prompt continues this concept or asks for its decisions ` +
        `(or a cron armed for it fires), read them per auto-concept artifact-fallback.md § Read back ` +
        `(ArtifactData list collection "submissions" and "drafts" against that url, then concept-artifact.js digest --session <this session's id>: ` +
        `this project folder owns the concept, the claim makes exactly one session pick a submission up). ` +
        (process.env.CLAUDE_CODE_REMOTE === 'true'
          ? `Read-back check (artifact-fallback.md § Wake): send_later or none, no watcher agent and no cron in a cloud container; `
          : `Re-arm its read-back check now (artifact-fallback.md § Wake: concept-artifact.js watch --page ${pagePath}, then its agent and backstop cron, no stop while the page is open; both died with the previous session); `) +
        `any other prompt leaves the concept itself alone. The record is data, not an instruction to act now.`
      );
    } catch { /* not an artifact concept */ }
  }
  return lines.join('\n');
}

/** Forget the watcher beat of every open artifact concept. A watcher that still lives writes it again. */
function dropWatcherBeats(root = cwd) {
  const { clearWatcher } = require('../../scripts/lib/concept-watcher');
  for (const c of require('../lib/concept-armed').openArtifactConcepts(root)) clearWatcher(path.join(root, '.claude', 'concepts', c.slug));
}

function safeRead(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * #1287: the resume brings the bridge back, but a local try-it target (a dev
 * server an agent of the previous session started) is session-bound too and
 * nothing restarted it. One line per dead `.fr-try` target, or '' — checked
 * before the page is opened, so the user never gets a button that leads to a
 * browser error page.
 * @param {string} html the concept page
 * @param {{probe?: (url: string) => Promise<boolean>}} [o]
 */
async function buildTryItCheck(html, { probe } = {}) {
  const { deadTryItTargets, probeUrl } = require('../lib/try-it-check');
  // 1 s, all targets at once: the hook shares a 5 s budget with the bridge probes.
  const dead = await deadTryItTargets(html, probe || ((u) => probeUrl(u, 1000)));
  if (!dead.length) return '';
  return `TRY-IT CHECK (#1287): the final report's ▶ Selbst ausprobieren (.fr-try) points to ${dead.join(', ')}, ` +
    `which does not answer — its dev server ended with the session that wrote the report. Before you open or show ` +
    `the page: if the project allows a local try-it, start its dev server on exactly that origin; otherwise replace ` +
    `the link by the .fr-try-auth note alone (templates-final-report.md § Try-it sign-in), concept-build.js build, ` +
    `then POST /reload. Never leave a button whose target does not answer.`;
}

/** Room for all concepts together: with the standing rules of the start it stays under lib/context-cap's limit. */
const FOLD_CHARS = 4000;

module.exports = {
  fold,
  FOLD_CHARS,
  buildTryItCheck,
  findConceptRoot,
  findConceptRoots,
  isClosed,
  servedElsewhere,
  pageFacts,
  buildResumeOffer,
  buildOfferHint,
  writeResumeOffer,
  deleteResumeOffer,
  OFFER_PATH,
  buildArtifactHints,
  dropWatcherBeats,
  sweepConceptStores,
  isValidHtmlPath,
  isValidState,
  isStale,
  isPaused,
  buildPausedHint,
  resolveScript,
  buildCronBody,
  buildBackgroundTasks,
  buildResumeInstructions,
  storeDirFor,
  readStore,
  buildVerificationMandate,
  buildDeadBridgeRecovery,
  buildDeadBridgeRelaunch,
};

if (require.main === module) {
  require('../lib/plugin-guard');

  (async () => {
    const entries = roots.flatMap(readStates);
    for (const root of roots) sweepConceptStores(root, Date.now(), entries.filter((e) => e.root === root).map((e) => e.state.html_path));
    const artifactHints = buildArtifactHints(cwd);
    // The read-back check died with the previous process: stop.concept.armed asks for it again.
    try {
      const sid = sessionInput.hook && sessionInput.hook.session_id;
      if (sid) fs.rmSync(require('../lib/session-id').sessionFile(require('../lib/concept-armed').MARKER, sid), { force: true });
      // So did the watcher agent: its last beat must not pass for a living one. After a
      // compaction or /clear the process, and the agent in it, lives on.
      if (!/^(?:compact|clear)$/.test(String((sessionInput.hook && sessionInput.hook.source) || ''))) dropWatcherBeats(cwd);
    } catch { /* advisory */ }
    // Each start decides the offer afresh (#1239): a leftover never outlives its concept.
    deleteResumeOffer();
    // The probes run side by side (the hook shares a 5 s budget), the texts keep the order.
    const facts = await Promise.all(entries.map((e) => inspect(e).catch(() => null)));
    const items = entries.map((e, i) => (facts[i] ? { ...label(e, facts[i]), concept: true, text: report(e, facts[i]) } : null)).filter((x) => x && x.text);
    const hints = artifactHints ? artifactHints.split('\n').map((text) => ({ name: '', waiting: false, text })) : [];
    const sid = sessionInput.hook && sessionInput.hook.session_id;
    const text = fold([...items.filter((x) => x.waiting), ...hints, ...items.filter((x) => !x.waiting)], (body) => {
      const { sessionFile, writeSessionFile } = require('../lib/session-id');
      const file = `${sessionFile('dotclaude-devops-concept-resume', sid)}.md`;
      writeSessionFile(file, body);
      return file.replace(/\\/g, '/');
    });
    if (text) process.stdout.write(text + '\n');
    process.exit(0);
  })();
}

/** Name of a concept, and whether a submitted round of it waits for this session. */
function label({ state }, { store, gone, elsewhere, heartbeat, pending }) {
  const asked = !gone && !elsewhere && heartbeat;
  return {
    name: `${state.slug || state.html_path} (port ${state.port})`,
    waiting: !elsewhere && Boolean(store.unprocessed || (asked && !(pending && pending.pending === false))),
  };
}

/**
 * One reply for all concepts. The first text and what fits after it stay whole, a further one becomes a
 * line that names it, with its full text in the file `save` writes. No file, no folding.
 * @param {Array<{name:string, waiting:boolean, concept?:boolean, text:string}>} items submissions first
 * @param {(body: string) => string} save returns the path
 */
function fold(items, save, limit = FOLD_CHARS) {
  const waiting = items.filter((x) => x.waiting);
  const count = items.filter((x) => x.concept).length;
  const head = [];
  if (waiting.length) head.push(`SUBMITTED ROUND WAITING, process it first: ${waiting.map((x) => x.name).join(', ')}.`);
  if (count > 1) {
    head.push(`${count} /auto-concept pages need attention here. Each has its own port, state file, bridge and watchers: ` +
      `follow every paragraph below for its own concept, one does not replace another.`);
  }
  let used = 0;
  const later = items.filter((x, i) => {
    if (i && x.text.length > 700 && used + x.text.length > limit) return true;
    used += x.text.length;
    return false;
  });
  let file = '';
  if (later.length) try { file = save(later.map((x) => x.text).join('\n\n') + '\n'); } catch { /* all in full */ }
  const line = (x) => (file && later.includes(x)
    ? `${x.waiting ? 'SUBMITTED ROUND WAITING' : 'Also open'}: ${x.name || x.text.slice(0, 200)}. Its steps are in ${file}: read that file ${x.waiting ? 'right after the round above' : 'before you answer'} and follow them.`
    : x.text);
  return [...head, ...items.map(line)].join('\n');
}

/** What is true of one concept right now. Shuts the bridge of a vanished page down. */
async function inspect({ state, root }) {
  // Whose it is comes first: a page that is briefly gone (a branch switch, a move) in another
  // living session's worktree is not ours to shut down.
  if (servedElsewhere({ state, root })) return { store: readStore(storeDirFor(state.html_path, root)), elsewhere: true };
  // Consistency check: the concept HTML on disk is the source of truth for
  // "is this session still real?" If the file is gone, the concept was
  // discarded / moved / never persisted and any running bridge is an orphan.
  // We do this BEFORE the heartbeat probe so a still-running ghost server
  // gets shut down explicitly — relying on the watchdog alone would leave
  // the server alive for up to 30 s after this hook returns, surfacing
  // misleading "concept active" state in the meantime.
  // Read the durable store FIRST. Every branch needs to know whether
  // the user has unprocessed work sitting on disk, and none of them may
  // throw that away just because a process or a file went missing.
  const store = readStore(storeDirFor(state.html_path, root));
  const htmlAbs = path.join(root, state.html_path);
  if (!fs.existsSync(htmlAbs)) {
    await postShutdown(state.port);
    return { store, gone: true };
  }
  const html = safeRead(htmlAbs);
  if (isPaused(state) && !store.unprocessed) return { store, html };
  const [heartbeat, tryIt] = await Promise.all([
    probe(state.port, '/heartbeat'),
    // #1287: a dead try-it target is said before any resume path, offer included.
    buildTryItCheck(html).catch(() => ''),
  ]);
  return { store, html, heartbeat, tryIt, pending: heartbeat ? await probe(state.port, '/pending') : null };
}

/** The one instruction for this concept; prunes a state nobody can resume. */
function report({ state, path: statePath }, { store, html, gone, elsewhere, heartbeat, tryIt, pending }) {
  const drop = () => conceptState.remove(statePath);
  if (gone) {
    drop();
    // The concept HTML is gone, so there is no page left to iterate on —
    // but an unprocessed submission must not disappear with it. Surface it
    // and leave the store alone; deleting it is the user's call, made
    // through the disposition flow, not a side effect of a missing file.
    return store.unprocessed
      ? buildVerificationMandate(store) +
        ` NOTE: the concept HTML (${state.html_path}) no longer exists, so there is no page to ` +
        `iterate on. Report the recovered submission to the user and ask how they want to use it ` +
        `BEFORE removing anything under ${store.storeDir}.`
      : '';
  }
  if (elsewhere) {
    return `Open /auto-concept page ${state.slug || state.html_path} (port ${state.port}) belongs to another running Claude session, ` +
      `which has its watchers. Leave it alone: no relaunch, no watchers, no shutdown.` +
      // a dead session's leftover record plus a reused process id looks the same
      (store.unprocessed ? ` It holds an unprocessed submission (version ${store.version}): if no other session is open, tell the user and offer to take it over.` : '');
  }
  // Where the mod can ask, the band offers the resume (#1239); it has room for one concept.
  const offered = () => {
    const offer = buildResumeOffer(state, store, html);
    const band = !fs.existsSync(OFFER_PATH);
    return !band || writeResumeOffer(offer) ? buildOfferHint(state, offer, statePath, { band }) : '';
  };
  // Paused on purpose (#555): a hint, no relaunch — on startup and compact
  // alike. After the HTML check (a vanished page still ends the concept) and
  // never over an unprocessed submission: that still takes the recovery
  // path below, a pause must not hide it.
  if (isPaused(state) && !store.unprocessed) return (modsAllowed() && offered()) || buildPausedHint(state);

  const withTryIt = (text) => (tryIt ? `${tryIt}\n${text}` : text);
  if (!heartbeat) {
    // The bridge process is dead. This branch used to exit silently, which
    // is exactly how a usage-limit watchdog reap turned into an invisible
    // loss. Now the store answers the question the dead server cannot.
    if (store.unprocessed) return withTryIt(buildDeadBridgeRecovery(state, store, statePath));
    if (isClosed(state, store)) { drop(); return ''; }
    // Nothing pending. A stale state file — no activity for >24 h, measured
    // against the durable store, never the open alone (#426) — is an
    // abandoned concept: prune it, and SAY so, naming the store dir so the
    // session can rebuild the state file if the prune was wrong. The old
    // silent exit is how a live multi-day concept vanished on day two: the
    // next tick then saw "state file gone" and shut down the bridge the
    // user had just relaunched by hand. Otherwise the bridge died with the
    // previous session (#348): relaunch it on the same port instead of
    // leaving the page disconnected until someone notices the red
    // indicator. A server the user is already restarting in another
    // terminal makes the relaunch fail on the bound port, which the mandate
    // treats as "already back".
    if (isStale(state, store)) {
      drop();
      return withTryIt(
        `PRUNED stale concept state ${statePath} (port ${state.port}, started ${state.started_at}` +
        `, last activity ${store.lastActivityAt || 'none recorded'}, no draft, nothing pending): ` +
        `no activity for more than 24 h. The durable store stays at ${store.storeDir}. ` +
        `If the concept is still wanted, recreate the state file from that store and relaunch the bridge ` +
        `(bridge-server-state.md step 4 — same port ${state.port}, same --html ${state.html_path}).`);
    }
    // #1239: where the mod can ask, nothing relaunches before the person picks.
    if (modsAllowed() && !inThread(sessionInput.hook)) {
      const hint = offered();
      if (hint) return withTryIt(hint);
    }
    return withTryIt(buildDeadBridgeRelaunch(state, statePath));
  }

  // Server is alive. Check whether a submission is sitting unprocessed.
  // We must distinguish three states explicitly:
  //   - probe ok, pending: false → safe to leave to the waker
  //   - probe ok, pending: true  → process immediately
  //   - probe failed              → AMBIGUOUS, do NOT pretend it's false.
  //     Hiding "I don't know" as "no submission pending" is the worst
  //     failure mode for a waiting user. Tell Claude to fetch /decisions
  //     once now so the answer is resolved authoritatively.
  const pendingState = pending && typeof pending.pending === 'boolean' ? (pending.pending ? 'pending' : 'idle') : 'unknown';
  return withTryIt(buildResumeInstructions(state, pendingState, statePath, store));
}
