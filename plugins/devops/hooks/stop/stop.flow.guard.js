#!/usr/bin/env node
/**
 * @hook stop.flow.guard
 * @version 0.17.0
 * @event Stop
 * @plugin devops
 * @description Per-turn completion card + validation enforcement (the validation
 *   half of the V&V gate). Fires when Claude finishes a response turn.
 *   Logic lives in lib/card-guard.js (pure functions, unit-tested).
 *
 *   Block (JSON `{decision:"block"}` on stdout) when, and this is not already a
 *   blocked stop cycle (stop_hook_active=false):
 *     1. no card rendered AND (tool calls happened OR substantial prose), OR
 *        a card was rendered but never shown after its last render — no ✨
 *        marker text, no card widget (#449). Output after a shown card never
 *        re-demands it: that only stacked a second, identical card. OR
 *        a Desktop card owed its widget call and show_widget never ran (#451), OR
 *     2. a notification turn (see below) re-rendered a card identical to the
 *        previous one (design § 5.5), OR
 *     3. a card exists but its title carries a status word, its `›` result
 *        lines exceed three or name a file/hook, or its points exceed three
 *        without "+N weitere" in the heading (design § 5.1-5.3), OR
 *     4. a card exists but a code change owes validation
 *        (validation-pending set, validation-attested not), OR
 *     4b. a card reports a requirement that is still Claude's own work — no
 *        status, partial/unmet without `waitsOn`, or `waitsOn: pending` with
 *        no background task open any more (validation-open flag), OR
 *     5. a card exists but background subagents / tasks are still running and
 *        the card did not declare them (`pending` field, pending-attested not).
 *        Open work is read from the transcript, not from a flag — completions
 *        arrive as task-notifications, which no tool hook ever sees.
 *
 *   Pass (silent exit 0) otherwise — flags are reset so the next turn is
 *   evaluated independently. A passing turn whose card exceeds the rendered-
 *   line budget (14 Desktop / 24 terminal, design § 2.4 / § 5.4) still passes;
 *   the overflow is only reported (stderr), never enforced here.
 *
 *   Scheduled-task exemption (#371): when the turn's prompt was a
 *   `<scheduled-task …>` wrapper (flag from prompt.flow.silent-turn), the tree
 *   is clean and ship_release merged nothing this turn (flag from
 *   post.flow.completion), the routine's one-line status suffices — no card.
 *   A cloud prompt that says "no completion card" sets the same flag (#1448).
 *
 *   Notification-turn exemption (design § 5.5): when the turn's last user-role
 *   transcript entry is a `<task-notification>` (a background subagent / task
 *   stopping, no user prompt), and the tree is clean and nothing shipped, no
 *   card is owed at all. When a card DOES render on such a turn, its signature
 *   (heading + build-id + evidence row) is compared to the previous
 *   notification card's — an identical repeat is blocked once.
 *
 *   Offline-first (#371): when the completion MCP's heartbeat is dead, the
 *   block reason lists the offline renderer FIRST instead of third.
 *
 *   Guide-active exemption (#526): while a fresh
 *   `<project>/.claude/auto-guide-active.json` marker exists (written by
 *   `scripts/web-guide.js guide active`, cleared by `guide clear`) and no
 *   card was rendered this turn, the turn is never forced to end — that
 *   card requirement is what killed the /auto-guide panel's wait() loop.
 *   The marker expires after 30 minutes idle, so a crashed guide cannot
 *   disable this gate forever.
 *
 *   Interrupted title (F5, 0.10.0): a turn that would pass WITHOUT a card
 *   while the session title (read off the transcript) is still the bare
 *   `⏳ ` is blocked once with a title instruction that renames it to
 *   `👉 ➜ ⚡ <title>`. A batch, a waiting concept, a running
 *   `⏳ ➜ 🚀 ` and every other named state stay untouched; silent
 *   ticks, scheduled tasks and an active guide are skipped. A per-session
 *   marker lets the follow-up stop through, so it never loops.
 *
 *   Stale hourglass (#833, 0.12.0): the same rename also fires for a
 *   card-less turn that answers a task notification while no background work
 *   of the session is open — then a running Shipping / Team / Testing title
 *   goes too, to the last delegated ship result's `titlePrefix` found in the
 *   transcript, else to Interrupted. A working concept page stays.
 *
 *   Project thread (0.15.0): in a Claude Projects thread
 *   (lib/project-thread.js) the gate never blocks — the person sees only the
 *   thread's own posts, and a blocked stop did not continue the turn there. It
 *   clears its per-turn flags, releases the title token and passes.
 *
 *   Card-data pointer (#712 R6): when it blocks while a delegated
 *   `--card-data` ship left its card input in
 *   `.claude/.ship-carddata-<session>.json` (lib/ship-carddata.js), the reason
 *   opens with an instruction to render from that file — a compaction may
 *   have dropped the subagent's reply, and a card rebuilt from memory
 *   downgrades the ship to `ready`.
 *
 *   Headless resume (0.17.0, #1375): a run of governor/resume.js has no title
 *   tool, so neither title gate blocks there; the demanded title is kept
 *   (lib/title-pending) and ss.title.sweep applies it from a Desktop session.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const path = require('path');
const { readSessionFile } = require('../lib/session-id');
const {
  decideAction,
  isSubstantialAnswer,
  cardDelivered,
  deliveredCardText,
  textAfterShownCard,
  lastUserEntryIsNotification,
  lastNotificationCompleted,
  cardSinceTypedPrompt,
  lastUserEntryIsSideSession,
  safeReadTranscript,
  showWidgetCalledThisTurn,
  editsThisTurn,
  sendToProjectOnlyTurn,
  armedWaitsThisTurn,
  wakeStillDue,
  waitsOutside,
  foreignWidgetTitle,
  PENDING_TAIL_BYTES,
} = require('../lib/card-guard');
const { scanOpenTasksInFile, openTaskNames, scanLinkedSessionsInFile, withPayloadTasks, isConceptInfra } = require('../lib/pending-tasks');
const { processStartOf, launchedByProcess } = require('../lib/process-start');
const { completionMcpDown: completionMcpState } = require('../lib/mcp-heartbeat');
const { releaseOnce } = require('../lib/run-once');
const { isGuideActive, isGuideLoopLive } = require('../../scripts/guide-active-state');
const { execFileSync } = require('child_process');
const { interruptedTitle, staleWorkTitle, stalePendingTitle, lastTitlePrefix, lastSettledTitlePrefix, readCurrentTitle } = require('../lib/session-title');

/** Per-session marker of a pending F5 rename — the follow-up stop passes. */
const INTERRUPT_FLAG = 'interruptTitle';
const turnState = require('../lib/turn-state');
const titlePending = require('../lib/title-pending');

/**
 * The block reason that renames a card-less turn's bare `⏳ ` title (F5):
 * the exact title, one set call, nothing else in the reply.
 *
 * @param {string} title the `👉 ➜ ⚡ …` title
 * @returns {string}
 */
function interruptReason(title) {
  const set = 'mcp__ccd_session_mgmt__set_session_title';
  return [
    '[stop.flow.guard] This turn ended without a completion card, but the session title still says Claude works (bare ⏳).',
    `Desktop app only, once: ${set} {session_id:"self", title:${JSON.stringify(title)}} — exact title, no get_session.`,
    `Only deferred → ToolSearch "select:${set}" first. Truly unavailable or failing: skip silently.`,
    'Output nothing else — no text, no card — then end the turn. Do not mention this to the user.',
  ].join('\n');
}
/** Flag the card renderer leaves (#1090): the exact title its title block demanded. */
const CARD_TITLE_FLAG = 'dotclaude-devops-card-title';
/** The per-turn flags this gate owns — cleared wholesale where it cannot enforce (a project thread). */
const THREAD_TURN_FLAGS = [
  'dotclaude-devops-work-happened', 'dotclaude-devops-card-rendered', 'dotclaude-devops-silent-turn',
  'dotclaude-devops-validation-pending', 'dotclaude-devops-validation-attested', 'dotclaude-devops-validation-open',
  'dotclaude-devops-pending-attested', 'dotclaude-devops-scheduled-task', 'dotclaude-devops-shipped',
  'dotclaude-devops-card-widget', CARD_TITLE_FLAG,
];

/**
 * The block reason for a card turn whose session title is not the one the
 * card demanded (#1090), or null — nothing demanded, the title unknown, or
 * already right.
 *
 * @param {string} demanded the card's exact title
 * @param {string|null} current the title now (transcript tail)
 * @returns {string|null}
 */
function titleMismatchReason(demanded, current) {
  if (!demanded || typeof current !== 'string' || current === demanded) return null;
  const set = 'mcp__ccd_session_mgmt__set_session_title';
  return [
    `[stop.flow.guard] The completion card demanded the session title ${JSON.stringify(demanded)}, but it is still ${JSON.stringify(current)} — the card's [SESSION TITLE] block was not applied.`,
    `Desktop app only, once: ${set} {session_id:"self", title:${JSON.stringify(demanded)}} — exact title, no get_session.`,
    `Only deferred → ToolSearch "select:${set}" first. Truly unavailable or failing: skip silently.`,
    'Output nothing else — no text, no card repeat — then end the turn. Do not mention this to the user.',
  ].join('\n');
}
const { readCardData, renderFromFileInstruction } = require('../lib/ship-carddata');
const { ANSWER_ASKED_FLAG, shouldAskForAnswer, buildAnswerMissingReason } = require('../lib/card-guard-answer');

/** A container belongs to one session: a commit in its reflog is this session's work, also once it is pushed. */
function committedInContainer(cwd) {
  if (!require('../lib/environment').isCloud()) return false;
  const log = execFileSync('git', ['reflog', '--format=%gs', 'HEAD'], {
    cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  return /^commit\b/m.test(log);
}

/**
 * Did this turn change any file? `git status --porcelain` is the truth when
 * the project is a repo (it also sees Bash-driven writes, which the Edit/Write
 * counter misses); outside a repo — or when git itself fails — fall back to the
 * session's Edit/Write counter being zero. Returns null when neither signal is
 * available, which the guard treats as "not clean" (card required).
 */
function isTreeClean(cwd, sessionId) {
  try {
    // The hooks' own state files under .claude/ are no work of the turn: a fresh clone does not ignore them.
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal', '--', ...require('../lib/runtime-ignores').workPathspec()], {
      cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    return out.trim().length === 0 && !committedInContainer(cwd);
  } catch {}
  const edits = readSessionFile('dotclaude-devops-edits', sessionId, { exact: true });
  if (edits === null) return true;
  const n = parseInt(String(edits.content || '').trim(), 10);
  return Number.isFinite(n) ? n === 0 : null;
}

/**
 * #1178: the block reason when an AUTONOMOUS do-run contract of this session
 * has open obligations at the card gate, else null. Never throws.
 */
function autonomousStall(hook, sessionId) {
  try {
    const RC = require('../lib/run-contract');
    const { projectRoot } = require('../lib/project-root');
    const root = projectRoot(hook.cwd || process.cwd());
    const c = RC.readContract(root, { sessionId });
    if (!c || c.flow !== 'autonomous') return null;
    const evs = RC.events(root);
    if (!RC.segmentHasWork(evs)) return null;
    const open = RC.openObligations(c, evs, 'card');
    if (!open.length) return null;
    const next = open[0];
    return [
      `AUTONOMOUS RUN STILL OPEN — do not end the turn idle (#1178). ${RC.chosenLine(c)}.`,
      `Open: ${open.map(o => o.ob).join(', ')}. No background agent, task or wake-up is running, so nothing would wake this session again.`,
      `Continue now with the next open obligation${next.why ? ` (${next.why})` : ''}: ${next.fix || next.ob}`,
      'Or, if you are deliberately waiting on something, arm a wake-up (ScheduleWakeup / a cron) before ending the turn.',
    ].join('\n');
  } catch {
    return null;
  }
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); }
  catch { process.exit(0); }
  if (!hook || typeof hook !== 'object') process.exit(0);

  const sessionId = hook.session_id;

  // A Claude Projects thread (lib/project-thread.js): the turn already ended
  // with its hearthbot call and nothing shown outside those tools reaches the
  // person — a block here names tools nobody sees and only surfaces as a stale
  // reminder on the next wake. Clear this turn's flags, hand the title token
  // back, pass. Every channel; the card itself is asked for earlier (post.flow.completion).
  let projectThread = false;
  try { projectThread = require('../lib/project-thread').isThread(hook, { deep: true }); } catch { /* not a thread */ }
  if (projectThread) {
    // #1250: a merged ship whose turn ends without a rendered card (whatever
    // tool ended it) is missing its card — read before the flags are cleared.
    const shipNoCard = readSessionFile('dotclaude-devops-shipped', sessionId, { exact: true }) !== null
      && readSessionFile('dotclaude-devops-card-rendered', sessionId, { exact: true }) === null;
    for (const prefix of THREAD_TURN_FLAGS) {
      const flag = readSessionFile(prefix, sessionId, { exact: true });
      if (flag) try { fs.unlinkSync(flag.filePath); } catch { /* already gone */ }
    }
    releaseOnce('prompt-title-work', sessionId);
    // A checklist left on `✱` after the work ended tells the person it still
    // runs (an 11 h "Ship läuft"). Blocked once, and only with no live work.
    if (shipNoCard && hook.stop_hook_active !== true) {
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: 'A ship merged this turn but no completion card was rendered. The plugin is loaded, so the "✨✨✨" result format of ' +
          '.claude/rules/devops.md does NOT apply. Call render_completion_card (variant "ship-successful", with delivery, tests and open items such as the tag hand-off), ' +
          'then post the returned markdown VERBATIM as the text of ONE mcp__hearthbot__post_message call: in a Projects thread session text never reaches the person.',
      }));
      process.exit(0);
    }
    if (hook.stop_hook_active !== true) {
      const tr = safeReadTranscript(hook.transcript_path, PENDING_TAIL_BYTES);
      const stuck = require('../lib/project-thread').openChecklistSteps(tr);
      if (stuck.length) {
        // The payload lists what the scan cannot see, a Monitor among it.
        const monitors = (Array.isArray(hook.background_tasks) ? hook.background_tasks : [])
          .some(t => t && t.type === 'monitor' && t.status === 'running' && !isConceptInfra(t));
        const live = monitors || wakeStillDue(tr) || waitsOutside(tr)
          || withPayloadTasks(scanOpenTasksInFile(hook.transcript_path, PENDING_TAIL_BYTES), hook.background_tasks).length > 0
          || scanLinkedSessionsInFile(hook.transcript_path, PENDING_TAIL_BYTES).length > 0
          || (armedWaitsThisTurn(tr) || []).length > 0;
        if (!live) {
          process.stdout.write(JSON.stringify({
            decision: 'block',
            reason: `Your last progress checklist still shows ${stuck.length} in-progress step(s) (${stuck.map(l => JSON.stringify(l)).join(', ')}) ` +
              'but no background work is running, so the person believes it still runs. Post the checklist again with ' +
              'mcp__hearthbot__update_progress_checklist and bring EVERY line to its true end state (✓ done, or ○ not done / failed with the reason) before you end the turn.',
          }));
        }
      }
    }
    process.exit(0);
  }

  // Enforcement flags — exact match only, never the glob fallback (issue #290):
  // this gate blocks the stop on them, so a neighbouring session's file must not
  // be able to answer for this one in either direction.
  const EXACT = { exact: true };
  const workResult = readSessionFile('dotclaude-devops-work-happened', sessionId, EXACT);
  const cardResult = readSessionFile('dotclaude-devops-card-rendered', sessionId, EXACT);
  const silentResult = readSessionFile('dotclaude-devops-silent-turn', sessionId, EXACT);
  const valPendingResult = readSessionFile('dotclaude-devops-validation-pending', sessionId, EXACT);
  const valAttestedResult = readSessionFile('dotclaude-devops-validation-attested', sessionId, EXACT);
  const pendAttestedResult = readSessionFile('dotclaude-devops-pending-attested', sessionId, EXACT);
  const valOpenResult = readSessionFile('dotclaude-devops-validation-open', sessionId, EXACT);
  const scheduledResult = readSessionFile('dotclaude-devops-scheduled-task', sessionId, EXACT);
  const shippedResult = readSessionFile('dotclaude-devops-shipped', sessionId, EXACT);
  // Written by the completion MCP next to a Desktop card render (#451): the
  // widget HTML, so its presence means "show_widget is owed this turn".
  const widgetResult = readSessionFile('dotclaude-devops-card-widget', sessionId, EXACT);
  // Signature of the last notification-turn card (design § 5.5) — persists
  // ACROSS turns (not cleared by resetFlags) so the next notification turn
  // can be compared against it.
  // Card/title markers of this hook live in one per-session JSON (lib/turn-state.js).
  const notifSig = turnState.get(sessionId, 'notificationCardSig');

  const workHappened = workResult !== null;
  const flagCardRendered = cardResult !== null;
  // A turn perm.approval.* woke from idle only renames the session (👉 while a
  // background agent waits on a permission dialog, ⏳ once it is answered):
  // silent like a tick — a card here would put the ⏳ head straight back.
  // Only when the turn did nothing else since the wake: a real turn that
  // happened to end meanwhile keeps every gate.
  const approvalWait = require('../lib/approval-wait');
  const wokenAt = approvalWait.wakeAt(sessionId);
  const approvalWake = wokenAt !== null &&
    approvalWait.onlyRenamedSince(require('../lib/agent-card-relay').readTail(hook.transcript_path), wokenAt);
  if (approvalWake) approvalWait.dropWake(sessionId);
  const silent = silentResult !== null || approvalWake;
  const validationPending = valPendingResult !== null;
  const validationAttested = valAttestedResult !== null;
  const pendingAttested = pendAttestedResult !== null;
  let validationOpen = [];
  if (valOpenResult) {
    try { validationOpen = JSON.parse(String(valOpenResult.content || '[]')); } catch { validationOpen = []; }
  }
  const stopHookActive = hook.stop_hook_active === true;
  const scheduledTask = scheduledResult !== null;
  const shipped = shippedResult !== null;
  const prevCardSignature = notifSig ? notifSig.trim() || null : null;

  // Scan the transcript unless this is a silent tick. It answers several questions:
  //  - did the last assistant message already carry a card / substantial prose
  //    (backup for a failed flag write, plus the chat-only heuristic),
  //  - is background work still running (Gate 5), which no flag can tell us —
  //    completions arrive as task-notifications, not as tool calls, and
  //  - did THIS turn start from a task-notification rather than a user prompt
  //    (design § 5.5) — the last user-role transcript entry names it.
  // The wider PENDING slice is used so an agent launched early in a long turn
  // is still seen; one older than the slice is found by a full streamed scan.
  const transcript = silent ? '' : safeReadTranscript(hook.transcript_path, PENDING_TAIL_BYTES);
  // A /send-to-project turn hands a summary to a Claude Project: its prose is no answer that owes a card.
  const substantial = isSubstantialAnswer(transcript) && !sendToProjectOnlyTurn(transcript);
  // Work launched before this process started died with the old process (a CLI
  // update or app restart) and will never send its notification.
  // The payload's own `background_tasks` (newer Claude Code) adds what the scan missed; the scan stays the fallback.
  const openTaskItems = silent ? [] : withPayloadTasks(launchedByProcess(
    scanOpenTasksInFile(hook.transcript_path, PENDING_TAIL_BYTES, { times: true }),
    processStartOf(sessionId),
  ), hook.background_tasks);
  const openTasks = openTaskNames(openTaskItems);
  // #1199: the session's own live work it waits on — backgrounded Bash / a
  // workflow still open, or a Monitor / wake-up this turn armed. Ending the
  // turn on it is waiting, not an end state and not an interruption.
  const waitingOn = silent ? [] : [
    ...openTaskNames(openTaskItems.filter(t => t && (t.kind === 'task' || t.kind === 'workflow'))),
    ...(armedWaitsThisTurn(transcript) || []),
  ];
  const notificationTurn = !silent && lastUserEntryIsNotification(transcript);
  // A side-session note turn (marked handoff/deliver sessions report back): title
  // updated always, card only when the user's move changed — card-less end allowed.
  const sideSessionTurn = notificationTurn && lastUserEntryIsSideSession(transcript);
  // Open linked side sessions count as open work for the F5 hourglass logic (a
  // ⏳ Linked / ⏳ Team title must stay) but never demand a `pending` entry:
  // they surface through the card's `linked` field.
  const openLinked = silent ? [] : scanLinkedSessionsInFile(hook.transcript_path, PENDING_TAIL_BYTES);
  // A card shown after the last render proves it was RELAYED, not just
  // rendered (#449). It also backs up a failed flag write: a shown card alone
  // still counts as rendered. An unreadable transcript leaves it undefined so
  // the relay gate stays out of the way instead of blocking blind.
  // #1152: run from the card widget's own PostToolUse (lib/card-turn-end.js),
  // the payload names the widget being shown right now — the transcript may
  // not hold that entry yet, so it is the relay witness.
  const relayWitness = (!silent && typeof hook.card_widget_relay === 'string') ? hook.card_widget_relay : '';
  const cardRelayed = relayWitness ? true : (silent || !transcript) ? undefined : cardDelivered(transcript);
  const cardRendered = flagCardRendered || cardRelayed === true;
  const cardText = (!silent && cardRendered) ? (deliveredCardText(transcript) || relayWitness) : '';
  const widgetFile = widgetResult ? String(widgetResult.filePath).replace(/\\/g, '/') : '';
  // The witnessed widget IS this turn's show_widget call (#1152) — Gate 1c must not read it as skipped.
  const widgetCalled = relayWitness ? true : (widgetFile && transcript) ? showWidgetCalledThisTurn(transcript) : undefined;
  // #713: a non-card widget shown after the render; the relay reason names its title.
  const foreignTitle = cardRelayed === false ? foreignWidgetTitle(transcript) : null;
  // Both probes are only needed on the paths that read them: the tree check
  // shells out to git, the heartbeat stats a PID file — skip both on silent ticks.
  const treeClean = (!silent && (scheduledTask || notificationTurn)) ? isTreeClean(hook.cwd, sessionId) : null;
  const completionMcpDown = silent ? false : completionMcpState('dotclaude');
  // #526: a fresh <project>/.claude/auto-guide-active.json marker means an
  // /auto-guide run is mid-loop — never force the card that would end it.
  const guideActive = silent ? false : isGuideActive(hook.cwd);
  // #619: fresh AND not paused — then a card-less turn end is blocked once.
  const guideLoopLive = guideActive ? isGuideLoopLive(hook.cwd) : false;

  // The sidebar prefix belongs to the turn that just ended (📦 Ready, 🧪 Test,
  // 🚀 Shipped, …). The next real prompt starts new work, so hand the wrench
  // token back to prompt.flow.title-work (its ONCE_KEY) on EVERY non-silent
  // turn end — card or no card. Releasing only after a card (until 0.183.9)
  // let one card-less answer after a ship pin `🚀 Shipped – ` on the title for
  // the rest of the session: every later prompt found the token taken, never
  // marked ⏳, and the next card's outcome was the only thing that could move
  // it. Observed 2026-09-21 — "Shipped" while the session was mid-implementation.
  if (!silent) releaseOnce('prompt-title-work', sessionId);

  const decision = decideAction({
    workHappened,
    cardRendered,
    stopHookActive,
    substantial,
    silent,
    validationPending,
    validationAttested,
    validationOpen,
    openTasksKnown: silent ? false : Boolean(transcript),
    openTaskNames: openTasks,
    pendingAttested,
    // #1166: a witnessed re-show (the widget's own PostToolUse set
    // card_widget_relay) is not in the transcript yet, so the scan would stop
    // at the previous widget and count the line between as trailing prose.
    textAfterCard: (!silent && cardRendered) ? textAfterShownCard(transcript, relayWitness) : false,
    // Active install root — the block reason names the offline renderer under it
    // for the case where the MCP server never connected this session.
    pluginRoot: process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..'),
    scheduledTask,
    treeClean,
    turnEdits: notificationTurn ? editsThisTurn(transcript) : null,
    shipped,
    completionMcpDown,
    notificationTurn,
    sideSessionTurn,
    cardText,
    prevCardSignature,
    cardRelayed,
    widgetFile,
    widgetCalled,
    foreignWidgetTitle: foreignTitle,
    guideActive,
    guideLoopLive,
    waitingOn,
  });

  if (decision.resetFlags) {
    if (workResult) try { fs.unlinkSync(workResult.filePath); } catch {}
    if (cardResult) try { fs.unlinkSync(cardResult.filePath); } catch {}
    if (silentResult) try { fs.unlinkSync(silentResult.filePath); } catch {}
    // Validation flags are owned by this gate — clear them at a clean turn end.
    if (valPendingResult) try { fs.unlinkSync(valPendingResult.filePath); } catch {}
    if (valAttestedResult) try { fs.unlinkSync(valAttestedResult.filePath); } catch {}
    if (valOpenResult) try { fs.unlinkSync(valOpenResult.filePath); } catch {}
    // Same for the pending attestation: it attests THIS turn's card, so the next
    // turn must re-declare any work that is still running.
    if (pendAttestedResult) try { fs.unlinkSync(pendAttestedResult.filePath); } catch {}
    // Per-turn signals for the scheduled-task exemption — the next tick must
    // prove "no ship, scheduler prompt" again on its own.
    if (scheduledResult) try { fs.unlinkSync(scheduledResult.filePath); } catch {}
    if (shippedResult) try { fs.unlinkSync(shippedResult.filePath); } catch {}
    // The widget file is per-turn too; a block keeps it so the retry can Read it.
    if (widgetResult) try { fs.unlinkSync(widgetResult.filePath); } catch {}
  }

  // Persist the notification-card signature ACROSS turns (independent of
  // resetFlags) so the next notification turn can detect a duplicate. Only
  // touched when this turn actually computed one.
  if (decision.newCardSignature !== undefined) {
    try {
      if (decision.newCardSignature) turnState.set(sessionId, 'notificationCardSig', decision.newCardSignature);
      else if (notifSig !== null) turnState.del(sessionId, 'notificationCardSig');
    } catch {}
  }

  // Line-budget overflow (design § 2.4 / § 5.4) is reported, never enforced —
  // surface it on stderr so it is visible without blocking the turn.
  if (decision.warning) {
    try { process.stderr.write(decision.warning + '\n'); } catch {}
  }

  // F5: a turn that ends WITHOUT a card must not leave the bare `⏳ ` claiming
  // Claude still works. Only a bare hourglass is rewritten (to
  // `👉 ➜ ⚡ …`): a batch title (a batch turn without a card is
  // intended), a waiting concept, a running `⏳ ➜ 🚀 ` and every
  // named state stay. Title known only from the transcript (Desktop) — the
  // terminal has none, so nothing happens there. The rename is a title
  // instruction like the card's (exact title, no get_session), delivered as a
  // one-time block; the per-session marker lets the follow-up stop through
  // whatever happens, so this never loops.
  // #757 safety net: a card-less turn that leaves the user's question without
  // any visible answer text is blocked once to re-emit it. Never with a card —
  // the card's `answer` field carries the answer there.
  const answerAsked = turnState.get(sessionId, ANSWER_ASKED_FLAG) !== null;
  if (answerAsked && decision.action !== 'block') {
    try { turnState.del(sessionId, ANSWER_ASKED_FLAG); } catch { /* already gone */ }
  } else if (decision.action !== 'block' && shouldAskForAnswer({
    cardRendered, stopHookActive, alreadyAsked: answerAsked, silent,
    exempt: scheduledTask || guideActive || notificationTurn, transcript,
  })) {
    try {
      turnState.set(sessionId, ANSWER_ASKED_FLAG, String(Date.now()));
      decision.action = 'block';
      decision.reason = buildAnswerMissingReason();
      decision.gates = ['answer-missing'];
      decision.answerBlock = true;
    } catch { /* unwritable marker → no block, never loop */ }
  }

  // #1178: an autonomous do-run never ends a turn idle while its run contract
  // still owes something. With no live background work (agent, task,
  // workflow, linked session) and no wake-up armed this turn, nothing would
  // ever wake the session again — the night run froze after its last agent.
  // Blocked once (stop_hook_active lets the follow-up stop through) with the
  // next open obligation's exact call.
  if (decision.action !== 'block' && !silent && !stopHookActive && !scheduledTask && !guideActive
      && openTasks.length === 0 && openLinked.length === 0 && waitingOn.length === 0 && !wakeStillDue(transcript)) {
    const stall = autonomousStall(hook, sessionId);
    if (stall) {
      decision.action = 'block';
      decision.reason = stall;
      decision.gates = ['autonomous-idle'];
      decision.answerBlock = true; // no card-data pointer: the run continues, it does not close
    }
  }

  // #1375: a headless resume has no title tool. A block for a title would only
  // cost an empty turn, so the title is kept for the next Desktop session.
  const headless = titlePending.isHeadless();
  const keptTitle = silent ? null : titlePending.readPending(sessionId);
  let interruptBlock = false;
  if (decision.action !== 'block' && !silent && !scheduledTask && !guideActive) {
    const asked = turnState.get(sessionId, INTERRUPT_FLAG) !== null;
    if (asked) {
      try { turnState.del(sessionId, INTERRUPT_FLAG); } catch { /* marker already gone — nothing to clear */ }
    } else if (!cardRendered && openTasks.length === 0 && openLinked.length === 0 && waitingOn.length === 0) {
      // Background work of this session still runs → the work is not
      // interrupted, whatever the title says (a concept round answering one
      // agent's notification while another one still builds).
      // #833: a card-less NOTIFICATION turn with no background work left must
      // not keep ANY ⏳ (Team, Shipping, Testing too): it takes the last
      // delegated ship result's terminal prefix, else Interrupted.
      // #1156: a notification that reports its task finished cleanly restores
      // the session's last settled title (a released run reads Released again),
      // not ⚡ Interrupted; a failed or killed task keeps Interrupted.
      const current = readCurrentTitle(hook.transcript_path);
      // Only when the work behind the ⏳ closed with a card that named its pending part:
      // a typed task that never got a card is unfinished, not settled (R2: the Team head follows the same check).
      const settled = (transcript && lastNotificationCompleted(transcript) && cardSinceTypedPrompt(transcript))
        ? lastSettledTitlePrefix(transcript) : null;
      let next = (notificationTurn && transcript)
        ? staleWorkTitle(current, lastTitlePrefix(transcript) || settled)
        // #1382: a pending Team head left by a card whose work is gone (no live work, no card now).
        : (stalePendingTitle(current, settled) || interruptedTitle(current));
      // The ⏳ is left over from a headless run that finished: its title is the true one.
      if (next && keptTitle && keptTitle.from === current) next = keptTitle.title;
      let marked = false;
      if (next && headless) {
        titlePending.keepPending(sessionId, { from: current, title: next });
      } else if (next) {
        try { turnState.set(sessionId, INTERRUPT_FLAG, next); marked = true; } catch { /* unwritable marker → no block (see below) */ }
      }
      if (require('../lib/environment').isCloud()) marked = false; // no sidebar, no session tools
      // No marker, no block: without it the follow-up stop could block again.
      if (marked) {
        decision.action = 'block';
        decision.reason = interruptReason(next);
        decision.gates = ['interrupted-title'];
        interruptBlock = true;
      }
    }
  }

  // #1090: the card's title block can be lost on the way — an offline
  // `--render-card` output filtered down to its widget kept `👉 ➜ 🧭 Concept`
  // through a whole implementation. The renderer leaves the exact title it
  // demanded (mcp-server sessionTitleNote); a card turn whose session title
  // never got there is blocked once with that set call. While another gate
  // blocks, the flag stays for the retry; otherwise it is consumed — also by
  // this block — so the follow-up stop passes, never a loop. Title known only
  // from the transcript (Desktop); the terminal has none, so nothing happens.
  const titleFlag = decision.action === 'block' ? null : readSessionFile(CARD_TITLE_FLAG, sessionId, EXACT);
  if (titleFlag) {
    try { fs.unlinkSync(titleFlag.filePath); } catch { /* already gone */ }
    if (cardRendered && !silent) {
      const demanded = String(titleFlag.content || '');
      const current = readCurrentTitle(hook.transcript_path);
      const reason = require('../lib/environment').isCloud() ? null : titleMismatchReason(demanded, current);
      if (headless) {
        titlePending.keepPending(sessionId, { from: current, title: demanded });
      } else if (reason) {
        decision.action = 'block';
        decision.reason = reason;
        decision.gates = ['title-mismatch'];
        interruptBlock = true;
      }
    }
  }

  // A Desktop turn end settles the title itself: a kept one is used up.
  if (keptTitle && !headless && (decision.action !== 'block' || interruptBlock)) titlePending.dropPending(sessionId);

  if (decision.action === 'block') {
    // Claude Code interprets JSON stdout for Stop hooks:
    //   { decision: "block", reason: "..." } → blocks stop, feeds reason to Claude
    let reason = decision.reason;
    // The F5 rename asks for no card at all — no card-data pointer on it.
    const pendingCard = (cardRendered || interruptBlock || decision.answerBlock) ? null : readCardData(hook.cwd, sessionId);
    if (pendingCard) {
      const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..');
      reason = `${renderFromFileInstruction(pendingCard, { pluginRoot, cwd: hook.cwd, sessionId })}\n\n${reason}`;
    }
    // Which gate blocked goes into this run's telemetry record: the block is the
    // expensive outcome (an extra model turn), and the report counts it per gate.
    try { require('../lib/hook-telemetry').detail(decision.gates); } catch { /* telemetry is optional */ }
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason,
    }));
  }
  // else: pass silently

  process.exit(0);
});
