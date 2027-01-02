'use strict';
/**
 * @module thread-title-owed
 * @version 0.1.0
 * @plugin devops
 * @description What a project thread still owes its title after the prompt hook has spoken. Called by
 *   post.flow.completion on every main tool call of a thread (feature on). Three cases, one line each:
 *
 *   1. The rename the prompt asked for did not come with the first tool batch (#1498) → one reminder.
 *   2. A colleague's note (coordinator, other thread) under an old head makes the thread work again (#1501). The
 *      prompt cannot know that, a status question looks the same (#1049), so the head is asked for at the first call
 *      that does work.
 *   3. A rename answers `Label set.` and the thread list shows something else (#1497). The list is read back once;
 *      a thread that does not take titles gets no rename instruction any more, and the person is told once.
 *
 *   State: turn-state.js keys `threadTitleOwed` (JSON, one prompt) and `threadTitleCheck` (once per session); the
 *   verdict of case 3 is a file beside the title record, for the hooks, the card renderer and the mod.
 */

const turnState = require('./turn-state');
const T = require('./project-thread');

const OWED = 'threadTitleOwed';
const CHECK = 'threadTitleCheck';
const LIST_TOOL = 'mcp__hearthbot__list_threads';

const WORK_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|Agent|Task|Workflow)$|__ship_(run|build|release|version_bump|open_pr|cleanup|promote)$/;
/** A shell command that builds, tests, installs or changes the repo; a look around is none. */
const WORK_COMMAND = /\b(?:git\s+(?:-C\s+\S+\s+)?(?:commit|merge|push|rebase|cherry-pick)|(?:npm|pnpm|yarn)\s+(?:run|test|ci|install|i|build)\b|npx\s|vitest|jest|pytest|playwright|cargo\s+(?:build|test|run)|dotnet\s+(?:build|test|run)|gradlew?|msbuild|make\b|docker\s+(?:build|compose))/i;
/** Waiting for the load is no work: load-wait-title.js owns that head. */
const WAITER = /governor[\\/]cli\.js["']?\s+wait\b/i;

function isWork(toolName, input = {}) {
  if (WORK_TOOLS.test(toolName)) return true;
  if (toolName === 'Skill') return /(?:^|:)do-(?:run|ship)$/.test(String(input.skill || ''));
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return false;
  const command = String(input.command || '');
  return !WAITER.test(command) && (input.run_in_background === true || WORK_COMMAND.test(command));
}

/** Prompt hook: what this prompt leaves owed, or nothing. Replaces what an earlier prompt left. */
function owe(sessionId, owed, now = Date.now()) {
  if (!sessionId) return;
  try {
    if (owed) turnState.set(sessionId, OWED, JSON.stringify({ ...owed, at: now }));
    else if (turnState.get(sessionId, OWED) !== null) turnState.del(sessionId, OWED);
  } catch { /* no reminder then */ }
}

/** The assistant message that holds `toolUseId`: calls of one message are one batch. null when it cannot be told. */
function batchOf(transcriptPath, toolUseId) {
  if (!transcriptPath || !toolUseId) return null;
  const lines = String(require('./card-guard').safeReadTranscript(transcriptPath) || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(toolUseId)) continue;
    try {
      const e = JSON.parse(lines[i]);
      if (e.type === 'assistant' && Array.isArray(e.message.content) && e.message.content.some((b) => b && b.type === 'tool_use' && b.id === toolUseId)) return e.message.id || null;
    } catch { /* not that line */ }
  }
  return null;
}

/** Cases 1 and 2: the reminder for this call, or []. */
function owedLines(hook, toolName) {
  const raw = turnState.get(hook.session_id, OWED);
  if (raw === null || T.isHearthbotTool(toolName)) return []; // an acknowledgement is no batch of work
  let owed;
  try { owed = JSON.parse(raw); } catch { return []; }
  const done = () => { try { turnState.del(hook.session_id, OWED); } catch { /* asked once more */ } };
  // Renamed since: by the model (post.flow.completion records it) or by the mod.
  if (T.titleSetAt(hook.transcript_path) >= owed.at) { done(); return []; }
  if (owed.kind === 'resumed') {
    if (!isWork(toolName, hook.tool_input)) return [];
    done();
    return [`[thread-title] This thread works again, its title still shows the old status: ${owed.call} in the SAME message as your next tool call. Only answering a question after all → skip it. Do not mention this to the person.`];
  }
  const batch = batchOf(hook.transcript_path, hook.tool_use_id);
  if (!owed.seen || (batch && batch === owed.batch)) {
    if (!owed.seen) { try { turnState.set(hook.session_id, OWED, JSON.stringify({ ...owed, seen: true, batch })); } catch { /* next call */ } }
    return [];
  }
  done();
  return [`[thread-title] The rename from the start of this turn is still missing, the thread list shows no sign of work: ${owed.call} in the SAME message as your next tool call. Do not mention this to the person.`];
}

/** The listed title of thread `id` in a `list_threads` answer; undefined when it is not in there. */
function listedTitle(response, id) {
  const text = typeof response === 'string' ? response
    : (Array.isArray(response) ? response : (response && response.content) || []).map((b) => (b && b.text) || '').join('\n');
  for (const line of String(text).split('\n')) {
    const at = line.indexOf('{"');
    if (at < 0) continue;
    try {
      const hit = (JSON.parse(line.slice(at)).sessions || []).find((s) => s && s.thread_id === id);
      if (hit) return String(hit.title || '');
    } catch { /* not the payload line */ }
  }
  return undefined;
}

/** `ok`: the list shows what this session set; `deaf`: it lost the head, or shows a name this session never gave; null: no verdict. */
function verdict(listed, last) {
  const S = require('./session-title');
  const head = (t) => S.classify(t) !== 'plain';
  if (listed === undefined || !last || !head(last)) return null;
  if (listed === last) return 'ok';
  const name = (t) => S.stripPrefixes(t).trim();
  return !head(listed) || name(listed) !== name(last) ? 'deaf' : null;
}

/** Case 3: ask for the list once, and judge every list that comes back. */
function checkLines(hook, toolName) {
  if (toolName === LIST_TOOL) {
    const last = T.lastThreadTitle(hook.transcript_path);
    const v = verdict(listedTitle(hook.tool_response, T.ownThreadId(hook.transcript_path)), last);
    if (v === 'ok') T.setTitleDeaf(hook.transcript_path, false);
    if (v !== 'deaf' || T.titleDeaf(hook.transcript_path)) return [];
    T.setTitleDeaf(hook.transcript_path, true);
    return ['[thread-title] The thread list does not show the title this session sets (somebody else renamed the thread, or its session was replaced). No rename from here on, it has no effect. ' +
      'Tell the person once, as one line of your next reply: the thread list cannot show the status of this thread; the checklist and the card show it.'];
  }
  if (turnState.get(hook.session_id, CHECK) !== null || T.titleDeaf(hook.transcript_path)) return [];
  const last = T.lastThreadTitle(hook.transcript_path);
  if (!last || require('./session-title').classify(last) === 'plain' || !T.ownThreadId(hook.transcript_path)) return [];
  try { turnState.set(hook.session_id, CHECK, '1'); } catch { return []; }
  return [`[thread-title] Once: ${LIST_TOOL} {limit:20} with your next tool call. A rename answers "Label set." even when the list keeps another title; a hook compares the two. Do not mention this to the person.`];
}

/** All three, for one tool call of a thread. Never throws. */
function linesFor(hook, toolName) {
  try {
    const check = checkLines(hook, toolName);
    return T.titleDeaf(hook.transcript_path) ? check : [...owedLines(hook, toolName), ...check];
  } catch { return []; }
}

module.exports = { linesFor, owe, isWork, verdict, listedTitle, LIST_TOOL };
