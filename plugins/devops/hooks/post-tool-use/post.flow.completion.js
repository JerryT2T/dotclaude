#!/usr/bin/env node
/**
 * @hook post.flow.completion
 * @version 0.37.0
 * @event PostToolUse
 * @plugin devops
 * @description Keeps the completion-card contract in Claude's context: on the
 *   FIRST tool call of every turn it injects the card reminder, so Claude has
 *   the instruction when it finishes — whichever tool the turn starts with.
 *   Everything else it tells Claude is an event, sent only on the call it
 *   happens: a background launch, the first code edit, the 5th code edit
 *   (ship + desktop-testing prompt), a card already rendered this turn.
 *   While an /auto-guide run is active (fresh guide-active marker, #526) the
 *   first call gets a one-line waiver instead of the contract: stop.flow.guard
 *   waives the card for those turns, and a card would end the guide's loop.
 *   Edit/Write calls additionally increment the session edit counter — only
 *   for files inside the git work tree of the cwd (lib/repo-tree.js): a
 *   scratchpad, %TEMP% or ~/.claude write is no code edit.
 *
 *   The injected card contract is only the dynamic part (session_id, cwd, lang,
 *   offline renderer path); the static rules sit in the render_completion_card
 *   tool description (mcp-server/index.js). Status events are one line each: the
 *   background-launch `pending` hint, the concept-bridge hint once per session,
 *   "card already rendered" once per render; the render's own result adds nothing.
 *
 *   Card reminder model (0.34.0) — one copy of each part, at the moment it acts:
 *     - Static rules: ONLY the render_completion_card tool description (cached
 *       system prompt; also names the offline fallback for a server that
 *       never connected). Never repeated by a hook.
 *     - Turn start (first tool call, once per prompt, contractDue): the
 *       dynamic call — session_id, cwd — in one line; the offline renderer
 *       path only when the heartbeat says the server is down (then the tool
 *       description is not loaded). The "never connected" line it used to add
 *       on every turn duplicated the tool description.
 *     - Turn end (turnEndLines): ONE short "card now" line when the turn
 *       signals its end — mcp__ccd_turn__wrap_up (whose result asks for a
 *       closing message the card must replace), or a TodoWrite / update_plan
 *       whose every item is completed. Once per prompt, never after a card,
 *       never in the call that already carried the turn-start line.
 *     - Safety net: stop.flow.guard (card required / relay / text after card)
 *       and the pre-render gates (lib/card-pregate.js) stay as they are.
 *   History behind it (git log -p): until #534 (2026-09-25) every reminder
 *   went to plain stdout and never reached the model, so the Stop gate was
 *   the only enforcement; #534 delivered it as additionalContext but only on
 *   the turn's first call (repeating it per call bloated the context);
 *   #586 / card-pregate moved the Stop gate's payload checks to the render
 *   call, because each Stop block cost a second render (~3.5k tokens). What
 *   was left: the card-required Stop block (155 of 171 Stop blocks in 30
 *   days) — the reminder sat at the turn's START, far from where a long turn
 *   ends, and wrap_up's "write your closing message" won. The turn-end line
 *   lands exactly there.
 *   The text goes out as `hookSpecificOutput.additionalContext`. Plain stdout
 *   of a PostToolUse hook never reaches the model — it only shows in transcript
 *   mode (CONVENTIONS.md). Verified live 2026-09-25 in the Desktop app
 *   (2.1.281) and the CLI (2.1.175): a JSON marker from this hook reached the
 *   model, a plain-stdout marker from the same call did not. Until then every
 *   reminder below had been recorded as `hook_success` and never read. Being
 *   delivered now, it is sent only when it changes something: a reminder after
 *   EVERY call would add its full text to the context each time.
 *   Writes a per-turn "work-happened" flag consumed by stop.flow.guard, plus
 *   the V&V gate flags consumed by stop.flow.browsertest and stop.flow.guard:
 *     - light-pending / light-kind — a code file changed and still owes a Light
 *       check, scoped to the active $TEST_PROFILE class (DOM → browser; runner →
 *       test suite).
 *     - light-verified — set only when an OBSERVABLE matching check ran AND, for
 *       a test runner, the run PASSED (Kern ②). A new qualifying edit clears it
 *       (Kern ③ — order: verification must come after the last change).
 *     - light-red — a test ran but FAILED (does not verify; enriches the gate
 *       reason and the card stamp). "Ran" means the runner's own summary is in
 *       the output: a chained command that dies before the runner (#409) is
 *       'unknown' and touches neither flag.
 *     - light-bgrun — a test run the harness put in the background: its launch
 *       report verifies nothing. It is recorded and settled from its
 *       task-notification on a later call (lib/light-bgrun), and a qualifying
 *       edit drops it (③).
 *     - validation-pending — any source change owes a validation attestation in
 *       the completion card; a new edit clears a prior validation-attested flag.
 *   Subagent delegation does not satisfy any of these gates, and a subagent
 *   call (payload carries `agent_id`) touches none of the parent's state: no
 *   counter, no work-happened flag, no gate flag is written or cleared.
 *   Only edits inside the session's own work tree owe the gates: a file outside
 *   projectRoot(cwd), or inside a LINKED worktree nested in it (an isolated
 *   agent's .claude/worktrees/agent-*), owes nothing.
 *   Merged work owes them like an edit: after a parent Bash/PowerShell git
 *   merge / pull / cherry-pick / rebase / am / revert, every code file the new
 *   HEAD reflog entries brought in owes exactly what an edit of it owes.
 *
 *   Except after the card itself: the render's result carries its own relay
 *   contract, and the card widget ends the turn — there the generic reminder
 *   ("render … output the markdown VERBATIM") read as "a card still follows"
 *   and produced a line under the widget plus a second, identical card.
 *
 *   Also detects background work started by the current call (a run_in_background
 *   Agent, a Workflow run, a Bash task backgrounded at launch or moved there at
 *   its timeout) from the call's structured tool_response, and injects the
 *   `pending` instruction right away, so a card rendered before those results
 *   arrive declares them instead of being bounced by stop.flow.guard's pending
 *   gate.
 *
 *   Task chips (Desktop `spawn_task` / `dismiss_task`): records each chip of
 *   the session for the card server and tells Claude right there that the chip
 *   IS the offer — the card drops open points that repeat it
 *   (hooks/lib/task-chips.js).
 *
 *   The card widget ends the turn: this hook runs the plugin's Stop hooks and,
 *   when none blocks, answers `{"continue": false}` — no model call follows the
 *   card, so no recap, no nudge reply, no post-card step (hooks/lib/card-turn-end.js).
 *   One exception: a batch card that counts fewer notes than the queue holds
 *   (a prompt sent during the activation turn, collected mid-turn, no panel in
 *   the Desktop app) keeps the turn for exactly one ack line (lateBatchNotes).
 *   And one hand-over (#632): when the render left an archive flag (a merged
 *   ship card, mcp-server/lib/session-archive.js), the widget releases exactly
 *   one more call — mcp__ccd_session_mgmt__archive_session {session_id:"self"}
 *   — and that call ends the turn with `{"continue": false}` instead (also on
 *   its failure: the hook is registered for PostToolUseFailure on that tool).
 *   Released only with this session's own evidence: a merged ship_release it
 *   saw, the same work tree, a clean tree (lib/session-archive-gate.js).
 *
 *   And the card's own question: without a mod band the widget carries no
 *   buttons, and this hook hands Claude ONE AskUserQuestion with the card's
 *   actions (lib/card-question.js) after the Stop hooks passed; its answer goes
 *   through post.card.answer.
 *
 *   A Claude Projects thread (lib/project-thread.js, 0.35.0): the person sees
 *   only what the thread's own tools post. Without the feature project-threads
 *   the card contract and the turn-end line stay away there; with it the
 *   contract names the thread reply, a checklist with every step done is a
 *   turn-end signal, the posted card ends the turn, and a reply without the
 *   card under a ⏳ thread title gets two exact renames once per prompt: the
 *   paused head for a stop with open work, the plain title for none (#1418).
 *
 *   Stdin, parsing and the reply go through lib/hook-input.js's runHook; main()
 *   runs the numbered sections below in order and returns the reply. Its git
 *   reads use lib/git-timeout.js's gitRun (harden scan 2026-09-26).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
// AUD-028: these sibling lib requires sat unguarded at module scope, outside
// runHook's try — a half-written lib during a plugin update made EVERY
// PostToolUse call error. Guarded the way post.agent.nudge.js does it: a load
// error makes main() a silent no-op, same as every other failure path.
let sessionFile, readSessionFile, writeSessionFile, projectRoot, inOwnWorkTree, gitRun,
  completionMcpState, NO_OUTPUT_NUDGE_REPLY, isCardWidgetCall, getLocale, t,
  responseLaunch, responseTaskId, labelFor, isConceptInfra,
  BGRUN_FLAG, recordBackgroundRun, settleRecordedRuns,
  SPAWN_TOOL_RE, DISMISS_TOOL_RE, recordSpawn, recordDismiss, chipReminder,
  decideCardTurnEnd, cardTurnBlockedLines, CARD_STOP_REASON, isGuideActive, archiveGate,
  classifyProfile, carveOutsFromProfile, domPathsFromProfile, resolveVerificationKind,
  inRepoTree, isCodeChange, isBrowserTool, isBrowserScriptRun, isTestRunnerTool, testRunOutcome, LIGHT_SKIPPED_FLAG,
  CARD_MARKER, projectThread;
let loadError = false;
let loadingModule = '';
const guardedRequire = (m) => { loadingModule = m; return require(m); };
try {
  // plugin-guard loads project-root itself — inside the guard, like the pre/prompt hooks.
  guardedRequire('../lib/plugin-guard');
  ({ sessionFile, readSessionFile, writeSessionFile } = guardedRequire('../lib/session-id'));
  ({ projectRoot, inOwnWorkTree } = guardedRequire('../lib/project-root'));
  ({ gitRun } = guardedRequire('../lib/git-timeout'));
  ({ inRepoTree } = guardedRequire('../lib/repo-tree'));
  ({ completionMcpDown: completionMcpState } = guardedRequire('../lib/mcp-heartbeat'));
  ({ NO_OUTPUT_NUDGE_REPLY, isCardWidgetCall, CARD_MARKER } = guardedRequire('../lib/card-guard'));
  projectThread = guardedRequire('../lib/project-thread');
  ({ getLocale, t } = guardedRequire('../lib/locale'));
  ({ responseLaunch, responseTaskId, labelFor, isConceptInfra } = guardedRequire('../lib/pending-tasks'));
  ({ BGRUN_FLAG, recordBackgroundRun, settleRecordedRuns } = guardedRequire('../lib/light-bgrun'));
  ({ SPAWN_TOOL_RE, DISMISS_TOOL_RE, recordSpawn, recordDismiss, chipReminder } = guardedRequire('../lib/task-chips'));
  ({
    decideCardTurnEnd,
    blockedLines: cardTurnBlockedLines,
    STOP_REASON: CARD_STOP_REASON,
  } = guardedRequire('../lib/card-turn-end'));
  ({ isGuideActive } = guardedRequire('../../scripts/guide-active-state'));
  archiveGate = guardedRequire('../lib/session-archive-gate');
  ({
    classifyProfile,
    carveOutsFromProfile,
    domPathsFromProfile,
    resolveVerificationKind,
    isCodeChange,
    isBrowserTool,
    isBrowserScriptRun,
    isTestRunnerTool,
    testRunOutcome,
    LIGHT_SKIPPED_FLAG,
  } = guardedRequire('../lib/browsertest-guard'));
} catch (err) {
  loadError = true;
  // AUD-068: still a no-op, but one stderr line names the failed module, so a
  // persistent load error (half-copied cache, bad merge) leaves a trace.
  try {
    const first = String((err && err.message) || err || 'unknown error').split('\n')[0];
    process.stderr.write(`[post.flow.completion] lib load failed (${loadingModule || '?'}), hook inactive: ${first}\n`);
  } catch { /* stderr closed */ }
}

// Offline card renderer — the same module that backs the MCP tool, invoked as a
// CLI. Named in the reminder so a session whose MCP servers never connected
// still knows how to produce a card. Forward slashes: the reminder is a Bash
// command line, and Windows paths must survive it.
const OFFLINE_RENDERER = (process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..'))
  .replace(/\\/g, '/') + '/mcp-server/index.js';

/**
 * Read the pinned $TEST_PROFILE for this session (cache written per
 * deep-knowledge/test-plan.md) plus the project's no-runtime static carve-outs
 * (`no_runtime_static_paths` — see #237). Carve-outs merge from BOTH the
 * session profile cache and the project override file, so a consumer project
 * is protected from turn one even before detection ran.
 * Missing / unreadable → 'any' with no carve-outs.
 * @param {string} sessionId
 * @param {string} cwd — project root (hook.cwd)
 * @returns {{ profileClass: 'dom'|'runner'|'any', carveOuts: RegExp[] }}
 */
function readProfileConfig(sessionId, cwd) {
  let profileClass = classifyProfile('');
  let carveOuts = [];
  let domPaths = [];
  try {
    const p = path.join(os.homedir(), '.claude', 'cache', 'devops', `test-profile-${sessionId}.json`);
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    profileClass = classifyProfile(json);
    carveOuts = carveOutsFromProfile(json);
    domPaths = domPathsFromProfile(json);
  } catch { /* session profile cache not written yet — detection has not run */ }
  try {
    const p = path.join(cwd, '.claude', 'skills', 'devops-test-plan', 'profile.json');
    const json = JSON.parse(fs.readFileSync(p, 'utf8'));
    carveOuts = carveOuts.concat(carveOutsFromProfile(json));
    domPaths = domPaths.concat(domPathsFromProfile(json));
    // The project override also declares the class when the session cache has
    // not been written yet (detection has not run), so a consumer project is
    // classified correctly from turn one.
    if (profileClass === 'any') profileClass = classifyProfile(json);
  } catch { /* absent — no project override file */ }
  return { profileClass, carveOuts, domPaths };
}

// Bilingual strings for the desktop-test AskUserQuestion prompt.
// Keys correspond to fields the user sees in Claude Code's question UI.
const DESKTOP_TEST_DICT = {
  en: {
    header: 'Desktop test',
    question: 'Should I take over the desktop to visually test the changes automatically?',
    warning:
      'WARNING: During automated tests the desktop is periodically controlled — ' +
      'mouse and keyboard move on their own. You can keep working, but your work ' +
      'will be briefly interrupted. Games, video calls, or time-critical tasks ' +
      'should NOT run during this window.',
    optYes: 'Yes, take over the desktop',
    optNo: 'No, test manually',
  },
  de: {
    header: 'Desktop-Test',
    question: 'Soll ich den Desktop übernehmen, um die Änderungen automatisch visuell zu testen?',
    warning:
      'WARNUNG: Während der automatischen Tests wird der Desktop periodisch ' +
      'gesteuert — Maus und Tastatur werden automatisch bewegt. Du kannst ' +
      'weiterarbeiten, aber deine Arbeit wird dabei kurzzeitig unterbrochen. ' +
      'Spiele, Videocalls oder zeitkritische Aufgaben sollten in diesem ' +
      'Zeitraum NICHT laufen.',
    optYes: 'Ja, Desktop übernehmen',
    optNo: 'Nein, manuell testen',
  },
};

/** How the reminder names each kind of launched work. */
const LAUNCH_NOUN = {
  agent: 'Background agent',
  task: 'Background task',
  workflow: 'Background workflow',
};

/** Marker: the concept-bridge hint went out this session (server, pulser and waker share it). */
const CONCEPT_INFRA_HINT_FLAG = 'conceptInfraHinted'; // lib/turn-state.js key

/** The code edit on which the ship nudge and the desktop-testing prompt fire. */
const SHIP_NUDGE_EDITS = 5;

/**
 * Hand text to Claude. A PostToolUse hook reaches the model only through
 * `hookSpecificOutput.additionalContext` — runHook writes that envelope for a
 * `{context}` reply; plain stdout lands in the transcript and nowhere else.
 * Nothing to say → no reply at all.
 * @param {string[]} lines
 * @returns {{context: string}|null}
 */
function contextOf(lines) {
  const text = lines.join('\n').trim();
  return text ? { context: text } : null;
}

// ship_release and ship_run (a whole ship in one call) both land a release.
const { isReleaseTool: isShipReleaseTool, releaseResultOf } = require('../lib/ship-tool-names');

/**
 * Did a ship_release / ship_run response report a merge? MCP results arrive as
 * `{ content: [{ type: 'text', text: '<json>' }] }`; tolerate a bare object or
 * string too. `merged` is the field the do-ship skill itself gates on — never
 * `success`, which the skipped shapes (file-only, no-remote) also set. A
 * ship_run decision point (`{ ok:false, needs }`) never counts as merged.
 */
function shipReleaseMerged(toolResponse, toolName = 'ship_release') {
  const r = releaseResultOf(toolName, toolResponse);
  return !!(r && r.merged);
}

/** Per-turn flags the completion MCP writes under the `session_id` the MODEL passed. */
const CARD_FLAG_PREFIXES = [
  'dotclaude-devops-card-rendered',
  'dotclaude-devops-validation-attested',
  'dotclaude-devops-pending-attested',
  'dotclaude-devops-card-widget',
  'dotclaude-devops-validation-open',
  'dotclaude-devops-card-archive',
];

/**
 * Flags whose ABSENCE is a statement too: the MCP deletes validation-open when
 * a re-render closed every gap, so an already-adopted copy under the real id
 * must go with it — or Gate 4b blocks on gaps the card no longer reports.
 * Same for the archive flag: a re-rendered card that no longer qualifies
 * takes the hand-over back.
 */
const MIRROR_ABSENCE_PREFIXES = new Set(['dotclaude-devops-validation-open', 'dotclaude-devops-card-archive']);

/** 2a. The archive hand-over (#632, lib/session-archive-gate.js). */
const ARCHIVE_FLAG = 'dotclaude-devops-card-archive';
/** Built lazily: NO_OUTPUT_NUDGE_REPLY comes from a guarded lib. */
function archiveLines() {
  return [
    '[SESSION ARCHIVE] Card shown and the ship is done — the session archives itself now.',
    'Make exactly ONE more tool call: mcp__ccd_session_mgmt__archive_session {session_id:"self"}.',
    'No text before or after it. Tool unavailable, failing or not called: end the response silently — never a summary instead.',
    NO_OUTPUT_NUDGE_REPLY,
  ];
}
const ARCHIVE_STOP_REASON = 'devops: Card shown — session archived.';

/**
 * The session key the completion MCP writes card flags under. Twin of
 * mcp-server/lib/card-widget.js#safeSessionId (ESM, not requirable from a
 * hook) — keep both rules identical.
 * @param {unknown} id
 * @returns {string}
 */
function safeCardSessionId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : 'unknown';
}

/**
 * Move the card flags the MCP just wrote under the model-supplied key onto
 * this session's real id. The MCP only knows what the model passes — and the
 * model passes `"self"` (the ccd_session convention), the Desktop
 * `local_…` id, or nothing — while stop.flow.guard reads the harness id,
 * exact match only (#290). Unmoved, every such card counted as "never
 * rendered" and the guard demanded a second one.
 *
 * @param {object} hook — PostToolUse payload of a render_completion_card call
 * @returns {number} how many flags were moved
 */
function adoptCardFlags(hook) {
  const realId = hook.session_id;
  if (!realId) return 0;
  const input = hook.tool_input && typeof hook.tool_input === 'object' ? hook.tool_input : {};
  // AUD-065: the MCP wrote the flags under the SANITISED id — mirror it, or
  // "self.x" was looked up under its raw name while the flag sat under
  // "-unknown". The rule also keeps path characters out of the source path.
  const given = safeCardSessionId(input.session_id);
  if (given === realId) return 0;
  let moved = 0;
  for (const prefix of CARD_FLAG_PREFIXES) {
    const from = sessionFile(prefix, given);
    const to = sessionFile(prefix, realId);
    // A parallel session shares the "self" key: the archive flag is adopted
    // only by a session in the work tree the card was rendered for (#632 R3).
    if (prefix === ARCHIVE_FLAG && fs.existsSync(from) && !archiveGate.flagBelongsTo(from, hook.cwd)) {
      try { fs.unlinkSync(to); } catch { /* nothing adopted earlier */ }
      continue;
    }
    try {
      // The widget HTML is copied, not moved: the tool result names its path
      // as the fallback source for a cut-off widget block.
      if (prefix === 'dotclaude-devops-card-widget') fs.copyFileSync(from, to);
      else fs.renameSync(from, to);
      moved++;
    } catch {
      // Not written for this card.
      if (MIRROR_ABSENCE_PREFIXES.has(prefix) && !fs.existsSync(from)) {
        try { fs.unlinkSync(to); } catch { /* nothing adopted earlier */ }
      }
    }
  }
  return moved;
}

/** A subagent's tool call: the harness sets `agent_id`, but keeps the PARENT's session_id. */
function isSubagentCall(hook) {
  return !!hook && typeof hook.agent_id === 'string' && hook.agent_id !== '';
}

const MERGE_CMD_RE = /\bgit\b[\s\S]*\b(?:merge|pull|cherry-pick|rebase|am|revert|commit)\b/;
// `commit (merge)` ends in `)`, where `\b` cannot match — kept outside the \b group.
const MERGE_SUBJECT_RE = /^(?:(?:merge|pull|cherry-pick|rebase|am|revert)\b|commit \(merge\))/;
const MERGE_MAX_AGE_S = 30 * 60;

/**
 * Files a merge-like HEAD move of THIS call brought into the checkout.
 *
 * Reads HEAD's reflog rather than ORIG_HEAD: cherry-pick does not reliably set
 * ORIG_HEAD, and after an "Already up to date" merge a stale ORIG_HEAD would
 * re-owe an older merge. A per-session watermark (newest reflog time + entry
 * seen at the previous read, rewritten on every read) keeps one merge from
 * being owed twice; the second line disambiguates entries in the same second.
 *
 * Both git reads run through gitRun with its per-call GIT_TIMEOUT_MS: two
 * calls stay far below this hook's harness timeout, so no shared budget. The
 * raw stdout is parsed as before — the watermark compares whole lines.
 *
 * @returns {string[]} absolute paths (unfiltered — the caller applies the gates' rules)
 */
function mergedFiles(cwd, sessionId) {
  const root = projectRoot(cwd || process.cwd());
  let out;
  try {
    out = gitRun(root, ['reflog', '-n', '200', '--format=%H %gd %gs', '--date=unix', 'HEAD']);
  } catch {
    return [];
  }
  const entries = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^([0-9a-f]{7,64}) \S*?@\{(\d+)\} ?(.*)$/.exec(line);
    if (m) entries.push({ line, sha: m[1], time: Number(m[2]), subject: m[3] });
  }
  const wmFile = sessionFile('dotclaude-devops-reflog-seen', sessionId);
  let wmTime = 0, wmLine = '';
  try {
    const [t, l] = fs.readFileSync(wmFile, 'utf8').split('\n');
    wmTime = Number(t) || 0;
    wmLine = l || '';
  } catch { /* absent on the session's first read */ }
  if (entries.length) {
    try { writeSessionFile(wmFile, `${entries[0].time}\n${entries[0].line}`); } catch { /* best effort */ }
  }

  // New = above the entry seen last time; when that entry is gone, newer than its time.
  let seenAt = wmLine ? entries.findIndex(e => e.line === wmLine) : -1;
  if (seenAt < 0) seenAt = entries.findIndex(e => e.time <= wmTime && wmTime > 0);
  const fresh = seenAt < 0 ? entries.length : seenAt;
  const minTime = Math.floor(Date.now() / 1000) - MERGE_MAX_AGE_S;

  let i = 0;
  while (i < fresh && !MERGE_SUBJECT_RE.test(entries[i].subject)) i++;
  const top = i;
  while (i < fresh && MERGE_SUBJECT_RE.test(entries[i].subject) && entries[i].time >= minTime) i++;
  if (i === top || i >= entries.length) return [];
  if (entries[top].time < minTime) return [];
  const before = entries[i].sha;
  const after = entries[top].sha;
  try {
    const names = gitRun(root, ['-c', 'core.quotePath=false', 'diff', '--name-only', before, after]);
    return String(names).split(/\r?\n/).filter(Boolean).map(p => path.join(root, p));
  } catch {
    return [];
  }
}

/**
 * Did THIS tool call start background work that outlives the turn?
 * The Stop gate proves it from the transcript (lib/pending-tasks.js); this
 * reads the live tool_response, so the reminder can fire immediately.
 *
 * The response is the tool's structured result, which never carries the
 * launch sentence the model reads: an async Agent is `isAsync` + status
 * "async_launched", a Workflow run status "async_launched" + taskId (with
 * its `workflowName`), a Bash/PowerShell task `backgroundTaskId` — see
 * responseLaunch(). The old text match on JSON.stringify(tool_response)
 * therefore never fired for a real launch; it only fired when an agent's
 * PROMPT quoted the sentence.
 *
 * A backgrounded Bash task that is concept-bridge plumbing (server, keepalive
 * pulser, pickup waker) is reported as kind 'concept-infra': it runs for the
 * whole concept and never yields a result, so it must NOT end up in `pending` —
 * the Stop gate ignores it, and the card carries `concept` instead.
 *
 * @param {object} hook — PostToolUse payload
 * @returns {{ kind: 'agent'|'task'|'workflow'|'concept-infra', name: string }|null}
 */
function detectBackgroundLaunch(hook) {
  const launch = responseLaunch(hook && hook.tool_name, hook && hook.tool_response);
  if (!launch) return null;
  const input = (hook.tool_input && typeof hook.tool_input === 'object') ? hook.tool_input : {};
  if (launch.kind === 'agent') return { kind: isConceptInfra({ subagent_type: input.subagent_type }) ? 'concept-infra' : 'agent', name: labelFor(input, 'agent') };
  if (launch.kind === 'workflow') {
    // The result's own workflowName outranks what the script literal says.
    const named = launch.name ? { ...input, name: launch.name } : input;
    const text = typeof hook.tool_response === 'string' ? hook.tool_response : '';
    return { kind: 'workflow', name: labelFor(named, 'workflow', text) };
  }
  return { kind: isConceptInfra(input) ? 'concept-infra' : 'task', name: labelFor(input, 'task') };
}

/**
 * Silent turn (cron git-sync, concept bridge poll, autonomous loop tick): the
 * caller must skip the completion-card reminder and not mark work-happened.
 * The real user turn already rendered its card; this background tick must
 * not trigger a second one. Flag is written by prompt.flow.silent-turn and
 * cleared by stop.flow.guard at turn end.
 * Exact match only (issue #290): a neighbouring session's silent-turn flag
 * must not suppress this session's card reminder and light-pending bookkeeping.
 */
function isSilentTurn(hook) {
  // The rename of an approval wake turn (lib/approval-wait.js) is no work.
  const approvalWait = require('../lib/approval-wait');
  if (approvalWait.RENAME_TOOLS.has(hook.tool_name) && approvalWait.wakePending(hook.session_id)) return true;
  return !!readSessionFile('dotclaude-devops-silent-turn', hook.session_id, { exact: true });
}

/**
 * --- 0. Ship happened this turn? (consumed by stop.flow.guard, #371) ---
 * ship_release reporting `merged` is the one signal that a scheduled task
 * did more than tick — its card is owed even with a clean tree afterwards.
 * Also adopts card flags a render_completion_card call just wrote, and reads
 * whether this is a scheduled-task turn.
 * @returns {{ scheduledTask: boolean }}
 */
function handleShipAndCardFlags(hook, toolName) {
  if (isShipReleaseTool(toolName) && shipReleaseMerged(hook.tool_response, toolName)) {
    try { writeSessionFile(sessionFile('dotclaude-devops-shipped', hook.session_id), '1'); } catch { /* best effort */ }
    archiveGate.recordShipped(hook.session_id);
  }
  if (toolName.endsWith('__render_completion_card')) adoptCardFlags(hook);
  const scheduledTask =
    readSessionFile('dotclaude-devops-scheduled-task', hook.session_id, { exact: true }) !== null;
  return { scheduledTask };
}

/**
 * --- 1. Edit/tool-call counters and V&V gate flags ---
 * Increments the edit and tool-call counters (1, 1b), writes the per-turn
 * work-happened flag (1c), and updates the
 * light-verification / validation gate flags consumed by stop.flow.browsertest
 * and stop.flow.guard (1e) — in that order, each best effort.
 * @returns {{ editCount: number, firstOfTurn: boolean }} the edit count after
 *   this call, and whether this call created the turn's work-happened flag
 */
function updateEditAndGateFlags(hook, toolName, isCodeEdit) {
  const editCount = bumpEditCounter(hook, isCodeEdit);
  bumpToolCallCounter(hook);
  const firstOfTurn = claimWorkHappened(hook, toolName);
  updateLightGateFlags(hook, toolName, isCodeEdit);
  return { editCount, firstOfTurn };
}

/**
 * --- 1. Increment edit counter (only for Edit/Write) ---
 * @returns {number} the session's code-edit count after this call
 */
function bumpEditCounter(hook, isCodeEdit) {
  let editCount = 0;
  const counterFile = sessionFile('dotclaude-devops-edits', hook.session_id);
  try {
    editCount = parseInt(fs.readFileSync(counterFile, 'utf8'), 10) || 0;
  } catch { /* first edit this session */ }

  if (isCodeEdit) {
    editCount++;
    try { writeSessionFile(counterFile, editCount.toString()); } catch { /* best effort */ }
  }
  return editCount;
}

/** --- 1b. Increment tool-call counter (all tool calls) --- */
function bumpToolCallCounter(hook) {
  const toolCallFile = sessionFile('dotclaude-devops-toolcalls', hook.session_id);
  let toolCallCount = 0;
  try {
    toolCallCount = parseInt(fs.readFileSync(toolCallFile, 'utf8'), 10) || 0;
  } catch { /* first tool call this session */ }
  toolCallCount++;
  try { writeSessionFile(toolCallFile, toolCallCount.toString()); } catch { /* best effort */ }
}

/**
 * --- 1c. Write per-turn work-happened flag (consumed by stop.flow.guard) ---
 * stop.flow.guard deletes it when a turn ends, so the call that CREATES it is
 * the turn's first — the one that carries the card reminder (section 2). The
 * create is exclusive ('wx'), so hooks running side by side for parallel tool
 * calls can never both claim "first".
 * @returns {boolean} whether this call created the flag (the turn's first call)
 */
function claimWorkHappened(hook, toolName) {
  const workFile = sessionFile('dotclaude-devops-work-happened', hook.session_id);
  try {
    fs.writeFileSync(workFile, toolName, { flag: 'wx' });
    return true;
  } catch {
    // Already there: a later call of this turn (or the exclusive create lost a
    // race to a parallel call) — keep the flag's content current, best effort.
    try { writeSessionFile(workFile, toolName); } catch { /* best effort */ }
    return false;
  }
}

/**
 * --- 1e. Light-verification gate flags (consumed by stop.flow.browsertest) ---
 *   light-pending → a code file changed and still needs a Light check, scoped
 *     to the active $TEST_PROFILE (DOM profiles → web-renderable files only;
 *     runner/unknown profiles → any source file). Docs/markdown/config edits,
 *     *.test/*.spec files, and concept pages never set this.
 *   light-kind   → which Light check is required ('dom' | 'runner' | 'any'),
 *     so the Stop hook can render the right instruction.
 *   light-verified → an OBSERVABLE matching verification ran (browser tool for
 *     DOM, test runner for runner). A subagent delegation does NOT count —
 *     the main thread cannot see inside it (closed loophole, intentional).
 *   light-bgrun → a runner call the harness put in the background; settled
 *     from its task-notification just before the observation (lib/light-bgrun).
 * One try around the whole sequence: a failing write skips the rest of it,
 * the observation included.
 */
function updateLightGateFlags(hook, toolName, isCodeEdit) {
  try {
    const profile = readProfileConfig(hook.session_id, hook.cwd || process.cwd());

    // Only the session's own work tree owes: an edit in a sibling checkout or
    // in an isolated agent's nested worktree changes nothing this turn ships.
    if (isCodeEdit) {
      const editedPath = hook.tool_input && hook.tool_input.file_path;
      if (inOwnWorkTree(editedPath, hook.cwd)) oweFor(hook, profile, editedPath);
    }

    const command = hook.tool_input && hook.tool_input.command;

    // Merged work owes like an edit — this is where delegated work lands.
    // Before the verification observation, so `git pull && npm test` passing
    // ends verified.
    if ((toolName === 'Bash' || toolName === 'PowerShell') && command && MERGE_CMD_RE.test(String(command))) {
      for (const file of mergedFiles(hook.cwd, hook.session_id)) {
        if (isCodeChange(file, profile.carveOuts)) oweFor(hook, profile, file);
      }
    }

    // A background test run settles as soon as its task-notification is in the
    // transcript — on this call already, so a card rendered in the turn the
    // result arrives in sees it. Nothing is read while no run is recorded.
    try { settleRecordedRuns(hook.session_id, hook.transcript_path); } catch { /* fail open */ }

    observeVerification(hook, toolName, command, profile.profileClass);
  } catch { /* profile/gate bookkeeping is best effort */ }
}

function unlinkFlag(hook, prefix) {
  try { fs.unlinkSync(sessionFile(prefix, hook.session_id)); } catch { /* not written this turn */ }
}

/**
 * What a change of `editedPath` owes — shared by edits and merged files, so
 * the last file's kind wins exactly like consecutive edits.
 * @param {{profileClass: string, carveOuts: RegExp[], domPaths: RegExp[]}} profile readProfileConfig()
 */
function oweFor(hook, { profileClass, carveOuts, domPaths }, editedPath) {
  // Light gate — scoped per FILE, not per profile: under a DOM profile a
  // renderer file owes a browser check while a backend file owes a test run.
  const owedKind = resolveVerificationKind(profileClass, editedPath, { carveOuts, domPaths });
  if (owedKind !== null) {
    writeSessionFile(
      sessionFile('dotclaude-devops-light-pending', hook.session_id),
      String(editedPath),
    );
    writeSessionFile(
      sessionFile('dotclaude-devops-light-kind', hook.session_id),
      owedKind,
    );
    // ③ order — a new qualifying edit invalidates any prior verification,
    // so the Light check must run AFTER this change. A run still going in
    // the background tests the code before it, so its record goes too. A
    // card-recorded skip (#612) covered the code before this edit as well.
    unlinkFlag(hook, 'dotclaude-devops-light-verified');
    unlinkFlag(hook, 'dotclaude-devops-light-red');
    unlinkFlag(hook, BGRUN_FLAG);
    unlinkFlag(hook, LIGHT_SKIPPED_FLAG);
  }
  // Validation gate — surface-agnostic: ANY real source change owes a
  // validation attestation in the completion card. A new edit invalidates
  // a prior attestation (order).
  if (isCodeChange(editedPath, carveOuts)) {
    writeSessionFile(
      sessionFile('dotclaude-devops-validation-pending', hook.session_id),
      String(editedPath),
    );
    unlinkFlag(hook, 'dotclaude-devops-validation-attested');
  }
}

/**
 * Verification observation. Split browser vs test-runner so the runner path
 * can require a PASSING run (Kern ②). A red run sets light-red and does NOT
 * clear the pending state.
 * Match against the kind actually OWED (written per edited file by oweFor),
 * not the profile class — otherwise a backend edit under a DOM profile could
 * never be satisfied by the test run it legitimately requires. Falls back to
 * the profile class when no pending kind was recorded.
 */
function observeVerification(hook, toolName, command, profileClass) {
  let owedKind = profileClass;
  const kindFlag = readSessionFile('dotclaude-devops-light-kind', hook.session_id, { exact: true });
  if (kindFlag && typeof kindFlag.content === 'string' && kindFlag.content.trim()) {
    owedKind = kindFlag.content.trim();
  }
  const browserSatisfies =
    (owedKind === 'dom' || owedKind === 'any') && isBrowserTool(toolName);
  const runnerSatisfies =
    (owedKind === 'runner' || owedKind === 'any') && isTestRunnerTool(toolName, command);

  if (browserSatisfies) {
    writeSessionFile(
      sessionFile('dotclaude-devops-light-verified', hook.session_id),
      toolName,
    );
  }
  // A Playwright script run from the shell is a browser check; it verifies
  // only when it passed (exit 0, else the text verdict). A red run changes nothing.
  if (
    !browserSatisfies && (owedKind === 'dom' || owedKind === 'any') &&
    isBrowserScriptRun(toolName, command, hook.cwd) &&
    testRunOutcome(hook.tool_response) === 'pass'
  ) {
    writeSessionFile(
      sessionFile('dotclaude-devops-light-verified', hook.session_id),
      toolName,
    );
  }
  if (runnerSatisfies) {
    // 'unknown' (#409): the command named a runner but exited non-zero
    // without any runner output — a chain that died BEFORE the runner
    // (`python patch.py && npm test`). Neither verified nor red: the flags
    // stay exactly as they were.
    const outcome = testRunOutcome(hook.tool_response);
    if (outcome === 'pass') {
      writeSessionFile(
        sessionFile('dotclaude-devops-light-verified', hook.session_id),
        toolName,
      );
      unlinkFlag(hook, 'dotclaude-devops-light-red');
    } else if (outcome === 'fail') {
      writeSessionFile(
        sessionFile('dotclaude-devops-light-red', hook.session_id),
        toolName,
      );
    }
    // A run the harness put in the background is 'unknown' at launch — its
    // response is the launch report. Recorded, it settles from its
    // task-notification on a later call or at the Stop gate.
    const backgroundTask = responseTaskId(hook.tool_response);
    if (backgroundTask) recordBackgroundRun(hook.session_id, backgroundTask);
  }
}

/**
 * --- 1f. Task chips — the chip is the offer, never an open point too ---
 * Records a spawn_task / dismiss_task call for the card server
 * (lib/task-chips.js) and returns the reminder a new chip earns.
 * @returns {string[]}
 */
function recordTaskChip(hook, toolName) {
  try {
    if (SPAWN_TOOL_RE.test(toolName)) {
      const chip = recordSpawn(hook);
      if (chip) return chipReminder(chip.title);
    } else if (DISMISS_TOOL_RE.test(toolName)) {
      recordDismiss(hook);
    }
  } catch { /* advisory — the card's own phrase check still applies */ }
  return [];
}

/**
 * --- 2. Tell Claude — as additionalContext, and only what changes something ---
 * Every reply goes through contextOf(): plain stdout would never reach the
 * model (see header). Delivered text stays in the context for the rest of the
 * session, so the card contract rides on the turn's FIRST call only; every
 * later call sends nothing unless an event happens on it.
 *
 * 2a. After the card itself the generic reminder is wrong: it asks for a card
 * that is already there. Observed 2026-09-24 — injected right after the card
 * widget, it read as "the markdown card still follows" and produced a line
 * under the widget, the Stop gate's re-demand, and an identical second card.
 * main() answers the card widget (cardWidgetReply) and a render_completion_card
 * call (CARD_RENDERED_LINES) on their own and stops right there.
 *
 * Every other call collects its lines here (2b–2e) — not yet sent, so section
 * 3 can still append to them — plus whether this call carried the card contract.
 * @returns {{ lines: string[], cardContract: boolean }}
 */
function completionCardLines(hook, toolName, isCodeEdit, editCount, scheduledTask, firstOfTurn, threadMode = 'off') {
  const lines = [...recordTaskChip(hook, toolName)];
  lines.push(...cardRenderedLines(hook));

  // 2c. The card contract — once per turn, on its first tool call. Not while an
  // /auto-guide loop runs (#526): its turns live inside javascript_tool wait()
  // calls, stop.flow.guard waives their card, and a card is what ends the loop.
  // Nor in a project thread without the feature (`quiet`): the Desktop card
  // would reach no one there.
  const guideActive = firstOfTurn && isGuideActive(hook.cwd);
  const cardContract = !guideActive && threadMode !== 'quiet' && contractDue(hook, firstOfTurn);
  if (guideActive) {
    lines.push(
      '[auto-guide] A guide run is active — no completion card while its step loop runs.',
      'The card is due once the guide ends (done, aborted or closed tab — Step 6/7).',
    );
  }
  if (cardContract) lines.push(...cardContractLines(hook, scheduledTask, threadMode, cardContract === 'first'));

  lines.push(...backgroundLaunchLines(hook));
  lines.push(...editMilestoneLines(hook, isCodeEdit, editCount));
  if (!cardContract && !scheduledTask && threadMode !== 'quiet') lines.push(...turnEndLines(hook, toolName, threadMode));
  if (threadMode === 'on') {
    if (!projectThread.titleDeaf(hook.transcript_path)) lines.push(...threadReplyLines(hook, toolName));
    lines.push(...guardedRequire('../lib/thread-title-owed').linesFor(hook, toolName));
  }
  return { lines, cardContract };
}

/** lib/turn-state.js key: the prompt whose card-less thread reply was answered. */
const THREAD_REPLY_KEY = 'threadReplyHinted';

/**
 * 2g. A reply in a Claude Projects thread (lib/project-thread.js, feature on).
 * The card went out with it → the turn is over. A reply without the card while
 * the thread title still says Claude works → once per prompt the exact renames
 * for the case that the turn ends here: the paused head while work is open (a
 * bare title reads as finished, #1418), `⏳ ➜ 🔗` while the rest runs in another
 * thread (#1479), the plain title when nothing is. That middle case is named
 * under a plain or unknown title too: such a thread looks finished. No
 * Stop hook can correct a title there, and a stale ⏳ on an idle thread misleads.
 */
function threadReplyLines(hook, toolName) {
  if (toolName !== projectThread.POST_TOOL && toolName !== projectThread.WIDGET_TOOL) return [];
  const text = String((hook.tool_input && hook.tool_input.text) || '');
  // The card goes out as the widget (its text line carries the marker) or, as a fallback, as the markdown post.
  if (text.includes(CARD_MARKER)) {
    return ['[completion-flow] Card posted — the turn is over: no further reply. Only the [CARD DECISION] step its result names (once) or set_thread_resolved may follow, when the work has ended (a thread is resolved, never archived).'];
  }
  const titles = guardedRequire('../lib/session-title');
  const title = projectThread.lastThreadTitle(hook.transcript_path);
  const kind = title ? titles.classify(title) : 'plain';
  const scheme = guardedRequire('../lib/title-scheme');
  const linked = scheme.prefixOf('linked');
  const headed = kind === 'work' || kind === 'shipping' || kind === 'process';
  if ((!headed && kind !== 'plain') || (title && title.startsWith(linked))) return [];
  const plain = title ? titles.stripPrefixes(title).trim() : '';
  if (title && !plain) return [];
  const paused = (state) => scheme.carrySubMark(title, scheme.prefixOf(state) + plain);
  const icon = (state) => scheme.prefixOf(state).trim().split(' ').pop();
  const turnState = guardedRequire('../lib/turn-state');
  const id = currentPromptId(hook) || '-';
  if (turnState.get(hook.session_id, THREAD_REPLY_KEY) === id) return [];
  try { turnState.set(hook.session_id, THREAD_REPLY_KEY, id); } catch { /* best effort — may repeat once */ }
  const elsewhere = title ? projectThread.renameCall(scheme.carrySubMark(title, linked + plain)) : projectThread.renameCallUnknown(linked);
  if (!headed) {
    return [
      '[completion-flow] Project thread: a reply without the completion card under a title without a status. ' +
      `Only when your own part is done and the rest now runs in ANOTHER thread → ${elsewhere} now, and do not resolve this thread. Anything else → leave the title.`,
    ];
  }
  return [
    '[completion-flow] Project thread: a reply without the completion card, and the title still says ⏳. ' +
    'More work this turn, or: Background work of yours still runs (tests, an agent, a waiter) and nothing is asked of the person → leave the title. ' +
    'The turn ends here with work still open (paused, an open step, a question waiting) → ' +
    `${projectThread.renameCall(paused('paused-user'))} now; the reason replaces ✋: ${icon('paused-usage-reset')} usage limit, ${icon('paused-restart')} restart, ${icon('paused-reboot')} reboot. ` +
    `Your own part is done and the rest runs in ANOTHER thread (nothing for the person to do) → ${elsewhere} now, and do not resolve this thread. ` +
    `It ends here and nothing is open → ${projectThread.renameCall(plain)} now.`,
  ];
}

/** Marker: the card contract went out for this prompt (content = the prompt's identity). */
const CONTRACT_SENT_FLAG = 'dotclaude-devops-card-contract-sent';

/** Identity of the turn's opening prompt entry (uuid, else timestamp) — '' when unreadable. */
function currentPromptId(hook) {
  try {
    const { safeReadTranscript } = guardedRequire('../lib/card-guard');
    const { isPromptEntry } = guardedRequire('../lib/skill-invocations');
    const lines = String(safeReadTranscript(hook.transcript_path) || '').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const raw = lines[i].trim();
      if (!raw) continue;
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }
      if (entry && entry.type === 'user' && isPromptEntry(entry)) {
        return String(entry.uuid || entry.timestamp || '');
      }
    }
  } catch { /* unreadable transcript: no identity */ }
  return '';
}

/**
 * 2c. Is the card contract due on this call? At most once per user prompt: the
 * work-happened flag marks the turn's first call, but a Stop run mid-turn
 * (card-turn-end, a blocking Stop hook) clears it and the next call looked
 * "first" again — the full block then re-entered the context. The marker keeps
 * the prompt's identity; a compaction start (ss.knowledge.index) removes it, so
 * the contract comes once more on the next call, first of the turn or not.
 * @returns {false|'first'|'again'} 'first' = nothing of it is in the context yet
 */
function contractDue(hook, firstOfTurn) {
  const sent = readSessionFile(CONTRACT_SENT_FLAG, hook.session_id, { exact: true });
  const sentId = sent ? String(sent.content || '').trim() : null;
  let id = '';
  if (sentId !== null) {
    if (!firstOfTurn) return false;
    id = currentPromptId(hook);
    if (id && id === sentId) return false;
  } else {
    id = currentPromptId(hook);
  }
  try { writeSessionFile(sessionFile(CONTRACT_SENT_FLAG, hook.session_id), id || '-'); } catch { /* best effort */ }
  return sentId === null ? 'first' : 'again';
}

/** 2a. Holds where an orchestrator has work after the card (card-turn-end holdReason). */
const ORCHESTRATOR_HOLDS = new Set(['autonomous-lockout', 'ship-queue', 'autonomous-run']);
const ORCHESTRATOR_HOLD_LINE =
  "[devops] Card shown — continue with the orchestrator's next step; no recap of the card.";

/**
 * 2a. The card widget ends the turn itself (lib/card-turn-end.js): the
 * plugin's Stop hooks run here, and when none of them blocks, `continue:
 * false` stops the loop before another model call — nothing can land under
 * the card, and the app's no-output nudge never comes. A blocking Stop hook
 * hands Claude its reason instead. An orchestrator hold (an autonomous run,
 * its lockout, a ship queue) keeps the turn because the orchestrator has
 * work after this card — Claude is told to go on with it, not to end the
 * response (AUD-019). Every other hold (opt-out, budget, spawn failure, no
 * Stop hooks) keeps the "turn is over" reminder.
 * @returns {string|{context: string}|null} the hook's whole reply
 */
function cardWidgetReply(hook) {
  let end = { end: false };
  try { end = decideCardTurnEnd(hook); } catch { /* fail open: the reminder below */ }
  // Held or blocked: the authoritative check (real session id) says no — the
  // flag must not linger for a later widget (#632 R6).
  if (!end.end) archiveGate.dropArchiveFlags(hook.session_id);
  // A blocking Stop hook makes Claude re-render — that card counts afresh.
  if (end.reason) return contextOf(cardTurnBlockedLines(end));
  if (ORCHESTRATOR_HOLDS.has(end.hold)) return contextOf([ORCHESTRATOR_HOLD_LINE]);
  const late = lateBatchNotes(hook);
  if (late) return contextOf(lateBatchNoteLines(late));
  if (end.end && !require('../lib/environment').isCloud() && archiveGate.releaseArchive(hook)) return contextOf(archiveLines());
  // No mod band: the card's actions follow as one question (lib/card-question.js).
  const question = guardedRequire('../lib/card-question').takeOwed(hook.session_id);
  if (question) return contextOf(guardedRequire('../lib/card-question').askLines(question));
  if (end.end) {
    return JSON.stringify({ continue: false, stopReason: CARD_STOP_REASON });
  }
  return contextOf([
    '[completion-flow] Card shown — the turn is over. End your response now: no text, no tool call.',
    'Nothing goes under the card: no summary, no status line, no "the card is above", no second card.',
    NO_OUTPUT_NUDGE_REPLY,
  ]);
}

/**
 * 2a. The released archive call itself — success (PostToolUse) or failure
 * (PostToolUseFailure): it ends the turn the way the card would have,
 * `continue:false`, no model call after it. Archiving `self` normally stops
 * the process before this runs; this covers a failed or refused call, so no
 * text lands under the card either way. Only with the released marker.
 * @returns {string|null}
 */
function archiveCallReply(hook) {
  if (!archiveGate.consumeReleased(hook.session_id)) return null;
  return JSON.stringify({ continue: false, stopReason: ARCHIVE_STOP_REASON });
}

/** The batch heading as the card renders it (mcp-server CTA `batch`, de + en). */
const BATCH_HEADING = /Batch (sammelt|collecting)\s*(?:—|&mdash;|&#8212;|-)\s*(\d+)/;

/**
 * 2a. Notes collected while the batch card's turn was still running.
 *
 * A prompt sent during the activation turn is queued; the collect hook stores
 * and blocks it mid-turn, and the Desktop app shows no "blocked" panel for a
 * queued prompt. The card was rendered before it landed and still says
 * "0 Einträge" — so the user saw no sign of note #1 until note #2 said "#2".
 * The shown count is read from the widget itself and compared with the file.
 *
 * @returns {{shown:number, now:number, lang:'de'|'en'}|null}
 */
function lateBatchNotes(hook) {
  try {
    const m = BATCH_HEADING.exec(String(hook.tool_input && hook.tool_input.widget_code || ''));
    if (!m) return null;
    const B = guardedRequire('../lib/batch-state');
    const cwd = hook.cwd || process.cwd();
    if (!B.isCollecting(cwd, hook.session_id)) return null;
    const shown = Number(m[2]);
    const now = B.countOwnNotes(cwd, hook.session_id);
    return now > shown ? { shown, now, lang: m[1] === 'sammelt' ? 'de' : 'en' } : null;
  } catch {
    return null;
  }
}

/** The one line Claude owes under the card for `lateBatchNotes`. */
function lateBatchNoteLines({ shown, now, lang }) {
  const first = shown + 1;
  const de = lang === 'de';
  const which = now === first
    ? (de ? `Notiz #${now}` : `Note #${now}`)
    : (de ? `Notizen #${first}–#${now}` : `Notes #${first}–#${now}`);
  const line = de
    ? `✓ ${which} gespeichert — kam an, während die Aktivierung noch lief. Jetzt ${now} ${now === 1 ? 'Eintrag' : 'Einträge'}; nächster Prompt wird Notiz #${now + 1}.`
    : `✓ ${which} saved — it arrived while activation was still running. Now ${now} ${now === 1 ? 'entry' : 'entries'}; the next prompt becomes note #${now + 1}.`;
  return [
    `[do-batch] Card shown, but it counts ${shown} note(s) and the queue now holds ${now}: the user sent`,
    'a prompt while this turn ran, the collect hook stored it, and the Desktop app shows no',
    'panel for a queued prompt — the user has no sign it landed. Write EXACTLY this one line,',
    'verbatim, then end the response (no tool call, no second card):',
    line,
  ];
}

const CLOSING_AFTER_CARD = '[completion-flow] The card IS your closing message — also when wrap_up says the user is on Remote Control or asks you to write one now. Show the widget, then nothing: at most the ask as ONE short question sentence, never a summary, list, status or recap below the card (put anything that matters into the card\'s `answer`).';

/** 2b. A card was already rendered this turn. */
function cardRenderedLines(hook) {
  const rendered = readSessionFile('dotclaude-devops-card-rendered', hook.session_id, { exact: true });
  if (rendered === null) return [];
  // Once per render, not after every later tool call (129× in two days on
  // 0.214.x): the flag's content is the render's timestamp, so a new render
  // earns the reminder again. The Stop gate still checks the card itself.
  const stamp = String(rendered.content || '').trim();
  // wrap_up after the card answers "write your closing message now" (its Remote
  // Control variant too: "may not see the next-step box"). Followed literally,
  // that put a full recap list under the card (2026-11-22) — the card's
  // `answer` already IS the closing message. Every wrap_up after a render gets it.
  if (hook.tool_name === 'mcp__ccd_turn__wrap_up') return [CLOSING_AFTER_CARD];
  const turnState = guardedRequire('../lib/turn-state');
  if ((turnState.get(hook.session_id, 'cardRenderedHinted') || '').trim() === stamp) return [];
  try { turnState.set(hook.session_id, 'cardRenderedHinted', stamp); } catch { /* best effort — hint again next call */ }
  return [
    '[completion-flow] Card already rendered this turn — render a new one only if the outcome changed.',
  ];
}

/**
 * 2c. The card contract, on the turn's first call: only the dynamic parts. The
 * static rules (variants, validation, pending, concept, Desktop widget = last
 * action, verbatim relay, no recap, `answer`, delivery, cta shape) live in the
 * render_completion_card tool description (mcp-server/index.js), which sits in
 * the cached system prompt for the whole session.
 */
function cardContractLines(hook, scheduledTask, threadMode = 'off', first = true) {
  const lines = [];
  // Offline-first when the completion MCP's heartbeat is dead (#371): each
  // failed rung of the ladder costs a turn, so name the working one first.
  const completionDown = completionMcpState('dotclaude');
  const offline = `node "${OFFLINE_RENDERER}" --render-card <payload.json> (same JSON args, relay stdout verbatim)`;

  if (scheduledTask) {
    lines.push(
      'SCHEDULED TASK: if this turn changes NO file and ships nothing, end with your',
      'one-line status — no completion card (stop.flow.guard waives it for an idle',
      'tick). Any edit, write or ship_release merge makes the card required again.',
    );
  }

  lines.push(
    `COMPLETION CARD when ALL work is done: call mcp__plugin_devops_dotclaude__render_completion_card (rules: its tool description; ToolSearch select: if not loaded) with session_id:"${hook.session_id || ''}", cwd:"${hook.cwd || ''}", lang.`,
  );
  const { cardSize, SMALL_CONTRACT } = require('../lib/card-size');
  if (cardSize() === 'minimal') lines.push(SMALL_CONTRACT);
  // Server alive → its tool description carries the offline fallback; only a
  // dead heartbeat (description possibly never loaded) needs the path here.
  if (completionDown === 'foreign') lines.push(`No completion MCP server is attributed to this session (the live ones belong to other sessions): if the tool is in your tool list, call it; otherwise render offline: ${offline}.`);
  else if (completionDown) lines.push(`The completion MCP server is NOT running (heartbeat dead) — render offline FIRST: ${offline}.`);
  // A project thread: the render's result (stderr on the offline path) says how the card is posted, so once per context is enough.
  if (threadMode === 'on' && first) {
    lines.push('Project thread: the card is your result reply — post it as its result says (the visual card via mcp__hearthbot__post_widget; post_message only as its fallback; no mcp__visualize__show_widget, no wrap_up). It is the ONLY message about the result: no "pushed, card follows" before it, no closing line after it.');
  }
  return lines;
}

/** lib/turn-state.js key: the prompt whose turn-end card line went out. */
const TURN_END_KEY = 'cardEndHinted';
const DONE_STATUS = /^(completed|complete|done)$/i;

/**
 * The tool call says the turn is ending: 'wrap_up' (the app's closing-message
 * tool), 'plan' (a TodoWrite / update_plan with every item completed),
 * 'checklist' (a project thread's progress checklist with every step done), or null.
 */
function turnEndSignal(toolName, input) {
  if (/^mcp__ccd_turn__wrap_up$/.test(toolName)) return 'wrap_up';
  if (projectThread && toolName === projectThread.CHECKLIST_TOOL) {
    return projectThread.checklistComplete(input && input.text) ? 'checklist' : null;
  }
  let items = null;
  if (toolName === 'TodoWrite') items = input && input.todos;
  else if (/^mcp__ccd_turn__update_plan$/.test(toolName) && input && typeof input === 'object') {
    items = Object.values(input).find((v) => Array.isArray(v) && v.some((i) => i && typeof i === 'object' && 'status' in i)) || null;
  }
  if (!Array.isArray(items) || items.length === 0) return null;
  return items.every((i) => i && DONE_STATUS.test(String(i.status || ''))) ? 'plan' : null;
}

/**
 * 2f. One short "card now" line when the turn signals its end — once per
 * prompt, never after a card was rendered (see the header: reminder model).
 */
function turnEndLines(hook, toolName, threadMode = 'off') {
  const signal = turnEndSignal(toolName, hook.tool_input);
  if (!signal || isGuideActive(hook.cwd)) return [];
  // The checklist signal belongs to the project-thread feature alone.
  if (signal === 'checklist' && threadMode !== 'on') return [];
  if (readSessionFile('dotclaude-devops-card-rendered', hook.session_id, { exact: true }) !== null) return [];
  const turnState = guardedRequire('../lib/turn-state');
  const id = currentPromptId(hook) || '-';
  if (turnState.get(hook.session_id, TURN_END_KEY) === id) return [];
  try { turnState.set(hook.session_id, TURN_END_KEY, id); } catch { /* best effort — may repeat once */ }
  const call = `mcp__plugin_devops_dotclaude__render_completion_card (session_id:"${hook.session_id || ''}", cwd:"${hook.cwd || ''}")`;
  if (signal === 'checklist') {
    return [`[completion-flow] Checklist complete: no work left → ${call} now and post its card as the result reply (mcp__hearthbot__post_widget, as its result says), no other summary.`];
  }
  return [signal === 'wrap_up'
    ? `[completion-flow] Turn ending: the completion card IS the closing message — ${call} now; its result names the WRAP_UP_ARGS (the card's decision) for one more mcp__ccd_turn__wrap_up before the widget (#1132), then show it, nothing after it.`
    : `[completion-flow] Last plan step done: no work left → end with ${call} now (no closing text).`];
}

/** Once per session, at the first background command on the person's computer: what was started is ended again (#1484). */
function leftoverRule(hook, launched) {
  if (launched.kind !== 'task' || require('../lib/environment').isCloud()) return [];
  const turnState = guardedRequire('../lib/turn-state');
  if (!turnState || turnState.get(hook.session_id, 'leftoverRuleSent') !== null) return [];
  try { turnState.set(hook.session_id, 'leftoverRuleSent', '1'); } catch { /* said once more */ }
  const cli = path.join(__dirname, '..', '..', 'scripts', 'governor', 'cli.js').replace(/\\/g, '/');
  return [
    `[leftovers] Before the last card, end every process this session started for its work, by its task id or pid, never by name: \`node "${cli}" processes\` lists them. ` +
    'Never end what the person or another session started. What stays on purpose (a server or app to try, an open concept page, an armed watcher) is named on the card.',
  ];
}

/**
 * 2d. Background work started by THIS tool call. Injected loudly and
 * immediately, so the card carries `pending` on the first try instead of
 * being bounced by the Stop gate — a block costs a whole extra turn.
 */
function backgroundLaunchLines(hook) {
  const launched = detectBackgroundLaunch(hook);
  if (launched && launched.kind === 'concept-infra') {
    // Plumbing of one concept: server, pulser and waker each start a task, but the
    // hint is the same — once per session (the full rule is in the card tool description).
    const turnState = guardedRequire('../lib/turn-state');
    if (turnState.get(hook.session_id, CONCEPT_INFRA_HINT_FLAG) !== null) return [];
    try { turnState.set(hook.session_id, CONCEPT_INFRA_HINT_FLAG, '1'); } catch { /* best effort — hint again next time */ }
    return [
      `[concept] Concept infrastructure (${launched.name}) is not pending work: never list it under \`pending\`; ` +
      'while the concept page is open, cards carry `concept: { phase }` instead.',
    ];
  }
  // A cloud thread: the launch is on the checklist (pre.agent.announce), a note per agent adds nothing.
  if (launched && !(launched.kind === 'agent' && require('../lib/environment').isCloudThread(hook))) {
    return [
      `[pending] ${LAUNCH_NOUN[launched.kind] || 'Background task'} started: ${launched.name} — ` +
      'if it still runs when you finish, the card must carry the `pending` field.',
      ...leftoverRule(hook, launched),
    ];
  }
  return [];
}

/**
 * Does a git work tree enclose the edited file itself? Unlike inRepoTree (which
 * answers true without any repo, for the gates), this is false then: the SHIP and
 * desktop-testing nudges have nothing to point at. An unreadable input stays true.
 */
function editInGitRepo(hook) {
  try {
    const file = hook.tool_input && hook.tool_input.file_path;
    if (typeof file !== 'string' || !file) return true;
    const abs = path.resolve(hook.cwd || process.cwd(), file);
    return !!require('../lib/project-root').findRepoRoot(path.dirname(abs));
  } catch {
    return true;
  }
}

/** False only when the edited file's repo surely has no remote: a ship has nowhere to go. */
function editRepoHasRemote(hook) {
  try {
    const gitFs = require('../lib/git-fs');
    const file = path.resolve(hook.cwd || process.cwd(), hook.tool_input.file_path);
    return gitFs.hasRemote(gitFs.workTree(path.dirname(file))) !== false;
  } catch {
    return true;
  }
}

/**
 * 2e. Edit milestones fire on the edit that reaches them — the counter stays
 * at its value on every later call, and "=== 1" / ">= 5" on the count alone
 * repeated the same block after each of them.
 */
function editMilestoneLines(hook, isCodeEdit, editCount) {
  const lines = [];
  if (isCodeEdit && editCount === 1) {
    lines.push(
      '',
      '[test-autonomy] First code edit this session.',
      'Before any test action: follow deep-knowledge/test-plan.md to pin $TEST_PROFILE.',
      ...(require('../lib/environment').isCloud() ? [
        'Cloud container: UI checks run headless with scripts/ui-check.js <url|file> (picture, console,',
        'network errors). There is no browser pane, Edge or computer-use here.',
      ] : [
      'Then follow the profile tool_chain — do NOT default to computer-use.',
      'For web/renderer changes on localhost / file:// the PRIMARY browser tool is the',
      'built-in pane (mcp__Claude_Browser__*); Claude-in-Chrome (Edge) is for logged-in',
      'external sites (see deep-knowledge/browser-tool-strategy.md).',
      'Always read console + network errors (read_console_messages +',
      'read_network_requests) alongside the snapshot — a',
      'clean DOM does not prove the absence of runtime errors.',
      'Ask user ONLY at the must-ask triggers listed in $TEST_PROFILE.must_ask_triggers',
      '(see deep-knowledge/test-autonomy.md for the canonical list — 3 triggers total).',
      ]),
    );
  }

  // B4: a file in no git repo has nothing to ship — neither the release hint nor the
  // desktop-test question (the edit still counts for the gates, as before).
  if (isCodeEdit && editCount === SHIP_NUDGE_EDITS && editInGitRepo(hook)) {
    if (editRepoHasRemote(hook)) lines.push(
      '',
      `SHIP: ${editCount} code edits this session. Recommend /do-ship when task is done.`,
    );
    // No desktop to take over in a cloud container.
    if (!require('../lib/environment').isCloud()) {
      // Desktop-takeover question — only inject if profile lists packaged_electron_final_test as must-ask
      const lang = getLocale(hook.session_id);
      lines.push(
        '',
        `[desktop-testing] ${SHIP_NUDGE_EDITS} code edits reached.`,
        'BEFORE asking user for desktop takeover, check $TEST_PROFILE.must_ask_triggers:',
        '  - If "packaged_electron_final_test" is listed AND the change touched main-process code → ask',
        '  - Otherwise → skip the question entirely, use snapshot/screenshot via the browser tool ($BROWSER_TOOL) instead',
        'If asking, use the existing AskUserQuestion template below:',
        `  Header: "${t('header', lang, DESKTOP_TEST_DICT)}"`,
        `  Question: "${t('question', lang, DESKTOP_TEST_DICT)}"`,
        `  Warning in question: "${t('warning', lang, DESKTOP_TEST_DICT)}"`,
        `  Options: "${t('optYes', lang, DESKTOP_TEST_DICT)}" / "${t('optNo', lang, DESKTOP_TEST_DICT)}"`,
        '  If yes → computer-use visual tests (see deep-knowledge/desktop-testing.md)',
        '  If no → manual userTest steps in completion card',
      );
    }
  }
  return lines;
}

/**
 * --- 3. Issue status check — with the card contract, once per turn ---
 * Appends the issue-status instruction to `lines` in place, only on the call
 * that carries the card contract; the full rules once per session, then one line.
 *
 * Exact read: the list drives GitHub writes (board status, issue comments),
 * so only THIS session's list may reach the contract. The glob fallback
 * handed a fresh session the newest list of any session (2026-09-26: a Q&A
 * session with no issue work was told to move four foreign issues to Todo
 * and comment on them).
 *
 * Its own list is no proof of work either: prompt.issue.detect tracks the
 * numbers a prompt reads as a request (lib/issue-refs.js), and a pattern read
 * can still take a cited number for one. Without the "worked on it?" step
 * every tracked number was owed a board move and a comment, whatever the
 * session did.
 *
 * No session id, no list (#540): the exact read would still hit the one
 * `…-unknown` file every id-less session shares.
 */
function appendIssueStatusInstruction(hook, lines, cardContract) {
  let trackedIssues = [];
  if (cardContract && hook.session_id) {
    try {
      const result = readSessionFile('dotclaude-devops-tracked-issues', hook.session_id, { exact: true });
      if (result) {
        trackedIssues = JSON.parse(result.content);
      }
    } catch { /* no tracked issues this session */ }
  }

  if (Array.isArray(trackedIssues) && trackedIssues.length > 0) {
    const issueList = trackedIssues.map(n => `#${n}`).join(', ');
    // The rules stay in context (a compaction drops the marker, ss.knowledge.index):
    // later turns get the current list only.
    const turnState = guardedRequire('../lib/turn-state');
    if (turnState.get(hook.session_id, 'issueStatusSent') !== null) {
      lines.push('', `[issue-status] Tracked issues this session: ${issueList} — same check as before, before the card.`);
      return;
    }
    try { turnState.set(hook.session_id, 'issueStatusSent', '1'); } catch { /* best effort — the rules come once more */ }
    lines.push(
      '',
      `[issue-status] Tracked issues this session: ${issueList}`,
      'Tracked means a prompt read as a request for it — not that this session worked on it.',
      'BEFORE rendering the completion card, evaluate each tracked issue:',
      '1. Did this session work on it? If the prompt only cited it (context, a reference),',
      '   leave it untouched — no status change, no comment — and skip the steps below.',
      '2. Read the issue body and acceptance criteria from GitHub (gh issue view N)',
      '3. Compare against the changes made in this session',
      '4. Then:',
      '   - If ALL acceptance criteria are met → set status to "Done" on the GitHub project board',
      '   - If NOT fully done → set status to "Todo" on the GitHub project board',
      '     AND post a comment on the issue summarizing:',
      '     • What was completed in this session',
      '     • What remains open',
      'Do this silently — no extra output to the user, just the API calls.',
    );
  }
}

/**
 * The hook: sections 0–3 in order, returning the reply runHook sends.
 *
 * R15 part 3: the sections — a refactor of one former ~380-line callback
 * (AUD-029) — parse untrusted hook/tool-response JSON (e.g. `JSON.parse('null')`
 * throws a TypeError on the next property access); runHook's try turns any of
 * their internal errors into exit 0 without output instead of crashing this
 * PostToolUse hook, same as every other failure path here. The early-exit
 * order and all behaviour below are unchanged.
 * @returns {string|{context: string}|null}
 */
/** The tools of the send-to-project command (SendToProjectContext / SendToProject). */
const SEND_TO_PROJECT_TOOL = /^SendToProject(?:Context)?$/;

function main(hook) {
  if (loadError) return null;
  if (isSilentTurn(hook)) return null;

  // Subagent call: hooks fire for it with the PARENT's session_id, and all
  // that follows is parent-turn bookkeeping (ship flag, card-flag adoption,
  // counters, work-happened, the V&V gate flags, and a card reminder that
  // would land in the subagent's own context). Observed 2026-09-25: an
  // isolated background agent's Edit inside its own worktree wrote the
  // parent's validation-pending and deleted the validation-attested flag the
  // parent's card had written four minutes earlier — both Stop gates then
  // blocked an unchanged parent checkout. Its passing test run would equally
  // have "verified" the parent, which delegation never may.
  if (isSubagentCall(hook)) {
    // #632: one exception — a delegated ship (do-ship --delegated runs in a
    // subagent) still leaves the archive evidence for the PARENT session,
    // keyed by the parent's id the harness passes. Nothing else: the archive
    // release stays the main session's, after its own card widget.
    if (isShipReleaseTool(hook.tool_name || '') && shipReleaseMerged(hook.tool_response, hook.tool_name)) {
      archiveGate.recordShipped(hook.session_id);
    }
    return null;
  }

  const toolName = hook.tool_name || '';
  // E5: the /send-to-project turn hands a note to the project's coordinator and has no result of
  // its own to report: no card contract, and no work-happened flag for the Stop gate to read.
  if (SEND_TO_PROJECT_TOOL.test(toolName)) return null;
  // An Edit/Write outside the git work tree of the cwd (scratchpad, %TEMP%,
  // ~/.claude) is no code edit: no counter, no SHIP / test-autonomy nudge, no gate.
  const isCodeEdit = (toolName === 'Edit' || toolName === 'Write') &&
    inRepoTree(hook.tool_input && hook.tool_input.file_path, hook.cwd);

  // 2a. The released archive call (also registered for PostToolUseFailure).
  if (archiveGate.ARCHIVE_TOOL_RE.test(toolName)) {
    const reply = archiveCallReply(hook);
    if (reply) return reply;
  }
  if (hook.hook_event_name === 'PostToolUseFailure') return null;

  // The answer to the card's question is a prompt, not work (post.card.answer owns it): a turn
  // that ends on "not now" runs no Stop hook, so a work flag set here would leak into the next one.
  if (toolName === 'AskUserQuestion' && guardedRequire('../lib/card-question').isCardQuestion(hook.tool_input)) return null;

  const { scheduledTask } = handleShipAndCardFlags(hook, toolName);
  const { editCount, firstOfTurn } = updateEditAndGateFlags(hook, toolName, isCodeEdit);

  // 2a. The card itself answers alone — the turn is over (see section 2).
  if (isCardWidgetCall(toolName, hook.tool_input)) return cardWidgetReply(hook);
  // The render's own result carries the delivery contract (Desktop widget / verbatim
  // markdown, last action) and the tool description the no-second-card rule: no extra text.
  if (toolName.endsWith('__render_completion_card')) return null;

  // A hearthbot call marks the session as a Claude Projects thread (lib/project-thread.js).
  const threadMode = projectThread.threadMode(hook, { deep: true });
  const answer = hook.tool_response;
  if (toolName === projectThread.RENAME_TOOL && !(answer && (answer.isError === true || answer.is_error === true))) {
    projectThread.recordTitle(hook.transcript_path, hook.tool_input && hook.tool_input.title);
  }
  const { lines, cardContract } = completionCardLines(hook, toolName, isCodeEdit, editCount, scheduledTask, firstOfTurn, threadMode);
  appendIssueStatusInstruction(hook, lines, cardContract);
  return contextOf(lines);
}

if (require.main === module) {
  // The try: a lib that fails to load never surfaces as a hook failure.
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, turnEndSignal };
