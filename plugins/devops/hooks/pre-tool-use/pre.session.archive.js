#!/usr/bin/env node
/**
 * @hook pre.session.archive
 * @version 0.4.0
 * @event PreToolUse
 * @plugin devops
 * @description Only the post-ship hand-over archives this session (#632).
 *   Denies mcp__ccd_session_mgmt__archive_session on the calling session
 *   ("self", no id, or this session's own id) unless post.flow.completion
 *   released the call after a merged ship card (lib/session-archive-gate.js),
 *   or the user's own latest prompt asks for an archive. A latest prompt that
 *   refuses it ("nicht archivieren", "don't archive", "behalten", "keep the
 *   session", "Session offen lassen") blocks even a released hand-over.
 *   While the background autosave of this session is still running
 *   (lib/session-autosave-worker.js marker, live < 10 min) every archive of it
 *   is blocked — also a released hand-over or the user's request: the unsaved
 *   work would be cut off. Archiving another session by its explicit id is untouched. Exit 2 =
 *   block, reason on stderr.
 *   In a Claude Projects thread (lib/project-thread.js) nothing archives the
 *   session, not even the person's "archivieren": a thread is resolved instead
 *   (`mcp__hearthbot__set_thread_resolved`), and the block says so.
 */

let gate, transcriptTools, thread;
try {
  require('../lib/plugin-guard');
  gate = require('../lib/session-archive-gate');
  transcriptTools = require('../lib/card-guard');
  thread = require('../lib/project-thread');
} catch {
  process.exit(0);
}

/** Transcript tail the shared rights decision reads (the same as pre.thread.rights). */
const RIGHTS_TAIL_BYTES = 4 * 1024 * 1024;

/** The user's latest prompt asks to archive (de + en) — whole words only. */
const USER_ASKS_ARCHIVE = /\barchiv(?:e|iere|ieren|ing)?\b|\barchi[a-z]{0,3}re[a-z]{0,2}\b/i; // 2nd: typos like "archiveire"

/**
 * The user's latest prompt refuses the archive (de + en): "nicht archivieren",
 * "bitte nicht archiviert lassen", "don't archive", "do not archive",
 * "behalten", "keep the session", "Session offen lassen". It wins over both
 * the request above and the released hand-over — "archiv" alone matched
 * "bitte NICHT archivieren" (audit row 8).
 */
const USER_REFUSES_ARCHIVE = new RegExp([
  String.raw`\b(?:nicht|nie|kein(?:e|en)?)\s+(?:\w+\s+){0,2}archiv\w*`,
  String.raw`\b(?:don'?t|do\s+not|never|no)\s+(?:\w+\s+){0,2}archiv\w*`,
  String.raw`\bbehalte\w*`,
  String.raw`\bkeep\s+(?:the\s+|this\s+)?(?:session|chat|conversation)\b`,
  String.raw`\b(?:session|chat)\s+(?:\w+\s+){0,2}offen\s+(?:lassen|halten|bleiben)\b`,
  String.raw`\boffen\s+lassen\b`,
].join('|'), 'i');

/**
 * The user reports that archiving does not work ("warum ich sie nicht
 * archivieren kann", "lässt sich nicht archivieren", "I can't archive it").
 * That "nicht … archiv" is an inability, not a refusal — it reads as a request.
 */
const USER_CANNOT_ARCHIVE = new RegExp([
  String.raw`\b(?:kann|kannst|können|konnte|lässt|laesst|geht|klappt|funktioniert)\b[^.!?,;\n]*?\bnicht\s+(?:\w+\s+){0,2}archiv\w*`,
  String.raw`\bnicht\s+(?:\w+\s+){0,2}archiv\w*\s+(?:kann|kannst|können|konnte|lässt|laesst|geht|klappt|funktioniert)\b`,
  String.raw`\b(?:can'?t|cannot|can\s+not|unable\s+to|won'?t\s+let\s+me)\s+(?:\w+\s+){0,2}archiv\w*`,
].join('|'), 'i');

/**
 * 'ask' | 'refuse' | 'colleague' | null — what the turn's prompt says about archiving.
 * Only the person's word asks (origin `person` or `typed`, lib/project-thread.js): a
 * coordinator note or another thread's message may not archive this session — not even as
 * the post-ship hand-over (`colleague`, d-trust) — but its "keep the session" still refuses.
 */
function userArchiveIntent(hook) {
  try {
    const read = (bytes) => transcriptTools.safeReadTranscript(hook.transcript_path, bytes);
    const view = thread.turnPrompt(read(transcriptTools.TRANSCRIPT_TAIL_BYTES));
    const text = view.prompt || '';
    let colleague = thread.isColleagueOrigin(view.prompt_origin);
    if (!colleague && (view.prompt_origin === 'machine' || !text.trim())) {
      // A machine prompt or one that is out of the narrow tail: the wide tail and the shared
      // rights decision (lib/project-thread.js turnRights) — read only when it decides.
      colleague = thread.turnRights(hook, read(RIGHTS_TAIL_BYTES)) === 'colleague';
    }
    if (!colleague && USER_CANNOT_ARCHIVE.test(text)) return 'ask';
    if (USER_REFUSES_ARCHIVE.test(text)) return 'refuse';
    if (colleague) return 'colleague';
    return USER_ASKS_ARCHIVE.test(text) ? 'ask' : null;
  } catch {
    return thread.isMarked(hook.session_id) ? 'colleague' : null; // fail closed in a marked thread
  }
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); } catch { process.exit(0); }
  if (!hook || !gate.ARCHIVE_TOOL_RE.test(hook.tool_name || '')) process.exit(0);
  if (!gate.targetsSelf(hook.tool_input, hook.session_id)) process.exit(0);
  if (gate.autosaveRunning(hook.session_id)) {
    process.stderr.write(
      '[devops] archive_session on this session is blocked: the autosave of its open changes is still ' +
      'running in the background. Do not retry now; end the response without text and archive after it finishes.\n'
    );
    process.exit(2);
  }
  const intent = userArchiveIntent(hook);
  if (intent === 'refuse') {
    process.stderr.write(
      '[devops] archive_session on this session is blocked: the user\'s latest prompt says not to ' +
      'archive it (keep the session open). Do not retry; end the response without text.\n'
    );
    process.exit(2);
  }
  if (intent === 'colleague') {
    process.stderr.write(
      '[devops] archive_session on this session is blocked: the turn was started by a coordinator note, not by the ' +
      'person. Archiving needs a message of the person in this thread. Do not retry; end the response without text.\n'
    );
    process.exit(2);
  }
  let inThread = false;
  try { inThread = thread.isThread(hook, { deep: true }); } catch { /* not a thread */ }
  if (inThread) {
    process.stderr.write(
      '[devops] archive_session is blocked: this session is a Claude Projects thread. A thread is resolved, not ' +
      `archived: when its work has ended and nobody owes a next step, or the person asked for it, call ${thread.RESOLVE_TOOL} ` +
      '{resolved:true} instead (it can be reopened). Say "als erledigt markiert"/"marked as done", not "archiviert"/"archived". Do not retry.\n'
    );
    process.exit(2);
  }
  if (gate.isReleased(hook.session_id) || intent === 'ask') {
    // allowed - but say so when the archive strands pushed work without a PR (#951); never blocks
    try {
      const text = gate.strandedWarning(hook.cwd);
      if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }));
    } catch { /* advisory only */ }
    process.exit(0);
  }
  process.stderr.write(
    '[devops] archive_session on this session is not released: only a merged ship card ' +
    '(its hook hands the call over) or the user\'s own request archives it. Do not retry; ' +
    'end the response without text.\n'
  );
  process.exit(2);
});
