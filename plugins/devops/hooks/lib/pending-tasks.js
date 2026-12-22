/**
 * @module pending-tasks
 * @version 0.10.0
 * @description Detects background work that is STILL RUNNING when a turn ends —
 *   subagents launched with run_in_background, backgrounded Bash tasks (started
 *   with run_in_background, or moved to the background by the harness when a
 *   foreground call outlived its timeout), and whole Workflow runs (which fan out
 *   to agents of their own).
 *
 *   INFRASTRUCTURE IS NOT WORK. The auto-concept skill keeps three detached Bash
 *   tasks alive for as long as a concept page is open — the bridge server, the
 *   keepalive pulser and the pickup waker. They produce no result the user is
 *   waiting for; they ARE the waiting. Counting them turned every concept card
 *   into "3 Tasks laufen — ich MELDE mich", which names plumbing instead of the
 *   one true statement (waiting for decisions / working on the next iteration /
 *   implementing). isConceptInfra() recognizes them by the script they run or
 *   the role their description names, and scanOpenTasks never opens them.
 *
 *   The card is rendered at the moment the turn hands back, so without this the
 *   CTA of every variant ("SHIP or CHANGE?", "All DONE") asks the user to act on
 *   a result that does not exist yet. The `pending` card field corrects that
 *   line; this module is the enforcement half — it proves from the transcript
 *   whether such work is open, rather than trusting self-report.
 *
 *   Signals (verified against real transcripts):
 *     start  · agent    — tool_result text "Async agent launched successfully"
 *                         carrying "agentId: <id>"
 *     start  · task     — tool_result "Command running in background with ID: <id>"
 *     start  · task     — tool_result "Command did not complete within its <n>s
 *                         timeout and was moved to the background (ID: <id>)",
 *                         a foreground call the harness backgrounded — see
 *                         BASH_AUTO_BG_MARKER
 *     start  · workflow — tool_result "Workflow launched in background. Task ID: <id>"
 *     resume · agent    — a SendMessage tool_result naming the in-process agent
 *                         it set running (resumedAgentId / pin.id) — see
 *                         messagedAgentId() for why the address alone is not
 *     end    · all      — a <task-notification> block naming <task-id><id></task-id>
 *     end    · all      — a TaskStop tool_result "Successfully stopped task: <id>",
 *                         the only end a stopped task ever gets — see
 *                         stoppedTaskId()
 *
 *   Scanned chronologically as a state machine, so a resume after a completion
 *   re-opens the task and the final set reflects the true end-of-turn state.
 *
 *   taskEnds() reads the other half — how a task ENDED (status, the exit-code
 *   summary, the output file). The Light gate settles a test run the harness
 *   ran in the background from it (lib/light-bgrun).
 *
 *   QUOTED TEXT IS NOT AN EVENT. A Grep hit on this very file, a Read of a
 *   transcript, a script that prints a launch line — all put the marker shapes
 *   into the slice verbatim, and a phantom item nothing can ever close blocks
 *   every later card in the session. Three guards, verified against a real
 *   transcript that had produced two such phantoms:
 *     - a launch counts only from a tool that can announce THAT kind of launch
 *       (LAUNCH_TOOLS is bound per marker, not shared),
 *     - and only when the announcement IS the result rather than a line inside
 *       one (announces() — the discriminator Bash needs, since Bash may both
 *       announce its own task and print somebody else's),
 *     - a completion counts only when the notification is a real transcript
 *       entry rather than the payload of a tool_result (notificationText()).
 *   A quoted stop does the opposite harm — it hides work that is still running —
 *   so a stop obeys the same two rules: it counts only from TaskStop's own
 *   result (STOP_TOOLS), and only when that result IS the success report
 *   (stoppedTaskId()).
 *
 *   SECURITY: agent ids are harness-internal and must never reach the user.
 *   openTaskNames() is the only export intended for user-visible text; the ids
 *   returned by scanOpenTasks stay inside the hook for counting and matching.
 *   Labels are sanitized at the single choke point (labelFor): they originate
 *   from model-authored text (a workflow's meta.name, an agent description) and
 *   are interpolated into a card line, into the Stop hook's `reason` — which
 *   Claude reads AS INSTRUCTIONS — and into a JSON example.
 */

const fs = require('fs');

/** Text a background Agent launch returns. */
const AGENT_LAUNCH_MARKER = 'Async agent launched successfully';
/** Captures the agent id from that same tool_result. */
const AGENT_ID_RE = /agentId:\s*([A-Za-z0-9_-]+)/;
/** Text a backgrounded Bash call returns, with its task id. */
const BASH_LAUNCH_MARKER = 'Command running in background with ID:';
const BASH_BG_RE = /Command running in background with ID:\s*([A-Za-z0-9_-]+)/;
/**
 * Text a FOREGROUND Bash/PowerShell call returns when it outlives its timeout:
 * the harness moves the command to the background instead of killing it. From
 * then on it is an ordinary background task — a <task-notification> when it
 * ends, a TaskStop report when it is stopped — but this sentence is its only
 * launch record. Verified against all 859 such results in the local transcripts
 * (Bash 816, PowerShell 43): always the whole result, the sentence first. The
 * timeout is the call's own (1s … 600s seen), so the marker is the constant
 * opening and the regex, anchored to it, reads the id.
 */
const BASH_AUTO_BG_MARKER = 'Command did not complete within its';
const BASH_AUTO_BG_RE =
  /^Command did not complete within its \S+ timeout and was moved to the background \(ID:\s*([A-Za-z0-9_-]+)\)/;
/** Text a Workflow launch returns — workflows are always backgrounded. */
const WORKFLOW_LAUNCH_MARKER = 'Workflow launched in background.';
const WORKFLOW_BG_RE = /Workflow launched in background\. Task ID:\s*([A-Za-z0-9_-]+)/;
/** The one-line description the workflow launch echoes back. */
const WORKFLOW_SUMMARY_RE = /^Summary:\s*(.+)$/m;
/** A task-notification means that task STOPPED (it fires when the agent stops). */
const TASK_NOTIFICATION_RE = /<task-id>\s*([A-Za-z0-9_-]+)\s*<\/task-id>/g;
/** The sentence a successful TaskStop report opens with, then the id it stopped. */
const TASK_STOP_MARKER = 'Successfully stopped task:';
const TASK_STOP_ID_RE = /Successfully stopped task:\s*([A-Za-z0-9_-]+)/;
/**
 * The key a SendMessage result names a resumed agent under. The fast path looks
 * for it too: an agent launched in the FOREGROUND leaves no launch marker, yet
 * a later send resumes it in the background.
 */
const AGENT_RESUME_MARKER = 'resumedAgentId';
/** A whole agent or task id — the alphabet every id capture above uses. */
const ID_ONLY_RE = /^[A-Za-z0-9_-]+$/;
/** " [3fa9c1]" — the ref ListAgents appends to a name only to disambiguate it. */
const ADDRESS_REF_RE = /\s*\[[^\]]*\]\s*$/;

/**
 * Which tool can announce which kind of launch. Bound PER MARKER, not as one
 * shared allow-list: Bash legitimately reports its own backgrounded task, but a
 * Bash command that prints a transcript, a test fixture or this file's own
 * source also emits the agent and workflow markers verbatim — and that is
 * quoted text, not an event. Observed for real: one `sed` of the test fixture
 * opened a phantom agent that no notification could ever close, which blocks
 * every later card in the session.
 *
 * An unknown launcher (its tool_use sits before the tail slice) stays trusted:
 * missing a real launch is worse than the rare false positive that costs.
 */
const LAUNCH_TOOLS = {
  agent: new Set(['Agent', 'Task', 'Skill']),
  workflow: new Set(['Workflow']),
  task: new Set(['Bash', 'PowerShell']),
};

/** True when this launcher may announce a launch of that kind. */
function canLaunch(launcher, kind) {
  return !launcher || (LAUNCH_TOOLS[kind] || new Set()).has(launcher.name);
}

/**
 * The tools whose result can report a task stopped — TaskStop alone. Unlike a
 * launch, a report whose tool_use sits before the tail slice is NOT trusted:
 * the task it stopped was launched earlier still, so it is not open here, and
 * nothing is lost by ignoring it — whereas trusting it lets quoted text hide
 * work that is still running.
 */
const STOP_TOOLS = new Set(['TaskStop']);

/**
 * The second half of "quoted text is not an event", and the only guard that
 * catches the case the launcher binding cannot: Bash may legitimately announce
 * its own backgrounded task, so a Bash command that PRINTS the very same
 * sentence — a `sed` of the test fixture below, a `cat` of a transcript —
 * passes the binding. The harness writes its announcement as the WHOLE result,
 * with the marker at position 0; a command's stdout carries it somewhere inside
 * a larger body. Verified against every launch shape in the local transcripts.
 */
function announces(text, marker) {
  return text.trimStart().startsWith(marker);
}

/**
 * The task a Bash/PowerShell result announces it started, or '' — in either
 * shape: launched with run_in_background, or moved to the background by the
 * harness at its timeout. Each announcement must open the result (announces()).
 * @param {string} text — the tool_result text
 */
function announcedTaskId(text) {
  if (announces(text, BASH_LAUNCH_MARKER)) {
    const m = text.match(BASH_BG_RE);
    return m ? m[1] : '';
  }
  if (announces(text, BASH_AUTO_BG_MARKER)) {
    const m = text.trimStart().match(BASH_AUTO_BG_RE);
    return m ? m[1] : '';
  }
  return '';
}

/**
 * The background task a live Bash/PowerShell tool_response reports, or ''.
 *
 * PostToolUse receives the tool's structured result (`{ stdout, stderr,
 * interrupted, … }` for Bash), not the text the model reads, and that result
 * never carries the announcement sentence. It names `backgroundTaskId` instead —
 * the one the harness moved adds `timedOutAfterMs`. Checked against all 2,393
 * structured Bash/PowerShell results in the local transcripts that name one:
 * each is a background launch, and the field is exactly the task its text
 * announces. A plain-string response is read like a transcript result.
 *
 * @param {*} toolResponse — the PostToolUse `tool_response`
 */
function responseTaskId(toolResponse) {
  if (typeof toolResponse === 'string') return announcedTaskId(toolResponse);
  if (!toolResponse || typeof toolResponse !== 'object') return '';
  // Claude Code 2.1.349+ may hand a backgrounded command over as an object
  // naming its task under one of these keys; the text sentence is the fallback.
  for (const k of ['backgroundTaskId', 'taskId', 'task_id']) {
    const id = toolResponse[k];
    if (typeof id === 'string' && ID_ONLY_RE.test(id)) return id;
  }
  return '';
}

/**
 * True when a Bash/PowerShell response carries no result at all: null, an empty
 * string, or an object whose text fields are all blank and that reports no exit
 * code. Claude Code 2.1.349/2.1.352 hands a command moved to the background to
 * PostToolUse as such an EMPTY success — it says nothing about the run, so a
 * caller must read it as "unknown", never as a pass.
 * @param {*} toolResponse
 */
function isEmptyResponse(toolResponse) {
  if (toolResponse == null) return true;
  if (typeof toolResponse === 'string') return toolResponse.trim() === '';
  if (typeof toolResponse !== 'object') return false;
  for (const k of ['exit_code', 'exitCode', 'code', 'returnCode', 'status']) {
    if (typeof toolResponse[k] === 'number') return false;
  }
  for (const k of ['stdout', 'stderr', 'output', 'text', 'result', 'content']) {
    const v = toolResponse[k];
    if (typeof v === 'string' && v.trim()) return false;
    if (Array.isArray(v) && v.some((b) => b && typeof b.text === 'string' && b.text.trim())) return false;
  }
  return true;
}

/**
 * True when a Bash/PowerShell call ran in the background: the structured flag on
 * the call, a task id in the response, or (fallback) the launch text. An empty
 * response to a run_in_background call counts too.
 * @param {object} toolInput — the hook's tool_input
 * @param {*} toolResponse — the PostToolUse tool_response
 */
function isBackgroundCall(toolInput, toolResponse) {
  if (toolInput && toolInput.run_in_background === true) return true;
  return responseTaskId(toolResponse) !== '';
}

/** Every async launch reports this status in its structured result. */
const ASYNC_LAUNCHED = 'async_launched';

/**
 * The background work a live tool_response reports starting, or null.
 *
 * PostToolUse gets each tool's structured result — the transcript's
 * `toolUseResult`, verified live 2026-09-25 for an async Agent and a Bash call —
 * never the announcement the model reads, so the text markers above cannot
 * match it. Shapes, from every recorded result in the local transcripts:
 *   agent     Agent     { isAsync: true, status: "async_launched", agentId, description, … }
 *   workflow  Workflow  { status: "async_launched", taskType: "local_workflow", taskId, workflowName, summary, … }
 *   task      Bash/PowerShell { backgroundTaskId, … } — see responseTaskId()
 * All 959 agent and 63 workflow launches matched their shape, and all 136
 * foreground agent results (`status: "completed"`, no isAsync) did not. The kind
 * stays bound to the tool that can launch it (LAUNCH_TOOLS). A plain-string
 * response is read like a transcript result: the announcement at position 0.
 *
 * @param {string} toolName — the PostToolUse `tool_name`
 * @param {*} toolResponse — the PostToolUse `tool_response`
 * @returns {{ kind: 'agent'|'workflow'|'task', name?: string }|null} — `name`
 *   is the workflow's own name when the result carries one
 */
function responseLaunch(toolName, toolResponse) {
  const launcher = { name: toolName };
  if (typeof toolResponse === 'string') {
    if (canLaunch(launcher, 'agent') && announces(toolResponse, AGENT_LAUNCH_MARKER)) return { kind: 'agent' };
    if (canLaunch(launcher, 'workflow') && announces(toolResponse, WORKFLOW_LAUNCH_MARKER)) return { kind: 'workflow' };
    if (canLaunch(launcher, 'task') && announcedTaskId(toolResponse)) return { kind: 'task' };
    return null;
  }
  const r = toolResponse && typeof toolResponse === 'object' && !Array.isArray(toolResponse) ? toolResponse : null;
  if (!r) return null;
  const isId = v => typeof v === 'string' && ID_ONLY_RE.test(v);
  if (canLaunch(launcher, 'agent') && r.isAsync === true && r.status === ASYNC_LAUNCHED && isId(r.agentId)) {
    return { kind: 'agent' };
  }
  if (canLaunch(launcher, 'workflow') && r.status === ASYNC_LAUNCHED && isId(r.taskId)) {
    return { kind: 'workflow', name: typeof r.workflowName === 'string' ? r.workflowName : '' };
  }
  if (canLaunch(launcher, 'task') && responseTaskId(r)) return { kind: 'task' };
  return null;
}

/**
 * The concept bridge's own background tasks — matched on the script the command
 * runs (the durable signal) or on the role the launch description names (the
 * shape the skill prescribes when the script path is resolved inside the
 * command through a shell variable and never appears literally).
 */
const CONCEPT_INFRA_RE =
  /concept-server\.py|concept-watch\.js|concept[- ]bridge|keepalive pulser|pickup waker|concept[- ]watch/i;

/** The agent that waits for a submission on an open artifact concept page: it runs as long as the page is open. */
function isConceptWatcher(agentType) {
  return /^(?:devops:)?concept-watcher$/.test(String(agentType || ''));
}

/**
 * True when a launch is concept infrastructure rather than work: the bridge's Bash tasks or the
 * concept-watcher agent.
 * @param {object} input — the tool_use input (Bash `{ command, description }`, Agent `{ subagent_type }`)
 */
function isConceptInfra(input) {
  const i = input || {};
  if (isConceptWatcher(i.subagent_type)) return true;
  const text = [String(i.command || ''), String(i.description || '')];
  return text.some(t => CONCEPT_INFRA_RE.test(t));
}

/**
 * Dev-server launches and ready-line waits: they never exit by design, so as
 * background work they are not "pending" for the session title (#964).
 */
const DEV_SERVER_RE = new RegExp([
  '\\bng\\s+serve\\b',
  '\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:start|dev|serve)\\b',
  '\\bvite\\b',
  '\\bnext\\s+dev\\b',
  '\\bhttp\\.server\\b',
  '\\buntil\\b[^\\n]*\\b(?:ready|listening|Local:|compiled successfully)',
].join('|'), 'i');
/** A command that also builds or tests is real work, whatever else it starts. */
const REAL_WORK_RE = /\b(?:test|build|lint|tsc|vitest|jest|pytest|ship)\b/i;

/**
 * True when a Bash launch is a long-running dev server (or a wait on its ready
 * line) rather than work that finishes.
 * @param {object} input — the Bash tool_use input ({ command })
 */
function isDevServer(input) {
  const cmd = String((input || {}).command || '');
  return DEV_SERVER_RE.test(cmd) && !REAL_WORK_RE.test(cmd);
}

/** A ship subagent's launch label: "devops:do-ship", "ship" ... */
const SHIP_AGENT_NAME_RE = /^(?:devops:)?do-ship$|^ship (?:im subagenten|in subagent)|--delegated/i;

/**
 * Drops the delegated ship's OWN agent from a list of open names when the card
 * being rendered is a ship card: the pregate then runs inside that very
 * subagent, whose launch is still open in the parent's transcript (#807).
 * @param {string[]} names
 * @param {string} [variant]
 */
function withoutOwnShipAgent(names, variant) {
  if (!Array.isArray(names) || !/^ship/i.test(String(variant || ''))) return names;
  return names.filter(n => !SHIP_AGENT_NAME_RE.test(String(n)));
}

/** Max characters of a Bash command used as a fallback label. */
const COMMAND_LABEL_MAX = 40;
/** Max characters of any user-visible label. */
const LABEL_MAX = 48;

/**
 * `export const meta = { name: 'x' }` — a workflow script's own short name.
 * Anchored to the meta literal and window-bounded: a bare /name:/ would happily
 * match an agent label defined earlier in the same script.
 */
const META_NAME_RE = /export\s+const\s+meta\s*=\s*\{[\s\S]{0,400}?\bname\s*:\s*(['"`])([^'"`\n]{1,80})\1/;

/** Flatten a tool_result's content into searchable text. */
function resultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
}

/**
 * Make a label safe for every place it lands: an inline code span in the card,
 * the Stop hook `reason` Claude reads as instructions, and a double-quoted JSON
 * example. Structural characters are removed rather than escaped — a label is a
 * name, and no real agent type or workflow slug contains them.
 */
function sanitizeLabel(s) {
  return String(s == null ? '' : s)
    .split('')
    .map(ch => (ch.codePointAt(0) < 0x20 || ch.codePointAt(0) === 0x7f ? ' ' : ch))
    .join('')
    .replace(/[`|<>"\\]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, LABEL_MAX)
    .trim();
}

/**
 * A workflow's short name, in descending order of how well it identifies the
 * run to the user. Verified against real launches: the tool input carries
 * either an inline `script` (multi-KB source whose mandatory meta literal holds
 * the name) or a `scriptPath` of the shape `<name>-wf_<id>.js`; a saved
 * workflow is selected by `name`.
 *
 * @param {object} input — the Workflow tool_use input
 * @param {string} text — the launch tool_result, for the Summary fallback
 */
function workflowName(input, text) {
  const i = input || {};
  const saved = String(i.name || '').trim();
  if (saved) return saved;

  const m = String(i.script || '').match(META_NAME_RE);
  if (m) return m[2];

  const p = String(i.scriptPath || '').trim();
  if (p) {
    const base = p.split(/[\\/]/).pop()
      .replace(/\.[cm]?[jt]s$/, '')
      .replace(/-wf_[A-Za-z0-9_-]+$/, '');
    if (base) return base;
  }

  const s = String(text || '').match(WORKFLOW_SUMMARY_RE);
  return s ? s[1] : '';
}

/**
 * User-facing label for a launched item. Never the agent id — that is internal
 * harness metadata the user must not be shown.
 * @param {object} input — the tool_use input that launched it
 * @param {'agent'|'task'|'workflow'} kind
 * @param {string} [text] — the launch tool_result, used by the workflow fallback
 */
function labelFor(input, kind, text) {
  const i = input || {};
  if (kind === 'agent') {
    return sanitizeLabel(i.subagent_type || i.description || 'agent') || 'agent';
  }
  if (kind === 'workflow') {
    return sanitizeLabel(workflowName(i, text)) || 'workflow';
  }
  const desc = sanitizeLabel(i.description);
  if (desc) return desc;
  const cmd = sanitizeLabel(String(i.command || '').replace(/\s+/g, ' '));
  if (!cmd) return 'background command (no command recorded)';
  return cmd.length > COMMAND_LABEL_MAX ? cmd.slice(0, COMMAND_LABEL_MAX) + '…' : cmd;
}

/**
 * The text of a line that genuinely IS a task-notification, or '' when the line
 * merely quotes one.
 *
 * Real notifications arrive as queue-operation / attachment / system entries or
 * as a plain-string user message — never as the payload of a tool_result, and
 * never inside an assistant message. Measured over every local transcript: of
 * 5875 notification occurrences, the only ones inside tool_result or assistant
 * text were quotations (grep output, a model repeating one back).
 *
 * @param {string} line — one raw JSONL line known to contain the marker
 */
function notificationText(line) {
  let entry;
  // A truncated first line cannot be parsed — fall back to the raw text rather
  // than losing a real completion at the slice boundary.
  try { entry = JSON.parse(line); } catch { return line; }
  if (!entry || entry.type === 'assistant') return '';
  const content = entry.message && entry.message.content;
  if (!Array.isArray(content)) return line;
  const kept = content.filter(b => !(b && b.type === 'tool_result'));
  const text = JSON.stringify(kept);
  return text.includes('<task-notification>') ? text : '';
}

/**
 * The task a TaskStop result reports stopped, or '' when it stopped none.
 *
 * A stopped task gets no <task-notification>: of the 178 backgrounded Bash
 * tasks stopped in the local transcripts, 173 were followed by nothing at all,
 * so a task the scanner had opened stayed open for the rest of its session and
 * every later card was blocked. This result is the only record of the stop.
 * Shapes, from all 196 TaskStop calls there:
 *   stopped   {"message":"Successfully stopped task: <id> (<command>)","task_id":"<id>","task_type":"local_bash","command":"…"}
 *   unknown   <tool_use_error>No task found with ID: <id></tool_use_error>
 *   finished  <tool_use_error>Task <id> is not running (status: completed)</tool_use_error>
 * An error (is_error) stopped nothing, and every one named a task that was
 * already closed or never launched in that transcript — only the success
 * report ends a task. `task_type` is local_agent for an agent; its
 * notification follows anyway, so closing it here only comes first.
 *
 * The id comes from `task_id`, else from the sentence — which must OPEN the
 * report (announces()), as a launch announcement must open its result.
 *
 * @param {string} text — the TaskStop tool_result
 */
function stoppedTaskId(text) {
  let r = null;
  try { r = JSON.parse(text); } catch { /* plain text: the whole result is the report */ }
  const isObject = r !== null && typeof r === 'object';
  const report = isObject ? String(r.message || '') : text;
  if (!announces(report, TASK_STOP_MARKER)) return '';
  const m = report.match(TASK_STOP_ID_RE);
  const id = String((isObject && r.task_id) || (m && m[1]) || '');
  return ID_ONLY_RE.test(id) ? id : '';
}

/**
 * The in-process agent a SendMessage set running, or '' when it set none.
 *
 * The address cannot tell: `to` may name a subagent (by agentId or by name),
 * "main", or a peer Claude SESSION found through ListAgents — and a peer never
 * writes a <task-notification> into this transcript, so opening it left a
 * phantom "agent" that blocked every later Stop. The result can tell. Verified
 * against every SendMessage result in the local transcripts (135 sends, 50
 * sessions):
 *   resumed  {"success":true,"message":"Resuming agent …","resumedAgentId":"<id>","pin":{"id":"<id>",…}}
 *   running  {"success":true,"message":"Message queued for delivery to <id> …","pin":{"id":"<id>",…}}
 *   peer     {"success":true,"message":"… (another Claude session …) queued there …","msg_id":"…"}
 *   failed   <tool_use_error>Error: No such tool available: SendMessage …</tool_use_error>
 * A notification for exactly the pinned id followed every resumed or running
 * send whose session outlived the agent — also for agents launched in the
 * foreground, which this transcript never saw start. A peer send never got
 * one, and a failed send starts nothing. The pin holds the agentId even when
 * `to` was a name, so the open set is keyed by what the notification closes.
 *
 * A result in none of these shapes (a future harness format) falls back to the
 * address, but only to an agent this transcript launched: by its agentId or by
 * the `name` it was launched under.
 *
 * @param {string} text — the SendMessage tool_result
 * @param {object} input — the SendMessage tool_use input ({ to, message, … })
 * @param {Map<string, string>} launched — agentId or launch name → agentId
 */
function messagedAgentId(text, input, launched) {
  let r = null;
  try { r = JSON.parse(text); } catch { /* not JSON: an error, or a shape we do not know */ }
  if (r && typeof r === 'object') {
    if (r.success === false) return '';
    const pinned = String(r[AGENT_RESUME_MARKER] || (r.pin && r.pin.id) || '');
    if (pinned) return ID_ONLY_RE.test(pinned) ? pinned : '';
    if (r.msg_id) return '';
  } else if (text.includes('<tool_use_error>')) {
    return '';
  }
  const to = String((input && input.to) || '').trim();
  return launched.get(to) || launched.get(to.replace(ADDRESS_REF_RE, '')) || '';
}

/** Raw-line prefilter for an `api-request-blob` transcript entry. */
const API_REQUEST_BLOB_MARKER = '"api-request-blob"';

/** True when the JSONL line itself is an `api-request-blob` entry (not one quoting the word). */
function isApiRequestBlob(line) {
  try {
    const e = JSON.parse(line);
    return !!e && e.type === 'api-request-blob';
  } catch {
    return false;
  }
}

/**
 * Walk a JSONL transcript and return the background work still open at its end.
 *
 * @param {string} transcriptContent — raw JSONL (a tail slice is fine)
 * @param {{ skipTask?: (input: object) => boolean, times?: boolean }} [opts] — `skipTask` names
 *   further Bash launches the caller does not count (scripts/sessions-active.js:
 *   a wait on other sessions is not work); `times` adds `at` to every item.
 * @returns {Array<{ id: string, kind: 'agent'|'task'|'workflow', name: string }>}
 */
function scanOpenTasks(transcriptContent, opts) {
  const skipTask = opts && typeof opts.skipTask === 'function' ? opts.skipTask : null;
  if (!transcriptContent) return [];

  // Fast path for the overwhelming majority of turns: no launch or resume marker
  // anywhere in the slice means nothing can be open, so skip the per-line JSON
  // parsing.
  if (!transcriptContent.includes(AGENT_LAUNCH_MARKER) &&
      !transcriptContent.includes(BASH_LAUNCH_MARKER) &&
      !transcriptContent.includes(BASH_AUTO_BG_MARKER) &&
      !transcriptContent.includes(WORKFLOW_LAUNCH_MARKER) &&
      !transcriptContent.includes(AGENT_RESUME_MARKER)) {
    return [];
  }

  /** toolu_* → the tool_use that produced it, so a launch result can be named. */
  const launchers = new Map();
  /** id → { kind, name } for everything currently open, insertion-ordered. */
  const open = new Map();
  /** id → name, kept across completions so a resume can recover the label
   *  instead of falling back to the id (which must never reach the user). */
  const known = new Map();
  /** agentId, and the `name` an agent was launched under → agentId: the
   *  addresses a SendMessage can reach an agent THIS transcript launched by. */
  const launched = new Map();
  /** toolu_* of a SendMessage → the line it was issued on. */
  const sentAt = new Map();
  /** id → the line of its latest end: a notification or a TaskStop report. */
  const closedAt = new Map();

  for (const [seq, raw] of transcriptContent.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;

    // An `api-request-blob` entry is a later copy of messages already written
    // (the request body sent to the API): no timestamp, and it would replay a
    // launch with `at` 0 — or an old notification after a resume re-opened the
    // agent. Every notification it carries is also on its own line (checked on
    // 200 local transcripts, 507 copied notifications, none only in a blob).
    if (line.includes(API_REQUEST_BLOB_MARKER) && isApiRequestBlob(line)) continue;

    // A task-notification can arrive wrapped in several entry shapes
    // (queue-operation, attachment, user message). Match the raw line — the
    // marker is distinctive enough and survives every wrapper — but only once
    // the line is confirmed to BE a notification rather than to quote one.
    if (line.includes('<task-notification>')) {
      const notif = notificationText(line);
      if (notif) {
        TASK_NOTIFICATION_RE.lastIndex = 0;
        let m;
        while ((m = TASK_NOTIFICATION_RE.exec(notif)) !== null) {
          open.delete(m[1]);
          closedAt.set(m[1], seq);
        }
        // A real notification carries nothing else we care about.
        continue;
      }
      // Only quoted: keep going — the same line is an ordinary transcript entry
      // whose tool calls still have to be scanned.
    }

    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    /** When this entry was written — the launch time of whatever it opens. */
    const at = Date.parse(entry.timestamp) || 0;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;

      if (block.type === 'tool_use') {
        if (block.id) launchers.set(block.id, block);
        if (block.id && block.name === 'SendMessage') sentAt.set(block.id, seq);
        continue;
      }

      if (block.type !== 'tool_result') continue;
      const text = resultText(block);
      if (!text) continue;
      const launcher = launchers.get(block.tool_use_id);
      const input = launcher && launcher.input;

      // A task ended with TaskStop is over, though no notification will ever
      // say so. Only TaskStop's own success report counts — see stoppedTaskId().
      if (launcher && STOP_TOOLS.has(launcher.name)) {
        const id = block.is_error ? '' : stoppedTaskId(text);
        if (id) {
          open.delete(id);
          closedAt.set(id, seq);
        }
        continue;
      }

      // A SendMessage that set an in-process agent running re-opens it: the
      // harness notifies again when it stops, so a prior completion must not
      // stick. The result decides, never the address — see messagedAgentId().
      if (launcher && launcher.name === 'SendMessage') {
        const id = block.is_error ? '' : messagedAgentId(text, input, launched);
        // A notification can land between a call and its result (about 1 % of
        // all results locally: whatever arrives while the call runs). One for
        // this agent after the send means the run the send started has stopped.
        const stoppedSinceSend = closedAt.has(id) && closedAt.get(id) > sentAt.get(block.tool_use_id);
        // Never label with the id — recover the launch name, else stay generic.
        if (id && !stoppedSinceSend && !open.has(id)) {
          open.set(id, { kind: 'agent', name: known.get(id) || 'agent', at });
        }
        continue;
      }

      if (announces(text, AGENT_LAUNCH_MARKER) && canLaunch(launcher, 'agent')) {
        const m = text.match(AGENT_ID_RE);
        if (m && !isConceptWatcher(input && input.subagent_type)) {
          const name = labelFor(input, 'agent');
          known.set(m[1], name);
          launched.set(m[1], m[1]);
          // Latest wins, as it does for the harness when a name is reused.
          if (input && typeof input.name === 'string' && input.name.trim()) {
            launched.set(input.name.trim(), m[1]);
          }
          open.set(m[1], { kind: 'agent', name, at });
        }
        continue;
      }
      const wf = canLaunch(launcher, 'workflow')
        && announces(text, WORKFLOW_LAUNCH_MARKER) && text.match(WORKFLOW_BG_RE);
      if (wf) {
        const name = labelFor(input, 'workflow', text);
        known.set(wf[1], name);
        open.set(wf[1], { kind: 'workflow', name, at });
        continue;
      }
      const taskId = canLaunch(launcher, 'task') ? announcedTaskId(text) : '';
      if (taskId) {
        // Concept bridge plumbing (server / pulser / waker) runs for the whole
        // concept session and yields no result — it is never "still running work".
        // A dev server (or a wait on its ready line) never exits by design (#964).
        if (isConceptInfra(input) || isDevServer(input) || (skipTask && skipTask(input || {}))) continue;
        // A task starts and ends once, and its end can be written first: a
        // command that finishes just as the timeout moves it to the background
        // has its notification enqueued between the call and this result (27
        // of the 859 moved commands locally). An end on record means it is over.
        if (closedAt.has(taskId)) continue;
        const name = labelFor(input, 'task');
        known.set(taskId, name);
        open.set(taskId, { kind: 'task', name, at });
      }
    }
  }

  // `times` adds each item's launch time (`at`, 0 = unknown): work launched before
  // its process started died with the old process, whatever the transcript says.
  if (opts && opts.times) return [...open.entries()].map(([id, v]) => ({ id, kind: v.kind, name: v.name, at: v.at || 0 }));
  return [...open.entries()].map(([id, v]) => ({ id, kind: v.kind, name: v.name }));
}

/** `background_tasks[].type` of the Stop payload → the kind scanOpenTasks reports. Others (monitor, MCP task, cloud session) are waits, not work. */
const PAYLOAD_TASK_KINDS = { shell: 'task', subagent: 'agent', workflow: 'workflow', teammate: 'agent' };

/**
 * The still-running work the Stop payload itself lists (`background_tasks`, documented at
 * https://code.claude.com/docs/en/hooks#stop-input — newer Claude Code only), in the shape
 * scanOpenTasks returns. Additive: an older Claude Code sends no field, so the transcript
 * scan stays the base and this only adds tasks it did not see (by id). Same filters as the
 * scan: concept plumbing and dev servers are not work. Never throws.
 * @param {*} backgroundTasks — the payload's `background_tasks`
 * @returns {Array<{ id: string, kind: 'agent'|'task'|'workflow', name: string }>}
 */
function payloadOpenTasks(backgroundTasks) {
  if (!Array.isArray(backgroundTasks)) return [];
  const out = [];
  for (const t of backgroundTasks) {
    if (!t || typeof t !== 'object') continue;
    const kind = PAYLOAD_TASK_KINDS[t.type];
    if (!kind || String(t.status || '').toLowerCase() !== 'running') continue;
    const id = typeof t.id === 'string' && ID_ONLY_RE.test(t.id) ? t.id : '';
    if (!id) continue;
    const input = { command: t.command, description: t.description };
    if (kind === 'agent' && isConceptWatcher(t.agent_type)) continue;
    if (kind === 'task' && (isConceptInfra(input) || isDevServer(input))) continue;
    const base = kind === 'agent' ? { subagent_type: t.agent_type, description: t.description }
      : kind === 'workflow' ? { name: t.name } : input;
    out.push({ id, kind, name: labelFor(base, kind, '') });
  }
  return out;
}

/**
 * `open` plus the payload's running tasks the transcript scan did not find (by id).
 * @param {Array<{ id: string }>} open
 * @param {*} backgroundTasks
 */
function withPayloadTasks(open, backgroundTasks) {
  const seen = new Set((open || []).map(t => t && t.id));
  return [...(open || []), ...payloadOpenTasks(backgroundTasks).filter(t => !seen.has(t.id))];
}

/** Chunk size when the whole transcript has to be streamed. */
const FULL_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
/** A tool_use line of a tool that can launch, resume or stop background work. */
const RELEVANT_TOOL_USE_RE =
  /"name"\s*:\s*"(?:Agent|Task|Skill|Workflow|Bash|PowerShell|TaskStop|SendMessage)"/;

/** True when a raw JSONL line can matter to scanOpenTasks. */
function isRelevantLine(line) {
  if (line.includes('<task-notification>') || line.includes(TASK_STOP_MARKER)
      || line.includes(AGENT_LAUNCH_MARKER) || line.includes(BASH_LAUNCH_MARKER)
      || line.includes(BASH_AUTO_BG_MARKER) || line.includes(WORKFLOW_LAUNCH_MARKER)
      || line.includes(AGENT_RESUME_MARKER)) return true;
  return line.includes('"tool_use"') && RELEVANT_TOOL_USE_RE.test(line);
}

/**
 * The background work still open in a transcript FILE, however long the session.
 *
 * A tail slice misses a launch older than the slice: the agent is still running
 * but its start is not visible, so the card gate says "no background task is
 * open" and the Stop hook asks for no `pending` names. When the file is larger
 * than the tail, the whole file is streamed in chunks and reduced to the lines
 * that can matter (launch/notification/stop markers and the tool_use lines that
 * name the launcher), then scanned chronologically as usual. A file that fits in
 * the tail is scanned directly (fast path).
 *
 * @param {string} transcriptPath
 * @param {number} tailBytes — the fast-path slice size
 * @param {{ skipTask?: (input: object) => boolean }} [opts] — see scanOpenTasks
 * @returns {Array<{ id: string, kind: string, name: string }>}
 */
function scanOpenTasksInFile(transcriptPath, tailBytes, opts) {
  if (!transcriptPath) return [];
  let fd;
  try {
    const size = fs.statSync(transcriptPath).size;
    fd = fs.openSync(transcriptPath, 'r');
    if (size <= tailBytes) {
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 0);
      return scanOpenTasks(buf.toString('utf8'), opts);
    }
    const kept = [];
    const chunk = Buffer.alloc(FULL_SCAN_CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let pos = 0;
    const take = lines => { for (const l of lines) if (l && isRelevantLine(l)) kept.push(l); };
    while (pos < size) {
      const n = fs.readSync(fd, chunk, 0, FULL_SCAN_CHUNK_BYTES, pos);
      if (n <= 0) break;
      pos += n;
      const data = Buffer.concat([carry, chunk.subarray(0, n)]);
      const cut = data.lastIndexOf(10);
      if (cut < 0) { carry = data; continue; }
      take(data.subarray(0, cut).toString('utf8').split('\n'));
      carry = data.subarray(cut + 1);
    }
    take(carry.toString('utf8').split('\n'));
    return scanOpenTasks(kept.join('\n'), opts);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * The names of the open items, id-free — safe to put in a hook reason or any
 * other text Claude may echo. Deduplicated, order preserved.
 * @param {Array<{kind: string, name: string}>} openTasks
 * @returns {string[]}
 */
function openTaskNames(openTasks) {
  const seen = new Set();
  const out = [];
  for (const t of openTasks || []) {
    const name = (t && t.name) || '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** One <task-notification> block, and the fields read from it. */
const NOTIFICATION_BLOCK_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
// Own copy for matchAll(), which starts at the lastIndex the regex carries —
// TASK_NOTIFICATION_RE is shared with scanOpenTasks' exec() loop.
const NOTIFICATION_ID_RE = /<task-id>\s*([A-Za-z0-9_-]+)\s*<\/task-id>/g;
const NOTIFICATION_STATUS_RE = /<status>([^<]*)<\/status>/;
const NOTIFICATION_SUMMARY_RE = /<summary>([\s\S]*?)<\/summary>/;
const NOTIFICATION_OUTPUT_RE = /<output-file>([^<]*)<\/output-file>/;

/** The trimmed first capture of `re` in `text`, or ''. */
function fieldOf(text, re) {
  const m = text.match(re);
  return m ? m[1].trim() : '';
}

/**
 * The strings of a parsed transcript entry that carry a notification — decoded,
 * so an <output-file> path keeps single backslashes. A tool_result payload is
 * skipped, as in notificationText().
 * @param {*} value — a parsed entry, or any value inside one
 * @param {string[]} out
 */
function notificationStrings(value, out) {
  if (typeof value === 'string') {
    if (value.includes('<task-notification>')) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) notificationStrings(v, out);
  } else if (value && typeof value === 'object' && value.type !== 'tool_result') {
    for (const v of Object.values(value)) notificationStrings(v, out);
  }
  return out;
}

/**
 * How each background task ENDED, read from the notifications in a transcript:
 * task id → { status, summary, outputFile }. For a background Bash task,
 * verified against 1,500+ notifications in the local transcripts:
 *   completed   <summary>Background command "…" completed (exit code 0)</summary>
 *   failed      <summary>Background command "…" failed with exit code 1</summary>
 *   killed · stopped — the task produced no result
 * plus the <output-file> the command wrote to. Same guard as scanOpenTasks — a
 * line counts only when it IS a notification (notificationText()) — and the
 * latest one for an id wins. A block naming several ids (the orphan summary a
 * resumed session writes) ends each of them. A task ended with TaskStop gets
 * no notification: it is absent.
 *
 * @param {string} transcriptContent — raw JSONL (a tail slice is fine)
 * @returns {Map<string, { status: string, summary: string, outputFile: string }>}
 */
function taskEnds(transcriptContent) {
  const ends = new Map();
  if (!transcriptContent || !transcriptContent.includes('<task-notification>')) return ends;
  for (const raw of transcriptContent.split('\n')) {
    const line = raw.trim();
    if (!line.includes('<task-notification>') || !notificationText(line)) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const text of notificationStrings(entry, [])) {
      for (const [, body] of text.matchAll(NOTIFICATION_BLOCK_RE)) {
        const end = {
          status: fieldOf(body, NOTIFICATION_STATUS_RE),
          summary: fieldOf(body, NOTIFICATION_SUMMARY_RE),
          outputFile: fieldOf(body, NOTIFICATION_OUTPUT_RE),
        };
        for (const [, id] of body.matchAll(NOTIFICATION_ID_RE)) ends.set(id, end);
      }
    }
  }
  return ends;
}

const { scanLinkedSessions, scanLinkedSessionsInFile } = require('./side-sessions');

module.exports = {
  // Marked side sessions (lib/side-sessions.js): their own class, never in scanOpenTasks.
  scanLinkedSessions,
  scanLinkedSessionsInFile,
  AGENT_LAUNCH_MARKER,
  BASH_LAUNCH_MARKER,
  BASH_AUTO_BG_MARKER,
  WORKFLOW_LAUNCH_MARKER,
  LAUNCH_TOOLS,
  canLaunch,
  announces,
  announcedTaskId,
  responseTaskId,
  isEmptyResponse,
  isBackgroundCall,
  responseLaunch,
  isConceptInfra,
  isConceptWatcher,
  isDevServer,
  scanOpenTasks,
  payloadOpenTasks,
  withPayloadTasks,
  scanOpenTasksInFile,
  openTaskNames,
  taskEnds,
  labelFor,
  withoutOwnShipAgent,
  sanitizeLabel,
};
