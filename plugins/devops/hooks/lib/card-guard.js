/**
 * @module card-guard
 * @version 0.11.0
 * @description Pure decision logic for the completion-card enforcement flow,
 *   plus the validation half of the V&V gate. Split out of stop.flow.guard.js so
 *   the rules can be unit-tested without mocking stdin or temp files.
 *
 *   Stacked gates, all one-block (stop_hook_active yields). Gates 1–2 return
 *   on the first hit (no card / card not shown); gates 3–5 are collected and
 *   reported together in one block, so one re-render can fix all of them:
 *     1. Completion card — block when work happened but no card was rendered.
 *        1b. (#449) block when the card was rendered but never shown after
 *        its last render (no ✨ marker text, no card widget). Output AFTER a
 *        shown card never re-demands it — that only stacked a duplicate.
 *        1c. (#451) block when a Desktop render owed the widget call and the
 *        turn never called show_widget.
 *     2. Notification-turn duplicate (design § 5.5) — once a card exists on a
 *        notification turn (background-task notification / wake-up / cron
 *        tick, no user prompt), block a second card identical to the last one
 *        (same variant + build-id + evidence row) — reported once.
 *     3. Card content (design § 5.1-5.3) — once a card exists: the title may
 *        not carry a status word, the `›` result lines are capped at three and
 *        may not name a file/hook as their subject, and the numbered points
 *        are capped at three unless the heading carries `+N weitere`.
 *     4. Validation — once a card exists, block when a code change owes a
 *        validation attestation (validationPending && !validationAttested). The
 *        `validation` field rides on the card; the MCP sets the attested flag
 *        when it is populated. This is the "did we build the RIGHT thing" half;
 *        the test gate (stop.flow.browsertest) is the "did we build it right".
 *        4b. Validation gaps — once a card exists, block when a requirement
 *        is still Claude's own work: no status, or partial/unmet without a
 *        `waitsOn` (user · deploy · external · pending), or `waitsOn: pending`
 *        while no background task is open any more (the result is in, the
 *        gap is owed). "0/3 Anforderungen" on an otherwise green card was the
 *        norm before — nothing looked at the status (lib/validation-gaps.js).
 *     5. Pending — once a card exists, block when background subagents / tasks
 *        are still running and the card did not declare them (`pending`). Open
 *        work is proven from the transcript (lib/pending-tasks.js), so the card
 *        cannot end a turn with a CTA that asks the user to act on results that
 *        do not exist yet. The concept bridge's own tasks (server, keepalive
 *        pulser, pickup waker) are infrastructure and never count — a concept
 *        that is merely open renders `concept: { phase }`, not `pending`.
 *
 *   Two narrow exemptions sit in front of Gate 1:
 *     - (#371) a scheduled-task session (prompt wrapped in `<scheduled-task …>`)
 *       whose turn changed no file and shipped nothing passes with its one-line
 *       status — the idle tick of a gated cron routine is ~10 s of work and
 *       used to pay 4-5 turns for a card whose only content was "nothing
 *       happened". ALL THREE conditions are required; a scheduled task that
 *       edits or ships owes the card like any turn.
 *     - (design § 5.5) a notification turn (background-task notification,
 *       wake-up or cron tick, no user prompt) carries no card obligation at
 *       all when nothing changed (tree clean, nothing shipped).
 *     - (#526) a running /auto-guide loop (a fresh guide-active marker) never
 *       owes a card — the loop lives inside javascript_tool wait() calls, and
 *       forcing the turn to end there is what killed the panel. Unlike the
 *       two exemptions above this one does not require a clean tree: the
 *       guide can legitimately write a secret to .env mid-loop.
 *
 *   Line budget (design § 2.4 / § 5.4) is reported, never enforced by cutting —
 *   the renderer is the one that trims. `lineBudgetReport` returns a `warning`
 *   surfaced on an otherwise passing decision.
 *
 *   Inputs: flag state (work/card/validation/pending) + transcript + stop_hook_active.
 *   Output: { action: 'block' | 'pass', reason?, resetFlags }.
 */

const fs = require('fs');

/** Minimum assistant-text chars to count a chat-only turn as "substantial". */
const SUBSTANTIAL_CHARS = 400;

/** Distinctive marker the completion-card template prints around the title
 *  (`### **✨✨✨ title ✨✨✨**`) in the terminal. On Desktop the card is the
 *  body widget alone, and deliveredCardText stands in the same marker for
 *  it, so every check reads both forms. */
const CARD_MARKER = '\u2728\u2728\u2728';

/**
 * Extract concatenated text from the last assistant message in a JSONL
 * transcript. Non-text blocks and malformed lines are skipped silently.
 * Returns '' if no assistant message found.
 */
function lastAssistantText(transcriptContent) {
  if (!transcriptContent) return '';
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    const chunks = [];
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        chunks.push(block.text);
      }
    }
    return chunks.join('');
  }
  return '';
}

function lastAssistantTextLength(transcriptContent) {
  return lastAssistantText(transcriptContent).length;
}

function isSubstantialAnswer(transcriptContent, threshold = SUBSTANTIAL_CHARS) {
  return lastAssistantTextLength(transcriptContent) >= threshold;
}

/** A user-role entry that opens a new turn — shared with the other transcript
 *  walkers in lib/skill-invocations.js. */
const { isPromptEntry } = require('./skill-invocations');
const { isSideSessionTurn } = require('./side-sessions');
const { classify } = require('./validation-gaps');

/** The Desktop widget tool — loaded as `mcp__visualize__show_widget`, or under
 *  a connector-id namespace when it arrives deferred. */
function isShowWidgetTool(name) {
  return typeof name === 'string' && (name === 'show_widget' || name.endsWith('__show_widget'));
}

/** The title the card body widget is called with (card-widget.js). */
const CARD_WIDGET_TITLE = 'completion_card_body';

/** The card widget's own markers (card-widget.js): the `#dc-card` mount point
 *  and the `#dc-card-data` JSON block. The attribute must be `id` itself —
 *  `data-id="dc-card"` is not the card. */
const CARD_WIDGET_MARKER_RE = /(?<![\w-])id\s*=\s*["']dc-card(?:-data)?["']/;

/**
 * Is this show_widget call the completion card (#713)? The card-body title
 * OR the card's own markers in the widget HTML. A delegated ship hands back
 * only the widget file; a caller that invented its own title still showed the
 * card, and judging it by the title alone made every re-show count as "not
 * relayed" (four identical cards in one turn). A foreign title without the
 * markers is any other widget, never a card.
 */
function isCardWidgetCall(name, input) {
  if (!isShowWidgetTool(name) || !input) return false;
  if (input.title === CARD_WIDGET_TITLE) return true;
  return typeof input.widget_code === 'string' && CARD_WIDGET_MARKER_RE.test(input.widget_code);
}

/**
 * What to do with the app's no-output nudge. Claude Code sends ONE meta
 * message — "[Your previous response had no visible output…]" — when the model
 * call after a tool result ends without text, which a widget-only card turn
 * always does. It fires once per turn (its `thinkingOnlyNudged` state); an
 * empty reply then ends the turn normally, with the card last. Every line
 * written in answer to it lands under the card. Mirrored in
 * mcp-server/lib/card-widget.js; card-widget.test.js pins the two equal.
 */
const NO_OUTPUT_NUDGE_REPLY =
  'The app then sends one "[Your previous response had no visible output…]" nudge: ' +
  'reply to it with nothing — no text, no tool call. It comes once per turn, and the ' +
  'empty reply ends the turn with the card last.';

/** The offline renderer's command line (`node ".../mcp-server/index.js" --render-card …`). */
const OFFLINE_RENDER_RE = /mcp-server[\\/]index\.js["']?\s+--render-card\b/;

/** A completion-card render: the MCP tool under any namespace, or the offline CLI via Bash. */
function isCardRenderCall(block) {
  if (!block || block.type !== 'tool_use') return false;
  if (typeof block.name === 'string' && block.name.endsWith('render_completion_card')) return true;
  const command = block.input && typeof block.input.command === 'string' ? block.input.command : '';
  return OFFLINE_RENDER_RE.test(command);
}

/** Generic stand-in title for a card widget whose heading cannot be read (#1158). */
const GENERIC_WIDGET_TITLE = 'Completion card';

function decodeTitle(html) {
  const t = html.replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .trim();
  return t || null;
}

/**
 * The card title the widget HTML draws: the full form's `<h3 class="card-title" …>`,
 * else the compact band form's `<p class="card-head" …>` (#1158), else the `h`
 * of its `#dc-card-data` JSON. null when none of them is there.
 */
function widgetCardTitle(widgetCode) {
  if (typeof widgetCode !== 'string') return null;
  // An empty heading (icon only) falls through to the next source instead of ending the search.
  const h3 = widgetCode.match(/<h3 class="card-title"[^>]*>([\s\S]*?)<\/h3>/);
  const fromH3 = h3 ? decodeTitle(h3[1]) : null;
  if (fromH3) return fromH3;
  const head = widgetCode.match(/<p class="card-head"[^>]*>([\s\S]*?)<\/p>/);
  const fromHead = head ? decodeTitle(head[1]) : null;
  if (fromHead) return fromHead;
  const data = widgetCode.match(/<script type="application\/json" id="dc-card-data">([\s\S]*?)<\/script>/);
  if (data) {
    try {
      const h = JSON.parse(data[1]).h;
      if (typeof h === 'string' && h.trim()) return h.trim();
    } catch { /* not the card's JSON — no title */ }
  }
  return null;
}

/**
 * The delivered-card text of one show_widget call, '' when the call is not
 * the card. A recognised card widget is delivered even when its heading
 * cannot be read: '' there made every compact band widget count as "never
 * relayed" (#1158). Also the relay witness card-turn-end hands the Stop hooks
 * from the widget's own PostToolUse (#1152).
 */
function widgetRelayText(name, input) {
  if (!isCardWidgetCall(name, input)) return '';
  const title = widgetCardTitle(input.widget_code) || GENERIC_WIDGET_TITLE;
  const text = `${CARD_MARKER} ${title} ${CARD_MARKER}`;
  // The compact band form draws no title, only the renderer's own decision
  // heading ("… wartet auf deine Entscheidungen", "… 4 Agenten arbeiten"):
  // tag it so the title status-word gate does not judge the heading.
  return widgetHasTitle(input.widget_code) ? text : `${text}\n${HEADING_ONLY_TAG}`;
}

/** Marks relay text whose ✨ title is the widget's decision heading, not a title. */
const HEADING_ONLY_TAG = '[card-title: decision heading]';

/** Does the widget draw the full form's own title (`<h3 class="card-title">`)? */
function widgetHasTitle(widgetCode) {
  if (typeof widgetCode !== 'string') return false;
  const h3 = widgetCode.match(/<h3 class="card-title"[^>]*>([\s\S]*?)<\/h3>/);
  return !!(h3 && decodeTitle(h3[1]));
}

/**
 * The card part of a text block that also carries the answer before it: from
 * the `---` rule that opens the card (the last one above the ✨ title), else
 * from the title's line. The answer's own `## ` headings and numbered lists
 * are not the card's — reading them as decision points blocked a correct
 * card and stacked a second one (observed 2026-10-17).
 */
function cardPortion(text) {
  const marker = text.indexOf(CARD_MARKER);
  if (marker < 0) return text;
  const lineStart = text.lastIndexOf('\n', marker) + 1;
  const rule = [...text.slice(0, lineStart).matchAll(/^---[ \t]*$/gm)].pop();
  return text.slice(rule ? rule.index : lineStart);
}

/**
 * The card this turn put on screen after its LAST render, '' when there is
 * none. Terminal (and the Desktop fallback title line): an assistant text
 * carrying the ✨ marker. Desktop: the card-body show_widget call — the widget
 * IS the card, there is no markdown (every hidden-markdown marker, an HTML
 * comment #443 or a `[//]: #` definition #470, showed as literal text), so it
 * stands in as `✨✨✨ {title} ✨✨✨` and every check reads both forms alike.
 *
 * Scans back to the turn's opening prompt: the first card met is the one on
 * screen, unless a render call comes later than it — then the newest card was
 * never shown. What follows the shown card (a stray line, the reply to the
 * app's one-time no-output nudge, a tool call) does not unsee it: demanding
 * the card again for that stacks a second, identical card on top of the
 * first (observed 2026-09-24, twice in one day — a line after the widget, then
 * the re-shown widget, then another line for the nudge).
 */
function deliveredCardText(transcriptContent) {
  if (!transcriptContent) return '';
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return '';
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (let b = content.length - 1; b >= 0; b--) {
      const block = content[b];
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.includes(CARD_MARKER)) return cardPortion(block.text);
      if (block.type !== 'tool_use') continue;
      if (isCardRenderCall(block)) return '';
      if (isCardWidgetCall(block.name, block.input)) return widgetRelayText(block.name, block.input);
    }
  }
  return '';
}

/**
 * textAfterCard for the Stop hooks (#1166): with the relay witness set by the
 * widget's own PostToolUse, the just-shown widget is not in the transcript yet
 * and is the turn's last action — nothing can trail it, so the scan (which
 * would stop at the previous widget) is skipped.
 */
function textAfterShownCard(transcriptContent, relayWitness) {
  if (relayWitness) return false;
  return textAfterCard(transcriptContent);
}

/**
 * Did the assistant write text AFTER the shown card (#886)? Scans back from the
 * end of the turn to the card (widget call or ✨ text block): any non-empty text
 * block met on the way is trailing prose. A render call met first means the
 * newest card was never shown — nothing trails a card then.
 */
function textAfterCard(transcriptContent) {
  if (!transcriptContent) return false;
  const lines = transcriptContent.split('\n');
  let trailing = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return false;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (let b = content.length - 1; b >= 0; b--) {
      const block = content[b];
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.includes(CARD_MARKER)) return trailing;
        if (block.text.trim()) trailing = true;
        continue;
      }
      if (block.type !== 'tool_use') continue;
      if (isCardRenderCall(block)) return false;
      if (isCardWidgetCall(block.name, block.input)) return trailing;
    }
  }
  return false;
}

/**
 * Did the user see this turn's card? Proves the card was relayed, not just
 * rendered (#449, Gate 1b), and backs up a failed card-rendered flag write
 * (e.g. tmp-file I/O error). See deliveredCardText.
 */
function cardDelivered(transcriptContent) {
  return deliveredCardText(transcriptContent).includes(CARD_MARKER);
}

/**
 * The title of a show_widget call that ran after the last render but is NOT
 * the card (#713): a foreign title without the card markers. null when there
 * is none, or when a card was shown after it. The not-relayed reason names
 * it, so the retry uses the required title instead of stacking the same
 * foreign-titled widget again.
 */
function foreignWidgetTitle(transcriptContent) {
  if (!transcriptContent) return null;
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return null;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (let b = content.length - 1; b >= 0; b--) {
      const block = content[b];
      if (!block || block.type !== 'tool_use') continue;
      if (isCardRenderCall(block)) return null;
      if (!isShowWidgetTool(block.name)) continue;
      if (isCardWidgetCall(block.name, block.input)) return null;
      const title = block.input && block.input.title;
      return typeof title === 'string' ? title : '';
    }
  }
  return null;
}

/**
 * Did the current turn call `show_widget` (#451)? Scans back from the end to
 * the turn's opening prompt. A call counts whether it succeeded or failed —
 * a failed call is exactly the case the visible title-line fallback is for.
 */
function showWidgetCalledThisTurn(transcriptContent) {
  if (!transcriptContent) return false;
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return false;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    if (content.some(b => b && b.type === 'tool_use' && isShowWidgetTool(b.name))) return true;
  }
  return false;
}

/** File-edit tool calls (Edit / Write / NotebookEdit) since the turn's last
 *  prompt entry; null when there is no transcript to read. */
function editsThisTurn(transcriptContent) {
  if (!transcriptContent) return null;
  const lines = transcriptContent.split('\n');
  let n = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return n;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    n += content.filter(b => b && b.type === 'tool_use' && /^(Edit|Write|NotebookEdit)$/.test(b.name)).length;
  }
  return n;
}

/**
 * Is this a /send-to-project turn — every tool call since the turn's prompt is
 * SendToProjectContext / SendToProject, and there is at least one? Such a turn
 * hands a summary to a Claude Project; its prose is that hand-over, not an
 * answer that owes a completion card (post.flow.completion skips the contract
 * for the same tools).
 */
function sendToProjectOnlyTurn(transcriptContent) {
  if (!transcriptContent) return false;
  const lines = transcriptContent.split('\n');
  let sends = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) return sends > 0;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      if (!/^SendToProject(?:Context)?$/.test(String(b.name))) return false;
      sends++;
    }
  }
  return sends > 0;
}

/**
 * #1199: the wake-ups THIS turn armed on purpose — a Monitor on its own
 * background work, a ScheduleWakeup / CronCreate, a remote `send_later` or a
 * `watch_url`. A turn that ends right after arming one waits on its own live
 * work: it reached no end state yet, and it is not interrupted either.
 * Counted since the last prompt entry (a typed prompt or a notification).
 * @returns {string[]|null} tool names, in order; null without a transcript
 */
const ARMED_WAIT_RE = /^(?:Monitor|ScheduleWakeup|CronCreate|mcp__[\w-]+__(?:send_later|watch_url))$/;
function armedWaitsThisTurn(transcriptContent) {
  if (!transcriptContent) return null;
  const lines = transcriptContent.split('\n');
  const { void: gone } = armedCalls(transcriptContent);
  const out = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'user' && isPromptEntry(entry)) break;
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) if (b && b.type === 'tool_use' && ARMED_WAIT_RE.test(String(b.name || '')) && !gone.has(b.id)) out.unshift(b.name);
  }
  return out;
}

/** One field of a tool result, whatever nesting its JSON text sits in. */
function resultField(content, name) {
  const m = new RegExp(`\\\\*"${name}\\\\*"\\s*:\\s*\\\\*"([^"\\\\]+)`).exec(JSON.stringify(content) || '');
  return m ? m[1] : null;
}

/**
 * Every tool call of the slice in order, with its result, and the ids of the
 * calls that arm nothing: a failed one, a ScheduleWakeup that ends its loop
 * (`stop: true`) with the wake-ups before it, a `send_later` whose trigger was
 * deleted again.
 * @returns {{calls: Array<{id: string, name: string, input: object, at: number, result: *}>, void: Set<string>}}
 */
function armedCalls(transcriptContent) {
  const calls = [];
  const byId = new Map();
  const gone = new Set();
  for (const raw of String(transcriptContent || '').split('\n')) {
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'tool_use') {
        const call = { id: b.id, name: String(b.name || ''), input: b.input || {}, at: Date.parse(entry.timestamp), result: null };
        calls.push(call);
        byId.set(b.id, call);
      } else if (b.type === 'tool_result' && byId.has(b.tool_use_id)) {
        byId.get(b.tool_use_id).result = b.content;
        if (b.is_error === true) gone.add(b.tool_use_id);
      }
    }
  }
  const failed = new Set(gone);
  calls.forEach((c, i) => {
    if (failed.has(c.id)) return;
    if (c.name === 'ScheduleWakeup' && c.input.stop === true) {
      for (const p of calls.slice(0, i + 1)) if (p.name === 'ScheduleWakeup') gone.add(p.id);
    } else if (/__delete_trigger$/.test(c.name) && c.input.trigger_id) {
      for (const p of calls.slice(0, i)) if (/__send_later$/.test(p.name) && resultField(p.result, 'trigger_id') === c.input.trigger_id) gone.add(p.id);
    }
  });
  return { calls, void: gone };
}

/**
 * A wake-up armed in ANY turn of this slice that has yet to fire: a `send_later`
 * by the `fire_at` its result names, a ScheduleWakeup by its delay.
 * @param {string} transcriptContent
 * @param {number} [now]
 * @returns {boolean}
 */
function wakeStillDue(transcriptContent, now = Date.now()) {
  if (!/__send_later"|"ScheduleWakeup"/.test(transcriptContent || '')) return false;
  const { calls, void: gone } = armedCalls(transcriptContent);
  return calls.some((c) => {
    if (gone.has(c.id)) return false;
    if (c.name === 'ScheduleWakeup') return c.at + Number(c.input.delaySeconds) * 1000 > now;
    return /__send_later$/.test(c.name) && Date.parse(resultField(c.result, 'fire_at')) > now;
  });
}

/** CI is over by then: a subscription alone must not keep a checklist "running" all night. */
const PR_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * Does a thread wait on something outside it: a decision card nobody has
 * answered or closed, or the CI of a pull request it subscribed to (for two
 * hours, and until it unsubscribes from or merges that pull request)?
 * @param {string} transcriptContent
 * @param {number} [now]
 * @returns {boolean}
 */
function waitsOutside(transcriptContent, now = Date.now()) {
  if (!/__(?:request_decision|subscribe_pr_activity)"/.test(transcriptContent || '')) return false;
  const { calls, void: gone } = armedCalls(transcriptContent);
  const ok = calls.filter((c) => !gone.has(c.id));
  return ok.some((c, i) => {
    const later = ok.slice(i + 1);
    if (/__request_decision$/.test(c.name)) {
      const id = resultField(c.result, 'message_id');
      return !!id && !transcriptContent.includes(`decision_id=${id}`)
        && !later.some((l) => /__close_decision$/.test(l.name) && l.input.message_id === id);
    }
    if (!/__subscribe_pr_activity$/.test(c.name) || !(c.at + PR_WAIT_MS > now)) return false;
    const pr = Number(c.input.pullNumber);
    return !later.some((l) => (/__(?:unsubscribe_pr_activity|merge_pull_request)$/.test(l.name) && Number(l.input.pullNumber) === pr)
      || (/__ship_release$/.test(l.name) && /merged\\*"\s*:\s*true/.test(JSON.stringify(l.result)))
      || new RegExp(`\\bgh\\s+pr\\s+(?:merge|close)\\s+${pr}\\b`).test(String(l.input.command || '')));
  });
}

// ---------------------------------------------------------------------------
// Card content gates (design § 5.1 - § 5.4)
// ---------------------------------------------------------------------------

/** Title status words the card-guard rejects (design § 5.1) — status belongs
 *  in the decision heading, never the title. Matches whole words/phrases and
 *  a bare agent count ("3 Agenten" / "3 agents"). */
const TITLE_STATUS_WORD_RE =
  /\b(läuft|laufen|wartet|pending|noch nicht|running|waiting|\d+\s*Agenten?|\d+\s*agents?)\b/i;

/** Extract the title text between the two ✨✨✨ markers, or null if absent. */
function extractCardTitle(cardText) {
  if (!cardText) return null;
  const re = new RegExp(`${CARD_MARKER}\\s*(.*?)\\s*${CARD_MARKER}`);
  const m = cardText.match(re);
  return m ? m[1].trim() : null;
}

/** The matched status word/phrase if the title carries one, else null. */
function titleStatusWordViolation(title) {
  if (!title) return null;
  const m = title.match(TITLE_STATUS_WORD_RE);
  return m ? m[0] : null;
}

/** Every `› ` result line, text only (marker stripped, trimmed). */
function extractResultLines(cardText) {
  if (!cardText) return [];
  return cardText
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('› '))
    .map(l => l.slice(2).trim());
}

/** First token looks like a path (`foo.js`) or a hook name (`ss.`, `post.`,
 *  `prompt.`, `stop.` prefix) — design § 5.2 forbids naming these as the
 *  subject of a result line. */
const RESULT_LINE_SUBJECT_RE = /^(?:\S*\.(?:js|md|ts|json)\b|(?:ss|post|prompt|stop)\.\S+)/;

/** Reason string if the result lines violate § 5.2, else null. */
function resultLinesViolation(lines) {
  if (!Array.isArray(lines)) return null;
  if (lines.length > 3) {
    return `${lines.length} result lines — max 3 (design § 5.2); a 4th becomes "+1 weitere" on the last line, never dropped silently. Merge related results into one line; every line starting with "› " counts.`;
  }
  for (const line of lines) {
    const firstToken = line.split(/\s+/)[0] || '';
    if (RESULT_LINE_SUBJECT_RE.test(firstToken)) {
      return `result line names a file/hook as its subject: "${firstToken}" — name the effect for the user instead (design § 5.2). The first word must not be a file name (x.js/.md/.ts/.json) or a hook name (ss./post./prompt./stop.…): write "Cards no longer lose …", not "card-guard.js now …".`;
    }
  }
  return null;
}

/** Numbered points (`1. …`) anywhere in the decision block (after the last
 *  `## ` heading, or the whole card when no heading is present). */
function extractPoints(cardText) {
  if (!cardText) return [];
  const headingMatch = cardText.match(/^##\s+.*$/m);
  const body = headingMatch ? cardText.slice(cardText.indexOf(headingMatch[0])) : cardText;
  return body
    .split('\n')
    .map(l => l.trim())
    .filter(l => /^\d+\.\s/.test(l));
}

/** Reason string if the points violate § 5.3 (more than 3 without the
 *  heading carrying "+N weitere"), else null. Under a test heading only the
 *  open points (❓ / 👉) count: the steps to test are never folded (#750). */
function pointsViolation(points, heading) {
  if (!Array.isArray(points)) return null;
  const counted = /🧪 Test/.test(heading || '')
    ? points.filter(p => /^\d+\.\s+(❓|👉)\s/.test(p))
    : points;
  if (counted.length <= 3) return null;
  if (/\+\d+\s+weitere/.test(heading || '')) return null;
  return `${counted.length} points — max 3 on the card (design § 5.3); more only as "+N weitere" in the heading. Every line starting "1. " in the decision block counts (steps and options too) — keep 3, fold the rest into the heading.`;
}

/** Rendered-line budget: 14 rows on Desktop, 24 in the terminal (design
 *  § 2.4 / § 5.4). Counts non-blank lines of the card text — the guard only
 *  REPORTS overflow, it never cuts; the renderer decides what to trim
 *  (evidence details → context line → pipeline names, never result lines,
 *  points or the heading). */
const LINE_BUDGET = Object.freeze({ desktop: 14, terminal: 24 });

function cardLineCount(cardText) {
  if (!cardText) return 0;
  return cardText.split('\n').filter(l => l.trim().length > 0).length;
}

function lineBudgetReport(cardText, { desktop = false } = {}) {
  const limit = desktop ? LINE_BUDGET.desktop : LINE_BUDGET.terminal;
  const count = cardLineCount(cardText);
  return { limit, count, overflow: count > limit };
}

/**
 * Signature used to detect a duplicate card on a notification turn (design
 * § 5.5): same decision heading, same build-id, same evidence row. Returns
 * null when the card text carries none of these (nothing to compare).
 */
function cardSignature(cardText) {
  if (!cardText) return null;
  const heading = (cardText.match(/^##\s+.*$/m) || [])[0] || '';
  const build = (cardText.match(/Build\s+(\S+)/) || [])[1] || '';
  const evidence = (cardText.match(/^[✓✗◐].*$/m) || [])[0] || '';
  if (heading || build || evidence) {
    return JSON.stringify({ heading: heading.trim(), build, evidence: evidence.trim() });
  }
  // Desktop (design § 4): the body lives in the widget and there is no
  // markdown — the title is then the only field to compare on.
  const title = extractCardTitle(cardText);
  // #1166: the generic stand-in for an unreadable widget heading is no
  // signature — two different compact widgets would otherwise look identical.
  if (!title || title.trim() === GENERIC_WIDGET_TITLE) return null;
  return JSON.stringify({ title });
}

/** True when a notification turn's new card is identical (by signature) to
 *  the previous one — design § 5.5 blocks the second one. */
function isDuplicateNotificationCard(prevSignature, currSignature) {
  return Boolean(prevSignature) && Boolean(currSignature) && prevSignature === currSignature;
}

/**
 * True when the turn's last USER-role transcript entry is a background-task
 * completion notification (`<task-notification>`) or a side-session note
 * (lib/side-sessions.js; a prompt of notes only — typed text keeps it a user turn) rather than something the user typed —
 * design § 5.5's "background-task notification" case. Scans backward so a
 * notification followed later by the user's own message is not mistaken for
 * the trigger of THIS turn.
 */
function lastUserEntryIsNotification(transcriptContent) {
  const text = lastUserEntryText(transcriptContent);
  return text.includes('<task-notification>') || isSideSessionTurn(text);
}

/**
 * #1156: true when the turn's prompt is a `<task-notification>` whose every
 * task ended normally — status `completed` and no non-zero exit code. A
 * failed, killed or stopped task, a side-session note or a typed prompt is
 * false: only a clean finish may restore the session's settled title.
 */
function lastNotificationCompleted(transcriptContent) {
  const text = lastUserEntryText(transcriptContent);
  if (!text.includes('<task-notification>')) return false;
  const statuses = [...text.matchAll(/<status>\s*([^<]*?)\s*<\/status>/g)].map(m => m[1].toLowerCase());
  if (!statuses.length || statuses.some(s => s !== 'completed')) return false;
  // The exit code is read from the harness's own <summary> lines only — an agent's
  // result text that merely mentions an exit code must not decide it.
  const summaries = [...text.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map(m => m[1]).join('\n');
  return !/exit code\s*:?\s*(?!0\b)-?\d+/i.test(summaries);
}

/** The text of a user entry's content ('' for tool results only). */
function entryText(entry) {
  const content = entry && entry.message && entry.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
}

/**
 * #1156: true when a completion card was rendered after the last prompt the
 * user (or a hook for them) TYPED — task-notification and side-session note
 * prompts are skipped. Only then did the work that left the ⏳ title close with
 * a card that named its pending part; a typed task that never got a card is
 * unfinished work, never "settled".
 */
function cardSinceTypedPrompt(transcriptContent) {
  if (!transcriptContent) return false;
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type === 'assistant') {
      const content = entry.message && entry.message.content;
      if (Array.isArray(content) && content.some(isCardRenderCall)) return true;
      continue;
    }
    if (entry.type !== 'user' || !isPromptEntry(entry)) continue;
    const text = entryText(entry);
    if (text.includes('<task-notification>') || isSideSessionTurn(text)) continue;
    return false;
  }
  return false;
}

/** True when the turn's last user-role entry is a side-session note turn (notes only). */
function lastUserEntryIsSideSession(transcriptContent) {
  return isSideSessionTurn(lastUserEntryText(transcriptContent));
}

/**
 * The text of the turn's prompt entry — the last user-role entry the user (or a
 * hook on their behalf) wrote ('' when none). Tool-result-only and `isMeta`
 * entries are skipped, so a note turn that made tool calls still reads as one
 * (#1133) — the same walk-back `editsThisTurn` uses.
 */
function lastUserEntryText(transcriptContent) {
  if (!transcriptContent) return '';
  const lines = transcriptContent.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (entry.type !== 'user' || !isPromptEntry(entry)) continue;
    return entryText(entry);
  }
  return '';
}

/**
 * Decide whether the Stop hook should block the turn to force a completion card.
 *
 * @param {object} s
 * @param {boolean} s.workHappened   — tool call(s) ran this turn
 * @param {boolean} s.cardRendered   — render_completion_card was invoked
 * @param {boolean} s.stopHookActive — prior Stop hook already blocked this cycle
 * @param {boolean} s.substantial    — last assistant turn had substantial prose
 * @param {boolean} [s.silent]       — turn was triggered by cron/autonomous loop,
 *                                     not the user. Never enforce the card.
 * @param {boolean} [s.validationPending]  — a code change owes a validation attestation
 * @param {boolean} [s.validationAttested] — the card was rendered with a `validation` field
 * @param {Array<{requirement, status, waitsOn, evidence}>} [s.validationOpen] — the card's not-met
 *                                     requirements (MCP flag); aborted/paused cards write none
 * @param {boolean} [s.openTasksKnown] — false when the transcript could not be read, so
 *                                     `openTaskNames` says nothing about background work
 * @param {string[]} [s.openTaskNames] — background subagents / tasks still running at
 *                                     turn end (names only — ids stay internal)
 * @param {boolean} [s.textAfterCard] — prose followed the shown card (#886)
 * @param {boolean} [s.pendingAttested] — the card was rendered with a `pending` field
 * @param {string}  [s.pluginRoot]   — active install root, so the block reason can name
 *                                     the offline renderer path for this install
 * @param {boolean} [s.scheduledTask] — the turn's prompt was a `<scheduled-task …>` wrapper
 * @param {boolean} [s.treeClean]     — no file changed this turn (git status empty / zero edits)
 * @param {number|null} [s.turnEdits] — file edits made this turn (null = unknown)
 * @param {boolean} [s.shipped]       — ship_release merged something this turn
 * @param {boolean} [s.completionMcpDown] — the completion MCP heartbeat is dead, so the
 *                                     offline renderer is the FIRST instruction, not the third
 * @param {boolean} [s.sideSessionTurn] — the notification turn is a side-session note (implies notificationTurn); card-less end allowed when nothing was edited
 * @param {boolean} [s.notificationTurn] — this turn started from a background-task
 *                                     notification, a wake-up or a cron tick, with no
 *                                     user prompt (design § 5.5)
 * @param {boolean} [s.guideActive]   — an `/auto-guide` run is active (#526): a fresh
 *                                     `<project>/.claude/auto-guide-active.json` marker.
 *                                     While active and no card was rendered, the turn is
 *                                     never forced to end — that would kill the panel's
 *                                     wait() loop. The marker itself expires after 30 min
 *                                     idle, so a crashed guide cannot disable this forever.
 * @param {boolean} [s.guideLoopLive] — the guide marker is fresh AND not paused (#619): a
 *                                     card-less turn end is blocked once (stopHookActive
 *                                     lets the follow-up through) instead of exempted —
 *                                     ending the turn mid-loop strands panel clicks.
 * @param {string}  [s.cardText]      — the rendered card's markdown (last assistant text),
 *                                     used for the content gates (title / result lines /
 *                                     points) and the notification-turn duplicate check
 * @param {string}  [s.prevCardSignature] — signature of the previous notification-turn card
 *                                     (see `cardSignature`), stored by the caller
 * @param {boolean} [s.desktopClient]  — render target for the line-budget report (14 rows
 *                                     Desktop / 24 terminal); defaults to terminal
 * @param {boolean} [s.cardRelayed]    — the card marker is in the turn's last assistant text;
 *                                     undefined when the transcript could not be read (#449)
 * @param {string}  [s.widgetFile]     — path of the widget HTML this turn's render saved (Desktop);
 *                                     '' / absent when no widget is owed (#451)
 * @param {boolean} [s.widgetCalled]   — show_widget was called this turn; undefined when the
 *                                     transcript could not be read (#451)
 * @returns {{ action: 'block' | 'pass', resetFlags: boolean, reason?: string, exempt?: string,
 *             warning?: string, newCardSignature?: string|null, gates?: string[] }}
 *   `gates` names every gate a block failed (e.g. `card-missing`, `pending-missing`).
 */
function decideAction({
  workHappened, cardRendered, stopHookActive, substantial, silent,
  validationPending, validationAttested, validationOpen, openTasksKnown, openTaskNames, pendingAttested, textAfterCard: trailingText, pluginRoot,
  scheduledTask, treeClean, turnEdits, shipped, completionMcpDown,
  notificationTurn, sideSessionTurn, cardText, prevCardSignature, desktopClient, cardRelayed,
  widgetFile, widgetCalled, guideActive, guideLoopLive, foreignWidgetTitle: foreignTitle,
  waitingOn,
}) {
  if (silent) {
    // Background tick (cron git-sync, concept bridge poll, autonomous loop).
    // The real user turn already rendered its card — forcing another here
    // produces duplicates. Reset all flags so the next real turn starts clean.
    return { action: 'pass', resetFlags: true };
  }

  if (stopHookActive) {
    // Never block twice in a row — prevents infinite loops even if a flag
    // write fails. Covers BOTH the card and validation gates: each enforces
    // once per turn. Flags are reset so the next turn starts clean.
    return { action: 'pass', resetFlags: true };
  }

  const active = workHappened || substantial;

  // Scheduled-task idle tick (#371): no file changed, nothing shipped, the
  // prompt was the scheduler's — the status line the routine printed IS the
  // report. Narrow on purpose: any edit or ship falls through to Gate 1.
  if (scheduledTask && !cardRendered && treeClean === true && !shipped) {
    return { action: 'pass', resetFlags: true, exempt: 'scheduled-task-idle' };
  }

  // Notification-turn exemption (design § 5.5): a turn started by a
  // background-task notification, wake-up or cron tick, with no user prompt,
  // carries no card obligation at all when nothing changed.
  if (notificationTurn && !cardRendered && treeClean === true && !shipped) {
    return { action: 'pass', resetFlags: true, exempt: 'notification-no-change' };
  }
  // Side-session note turn (marked handoff/deliver sessions): the title is updated
  // always, a card only when the user's next move changed — a card-less end that
  // edited nothing is the normal case, never a card obligation. Open linked
  // sessions need no `pending` entry either (they surface through card `linked`).
  if (notificationTurn && sideSessionTurn && !cardRendered && !shipped && turnEdits === 0) {
    return { action: 'pass', resetFlags: true, exempt: 'side-session-note' };
  }
  // Intermediate notification of a multi-agent run: one agent stopped, others
  // are still open, and this turn edited nothing. The tree is dirty by design
  // (the agents' uncommitted work), so the clean-tree exemption above never
  // applies — and forcing a card per finished agent stacked 5+ cards (and their
  // re-read context) into one run. The last notification, with no task left
  // open, still owes the card that reports the whole run.
  if (notificationTurn && !cardRendered && !shipped && turnEdits === 0
      && openTasksKnown && Array.isArray(openTaskNames) && openTaskNames.length > 0) {
    return { action: 'pass', resetFlags: true, exempt: 'notification-work-running' };
  }

  // Guide-active exemption (#526): a running /auto-guide loop lives entirely
  // inside javascript_tool wait() calls, never a card, until the guide ends
  // (done/aborted/closed). Forcing a card mid-loop is what killed the panel —
  // the turn ended, the tab went to the background, and every wait() then
  // burned its full CDP budget for nothing. Narrow like the other pre-Gate-1
  // exemptions: only when no card was actually rendered this turn (a real
  // card, e.g. because the guide just ended, still passes through the normal
  // gates below).
  //
  // #619: while the loop is live (marker fresh, not paused) a card-less turn
  // end is itself the bug — a Weiter click then sits in the overlay queue
  // until the user writes in chat. Block it once (stopHookActive above lets
  // the follow-up stop through, so this never loops). A paused guide (the
  // 20-min pause step) keeps the plain exemption.
  if (guideActive && !cardRendered) {
    if (guideLoopLive) {
      return { action: 'block', resetFlags: false, reason: buildGuideLoopReason(), gates: ['guide-loop'] };
    }
    return { action: 'pass', resetFlags: true, exempt: 'guide-active' };
  }

  // #1199: a turn that ends deliberately waiting on its own live work (a
  // backgrounded Bash or workflow, a Monitor or wake-up it armed) reached no
  // end state yet: no card now — the turn that reaches the end state owes it.
  // Flags stay, so that turn still sees this work. A running background AGENT
  // is not a wait: its turn keeps the card with `pending` (Gate 5).
  if (!cardRendered && !shipped && Array.isArray(waitingOn) && waitingOn.length > 0) {
    return { action: 'pass', resetFlags: false, exempt: 'waiting-own-work' };
  }

  // Gate 1 — completion card must exist.
  if (!cardRendered && active) {
    return {
      action: 'block',
      resetFlags: false, // keep flags so the post-render stop hook sees consistent state
      reason: buildBlockReason(pluginRoot, { completionMcpDown }),
      gates: ['card-missing'],
    };
  }

  // Gate 1b — rendered but never relayed (#449). The render flag only proves
  // the tool ran; the user sees the card only when it was shown after the
  // last render (deliveredCardText). `cardRelayed` is undefined when the
  // caller could not read the transcript — then the flag alone must suffice,
  // a blind block would bounce every turn. A second render mid-turn stays
  // legal: only the card shown after the newest render is checked.
  if (cardRendered && cardRelayed === false) {
    return {
      action: 'block',
      resetFlags: false,
      reason: buildNotRelayedReason(foreignTitle),
      gates: ['card-not-relayed'],
    };
  }

  // Gate 1c — widget skipped (#451). On Desktop the widget IS the visible
  // card and there is no card markdown. `widgetFile` is
  // set when this turn's render wrote a widget (Desktop, not test-minimal);
  // `widgetCalled` is undefined when the transcript could not be read. Only
  // an attempted call is required — a failed one is what the title-line
  // fallback exists for, and a session without the tool passes on the next
  // stop cycle (stop_hook_active yields).
  if (cardRendered && widgetFile && widgetCalled === false) {
    return {
      action: 'block',
      resetFlags: false,
      reason: buildWidgetSkippedReason(widgetFile),
      gates: ['widget-skipped'],
    };
  }

  // Gate 2 — notification-turn duplicate (design § 5.5): a second card
  // identical (heading + build-id + evidence row) to the last notification
  // card is blocked once.
  let newCardSignature;
  if (notificationTurn && cardRendered && cardText) {
    newCardSignature = cardSignature(cardText);
    if (isDuplicateNotificationCard(prevCardSignature, newCardSignature)) {
      return {
        action: 'block',
        resetFlags: false,
        reason: buildDuplicateCardReason(),
        gates: ['duplicate-card'],
      };
    }
  }

  // Gates 3–5 are collected, not returned one by one: the Stop hook blocks
  // only once per turn (stop_hook_active yields), so a first failing gate used
  // to hide every later one — a card blocked for its title then passed with
  // an undeclared background task or an open requirement gap.
  const failures = [];
  // One short id per failing gate, in the same order: hook telemetry counts them
  // (lib/hook-telemetry detail), so the report shows which gate blocks how often.
  const gates = [];

  // Gate 3 — card content quality (design § 5.1 - § 5.3): title status
  // words, result-line count/subject, points count. Only checked once a card
  // exists and its text is available.
  if (cardRendered && cardText) {
    const title = extractCardTitle(cardText);
    // A compact band widget has no title of its own — its ✨ line is the
    // renderer-generated decision heading, where status words belong.
    const statusWord = cardText.includes(HEADING_ONLY_TAG) ? null : titleStatusWordViolation(title);
    if (statusWord) { failures.push(buildTitleStatusWordReason(statusWord)); gates.push('title-status-word'); }

    const resultLines = extractResultLines(cardText);
    const resultViolation = resultLinesViolation(resultLines);
    if (resultViolation) { failures.push(buildResultLinesReason(resultViolation)); gates.push('result-lines'); }

    const heading = (cardText.match(/^##\s+.*$/m) || [])[0] || '';
    const points = extractPoints(cardText);
    const pointViolation = pointsViolation(points, heading);
    if (pointViolation) { failures.push(buildPointsReason(pointViolation)); gates.push('points'); }
  }

  // Gate 4 — validation must be attested for a code-change turn. Only checked
  // once a card exists, since the `validation` field is part of the card.
  if (cardRendered && active && validationPending && !validationAttested) {
    failures.push(buildValidationReason());
    gates.push('validation-missing');
  }

  // Gate 4b — a requirement that waits on nobody is Claude's own gap: close
  // it now instead of reporting it. The open-task count is transcript-proven,
  // so `waitsOn: "pending"` cannot outlive the work it names.
  if (cardRendered && Array.isArray(validationOpen) && validationOpen.length > 0) {
    // An unreadable transcript proves nothing about background work — then
    // `pending` is taken at its word instead of declared finished.
    const openTasks = openTasksKnown === false ? null : (openTaskNames || []).length;
    const { gaps } = classify(validationOpen, { openTasks });
    if (gaps.length > 0) { failures.push(buildValidationGapsReason(gaps, openTaskNames || [])); gates.push('validation-gaps'); }
  }

  // Gate 5 — a card rendered while background subagents / tasks are STILL
  // running must declare them. Without `pending`, the card's CTA asks the user
  // to act ("SHIP or CHANGE?", "All DONE") on results that do not exist yet.
  // Detected from the transcript, not self-reported, so the gate cannot be
  // talked out of. Independent of `active`: launching an agent is itself work.
  const open = openTaskNames || [];
  if (cardRendered && open.length > 0 && !pendingAttested) {
    failures.push(buildPendingReason(open));
    gates.push('pending-missing');
  } else if (cardRendered && open.length > 0 && trailingText) {
    // The card carried `pending`; the defect is the prose under it (#886).
    failures.push(buildTextAfterCardReason(open));
    gates.push('text-after-card');
  }

  if (failures.length > 0) {
    return { action: 'block', resetFlags: false, reason: combineReasons(failures), gates };
  }

  // Line budget (design § 2.4 / § 5.4) — reported, never enforced here.
  let warning;
  if (cardRendered && cardText) {
    const budget = lineBudgetReport(cardText, { desktop: Boolean(desktopClient) });
    if (budget.overflow) {
      warning = `[card-guard] Card is ${budget.count} lines, budget is ${budget.limit} — trim evidence details → context line → pipeline names first; never result lines, points or the heading.`;
    }
  }

  return { action: 'pass', resetFlags: true, ...(warning ? { warning } : {}), ...(newCardSignature !== undefined ? { newCardSignature } : {}) };
}

/**
 * Path of the offline card renderer for this install, in a form Bash accepts on
 * Windows too (forward slashes). Falls back to the env placeholder when the
 * caller could not resolve a root — a named variable still beats no instruction.
 */
function offlineRendererPath(pluginRoot) {
  const root = pluginRoot ? String(pluginRoot).replace(/\\/g, '/') : '$CLAUDE_PLUGIN_ROOT';
  return `${root}/mcp-server/index.js`;
}

/**
 * The three ways to render the card, in the order the caller should try them.
 * Default: direct MCP call → ToolSearch → offline renderer. When the completion
 * MCP's heartbeat is dead (`completionMcpDown`), the offline renderer comes
 * FIRST — each failed rung costs a whole turn, and a session whose server never
 * connected used to burn two of them before reaching the one that works (#371).
 */
/**
 * Field shapes for the offline path (#396). The agent reaches the CLI exactly
 * when the tool schema is NOT in context, so "same field names" alone left
 * the shapes to a guess — and the obvious guess for `changes` (a string per
 * line) rendered an empty Changes block. Mirrors CARD_FIELD_REFERENCE in
 * mcp-server/lib/card-input.js; card-input.test.js pins the two equal.
 */
const CARD_FIELD_REFERENCE =
  'Shapes: changes: [{ area, description }] · tests: [{ method, result }] · ' +
  'validation: [{ requirement, status: met|partial|unmet, evidence, waitsOn?: user|deploy|external|pending }] · ' +
  'userFinalTest: [string | { action, afterDeployment }] · open: [string | { text, reply }] · ' +
  'pending: [{ name, kind: agent|task|workflow, doing }] · state / cta / delivery: objects.';

/**
 * The variant contract for the offline path (#406): the enum and what a
 * `ship-successful` payload must carry. A ship card rendered offline with
 * `variant: "ship"` produced a generic DONE card that the user had to question;
 * the CLI now exits 2 on it, and this line is what keeps the agent from
 * guessing in the first place. Mirrors CARD_VARIANT_REFERENCE in
 * mcp-server/lib/card-input.js; card-input.test.js pins the two equal.
 */
const CARD_VARIANT_REFERENCE =
  'Variants: ship-successful|ready|released|ship-blocked|test|test-minimal|analysis|aborted|fallback|ready-files|paused|delivered · ' +
  'a shipped PR is "ship-successful" (never "ship") and requires ' +
  'state: { pushed: true, merged: "main", pr: { number, title }, commit }, cta: { vOld, vNew, bump }, ' +
  'delivery: { pr, ship: { version, base } }.';

const CARD_VARIANT_NAMES =
  'Variants: ship-successful|ready|released|ship-blocked|test|test-minimal|analysis|aborted|fallback|ready-files|paused.';

function renderLadderLines(pluginRoot, { completionMcpDown } = {}) {
  const offline = [
    `  node "${offlineRendererPath(pluginRoot)}" --render-card <payload.json>`,
    'Write the exact arguments you would have passed to the tool into payload.json',
    '(same field names, including "session_id"), then relay stdout VERBATIM. Do not',
    'report "no card possible" — that path exists precisely for a dead MCP server.',
    'stderr carries the [SESSION TITLE] block: follow it (rename the session) before',
    'relaying the card, exactly as on the tool path — never relay it as output.',
    CARD_FIELD_REFERENCE,
    CARD_VARIANT_REFERENCE,
    'A payload off these shapes, an unknown variant, or a ship-successful without the',
    'merge proof exits 2 with the issues on stderr — fix the payload or fall back to',
    'the tool; never relay a card with an empty Changes block or a generic DONE card',
    'in place of the SHIPPED one.',
  ];
  if (completionMcpDown === 'foreign') {
    // Servers answer, none is attributed to this session (lib/mcp-heartbeat.js sessionLiveness):
    // a neighbour's server, or a session kind whose parent pid differs. The tool list decides.
    return [
      'No dotclaude MCP server is attributed to this session (the live ones belong to',
      'other sessions). If `mcp__plugin_devops_dotclaude__render_completion_card` is in your',
      'tool list (ToolSearch select: if deferred), call it NOW as the FIRST action.',
      'If it is not, render the card offline through the same renderer, via Bash:',
      ...offline,
    ];
  }
  if (completionMcpDown) {
    return [
      'The dotclaude MCP server is NOT running (heartbeat dead) — do not',
      'try the tool first. Render the card offline through the same renderer, via',
      'Bash, as the FIRST action:',
      ...offline,
      '',
      'Only if that node call itself fails, try the tool',
      '`mcp__plugin_devops_dotclaude__render_completion_card` directly,',
      'then ToolSearch (select:mcp__plugin_devops_dotclaude__render_completion_card).',
    ];
  }
  // The server is alive: the offline path is the rare fallback, so it gets
  // the command and its contract in short — the field and variant shapes
  // are in the tool description, and the CLI prints every payload problem
  // on exit 2 (#994: this block went out on most turn ends at ~2.5k chars).
  return [
    'Call `mcp__plugin_devops_dotclaude__render_completion_card` NOW as the FIRST action',
    '(not loaded → ToolSearch select:mcp__plugin_devops_dotclaude__render_completion_card).',
    'MCP server never connected (CONNECT_TIMEOUT / "failed to connect") → the card is still',
    'required; render it offline via Bash:',
    `  node "${offlineRendererPath(pluginRoot)}" --render-card <payload.json>`,
    'payload.json = the tool arguments (same names, incl. "session_id"). Relay stdout VERBATIM,',
    'follow the [SESSION TITLE] block on stderr. Exit 2 lists the payload problems — fix them,',
    'never relay a generic card instead.',
    CARD_VARIANT_NAMES,
  ];
}

function buildBlockReason(pluginRoot, opts = {}) {
  return [
    '[stop.flow.guard] Completion card required — not yet rendered this turn.',
    '',
    'Order: (1) render the card, (2) show it, (3) end the turn on it. A text-only reply is NOT a card.',
    // A cloud container has no card widget: only the markdown line applies.
    ...(process.env.CLAUDE_CODE_REMOTE === 'true' ? [] : ['Desktop app: the mcp__visualize__show_widget call IS the card — the LAST action, no text after it.']),
    'Terminal: the returned markdown, output VERBATIM as the LAST thing — nothing after the closing ---.',
    'Variant choice, `pending`, `concept`, `validation`, `answer`: see the render_completion_card tool description.',
    '',
    ...renderLadderLines(pluginRoot, opts),
    NO_OUTPUT_NUDGE_REPLY,
  ].join('\n');
}

/**
 * @param {string|null} [foreignTitle] title of a non-card show_widget that ran
 *   after the render (foreignWidgetTitle). Named so the retry fixes the title
 *   instead of showing the same widget again (#713).
 */
function buildNotRelayedReason(foreignTitle) {
  const foreign = typeof foreignTitle === 'string'
    ? [
      `show_widget DID run after the render, but under title "${foreignTitle}" and without the`,
      `card markup, so it is not the card. The card needs title "${CARD_WIDGET_TITLE}" and the`,
      'widget HTML verbatim. Show it ONCE with that title; never re-show the foreign one.',
      '',
    ]
    : [];
  return [
    '[stop.flow.guard] Card rendered but never relayed — the user sees no card this turn.',
    '',
    'render_completion_card ran, but no card was shown after that render. The tool',
    'result sits in a collapsed block the user does not read; only what you output',
    'yourself is visible.',
    '',
    ...foreign,
    'Terminal: output the markdown of the LAST card you rendered VERBATIM now,',
    ...(process.env.CLAUDE_CODE_REMOTE === 'true' ? [
      'character-for-character, as the LAST thing in the response. If circumstances changed since that render (a',
    ] : [
      'character-for-character, as the LAST thing in the response. Desktop app: call',
      `mcp__visualize__show_widget with title "${CARD_WIDGET_TITLE}" and that card's widget HTML`,
      'verbatim as the LAST action —',
      'no text before or after it. If circumstances changed since that render (a',
    ]),
    'blocker cleared, a gate got fixed), re-render first and deliver the new card',
    'instead. Nothing after the card.',
    NO_OUTPUT_NUDGE_REPLY,
  ].join('\n');
}

function buildWidgetSkippedReason(widgetFile) {
  return [
    '[stop.flow.guard] Card widget skipped — on the Desktop app the widget IS the card.',
    '',
    'This turn rendered a completion card with a [CARD WIDGET] block, but',
    'mcp__visualize__show_widget was never called. There is no markdown card on',
    'Desktop, so the user saw no card. The one-line',
    '`### **✨✨✨ {title} ✨✨✨**` fallback is ONLY for a call that failed or a',
    'session without the tool — never a shortcut to save tokens.',
    '',
    `Read the widget HTML from ${widgetFile}`,
    'and call mcp__visualize__show_widget with title "completion_card_body",',
    'loading_messages ["Card wird geladen"] and widget_code = that file\'s content,',
    'verbatim, as the LAST action — no text after it. If the tool does not exist',
    'in this session, output the visible title line instead and end the turn.',
    NO_OUTPUT_NUDGE_REPLY,
  ].join('\n');
}

/**
 * One block reason for several failed gates. A single failure keeps its own
 * text unchanged; several are numbered under one header so ONE re-render
 * fixes all of them — the next stop cycle yields and would not ask again.
 */
function combineReasons(reasons) {
  if (reasons.length === 1) return reasons[0];
  return [
    `[stop.flow.guard] ${reasons.length} card gates failed — fix ALL of them in ONE re-render (the next stop does not ask again):`,
    ...reasons.map((r, i) => `\n(${i + 1}/${reasons.length}) ${r}`),
  ].join('\n');
}

function buildValidationGapsReason(gaps, openTasks) {
  const why = {
    'no-status': 'no status',
    'open': 'partial/unmet, waits on nobody',
    'no-evidence': 'waitsOn without evidence — name what exactly it waits for',
    'pending-done': 'waitsOn "pending", but no background task is open any more — read its result and integrate it',
  };
  const lines = gaps.slice(0, 6).map(g => `  - ${g.requirement} (${why[g.reason]})`);
  if (gaps.length > 6) lines.push(`  - +${gaps.length - 6} more`);
  return [
    '[stop.flow.guard] Requirement gaps — the card reports requirements that are still your own work:',
    ...lines,
    '',
    'Do not end the turn on them. Close each gap NOW (implement, test, integrate',
    'the finished background result), then re-render the card with the real status.',
    'A requirement may stay partial/unmet only with `waitsOn`:',
    '  user     — work only the user can do (decide, approve, a manual setup step)',
    '  deploy   — verifiable only after ship / deploy / restart',
    '  external — a third party (service down, quota, a review by others)',
    '  pending  — your own background agent/workflow is still running' +
      (openTasks.length ? ` (open now: ${openTasks.slice(0, 3).join(', ')})` : ' (none is open now)'),
    'Delivered but only the user can verify it (device, account, listening)? That is',
    '`met` — evidence names what you verified, the user’s check goes to userTest.',
    'Every item needs a status. If the user explicitly narrowed the scope, drop the',
    'requirement or set waitsOn "user" and say so in the evidence. If the gap truly',
    'cannot be closed, ask the user (AskUserQuestion) instead of reporting done.',
  ].join('\n');
}

function buildValidationReason() {
  return [
    '[stop.flow.guard] Validation required — the completion card has no `validation` field.',
    '',
    'A code change landed this turn. Per the V&V gate (see',
    'deep-knowledge/test-autonomy.md) the card must VALIDATE the change, not just',
    'report it: map each requirement / acceptance criterion to how this change',
    'meets it and how you confirmed it.',
    '',
    'Re-render `mcp__plugin_devops_dotclaude__render_completion_card` NOW',
    'with the `validation` field populated, then relay the card VERBATIM as the LAST',
    'output. Each item: { requirement, status: "met" | "partial" | "unmet", evidence }.',
    'status = delivered: implemented but only user-verifiable is "met" (the check',
    'goes to userTest); partial/unmet only for what is really not delivered.',
    '',
    'If there was no explicit requirement (pure refactor / chore), pass a single',
    'item that states the intent and how behaviour was kept equivalent.',
  ].join('\n');
}

function buildTextAfterCardReason(names) {
  const list = names.map(n => `  - ${n}`).join('\n');
  return [
    '[stop.flow.guard] Text after the card — the card already carried `pending`; the prose written under it is the defect.',
    '',
    'Background work still open:',
    list,
    '',
    'Do NOT re-render the card. End the turn now with no text: the card is the closing',
    'message, replacing any wrap_up recap. If a tool call is still needed (TaskStop),',
    'make it and then write nothing.',
  ].join('\n');
}

function buildPendingReason(names) {
  const list = names.map(n => `  - ${n}`).join('\n');
  return [
    '[stop.flow.guard] Background work is STILL RUNNING — the completion card has no `pending` field.',
    '',
    'Started this session and not finished yet:',
    list,
    '',
    'The card was rendered as if the turn were over. Its CTA therefore asks the',
    'user to act ("SHIP or CHANGE?", "All DONE") on a result that does not exist',
    'yet — exactly the wrong call to action while agents are still working.',
    '',
    'FIRST stop or check the background work (TaskStop / TaskOutput) — no tool call',
    'may follow the card. Then re-render `mcp__plugin_devops_dotclaude__render_completion_card`',
    'NOW with `pending` populated and relay the card VERBATIM as the LAST output',
    '(after the card end the turn with no text, not even a closing message):',
    '  pending: [{ name: "<agent type, workflow name or task label>",',
    '              kind: "agent" | "task" | "workflow",',
    '              doing: "<what it is working on>" }]',
    '',
    'Keep the variant and every other field as they were — the body still reports',
    'what IS true. `pending` only corrects the last line, to',
    '"⏳ 🤖 Team — noch nicht fertig … — ich melde mich".',
    '',
    'Use the names listed above. NEVER put an internal agentId in the card.',
    'If a /auto-concept page is open, ALSO pass `concept: { phase }` — the concept CTA',
    'then appends this work as its own sentence ("… in Implementierung. 2 Agenten arbeiten") instead of the',
    'generic "NOCH NICHT FERTIG".',
    '',
    'FIRST check each item above (TaskOutput / its output file): is it really still',
    'running, and did YOU start it? Then pick exactly one:',
    '  - still running and yours  → re-render with `pending` as described above.',
    '  - already finished         → collect the result, then render the real card.',
    '  - not your work (a hook-spawned install, a task another process owns) or',
    '    already finished and only the record is stale → re-render the SAME card',
    '    with `pendingDismissed: "<one sentence: why it is not pending work>"`.',
    '    The gate accepts that once; the reason is yours to stand behind.',
    '',
    'NEVER invent a `pending` entry just to get past this gate — a made-up entry',
    'replaces the real CTA with "noch nicht fertig" and tells the user a lie.',
  ].join('\n');
}

function buildTitleStatusWordReason(word) {
  return [
    '[stop.flow.guard] Title carries a status word — the completion card must be re-rendered.',
    '',
    `Found "${word}" in the title. The gate rejects exactly these: läuft, laufen, wartet, pending,`,
    'noch nicht, running, waiting, "N Agenten" / "N agents". Status and agent counts',
    'belong in the decision heading, never the title (design § 5.1 /',
    'completion-card-design.md § 2.1). The title is the outcome of the turn — when',
    'something was NOT achieved, say so in plain words ("… — Resume-Pfad noch offen"),',
    'never with a status word.',
    '',
    'Re-render `mcp__plugin_devops_dotclaude__render_completion_card` NOW',
    'with a corrected title, then relay the card VERBATIM as the LAST output.',
  ].join('\n');
}

function buildResultLinesReason(detail) {
  return [
    '[stop.flow.guard] Result lines violate the card format — the completion card must be re-rendered.',
    '',
    detail,
    '',
    'Re-render `mcp__plugin_devops_dotclaude__render_completion_card` NOW',
    'with the `›` result lines fixed, then relay the card VERBATIM as the LAST output.',
  ].join('\n');
}

function buildPointsReason(detail) {
  return [
    '[stop.flow.guard] Decision points violate the card format — the completion card must be re-rendered.',
    '',
    detail,
    '',
    'Re-render `mcp__plugin_devops_dotclaude__render_completion_card` NOW',
    'with the points list fixed, then relay the card VERBATIM as the LAST output.',
  ].join('\n');
}

function buildGuideHandoffReason(service) {
  const where = service ? ` (${service})` : '';
  return [
    `[stop.flow.guard] The card leaves a manual website step for the user${where}, but no auto-guide ran this turn (#617).`,
    'Per agent-proactivity § "Proactive `auto-guide` for web hand-offs": start `/auto-guide` (Web-Guide) for that step,',
    'or offer it in one line, instead of handing the user a bare step list. Then render again —',
    'the card shows the "Web-Guide starten" button; if the step really needs no guide, the same call renders on the next try.',
    GUIDE_DECLARE_HINT,
  ].join('\n');
}

/** How an author settles the question on the item itself (#1371). */
const GUIDE_DECLARE_HINT = 'Say it on the `open` item: `guide: "web"` (with `service`) offers the guide whatever the wording, `guide: "none"` means no website step.';

/** An open credential item whose provider the plugin does not know (#1371). */
function buildGuideUndeclaredReason(item) {
  return [
    `[stop.flow.guard] An open point waits for a credential, but does not say whether the user fetches it on a website: "${String(item).slice(0, 120)}" (#617).`,
    'Run `/auto-guide` (Web-Guide) for it, or offer it. Then render again.',
    GUIDE_DECLARE_HINT,
  ].join('\n');
}

function buildGuideLoopReason() {
  return [
    '[stop.flow.guard] guide loop still active — continue 5c (hidden → W payload wait 0 + W pause 25) until next/abort/closed or the 20-min pause step.',
    '',
    'Never end the turn while the guide waits on the panel: a click on Weiter would sit unanswered in the overlay queue.',
    'A hidden tab is no reason to stop — keep draining; speak in chat only after sending the „Frage im Chat" step.',
    'To end on purpose, put the guide to sleep (recovery.md § Sleeping; `W guide pause` only where that is unavailable) or clear it (`W guide clear`).',
  ].join('\n');
}

function buildDuplicateCardReason() {
  return [
    '[stop.flow.guard] Duplicate card on a notification turn — nothing changed since the last one.',
    '',
    'This turn started from a background-task notification, a wake-up or a cron tick',
    '(design § 5.5), and the card just rendered is identical (same heading, build-id',
    'and evidence row) to the previous one. A notification turn carries no card',
    'obligation when nothing changed — the output style for this turn is silence,',
    'not a repeated card.',
    '',
    'If something DID in fact change since the last card, re-render',
    '`mcp__plugin_devops_dotclaude__render_completion_card` with the new',
    'state and relay it VERBATIM. Otherwise end the turn with no output.',
  ].join('\n');
}

/** Cap transcript bytes read into memory — we only need the last assistant message. */
const TRANSCRIPT_TAIL_BYTES = 200 * 1024; // 200 KB

/**
 * Wider slice used when the pending gate also has to scan the transcript. A
 * background agent can be launched many tool calls before the turn ends, so the
 * 200 KB tail that suffices for "last assistant message" can miss its launch
 * marker — and a missed launch is a false "all done", the exact bug the gate
 * exists to prevent. scanOpenTasks short-circuits when no marker is present, so
 * the wider read costs a file read and nothing else on ordinary turns.
 */
const PENDING_TAIL_BYTES = 1024 * 1024; // 1 MB

/**
 * Safely read a transcript file — returns '' on any error so decideAction
 * treats it as a non-substantial chat turn.
 *
 * Only reads the last TRANSCRIPT_TAIL_BYTES of the file. Since each JSONL
 * line is one message and we scan backwards for the LAST assistant entry,
 * a truncated first line at the buffer boundary is harmless — malformed
 * JSON lines are already skipped by lastAssistantText.
 */
function safeReadTranscript(transcriptPath, tailBytes = TRANSCRIPT_TAIL_BYTES) {
  if (!transcriptPath) return '';
  let fd;
  try {
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - tailBytes);
    const length = size - start;
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    const tail = buf.toString('utf8');
    // #1165: one api-request blob line (>200 KB) can fill the whole window and
    // push the user's prompt and the card out of it. Only then the tail is
    // re-read without those lines; a transcript without them reads as before.
    // A blob cut at the window start has lost its `type`, so a huge first
    // (partial) line counts as a blob sign too.
    const firstBreak = tail.indexOf('\n');
    const hugeCut = start > 0 && (firstBreak === -1 || firstBreak > BLOB_CHUNK_BYTES);
    if (!hugeCut && !tail.includes(API_REQUEST_TYPE)) return tail;
    return readTailSkippingBlobs(fd, size, tailBytes);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** The `type` prefix of the transcript's request-payload lines (`api-request-blob` and kin). */
const API_REQUEST_TYPE = '"type":"api-request';
/** How far back the blob-skipping read may scan at most, so a huge transcript stays bounded. */
const BLOB_SCAN_CAP_BYTES = 16 * 1024 * 1024;
const BLOB_CHUNK_BYTES = 64 * 1024;
/** A line is a request blob when its head carries the type (the key order is not pinned). */
const isBlobLine = (line) => line.slice(0, 200).includes(API_REQUEST_TYPE);

/**
 * Read backwards in chunks, keep whole lines that are not request blobs until
 * `tailBytes` of them are kept, the file start is reached or the scan cap is
 * hit. Splits only at line boundaries (0x0A is never inside a UTF-8 sequence).
 */
function readTailSkippingBlobs(fd, size, tailBytes) {
  const kept = [];
  let keptBytes = 0;
  let pos = size;
  let carry = Buffer.alloc(0);
  while (pos > 0 && keptBytes < tailBytes && size - pos < BLOB_SCAN_CAP_BYTES) {
    const len = Math.min(BLOB_CHUNK_BYTES, pos);
    pos -= len;
    const chunk = Buffer.alloc(len);
    fs.readSync(fd, chunk, 0, len, pos);
    const joined = Buffer.concat([chunk, carry]);
    const parts = [];
    let end = joined.length;
    for (let i = joined.length - 1; i >= 0; i--) {
      if (joined[i] !== 0x0a) continue;
      parts.push(joined.subarray(i + 1, end));
      end = i;
    }
    // Before the first newline: an incomplete line unless the file start is reached.
    carry = joined.subarray(0, end);
    if (pos === 0) { parts.push(carry); carry = Buffer.alloc(0); }
    for (const p of parts) {
      if (keptBytes >= tailBytes) break;
      const line = p.toString('utf8');
      if (isBlobLine(line)) continue;
      kept.push(line);
      keptBytes += p.length + 1;
    }
  }
  return kept.reverse().join('\n');
}

module.exports = {
  CARD_FIELD_REFERENCE,
  CARD_VARIANT_REFERENCE,
  SUBSTANTIAL_CHARS,
  CARD_MARKER,
  TRANSCRIPT_TAIL_BYTES,
  PENDING_TAIL_BYTES,
  lastAssistantText,
  lastAssistantTextLength,
  isSubstantialAnswer,
  cardDelivered,
  deliveredCardText,
  textAfterCard,
  textAfterShownCard,
  isCardRenderCall,
  NO_OUTPUT_NUDGE_REPLY,
  widgetCardTitle,
  decideAction,
  buildBlockReason,
  buildGuideHandoffReason,
  buildGuideUndeclaredReason,
  buildGuideLoopReason,
  renderLadderLines,
  offlineRendererPath,
  buildValidationReason,
  buildValidationGapsReason,
  buildNotRelayedReason,
  buildWidgetSkippedReason,
  showWidgetCalledThisTurn,
  editsThisTurn,
  sendToProjectOnlyTurn,
  armedWaitsThisTurn,
  wakeStillDue,
  waitsOutside,
  foreignWidgetTitle,
  isCardWidgetCall,
  widgetRelayText,
  CARD_WIDGET_TITLE,
  buildPendingReason,
  buildTextAfterCardReason,
  safeReadTranscript,
  TITLE_STATUS_WORD_RE,
  extractCardTitle,
  titleStatusWordViolation,
  extractResultLines,
  resultLinesViolation,
  extractPoints,
  pointsViolation,
  LINE_BUDGET,
  cardLineCount,
  lineBudgetReport,
  cardSignature,
  isDuplicateNotificationCard,
  lastUserEntryIsNotification,
  lastNotificationCompleted,
  cardSinceTypedPrompt,
  lastUserEntryIsSideSession,
  buildTitleStatusWordReason,
  buildResultLinesReason,
  buildPointsReason,
  buildDuplicateCardReason,
};
