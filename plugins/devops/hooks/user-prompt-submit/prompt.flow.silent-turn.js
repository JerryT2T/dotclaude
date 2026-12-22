#!/usr/bin/env node
/**
 * @hook prompt.flow.silent-turn
 * @version 0.5.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Detects background/cron-injected prompts and marks the turn
 *   as "silent" so post.flow.completion skips the completion-card reminder
 *   and stop.flow.guard skips enforcement.
 *
 *   Why: cron jobs (concept bridge poll — git-sync no longer uses one, it runs
 *   detached from ss.git.sync/stop.git.sync) and autonomous loops
 *   re-enter Claude with a prompt that ALWAYS begins with a silence marker
 *   ("Silently run", "Run silently") or with a loop sentinel
 *   (`<<autonomous-loop>>`). Without this flag, every silent tick is
 *   treated as a user turn — the post-tool-use hook injects the card
 *   reminder, and the stop hook blocks the turn to force a second card.
 *   Result: duplicate cards after every /do-ship (git-sync cron fires
 *   next tick) and one card per minute during a /auto-concept monitoring
 *   loop. The user only wants the card from their REAL interaction.
 *
 *   The flag is a one-shot — stop.flow.guard clears it when the turn ends.
 *
 *   Scheduled tasks (#371) are a SEPARATE flag, not a silent turn: the prompt
 *   arrives wrapped in `<scheduled-task name="…" file="…">` and the routine may
 *   do real work that owes a card. `dotclaude-devops-scheduled-task` only lets
 *   stop.flow.guard waive the card for an idle tick (clean tree, no ship).
 */

require('../lib/plugin-guard');

const fs = require('fs');
const { sessionFile, writeSessionFile } = require('../lib/session-id');
const { SIDE_SESSION_TURN_PATTERN } = require('../lib/side-sessions');

const SILENT_PATTERNS = [
  // Colon-form: 'Silent: POST /heartbeat …' (seen in active concept-bridge
  // crons). The colon is the disambiguator — ordinary prose does not open
  // with 'Silent:' followed by a command.
  /^\s*silent\s*:/i,
  // Verb-form: 'Silently <operational-verb> …' covers:
  //   'Silently run via Bash …'              (git-sync cron)
  //   'Silently run both steps …'            (older concept cron)
  //   'Silently service the concept bridge …' (canonical concept cron)
  //   plus the verbs used inside such cron prompts. The whitelist avoids
  //   classifying real prompts like 'Silently explain what this does' as
  //   silent — only operational/cron-like verbs trigger the flag.
  /^\s*silently\s+(?:run|service|post|get|curl|fetch|heartbeat|keep|check|trigger|update|sync|reset|tick|reload|shutdown|execute|poll|invoke|call)\b/i,
  // 'Run silently …' — alt phrasing used by some skills
  /^\s*run\s+silently\b/i,
  // /loop autonomous sentinel
  /<<autonomous-loop(-dynamic)?>>/i,
];

function isSilent(prompt) {
  if (typeof prompt !== 'string' || prompt.length === 0) return false;
  return SILENT_PATTERNS.some(rx => rx.test(prompt));
}

/** The scheduler's wrapper opens the prompt; nothing a user types starts this way. */
const SCHEDULED_TASK_PATTERN = /^\s*<scheduled-task\b/i;

function isScheduledTask(prompt) {
  return typeof prompt === 'string' && SCHEDULED_TASK_PATTERN.test(prompt);
}

/** A machine turn: a background task / agent result, a message from another session or a channel message
 *  arrives through UserPromptSubmit too, but nobody typed it. Not silent —
 *  such a turn may do real work — just not the user's own prompt. "Read-back
 *  check" opens the 5-minute check of an open artifact concept
 *  (auto-concept artifact-fallback.md § Wake). */
const MACHINE_TURN_PATTERN = /^\s*\[SYSTEM NOTIFICATION|<task-notification>|<channel\s+source=|^\s*<cross-session-message\b|^\s*(?:concept\s+)?read-?back check\b/i;

/** A subagent's or teammate's report delivered as its own turn ("Another Claude
 *  session sent a message: <agent-message …>"), optionally after harness
 *  <system-reminder> blocks. Its issue numbers and requests are the agent's
 *  words: prompt.issue.detect asked "Arbeitest du an Issue #1, #13?" from the
 *  numbered findings of an analyst's hand-back (2026-12-06). */
// The whole prompt must be the hand-back (user text after it stays a user
// turn), and each block body is a tempered token that cannot run past its
// own closing tag — a lazy [\s\S]*? under the outer * backtracked
// exponentially on many reminder blocks (3.8 s at 24, red-team 2026-12-06).
const AGENT_MESSAGE_TURN_PATTERN = new RegExp(
  '^\\s*(?:<system-reminder\\b(?:(?!</system-reminder>)[\\s\\S])*</system-reminder>\\s*)*'
  + '(?:Another Claude session sent a message:\\s*)?'
  + '(?:<agent-message\\b(?:(?!</agent-message>)[\\s\\S])*</agent-message>\\s*)+'
  + '(?:That "other Claude session" is an agent[\\s\\S]*)?$', 'i');

function isMachineTurn(prompt) {
  // SIDE_SESSION_TURN_PATTERN: a prompt made only of side-session notes (a typed
  // prompt with an attached note stays a user turn).
  return typeof prompt === 'string' && (MACHINE_TURN_PATTERN.test(prompt) || SIDE_SESSION_TURN_PATTERN.test(prompt) || AGENT_MESSAGE_TURN_PATTERN.test(prompt));
}

// Guarded so prompt.flow.title-work can require the detectors without a
// second stdin consumer racing this one to process.exit().
if (require.main === module) {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { inputData += d; });
  process.stdin.on('end', () => {
    let hook;
    try { hook = JSON.parse(inputData); } catch { process.exit(0); }

    // The dispatcher's unwrapped fields (lib/project-thread.js PROMPT INTAKE CONTRACT); a direct run gets them from the same function.
    const { prompt, prompt_raw: promptRaw, prompt_origin: origin } = require('../lib/project-thread').promptFields(hook);

    // A Claude Projects thread announces itself with its first prompt (the wake
    // envelope): leave the marker the Stop hook and the card renderer read.
    try { require('../lib/project-thread').isThread(hook); } catch { /* advisory */ }

    if (isScheduledTask(prompt)) {
      try {
        writeSessionFile(sessionFile('dotclaude-devops-scheduled-task', hook.session_id), '1');
      } catch {}
    }

    // Requirement gaps belong to the card of the turn that rendered it. When
    // that turn was cut short (Esc after a Gate 4b block), the flag must not
    // block the next, unrelated turn — a new card writes its own.
    try { fs.unlinkSync(sessionFile('dotclaude-devops-validation-open', hook.session_id)); } catch {}
    // #632: an archive hand-over belongs to the card of the turn that shipped —
    // a later widget must never release it.
    // A prompt is no approval wake turn (lib/approval-wait.js): a wake flag
    // the woken turn never consumed must not silence this one.
    const approvalWait = require('../lib/approval-wait');
    if (!promptRaw.includes(approvalWait.MARKER)) approvalWait.dropWake(hook.session_id);
    for (const prefix of ['dotclaude-devops-card-archive', 'dotclaude-devops-card-archive-released', 'dotclaude-devops-archive-shipped']) {
      try { fs.unlinkSync(sessionFile(prefix, hook.session_id)); } catch { /* no flag to clear */ }
    }

    // A thread's own words (a person, a coordinator note) are never a silent tick.
    if (origin !== 'typed' && origin !== 'machine') process.exit(0);
    if (!isSilent(prompt)) process.exit(0);

    try {
      const flagFile = sessionFile('dotclaude-devops-silent-turn', hook.session_id);
      writeSessionFile(flagFile, '1');
    } catch {}
    process.exit(0);
  });
}

module.exports = { isSilent, isScheduledTask, isMachineTurn, SILENT_PATTERNS, SCHEDULED_TASK_PATTERN, MACHINE_TURN_PATTERN, SIDE_SESSION_TURN_PATTERN, AGENT_MESSAGE_TURN_PATTERN };
