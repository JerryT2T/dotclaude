#!/usr/bin/env node
'use strict';
/**
 * @hook dispatch
 * @version 0.6.0
 * @event SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop, SubagentStart, SubagentStop
 * @plugin devops
 * @description One process per hook event. `node dispatch.js <Event>` is the
 *   only command hooks.json registers per event; it reads the roster in
 *   hooks/dispatch/manifest.json (the former hooks.json, same shape), picks
 *   the modules whose matcher Claude Code would have matched, runs each and
 *   folds their replies into one (dispatch/merge.js). Before: ~17 node starts
 *   per Bash call and ~25 per SessionStart; now one per event (2 per Bash
 *   call: PreToolUse + PostToolUse).
 *
 *   Decisions (the user's constraint: no loss of determinism or quality):
 *
 *   1. Combined output — see the merge table in dispatch/merge.js. Every
 *      module runs; a block never short-circuits the rest, because separate
 *      hooks all ran too (their side effects — run-contract bookkeeping,
 *      markers, telemetry — must still happen). The block wins: any exit 2 →
 *      the dispatcher exits 2 with every block text on stderr; JSON verdicts
 *      combine deny > defer > ask > allow; every additionalContext and
 *      systemMessage is kept, in manifest order. The exit-2 message prefix
 *      Claude Code adds names the dispatcher command instead of the hook file.
 *
 *   2. Matchers — dispatch/matcher.js ports Claude Code's matcher function
 *      (exact lists, unanchored RegExp, legacy tool aliases). hooks.json is
 *      GENERATED from the manifest (dispatch/build-hooks-json.js): one entry
 *      per event whose matcher is the union of the module matchers (omitted
 *      when any module matches everything). manifest.test.js fails when
 *      hooks.json drifts from the manifest. Edit matchers in the manifest,
 *      then run `node plugins/devops/hooks/dispatch/build-hooks-json.js`.
 *
 *   3. Isolation — each module runs in its own worker thread
 *      (dispatch/worker-boot.js): fresh module registry, own process.exit /
 *      exitCode / env copy, captured stdout/stderr, stdin fed the payload,
 *      fd-0 reads and fd-1/2 writeSync shimmed. Modules run in LANES
 *      (dispatch/lanes.js → lanes.json): lanes run in parallel, like the
 *      separate processes did; inside a lane modules run one at a time in
 *      manifest order (the next worker is created while the current one
 *      runs). Two modules share a lane when both reach a lib that names its
 *      temp file by the pid alone (`<file>.${process.pid}.tmp`) — threads of
 *      one process share that pid and could interleave writes into one temp
 *      file. Without lanes.json every module runs in one sequential lane. A
 *      module that cannot run in
 *      a worker gets `"isolate": "process"` (child process, run alongside) or
 *      `"dispatch": false` (stays its own hooks.json entry: the asyncRewake
 *      PermissionRequest watchers). `"dispatch": "fast"` modules run in the
 *      fast lane (`dispatch.js <Event> --fast`, see FAST_DEFAULT_TIMEOUT_S).
 *
 *   4. Time budget — a module's budget is its own manifest timeout (60 s when
 *      unset), counted from its start; the event's budget is the largest
 *      module timeout, counted from this process's start; the dispatcher
 *      entry's hooks.json timeout is that plus HEADROOM_S, so Claude Code
 *      never kills the dispatcher while it merges. A module over its budget is
 *      terminated (worker.terminate() also stops a busy loop), one with less
 *      than MIN_START_MS of event budget left is skipped; both contribute
 *      nothing and get a telemetry record. A module that crashes or exits 1
 *      contributes nothing either (its JSON stdout is still honoured, as
 *      Claude Code does). So a module fails OPEN by default.
 *
 *      Fail-closed guards — a PreToolUse module the manifest marks
 *      `"onFailure": "block"` is a gate whose verdict the call needs: when it
 *      is terminated, skipped or ends with an error code and no JSON reply,
 *      the dispatcher holds the call back (exit 2 with the reason) instead of
 *      letting it through unchecked. DEVOPS_GUARD_FAIL_OPEN=1 restores
 *      fail-open for a broken guard.
 *
 *      Above that, the hooks.json entry of a lane with such a guard carries
 *      Claude Code's own `onFailure: "block"` (2.1.295, build-hooks-json.js):
 *      a dispatcher that cannot start, is killed at its timeout or dies
 *      holds the call back too. Claude Code counts every exit code other
 *      than 0 and 2 as such a failure, so on that lane the dispatcher's own
 *      decision is only ever 0 or 2 (finalReply): a module's exit 1 stays a
 *      non-blocking error. Two paths remain where an advisory module can
 *      hold a call back once: the hard exit after a stuck thread, and the
 *      entry's timeout. DEVOPS_GUARD_FAIL_OPEN also switches the exit-code
 *      half of this off (in the entry's shell command); a timeout cannot be
 *      switched off.
 *
 *      A budget holds even for a thread stuck in a synchronous spawn: the worker
 *      caps those at its deadline (worker-boot.js), and past TERMINATE_GRACE_MS
 *      the dispatcher stops waiting for that thread (`stuck`), merges what the
 *      other modules wrote and ends the process hard, because process.exit()
 *      would join the thread first. Claude Code cancelling the dispatcher would
 *      discard every module's reply.
 *
 *   5. Telemetry — lib/hook-telemetry.js: each module's own start/end records
 *      as before (run id from the dispatcher), plus `dispatch:<Event>` for
 *      the dispatcher run and timeout/skipped end records written here.
 *
 *   6. Opt-out — DEVOPS_HOOK_DISPATCH=0 (or off/false) runs every module as
 *      its own `node <file>` child process, all in parallel, each with its
 *      own timeout — the old process model, merged by the same rules.
 *
 *   8. A blocked shell call never runs, so PostToolUse never fires: what a
 *      module took for that call is given back here, where the merged verdict
 *      is known (the full-suite lock of pre.test.fullguard).
 *
 *   7. Command filter — every Bash call starts every Bash module, and one worker
 *      costs about 35 ms of CPU before the module does anything (measured
 *      2026-11-05, 13 modules per call). A module that only acts on commands
 *      naming a certain word gets `"commandFilter": "<regex>"` in the manifest:
 *      no match on tool_input.command → no worker, at the price of one regex.
 *      A payload without a command or a broken regex starts the module anyway.
 *      The regex must pass everything the module's own matcher acts on, and a
 *      module with side effects or state-driven work on any command gets none
 *      (dispatch/command-filters.test.js checks both against the real matchers).
 *
 *   9. Session start — the modules with the standing rules run first and alone, the rest
 *      a few at a time; what did not arrive is handed in on the next prompt, and the merged
 *      text stays under the harness limit (dispatch/start-lane.js).
 */

const path = require('path');
const fs = require('fs');

const { matches, queryFor } = require('./matcher');
const { mergeResults, parseJson } = require('./merge');
const startLane = require('./start-lane');

const HOOKS_DIR = path.resolve(__dirname, '..');
const PLUGIN_ROOT = path.resolve(HOOKS_DIR, '..');
const MANIFEST = path.join(__dirname, 'manifest.json');
const LANES = path.join(__dirname, 'lanes.json');
const DEFAULT_TIMEOUT_S = 60;
// Fast lane (`"dispatch": "fast"`): the read-only and harness tools #924 keeps
// off the main dispatcher (Read, Glob, Grep, mcp__ccd_*). They used to run as
// one `node <file>` process per module — 4 node starts per Read. The fast lane
// runs them in ONE process with its own hooks.json entry and a short budget:
// the main roster never touches these tools, and a stuck fast module costs
// FAST_DEFAULT_TIMEOUT_S, never the main dispatcher's 60 s.
const FAST_DEFAULT_TIMEOUT_S = 10;
const HEADROOM_S = 5;
const MIN_START_MS = 250;
const TERMINATE_GRACE_MS = 500;

function telemetry() {
  try { return require('../lib/hook-telemetry'); } catch { return null; }
}

function dispatchDisabled(env = process.env) {
  return /^(0|off|false|no)$/i.test(String(env.DEVOPS_HOOK_DISPATCH || '').trim());
}

/** `node "${CLAUDE_PLUGIN_ROOT}/hooks/x/y.js"` → absolute path, or null. */
function moduleFile(command, pluginRoot = PLUGIN_ROOT) {
  const m = /\$\{CLAUDE_PLUGIN_ROOT\}[\\/]([^"']+?\.(?:c?js|mjs))/.exec(String(command || ''));
  return m ? path.join(pluginRoot, m[1]) : null;
}

function loadManifest(file = MANIFEST) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** dispatch/lanes.json, or null when missing/unreadable (→ one sequential lane). */
function loadLanes(file = LANES) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && j.lanes && typeof j.lanes === 'object' ? j.lanes : null;
  } catch { return null; }
}

/**
 * Group the selected modules (indices) into lanes. A module the lane table
 * does not know — or no table at all — joins one shared sequential lane.
 * @param {Array<{name:string}>} modules
 * @param {string[][]|undefined} eventLanes
 * @returns {number[][]}
 */
function laneGroups(modules, eventLanes) {
  const laneOf = new Map();
  (Array.isArray(eventLanes) ? eventLanes : []).forEach((names, li) => {
    for (const n of names) if (!laneOf.has(n)) laneOf.set(n, li);
  });
  const groups = new Map();
  modules.forEach((m, i) => {
    const key = laneOf.has(m.name) ? `l${laneOf.get(m.name)}` : 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  return [...groups.values()];
}

/**
 * Every module the manifest registers for an event, in manifest order.
 * @returns {Array<{name:string, file:string, command:string, matcher?:string, timeoutS:number, isolate:string, dispatch:boolean, onFailure?:string}>}
 */
function eventModules(manifest, event, pluginRoot = PLUGIN_ROOT) {
  const groups = (manifest && manifest.hooks && manifest.hooks[event]) || [];
  const out = [];
  for (const g of groups) {
    for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) {
      const file = moduleFile(h.command, pluginRoot);
      if (!file) continue;
      const fast = h.dispatch === 'fast';
      out.push({
        name: path.basename(file).replace(/\.(c?js|mjs)$/, ''),
        file,
        command: h.command,
        matcher: g.matcher,
        timeoutS: typeof h.timeout === 'number' && h.timeout > 0 ? h.timeout : (fast ? FAST_DEFAULT_TIMEOUT_S : DEFAULT_TIMEOUT_S),
        isolate: h.isolate === 'process' ? 'process' : 'worker',
        dispatch: h.dispatch !== false && !fast,
        fast,
        onFailure: h.onFailure,
        commandFilter: h.commandFilter,
        only: h.only,
        rank: startLane.rankOf(h),
      });
    }
  }
  return out;
}

/** The event's budget in seconds: its largest module timeout. */
function eventBudgetS(modules) {
  return modules.reduce((m, x) => Math.max(m, x.timeoutS), 0) || DEFAULT_TIMEOUT_S;
}

/** The modules one dispatcher entry owns: the main roster, or the fast lane. */
function laneModules(manifest, event, pluginRoot = PLUGIN_ROOT, { fast = false } = {}) {
  return eventModules(manifest, event, pluginRoot).filter((m) => (fast ? m.fast : m.dispatch));
}

/** A module marked `"only": "cloud"` starts in a cloud container alone: no worker, no cost on the person's computer. */
function runsHere(mod, env = process.env) {
  return mod.only !== 'cloud' || env.CLAUDE_CODE_REMOTE === 'true';
}

/** False only when the module's commandFilter proves the command is not its business. */
function passesCommandFilter(mod, payload) {
  if (!mod.commandFilter) return true;
  const command = payload && payload.tool_input && payload.tool_input.command;
  if (typeof command !== 'string') return true;
  try { return new RegExp(mod.commandFilter).test(command); } catch { return true; }
}

function selectModules(manifest, event, payload, pluginRoot = PLUGIN_ROOT, opts = {}) {
  const query = queryFor(event, payload);
  return laneModules(manifest, event, pluginRoot, opts).filter((m) => runsHere(m) && matches(query, m.matcher) && passesCommandFilter(m, payload));
}

/** True when fail-closed guards are switched back to fail-open (a broken guard, debugging). */
function guardFailOpen(env = process.env) {
  return /^(1|true|on|yes)$/i.test(String(env.DEVOPS_GUARD_FAIL_OPEN || ''));
}

/** Why a guard's run gave no verdict, or '' when it did. */
function guardFailure(r) {
  if (!r) return 'did not run';
  if (r.timedOut) return 'ran out of time';
  if (r.skipped) return 'had no time budget left';
  const code = r.code || 0;
  if (code !== 0 && code !== 2 && !parseJson(r.stdout)) return 'crashed';
  return '';
}

/**
 * The result the merge sees for `mod`: its own, or — for a PreToolUse module
 * marked `onFailure: "block"` that gave no verdict — a block.
 */
function failClosed(event, mod, r) {
  if (event !== 'PreToolUse' || !mod || mod.onFailure !== 'block' || guardFailOpen()) return r;
  const why = guardFailure(r);
  if (!why) return r;
  const stderr = `[devops] ${mod.name} guards this call and ${why}, so the call is held back rather than let through unchecked. ` +
    'Send the same call once more. Held back again: stop and tell the user that this guard is failing ' +
    '(machine under load, or a defect in the hook); DEVOPS_GUARD_FAIL_OPEN=1 in the environment of Claude Code lets such calls through again.\n';
  return { ...(r || { name: mod.name, ms: 0 }), code: 2, stdout: '', stderr, timedOut: false, skipped: false, failClosed: why };
}

function collect(stream, sink) {
  if (stream) stream.on('data', (d) => { sink.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))); });
}

function newId(name, i) {
  return `${process.pid}-${Date.now().toString(36)}-${i}-${name}`;
}

/** Create a worker for `mod`, waiting for `go`. */
function prepareWorker(mod, raw, telemetryId) {
  const { Worker } = require('worker_threads');
  const out = [];
  const err = [];
  const worker = new Worker(path.join(__dirname, 'worker-boot.js'), {
    workerData: { file: mod.file, payload: raw, wait: true, telemetryId },
    stdout: true,
    stderr: true,
    env: { ...process.env },
  });
  collect(worker.stdout, out);
  collect(worker.stderr, err);
  const exited = new Promise((resolve) => {
    let error = null;
    worker.on('error', (e) => { error = e; });
    worker.on('exit', (code) => setImmediate(() => resolve({ code, error })));
  });
  return { worker, out, err, exited };
}

/**
 * Run one prepared worker to completion or its deadline.
 * @returns {Promise<{code:number, stdout:string, stderr:string, timedOut:boolean, ms:number}>}
 */
async function runPrepared(prep, raw, budgetMs) {
  const t0 = Date.now();
  let timedOut = false;
  let giveUp;
  const stuck = new Promise((resolve) => { giveUp = resolve; });
  let graceTimer = null;
  const budget = Math.max(1, budgetMs);
  const timer = setTimeout(() => {
    timedOut = true;
    prep.worker.terminate().catch(() => {});
    graceTimer = setTimeout(() => giveUp({ code: 1, error: null, stuck: true }), TERMINATE_GRACE_MS);
  }, budget);
  prep.worker.postMessage({ deadline: t0 + budget });
  const { code, error, stuck: isStuck } = await Promise.race([prep.exited, stuck]);
  clearTimeout(timer);
  if (graceTimer) clearTimeout(graceTimer);
  let stderr = Buffer.concat(prep.err).toString('utf8');
  if (error && !timedOut) stderr += `${error && error.stack ? error.stack : String(error)}\n`;
  return {
    code: timedOut ? 1 : (error ? 1 : (code || 0)),
    stdout: timedOut ? '' : Buffer.concat(prep.out).toString('utf8'),
    stderr: timedOut ? '' : stderr,
    timedOut,
    stuck: !!isStuck,
    ms: Date.now() - t0,
  };
}

/**
 * The reply to write when the process must end hard (a stuck worker): exit code
 * 1, on which Claude Code honours JSON but drops plain stdout.
 */
function hardExitStdout(event, stdout) {
  const text = String(stdout || '').trim();
  if (!text || text.startsWith('{')) return stdout;
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`;
}

/** Run one module as its own `node <file>` process (the old model). */
function runProcess(mod, raw, budgetMs) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const t0 = Date.now();
    const out = [];
    const err = [];
    let timedOut = false;
    let child;
    try {
      child = spawn(process.execPath, [mod.file], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    } catch (e) {
      resolve({ code: 1, stdout: '', stderr: String(e && e.message), timedOut: false, ms: 0 });
      return;
    }
    collect(child.stdout, out);
    collect(child.stderr, err);
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } }, Math.max(1, budgetMs));
    child.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 1 : (code === null ? 1 : code),
        stdout: timedOut ? '' : Buffer.concat(out).toString('utf8'),
        stderr: timedOut ? '' : Buffer.concat(err).toString('utf8'),
        timedOut,
        ms: Date.now() - t0,
      });
    });
    try { child.stdin.on('error', () => {}); child.stdin.end(raw); } catch { /* closed */ }
  });
}

/**
 * Session-start notices for the Desktop user stay out of a Claude Projects thread
 * (lib/thread-notice-hold.js): SessionStart keeps them aside, the next
 * UserPromptSubmit hands them to a typed prompt and to nothing else. Every other
 * event, and a payload without a session, is returned as it came.
 */
function withNoticeHold(o, results) {
  if (o.event !== 'SessionStart' && o.event !== 'UserPromptSubmit') return results;
  try {
    const hold = require('../lib/thread-notice-hold');
    let payload = o.payload;
    if (payload === undefined) payload = require('../lib/hook-input').parseHookInput(o.raw);
    if (o.event === 'SessionStart') return hold.holdSessionStart(results, payload);
    const text = hold.releaseOnPrompt(payload);
    if (!text) return results;
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
    return [{ name: 'thread-notice-hold', code: 0, stdout, stderr: '', ms: 0 }, ...results];
  } catch { return results; }
}

/**
 * Run the selected modules and merge.
 * @param {{event:string, raw:string, payload?:object|null, modules:Array, budgetS:number, startedAt?:number, processMode?:boolean, tele?:object, lanes?:string[][]}} o
 * @returns {Promise<{code:number, stdout:string, stderr:string, results:Array}>}
 */
async function runEvent(o) {
  const startedAt = o.startedAt || Date.now();
  const eventDeadline = startedAt + o.budgetS * 1000;
  const tele = o.tele === undefined ? telemetry() : o.tele;
  const results = new Array(o.modules.length);
  const left = () => eventDeadline - Date.now();
  const note = (mod, r, id) => {
    if (!tele || !(r.timedOut || r.skipped)) return;
    // A thread that would not end is `stuck` (#1151): it forces the hard end, so the record names the tool too.
    const tool = o.payload && typeof o.payload.tool_name === 'string' ? o.payload.tool_name : '';
    tele.record({ id, hook: mod.name, phase: 'end', event: o.event, ...(tool ? { tool } : {}), ms: r.ms || 0, outcome: r.stuck ? 'stuck' : (r.timedOut ? 'timeout' : 'skipped'), chars: 0, dispatched: true });
  };
  // The standing rules get more than their 5 s, but never the event: a hanging one is replayed once, then read directly.
  const headLeft = () => Math.min(left(), startedAt + startLane.HEAD_START_MS - Date.now());
  const owedLeft = () => Math.min(left(), startedAt + startLane.REPLAY_MS - Date.now());
  const budgetFor = (mod) => {
    if (mod.owed) return owedLeft();
    return mod.rank === 0 ? headLeft() : Math.min(mod.timeoutS * 1000, left());
  };
  const rawOf = (mod) => mod.raw || o.raw;

  // process-isolated modules (or all, when dispatch is off): parallel, like separate hooks
  const procIdx = o.modules.map((m, i) => (o.processMode || m.isolate === 'process' ? i : -1)).filter((i) => i >= 0);
  const procRuns = procIdx.map((i) => runProcess(o.modules[i], rawOf(o.modules[i]), budgetFor(o.modules[i])).then((r) => {
    // No dispatcher end record: the child writes its own start under its own
    // id, and a start without an end already counts as a killed run.
    results[i] = { name: o.modules[i].name, ...r };
  }));

  const workerIdx = o.modules.map((_, i) => i).filter((i) => !procIdx.includes(i));
  const lanes = laneGroups(workerIdx.map((i) => o.modules[i]), o.lanes).map((g) => g.map((k) => workerIdx[k]));
  const runLane = async (lane) => {
    let next = null;
    for (let k = 0; k < lane.length; k++) {
      const i = lane[k];
      const mod = o.modules[i];
      // A worker prepared ahead already carries its run id: the end record
      // must use the same one, or one kill counts twice.
      const ahead = next && next.i === i ? next : null;
      const id = ahead ? ahead.id : newId(mod.name, i);
      const prep = ahead ? ahead.prep : null;
      next = null;
      // A loaded machine: housekeeping waits for the next start instead of holding the first prompt back.
      const late = o.event === 'SessionStart' && mod.rank === 2 && Date.now() - startedAt > startLane.LATEST_START_MS;
      if (late || mod.direct || (mod.rank === 0 ? budgetFor(mod) : left()) < MIN_START_MS) {
        if (prep) prep.worker.terminate().catch(() => {});
        results[i] = { name: mod.name, code: 0, stdout: '', stderr: '', skipped: true, ms: 0 };
        note(mod, results[i], id);
        continue;
      }
      try {
        const p = prep || prepareWorker(mod, rawOf(mod), id);
        const j = lane[k + 1];
        if (j !== undefined) {
          const jid = newId(o.modules[j].name, j);
          try { next = { i: j, id: jid, prep: prepareWorker(o.modules[j], rawOf(o.modules[j]), jid) }; } catch { next = null; }
        }
        results[i] = { name: mod.name, ...(await runPrepared(p, rawOf(mod), budgetFor(mod))) };
      } catch (e) {
        results[i] = { name: mod.name, code: 1, stdout: '', stderr: String(e && e.message), ms: 0 };
      }
      note(mod, results[i], id);
    }
    if (next) next.prep.worker.terminate().catch(() => {});
  };
  await runLanes(lanes, o, runLane);
  await Promise.all(procRuns);
  let replies = withNoticeHold(o, results.map((r, i) => failClosed(o.event, o.modules[i], o.modules[i].owed ? startLane.owedReply(o.modules[i], r, o.event, o.payload) : r)));
  if (o.event === 'SessionStart' || o.modules.some((m) => m.owed)) {
    try { replies = startLane.capContext(o.event, replies, new Map(o.modules.map((m) => [m.name, m.rank])), o.payload && o.payload.session_id); } catch { /* as they are */ }
  }
  const merged = mergeResults(o.event, replies);
  // Alpha `token-log` (#1002): what each module handed the model, written to
  // a local file only. Gated, silent, never changes the merged result.
  try {
    let payload = o.payload;
    if (payload === undefined) payload = require('../lib/hook-input').parseHookInput(o.raw);
    require('../lib/token-log').recordEvent(o.event, payload, results);
  } catch { /* the log is never worth a hook */ }
  return { ...merged, results };
}

/** Rank 0 lanes first and alone; a session start then runs the rest `poolSize()` at a time, every other event all at once. */
async function runLanes(lanes, o, runLane) {
  const rank = (lane) => Math.min(...lane.map((i) => (o.modules[i].rank === undefined ? 2 : o.modules[i].rank)));
  const head = Promise.all(lanes.filter((l) => rank(l) === 0).map(runLane));
  const rest = lanes.filter((l) => rank(l) !== 0);
  if (rest.length < lanes.length) {
    let timer;
    await Promise.race([head, new Promise((resolve) => { timer = setTimeout(resolve, startLane.HEAD_START_MS); })]);
    clearTimeout(timer);
  }
  if (o.event === 'SessionStart') {
    const queue = rest.map((l, i) => ({ l, i })).sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i).map((x) => x.l);
    const next = async () => { while (queue.length) await runLane(queue.shift()); };
    await Promise.all(Array.from({ length: startLane.poolSize() }, next));
  } else await Promise.all(rest.map(runLane));
  await head;
}

/**
 * SessionStart: note the standing rules as owed until they are written out.
 * UserPromptSubmit: run what an earlier start still owes, before the event's own modules.
 * @returns {{modules:Array, settle:(results:Array)=>void}}
 */
function withOwed(event, payload, modules, manifest) {
  const plain = { modules, settle() {} };
  const names = (results) => results.filter(startLane.delivered).map((r) => r.name);
  try {
    if (event === 'SessionStart') {
      const start = startLane.openStart(payload, modules);
      return {
        modules: start.raw ? modules.map((m) => (m.rank === 0 ? { ...m, raw: start.raw } : m)) : modules,
        settle: (results) => start.settle(names(results)),
      };
    }
    const sid = event === 'UserPromptSubmit' && payload ? payload.session_id : '';
    const owed = sid ? startLane.readOwed(sid) : null;
    // A prompt that do-batch collects is blocked: its reply never reaches the model, so the debt waits.
    if (!owed || require('../lib/batch-state').willBeCollected(payload)) return plain;
    const raw = JSON.stringify(startLane.replayPayload(owed, sid));
    // Noted before the run: a replay that was killed is not tried again.
    const direct = !startLane.noteReplay(sid, owed);
    const again = laneModules(manifest, 'SessionStart').filter((m) => owed.names.includes(m.name)).map((m) => ({ ...m, raw, owed: true, direct }));
    // Every owed module answers now, by its run or by owedReply: nothing stays owed.
    return { modules: [...again, ...modules], settle: () => startLane.settle(sid, owed, owed.names) };
  } catch { return plain; }
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    const chunks = [];
    process.stdin.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * The one place a UserPromptSubmit prompt is unwrapped (lib/project-thread.js, PROMPT INTAKE
 * CONTRACT): `prompt` becomes the words to act on, `prompt_raw` keeps the runtime's prompt,
 * `prompt_origin` says who spoke. A typed prompt keeps its bytes. Any other event, or a
 * payload without a string prompt, is returned as it came.
 * @returns {{ raw: string, payload: object|null }}
 */
function normalizeInput(event, raw, payload) {
  if (event !== 'UserPromptSubmit' || !payload || typeof payload.prompt !== 'string') return { raw, payload };
  try {
    const P = require('../lib/project-thread');
    const next = P.normalizePromptInput(payload);
    P.isThread(next); // marks a thread once, before the parallel lanes would
    return next === payload ? { raw, payload } : { raw: JSON.stringify(next), payload: next };
  } catch { return { raw, payload }; }
}

/**
 * A `cwd` that is no string is left out, so every hook takes its own fallback
 * instead of throwing in `path.join`.
 * @returns {{ raw: string, payload: object|null }}
 */
function dropBadCwd(raw, payload) {
  if (!payload || payload.cwd === undefined || typeof payload.cwd === 'string') return { raw, payload };
  const next = { ...payload };
  delete next.cwd;
  return { raw: JSON.stringify(next), payload: next };
}

/**
 * Cloud container only (lib/environment.js): a session that starts above its clone hands
 * every hook the clone as `cwd`, and the process works there too, so the hooks need no
 * case of their own. On the person's computer the input is returned as it came.
 * @returns {{ raw: string, payload: object|null }}
 */
function anchorInput(raw, payload) {
  try {
    const E = require('../lib/environment');
    if (!E.isCloud()) return { raw, payload };
    const next = E.anchorPayload(payload);
    if (next === payload) return { raw, payload };
    process.chdir(next.cwd);
    return { raw: JSON.stringify(next), payload: next };
  } catch { return { raw, payload }; }
}

/** True when the merged reply keeps the call from running. */
function isBlocked(r) {
  if ((r.code || 0) === 2) return true;
  const json = parseJson(r.stdout);
  return !!json && !!json.hookSpecificOutput && json.hookSpecificOutput.permissionDecision === 'deny';
}

/** Give back the full-suite lock of a call that is held back (decision 8). Never throws. */
function releaseBlocked(event, payload, r) {
  if (event !== 'PreToolUse' || !payload || (payload.tool_name !== 'Bash' && payload.tool_name !== 'PowerShell')) return;
  const hardEnd = r.guarded && (r.results || []).some((x) => x && x.stuck);
  if (!payload.tool_use_id || (!isBlocked(r) && !hardEnd)) return;
  try { require('../lib/full-suite-lock').release({ sessionId: payload.session_id, toolUseId: payload.tool_use_id }); } catch { /* lease expires */ }
}

async function main() {
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  const event = String(process.argv[2] || '');
  const fast = process.argv.includes('--fast');
  const laneKey = fast ? `${event}:fast` : event;
  const tele = telemetry();
  if (tele) tele.setHook(`dispatch:${laneKey}`);
  let raw = await readStdin();
  let payload = null;
  try { payload = require('../lib/hook-input').parseHookInput(raw); } catch { /* matcher falls back to all */ }
  // "devops off for this session": silent from this event on (lib/devops-optout.js)
  if (payload && require('../lib/plugin-guard').sessionOptedOut(payload.session_id)) return { code: 0, stdout: '', stderr: '' };
  // Valid JSON that is not an object (`null`, a number, an array): no hook can
  // read a field from it, and most would throw on `hook.tool_name` — fail open here.
  if (payload === null && /^(?:null|true|false|-?\d[\d.eE+-]*|\[[\s\S]*\]|"[\s\S]*")$/.test(String(raw || '').replace(/^\uFEFF/, '').trim())) return { code: 0, stdout: '', stderr: '' };
  let manifest;
  try { manifest = loadManifest(); } catch { return unchecked(event, fast, 'the hook manifest could not be read'); }
  ({ raw, payload } = dropBadCwd(raw, payload));
  ({ raw, payload } = normalizeInput(event, raw, payload));
  ({ raw, payload } = anchorInput(raw, payload));
  const all = laneModules(manifest, event, PLUGIN_ROOT, { fast });
  if (!all.length) return { code: 0, stdout: '', stderr: '' };
  const modules = selectModules(manifest, event, payload, PLUGIN_ROOT, { fast });
  if (!modules.length) return { code: 0, stdout: '', stderr: '' };
  const owed = withOwed(event, payload, require('./idle').dropIdle(modules, payload), manifest);
  const toRun = owed.modules;
  if (!toRun.length) return { code: 0, stdout: '', stderr: '' };
  const lanes = loadLanes();
  const r = await runEvent({ event, raw, payload, modules: toRun, budgetS: eventBudgetS(all), startedAt, processMode: dispatchDisabled(), tele, lanes: lanes ? lanes[laneKey] : undefined });
  const p = payload && typeof payload === 'object' ? payload : {};
  releaseBlocked(event, payload, { ...r, guarded: guardedLane(all, fast) });
  return { ...r, settle: () => owed.settle(r.results), guarded: guardedLane(all, fast), sessionId: typeof p.session_id === 'string' ? p.session_id : '', tool: typeof p.tool_name === 'string' ? p.tool_name : '' };
}

const HARD_END_TEXT = '[devops] a hook module is stuck in a call that cannot be ended, so the dispatcher ends hard and this call is held back once. Send the same call again. ' +
  'Other tool calls of the same message may come back as "The user doesn\'t want to take this action right now": Claude Code cancelled them because of this hook failure, the user declined nothing. Send those calls again too and continue.\n';

/**
 * The trace of a hard end, written synchronously before the kill (#1151).
 * The stuck module's telemetry record is already out (runEvent's note(),
 * outcome `stuck`); on a guarded lane, where the call is held back, this
 * leaves the session marker that stop.hook.hardend / prompt.hook.hardend
 * turn into one notice.
 * @returns {string[]} the stuck module names
 */
function recordHardEnd(event, r, deps = {}) {
  const names = (r.results || []).filter((x) => x && x.stuck).map((x) => x.name);
  if (r.guarded && r.sessionId) {
    try { (deps.hardend || require('../lib/hook-hardend')).write({ sessionId: r.sessionId, event, tool: r.tool, modules: names }); } catch { /* fail open */ }
  }
  return names;
}

/**
 * The reply when the dispatcher itself cannot check a call (no readable
 * manifest, an error of its own): on the PreToolUse main lane, where the
 * fail-closed guards live, the call is held back; every other lane and
 * DEVOPS_GUARD_FAIL_OPEN let it through as before.
 */
function unchecked(event, fast, why, env = process.env) {
  if (event !== 'PreToolUse' || fast || guardFailOpen(env)) return { code: 0, stdout: '', stderr: '' };
  return {
    code: 2,
    stdout: '',
    stderr: `[devops] ${why}, so no guard could check this call and it is held back. Send the same call once more. ` +
      'Held back again: stop and tell the user that the devops hooks are broken (a half-finished plugin update, or a defect); ' +
      'DEVOPS_GUARD_FAIL_OPEN=1 in the environment of Claude Code lets calls through again.\n',
  };
}

/**
 * True for a lane whose hooks.json entry carries Claude Code's
 * `onFailure: "block"` (build-hooks-json.js sets it by the same rule): the
 * main lane of an event with at least one fail-closed guard.
 */
function guardedLane(modules, fast = false) {
  return !fast && modules.some((m) => m.onFailure === 'block');
}

/**
 * What the process answers with. On a guarded lane Claude Code blocks the
 * call on every exit code other than 0 and 2 and on JSON it cannot parse, so
 * there a decision of the dispatcher is only ever 0 or 2 (a module's exit 1
 * stays a non-blocking error: its JSON is honoured, the call goes on), and
 * stdout that looks like JSON but is none is dropped.
 */
function finalReply(r) {
  const code = r.code || 0;
  const stdout = r.stdout || '';
  if (!r.guarded) return { code, stdout };
  // Only `{`-led text is read as JSON; anything else is plain text, which is no failure for Claude Code.
  const broken = String(stdout).trim().startsWith('{') && !parseJson(stdout);
  return { code: code === 2 ? 2 : 0, stdout: broken ? '' : stdout };
}

if (require.main === module) {
  require('../lib/plugin-guard'); // exits 0 when the plugin is off for this project
  main().then((r) => {
    const out = finalReply(r);
    // A block outranks a clean exit: only a reply without one may end hard.
    const hard = !out.code && (r.results || []).some((x) => x && x.stuck);
    const kill = () => process.kill(process.pid, 'SIGKILL');
    if (r.stderr) process.stderr.write(r.stderr);
    // A hard end is no exit 0: on a guarded lane Claude Code holds the call back for it.
    if (hard) recordHardEnd(String(process.argv[2] || ''), r);
    if (hard && r.guarded) process.stderr.write(HARD_END_TEXT);
    const stdout = hard ? hardExitStdout(process.argv[2], out.stdout) : out.stdout;
    const settle = r.settle || (() => {});
    if (stdout) process.stdout.write(stdout, () => { settle(); if (hard) kill(); });
    else { settle(); if (hard) kill(); }
    // exitCode, not exit(): the process ends once both pipes drained; the
    // unref'd timer only fires if a stray handle keeps the loop alive
    process.exitCode = out.code;
    setTimeout(() => { if (hard) kill(); else process.exit(out.code); }, 2000).unref();
  }, () => {
    // an error of the dispatcher's own: open everywhere but on the guards' lane
    const r = unchecked(String(process.argv[2] || ''), process.argv.includes('--fast'), 'the hook dispatcher failed');
    if (r.stderr) process.stderr.write(r.stderr);
    process.exitCode = r.code;
  });
}

module.exports = {
  normalizeInput, anchorInput, moduleFile, loadManifest, loadLanes, laneGroups, eventModules, laneModules, eventBudgetS, selectModules, runEvent, dispatchDisabled, hardExitStdout, guardFailOpen, guardFailure, failClosed, guardedLane, finalReply, unchecked, recordHardEnd,
  HARD_END_TEXT, DEFAULT_TIMEOUT_S, FAST_DEFAULT_TIMEOUT_S, HEADROOM_S, MIN_START_MS, TERMINATE_GRACE_MS, MANIFEST,
};
