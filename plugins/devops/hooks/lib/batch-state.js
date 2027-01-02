/**
 * @module batch-state
 * @version 0.9.0
 * @description State and classification for the `/do-batch` collect mode.
 *
 * Collect mode batches user prompts into `.claude/batch.md` instead of acting
 * on them, until the user fires the merge with an execute marker.
 *
 * Storage is deliberately a PROJECT file, not `os.tmpdir()`:
 *   - survives crash, reboot and `/clear` (which mints a new session_id and
 *     would orphan a session-scoped temp file)
 *   - is readable/editable in the editor, and fillable without Claude running
 *   - avoids the glob fallback in `session-id.js`, which can hand back another
 *     window's file — harmless for advisory state, unacceptable for a mode flag
 *
 * Spec: docs/superpowers/specs/2026-08-16-claude-batch-design.md
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { projectClaudeDir, stateClaudeDir } = require('./project-root');
const { parseOpenUrlPrompt } = require('./open-url');
const { SIDE_SESSION_TURN_PATTERN, AGENT_MESSAGE_TURN_PATTERN } = require('./side-sessions');

/**
 * First characters the harness claims before a prompt exists.
 *
 * A prompt starting with one of these never arrives at UserPromptSubmit as a
 * prompt at all, so a marker built on them can never fire the merge:
 *   `!` → bash mode, the line runs as a shell command
 *   `/` → slash command, expanded into a different payload
 *   `#` → memory capture, appended to CLAUDE.md
 *   `@` → file mention, expanded into file content (also an ATTACHMENT_PATTERN)
 *
 * The failure is silent and total: collection keeps swallowing prompts while the
 * one escape the user was told about does nothing. Hence a hard reject, not a
 * warning.
 */
const HARNESS_RESERVED_PREFIXES = ['!', '/', '#', '@'];

const DEFAULTS = {
  // A plain word, not a symbol: easier to type than `>>` (user decision). `!` is
  // unusable regardless, see HARNESS_RESERVED_PREFIXES.
  marker: 'go',
  inactivityMinutes: 10,
  // Failsafe bounds — either one deactivates collection on its own, so a bug in
  // marker comparison can never lock the user out of their own session.
  expiryHours: 8,
  maxNotes: 100,
};

/**
 * The execute marker is fixed: the word "go" as the first word of the prompt,
 * in any language. It is not configurable; a stored or pinned marker of any
 * other value is migrated to it (`loadConfig`) or ignored (`effectiveMarker`).
 */

/**
 * Machine-prompt patterns. Prompts matching these are NEVER collected.
 *
 * Deliberately re-declared instead of imported from
 * `user-prompt-submit/prompt.flow.silent-turn.js`: that module registers
 * `process.stdin` listeners at load time, so requiring it from inside another
 * hook that reads stdin would fight over the stream.
 *
 * The AUTONOMOUS_* entries are ADDITIONS — they do not match silent-turn's
 * patterns. Without them an AFK `/do-run backlog` or `/do-run autonomous` resume
 * would be swallowed into the queue and the night run would never start.
 */
const MACHINE_PATTERNS = [
  /^\s*silent\s*:/i,
  /^\s*silently\s+(?:run|service|post|get|curl|fetch|heartbeat|keep|check|trigger|update|sync|reset|tick|reload|shutdown|execute|poll|invoke|call)\b/i,
  /^\s*run\s+silently\b/i,
  /<<autonomous-loop(-dynamic)?>>/i,
  /^\s*AUTONOMOUS_AUTOSTART\s*:/i,
  /^\s*AUTONOMOUS_RESUME\s*:/i,
  /^\s*RUN_BACKLOG_AUTOSTART\s*:/i,
  /^\s*BURN_(?:AUTOSTART|RESUME|TICK)\s*:/i, // the crons of a burn (modes/burn.md)
  /^\s*QUEUE_RESUME\s*:/i, // the wake-up of a cloud run (scripts/task-queue.js)
  // Copies of prompt.flow.silent-turn's SCHEDULED_TASK_PATTERN and
  // MACHINE_TURN_PATTERN (parity test in batch-state.test.js). Without them a
  // background agent's completion notice was collected as a note — blocked,
  // so the session never learned the agent finished — and with the mode off a
  // notice quoting "/do-batch …" drew the activation guard (AUD-051).
  /^\s*<scheduled-task\b/i,
  /^\s*\[SYSTEM NOTIFICATION|<task-notification>|<channel\s+source=|^\s*<cross-session-message\b|^\s*(?:concept\s+)?read-?back check\b/i,
  // A prompt made only of side-session notes (lib/side-sessions.js) — shared, no drift.
  SIDE_SESSION_TURN_PATTERN,
  AGENT_MESSAGE_TURN_PATTERN, // a subagent's hand-back; one that mentions "collect mode" started it (2026-12-27)
];

/**
 * Attachment indicators. A blocked prompt is ERASED from the UI, so a collected
 * screenshot is unrecoverable and an expanded @file would dump whole files into
 * the queue — inverting the saving the mode exists for. Both pass through.
 */
const ATTACHMENT_PATTERNS = [
  /\[Image\s*#?\d*\]/i,
  /\[Pasted text\s*#?\d*/i,
  // @path/to/file.ext — the harness expands these into the prompt
  /(^|\s)@[\p{L}\p{M}\p{N}_.\-/\\]+\.[A-Za-z0-9]{1,8}(\s|$)/u, // any script: @docs/übersicht.md
];

/**
 * Phrases that turn an ordinary prompt into a do-batch invocation.
 *
 * Mirrors the skill's own trigger list. Used ONLY to recognise an activating
 * prompt while the mode is still OFF — never to decide collect vs. execute.
 */
const ACTIVATION_PATTERNS = [
  /sammel[-\s]?modus/i,
  /collect[-\s]?mode/i,
  /batch[-\s]?mode/i,
  /erstmal\s+sammeln/i,
  /nicht\s+sofort\s+umsetzen/i,
];

/**
 * Triggers that ARE the request, not just the mode's name. "Erstmal sammeln"
 * cannot be said about the mode without asking for it, so these need no
 * separate on-word.
 */
const SELF_ACTIVATING_PATTERNS = [
  /erstmal\s+sammeln/i,
  /nicht\s+sofort\s+umsetzen/i,
];

/**
 * Words that turn a mention of the mode into a request to switch it on.
 *
 * Naming the mode is not asking for it: "wir sollten den Sammelmodus
 * dokumentieren" is prose, "Sammelmodus an" is an invocation. Requiring one of
 * these in the SAME clause as the trigger is what separates the two.
 */
const ACTIVATION_INTENT = /\b(an|on|start\w*|aktivier\w*|ein|los|bitte)\b/i;

/** Clause boundaries — an intent word two sentences away is not this clause. */
const CLAUSE_BOUNDARIES = ['.', ',', ';', ':', '!', '?', '\n'];

/**
 * The clause `index` sits in — the text between the nearest clause boundaries
 * on either side.
 * @param {string} s
 * @param {number} index
 */
function clauseAround(s, index) {
  let start = 0;
  let end = s.length;
  for (const c of CLAUSE_BOUNDARIES) {
    const before = s.lastIndexOf(c, index);
    if (before !== -1 && before + 1 > start) start = before + 1;
    const after = s.indexOf(c, index);
    if (after !== -1 && after < end) end = after;
  }
  return s.slice(start, end);
}

/** Words that are pure routing (Step 1 of the skill), never note content. */
const ROUTE_WORDS = /\b(on|an|start|off|aus|stop|go|los|merge|status|bitte|mal|jetzt)\b/gi;

/**
 * Below this many characters of residue, an invocation is "activation only" —
 * `/do-batch on` and friends. Above it the user typed work into the very
 * prompt that turns collection on, and that work must be filed as a note
 * instead of executed.
 */
const ACTIVATION_CONTENT_MIN = 12;

// ── paths ──────────────────────────────────────────────────────────────────

function configPath() {
  return path.join(os.homedir(), '.claude', 'claude-batch.json');
}

/** Anchored at the git work-tree root, never the raw cwd — see project-root.js. */
function claudeDir(cwd) {
  return projectClaudeDir(cwd);
}

function notesPath(cwd)    { return path.join(claudeDir(cwd), 'batch.md'); }
function modePath(cwd)     { return path.join(claudeDir(cwd), 'batch-mode.json'); }
/** Dedicated user-activity clock. Must NOT be the notes file's mtime: machine
 *  prompts touch the session every minute, so a clock hanging off general
 *  activity would never reach the inactivity threshold. */
function activityPath(cwd) { return path.join(stateClaudeDir(cwd), 'batch-activity'); }
function lockPath(cwd)     { return path.join(claudeDir(cwd), 'batch-watchdog.lock'); }

// ── config ─────────────────────────────────────────────────────────────────

/**
 * Config. The marker is always `DEFAULTS.marker`: whatever an older config
 * stored (`sofort`, `>>`, a custom phrase) migrates to `go` on read and is
 * persisted once, so the file never keeps an old value alive.
 *
 * @returns {{marker:string,inactivityMinutes:number,expiryHours:number,maxNotes:number}}
 */
function loadConfig() {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (parsed && typeof parsed === 'object') raw = parsed;
  } catch { /* missing or corrupt — defaults below */ }
  const cfg = { ...DEFAULTS, ...raw };
  delete cfg.markerFallback;
  if ('marker' in raw && raw.marker !== DEFAULTS.marker) {
    try {
      fs.writeFileSync(configPath(), JSON.stringify({ ...raw, marker: DEFAULTS.marker }, null, 2) + '\n', 'utf8');
    } catch { /* read-only config — the in-memory migration still applies */ }
  }
  cfg.marker = DEFAULTS.marker;
  return cfg;
}

function saveConfig(cfg) {
  const incoming = { ...(cfg || {}) };
  const merged = { ...loadConfig(), ...incoming, marker: DEFAULTS.marker };
  delete merged.markerFallback;
  const dir = path.dirname(configPath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return merged;
}

// ── mode ───────────────────────────────────────────────────────────────────

/** Raw mode record, or null when collect mode was never activated here. */
function readMode(cwd) {
  try {
    const raw = JSON.parse(fs.readFileSync(modePath(cwd), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Is collect mode active AND within its failsafe bounds?
 * @param {string} cwd
 * @param {number} [now] epoch ms — injectable for tests
 */
function isModeActive(cwd, now) {
  const mode = readMode(cwd);
  if (!mode || mode.active !== true) return false;
  const t = typeof now === 'number' ? now : Date.now();
  if (mode.expiresAt && t >= Date.parse(mode.expiresAt)) return false;
  if (mode.maxNotes && countNotes(cwd) >= mode.maxNotes) return false;
  return true;
}

/**
 * Why is the mode not active, given that a mode file exists? Lets the skill
 * explain an auto-deactivation instead of silently resuming normal prompts.
 * @returns {'expired'|'full'|null}
 */
function expiryReason(cwd, now) {
  const mode = readMode(cwd);
  if (!mode || mode.active !== true) return null;
  const t = typeof now === 'number' ? now : Date.now();
  if (mode.expiresAt && t >= Date.parse(mode.expiresAt)) return 'expired';
  if (mode.maxNotes && countNotes(cwd) >= mode.maxNotes) return 'full';
  return null;
}

// ── whose queue (#841, #1492) ──────────────────────────────────────────────
// Two sessions in one folder share the file, not the notes: each note carries the session that wrote it, and the mode
// record lists the sessions that collect (`sessions`) and those that have fired while another still collects (`left`).
// A session whose process has ended owns nothing any more: its notes go to whoever fires next, as before.

const sessionTag = (id) => (typeof id === 'string' ? id.replace(/[^\w-]/g, '') : '');

/** The session of a shell command Claude runs; the skill's `node -e` calls pass no id. */
const envSession = () => process.env.CLAUDE_CODE_SESSION_ID || '';

const sessionAlive = (id) => { try { return require('./process-start').processStartOf(id) > 0; } catch { return false; } };

/** The sessions the mode record names as collecting. */
function members(mode) {
  const list = Array.isArray(mode && mode.sessions) ? mode.sessions : [mode && mode.sessionId];
  return list.filter((s) => typeof s === 'string' && s);
}

const leftIds = (mode) => (Array.isArray(mode && mode.left) ? mode.left.filter((s) => typeof s === 'string') : []);

/** Has this session fired or switched off while another one goes on collecting? */
function hasLeft(cwd, sessionId) {
  return Boolean(sessionId) && leftIds(readMode(cwd)).includes(sessionId);
}

/** Is collect mode on FOR THIS SESSION? `text`: a `/do-batch` call that arms it again counts as on. */
function isCollecting(cwd, sessionId, text = '', now) {
  if (!isModeActive(cwd, now)) return false;
  if (!hasLeft(cwd, sessionId)) return true;
  const inv = text ? parseBatchCommand(text) : null;
  return Boolean(inv && REARM_ROUTES.has(inv.route));
}

/**
 * The notes this session may merge (its own, unmarked ones, those of ended sessions) and the ones of other live sessions.
 * Without a session id every note counts as its own.
 * @returns {{mine:{at:string,text:string,session?:string}[], others:{at:string,text:string,session?:string}[]}}
 */
function splitNotes(cwd, sessionId, { alive = sessionAlive, notes = readNotes(cwd) } = {}) {
  const me = sessionTag(sessionId);
  const seen = new Map();
  const lives = (id) => { if (!seen.has(id)) seen.set(id, Boolean(alive(id))); return seen.get(id); };
  const mine = [];
  const others = [];
  for (const n of notes) (me && n.session && n.session !== me && lives(n.session) ? others : mine).push(n);
  return { mine, others };
}

/** How many notes this session would merge. */
const countOwnNotes = (cwd, sessionId, opts) => splitNotes(cwd, sessionId, opts).mine.length;

const noteChunk = (n) => `\n<!-- ${n.at}${n.session ? ` s:${n.session}` : ''} -->\n${n.text}\n`;

/** `/do-batch go` in a session without notes of its own takes the others' on purpose: from now on they are its own. */
function adoptNotes(cwd, sessionId) {
  const me = sessionTag(sessionId);
  if (!me || !countNotes(cwd)) return;
  // Moved aside, read there, then appended: a note another session files meanwhile is in one of the two files.
  const tmp = `${notesPath(cwd)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`; // pid alone: dispatch/lanes.js would queue every hook behind this file
  fs.renameSync(notesPath(cwd), tmp);
  const raw = readText(tmp);
  fs.appendFileSync(notesPath(cwd), preambleOf(raw) + parseNotes(raw).map((n) => noteChunk({ ...n, session: me })).join(''), 'utf8');
  fs.unlinkSync(tmp);
}

function activate(cwd, opts = {}) {
  const cfg = loadConfig();
  const startedAt = opts.startedAt ? new Date(opts.startedAt) : new Date();
  const hours = opts.expiryHours ?? cfg.expiryHours;
  const mode = {
    active: true,
    startedAt: startedAt.toISOString(),
    expiresAt: new Date(startedAt.getTime() + hours * 3600_000).toISOString(),
    maxNotes: opts.maxNotes ?? cfg.maxNotes,
    marker: DEFAULTS.marker,
  };
  // The collecting session (#841). Optional: the skill activates from a shell
  // that has no session id, so the hook stamps it on the first prompt it sees
  // (`claimMode`).
  if (typeof opts.sessionId === 'string' && opts.sessionId) { mode.sessionId = opts.sessionId; mode.sessions = [opts.sessionId]; }
  fs.mkdirSync(claudeDir(cwd), { recursive: true });
  fs.writeFileSync(modePath(cwd), JSON.stringify(mode, null, 2) + '\n', 'utf8');
  return mode;
}

/**
 * Does the collection belong to ANOTHER session than `sessionId`? (#841)
 *
 * Notes and mode file are project-scoped, so a session that never collected
 * anything inherits whatever an earlier session left behind. Only a mode
 * record that names DIFFERENT sessions counts as foreign, and only for a
 * session that has no note of its own in the queue (#1492). A legacy
 * `batch-mode.json` (no `sessionId`), a missing mode file and a prompt without
 * a session id are all "not foreign": nothing proves the notes are somebody
 * else's, and the old guarantee (an expired mode must not strand its notes)
 * is the safe side — a stale merge is recoverable, a swallowed queue is not.
 */
function isForeignSession(cwd, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const names = members(readMode(cwd));
  if (!names.length || names.includes(sessionId)) return false;
  return !readNotes(cwd).some((n) => n.session === sessionTag(sessionId));
}

/**
 * Record `sessionId` as a collecting session, beside the others that still
 * live. An ended one drops out, so a `/clear` (new session_id, mode still
 * active) carries the queue over instead of orphaning it. No-op without a mode file.
 * @returns {boolean} true when the file changed
 */
function claimMode(cwd, sessionId, { alive = sessionAlive } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const mode = readMode(cwd);
  if (!mode) return false;
  const next = { ...mode, sessionId, sessions: [...members(mode).filter((s) => s !== sessionId && alive(s)), sessionId] };
  const left = leftIds(mode).filter((s) => s !== sessionId);
  if (left.length) next.left = left; else delete next.left;
  if (JSON.stringify(next) === JSON.stringify(mode)) return false;
  try {
    fs.writeFileSync(modePath(cwd), JSON.stringify(next, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * A note holds only what the person typed: every `<system-reminder>…</system-reminder>` block the harness put into the
 * prompt text (leading or embedded, also in its HTML-escaped form `&lt;system-reminder>`) is cut out, then the text is
 * trimmed. Shared by the mod's writer (scripts/batch-note.js) and the classic collect hook; attachment lines
 * (`[Anhang]`, `[Anhang-Datei]`) are not touched, and the execute-marker path never calls it.
 */
// An unterminated <system-reminder> is left as it is: it may be the person's own text.
const HARNESS_BLOCK =/(?:<|&lt;)system-reminder(?:>|&gt;)[\s\S]*?(?:<|&lt;)\/system-reminder(?:>|&gt;)/gi;
function stripHarnessBlocks(text) {
  return typeof text === 'string' ? text.replace(HARNESS_BLOCK, '').trim() : '';
}

/**
 * End collection for this session. The mode itself ends with the last live session that collects.
 * @returns {boolean} true when it stays armed for another session
 */
function deactivate(cwd, { sessionId = envSession(), alive = sessionAlive } = {}) {
  const mode = sessionId ? readMode(cwd) : null;
  const others = members(mode).filter((s) => s !== sessionId && alive(s));
  if (others.length) {
    const next = { ...mode, sessionId: others[others.length - 1], sessions: others, left: [...leftIds(mode).filter((s) => s !== sessionId), sessionId] };
    try { fs.writeFileSync(modePath(cwd), JSON.stringify(next, null, 2) + '\n', 'utf8'); return true; } catch { /* off for everyone is the safe side */ }
  }
  try { fs.unlinkSync(modePath(cwd)); } catch { /* already gone */ }
  return false;
}

// ── notes ──────────────────────────────────────────────────────────────────

const NOTES_HEADER = '# do-batch notes\n\nCollected prompts, newest last. Edit freely — the merge reads this file.\n';

/** A note's head line: its time and, since #1492, the session that wrote it. */
const NOTE_HEAD = '<!--\\s*(\\d{4}-\\d{2}-\\d{2}T[^\\s>]*?)(?:\\s+s:([\\w-]+))?\\s*-->';
const NOTE_RE = new RegExp(`${NOTE_HEAD}\\n([\\s\\S]*?)(?=\\n${NOTE_HEAD}\\n|$)`, 'g');
const NEXT_HEAD_RE = new RegExp(`\\r?\\n${NOTE_HEAD}\\r?\\n`);

/**
 * Append one note. Uses appendFileSync, never read-modify-write: the optional
 * compaction child rewrites the file, and a read-modify-write here would lose
 * whichever side held the stale snapshot.
 * @returns {number} note count after the append: with `sessionId` the notes that session would merge, else all
 */
function appendNote(cwd, text, when, { sessionId } = {}) {
  const stamp = (when ? new Date(when) : new Date()).toISOString();
  fs.mkdirSync(claudeDir(cwd), { recursive: true });
  const file = notesPath(cwd);
  const header = fs.existsSync(file) ? '' : NOTES_HEADER;
  fs.appendFileSync(file, header + noteChunk({ at: stamp, session: sessionTag(sessionId), text: String(text).trim() }), 'utf8');
  return countOwnNotes(cwd, sessionId);
}

/**
 * Parsed notes in collection order.
 *
 * Line endings are normalised before parsing. The file header invites manual
 * editing, and every Windows editor rewrites it CRLF on save — a CRLF
 * separator after `-->`
 * separator matches nothing, so the whole queue would read as EMPTY and the
 * merge would fire on zero notes with no error anywhere.
 *
 * @returns {{at:string,text:string,session?:string}[]}
 */
function readNotes(cwd) {
  try { return parseNotes(readText(notesPath(cwd))); } catch { return []; }
}

const readText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');

/** What stands above the first note: the header and whatever a person wrote under it ("Edit freely"). */
function preambleOf(raw) {
  const first = raw.search(new RegExp(`^${NOTE_HEAD}$`, 'm'));
  return (first < 0 ? raw : raw.slice(0, first)).replace(/\n+$/, '\n') || NOTES_HEADER;
}

function parseNotes(raw) {
  const out = [];
  // The separator is a DATE stamp, not any one-word comment: a note quoting
  // `<!-- todo -->` on its own line used to split into two notes (AUD-C056).
  for (const m of raw.matchAll(NOTE_RE)) {
    const text = m[3].trim();
    if (text) out.push({ at: m[1], text, ...(m[2] ? { session: m[2] } : {}) });
  }
  return out;
}

/** The project folder every thread of a Claude Project shares; it outlives the container. */
const SHARED_DIR = process.env.DEVOPS_BATCH_SHARED_DIR || process.env.DEVOPS_PROJECT_FILES || '/mnt/project-files';

const repoName = (cwd) => path.basename(path.dirname(claudeDir(cwd)));

/** One copy per thread: two threads on a repo would overwrite each other's. */
const sharedNotesPath = (cwd, shared = SHARED_DIR, sessionId = '') => {
  const id = String(sessionId || '').replace(/[^\w-]/g, '');
  return path.join(shared, 'devops', `batch-${repoName(cwd)}${id ? `.${id}` : ''}.md`);
};

/**
 * Copy the notes out of a cloud container, one file per repo and thread.
 * @returns {string} the copy's path, '' when there is no shared folder or no notes
 */
function shareNotes(cwd, shared = SHARED_DIR, sessionId = '') {
  const file = notesPath(cwd);
  if (!fs.existsSync(file) || !fs.existsSync(shared)) return '';
  const dest = sharedNotesPath(cwd, shared, sessionId);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * A replaced container starts without the notes. Bring this thread's copy back before anything
 * is appended, or the next copy would overwrite it. A local file always wins.
 * @returns {boolean} true when the notes were restored
 */
function restoreNotes(cwd, sessionId, shared = SHARED_DIR) {
  if (!sessionId || fs.existsSync(notesPath(cwd))) return false;
  const copy = sharedNotesPath(cwd, shared, sessionId);
  if (!fs.existsSync(copy)) return false;
  fs.mkdirSync(claudeDir(cwd), { recursive: true });
  fs.copyFileSync(copy, notesPath(cwd), fs.constants.COPYFILE_EXCL);
  return true;
}

/** Remove the shared copies whose notes are all in the archived collection. */
function dropSharedCopies(cwd, archived, shared) {
  const record = fs.readFileSync(archived, 'utf8');
  const dir = path.join(shared, 'devops');
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`batch-${repoName(cwd)}.`) || !name.endsWith('.md')) continue;
    const stamps = fs.readFileSync(path.join(dir, name), 'utf8').match(/<!--\s*\d{4}-\d{2}-\d{2}T[^\s>]*/g) || [];
    if (stamps.every((s) => record.includes(s))) fs.unlinkSync(path.join(dir, name));
  }
}

function countNotes(cwd) { return readNotes(cwd).length; }

function clearNotes(cwd) {
  try { fs.unlinkSync(notesPath(cwd)); } catch { /* already gone */ }
}

/**
 * Archive the notes next to the file so a merge never destroys the original. Notes of another live session stay in
 * the queue (#1492). @returns {string|null} the archive, null when there is nothing of this session's
 */
function archiveNotes(cwd, stampSource, shared = SHARED_DIR, { sessionId = envSession(), alive = sessionAlive } = {}) {
  const file = notesPath(cwd);
  if (!fs.existsSync(file)) return null;
  const first = splitNotes(cwd, sessionId, { alive });
  if (first.others.length && !first.mine.length) return null;
  const stamp = (stampSource ? new Date(stampSource) : new Date())
    .toISOString().replace(/[:.]/g, '-');
  const dest = path.join(claudeDir(cwd), `batch-${stamp}.md`);
  fs.renameSync(file, dest);
  // Read again after the move: a note another session filed meanwhile moved along and goes back to the queue.
  const raw = readText(dest);
  const { mine, others } = splitNotes(cwd, sessionId, { alive, notes: parseNotes(raw) });
  if (others.length) {
    fs.appendFileSync(file, NOTES_HEADER + others.map(noteChunk).join(''), 'utf8');
    fs.writeFileSync(dest, preambleOf(raw) + mine.map(noteChunk).join(''), 'utf8');
  }
  if (process.env.CLAUDE_CODE_REMOTE === 'true') try { dropSharedCopies(cwd, dest, shared); } catch { /* no copy outside this container */ }
  // Image copies of long-finished collections go now (#490) — never those of
  // the collection just archived, which the hand-off still points at.
  try { pruneAssets(cwd); } catch { /* housekeeping only */ }
  return dest;
}

// ── pasted images (Desktop app) ───────────────────────────────────────────

/**
 * The Desktop app sends a pasted image as its own content block: the
 * UserPromptSubmit payload carries neither an `[Image #N]` placeholder nor an
 * attachment key, so `hasAttachment()` cannot see it and the prompt is
 * collected as text only (#490). The image is not lost, though — the harness
 * saves every image pasted into a session to
 * `<tmp>/claude/<project-slug>/<session_id>/images/<n>.<ext>` when the prompt
 * is submitted, and its mtime matches the note's timestamp to the
 * millisecond. A note finds its image by time; a copy next to the notes
 * survives a temp cleanup.
 *
 * Time is the only link the hook has, so it is used carefully: the collect
 * hook takes only images written within IMAGE_MATCH_WINDOW_MS of the prompt,
 * and the merge gives every image still unclaimed to the note NEAREST to it
 * (never simply the first match), marking a match beyond that window as
 * uncertain.
 */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** How far an image's mtime may sit AFTER its note for a certain match. */
const IMAGE_MATCH_WINDOW_MS = 3000;

/** How far an image's mtime may sit BEFORE its note for a certain match. The
 *  harness writes the image at submit; the note's stamp is taken when the hook
 *  runs, which under load was 3.7 s later (2026-10-03) — a symmetric 3 s
 *  window missed the image at collect time and left the note without its 📎. */
const IMAGE_LEAD_MS = 10_000;

/** Is an image written at `imgMs` certainly the one pasted with the prompt
 *  stamped `noteMs`? Asymmetric: an image precedes its hook, rarely follows. */
function isCertainImageGap(imgMs, noteMs) {
  const lead = noteMs - imgMs;
  return lead >= -IMAGE_MATCH_WINDOW_MS && lead <= IMAGE_LEAD_MS;
}

/** Beyond this gap the merge does not guess at all. */
const IMAGE_LATE_MATCH_MAX_MS = 60_000;

/** Copies live here, covered by the same `/.claude/batch*` exclude as the notes.
 *  They are never moved — archived notes keep pointing at valid files. */
function assetsDir(cwd) { return path.join(claudeDir(cwd), 'batch-assets'); }

/** Source image path → its copy, so no image is ever assigned twice. The
 *  harness never reuses an image name within a session, so the path is key. */
function capturedPath(cwd) { return path.join(assetsDir(cwd), 'captured.json'); }

/**
 * Every `images` directory the harness keeps for this session. The project
 * slug is the harness's own encoding of the cwd, so it is globbed, not derived.
 * Symlinked folders are skipped: only what the harness wrote itself counts.
 * @returns {string[]}
 */
function sessionImageDirs(sessionId, tmpRoot = os.tmpdir()) {
  if (typeof sessionId !== 'string' || !/^[\w-]+$/.test(sessionId)) return [];
  const base = path.join(tmpRoot, 'claude');
  let slugs;
  try { slugs = fs.readdirSync(base); } catch { return []; }
  const dirs = [];
  for (const slug of slugs) {
    const dir = path.join(base, slug, sessionId, 'images');
    try { if (fs.lstatSync(dir).isDirectory()) dirs.push(dir); } catch { /* not this slug */ }
  }
  return dirs;
}

/** @returns {{file:string, mtimeMs:number, size:number}[]} plain image files, no symlinks */
function listImagesIn(dirs) {
  const out = [];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!IMAGE_EXT.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (st.isFile()) out.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* vanished */ }
    }
  }
  return out;
}

function readCaptured(cwd) {
  try {
    const v = JSON.parse(fs.readFileSync(capturedPath(cwd), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** This session's images that no note has taken yet. */
function unclaimedImages(cwd, dirs) {
  const captured = readCaptured(cwd);
  return listImagesIn(dirs).filter(img => !captured[img.file]);
}

/**
 * Copy images into `.claude/batch-assets/` under the note's timestamp and
 * record them as taken. The manifest is written via rename, so a hook killed
 * mid-write never leaves a torn file.
 * @returns {string[]} absolute paths of the copies, oldest image first
 */
function claimImages(cwd, images, at) {
  if (!images.length) return [];
  const sorted = [...images].sort((a, b) => a.mtimeMs - b.mtimeMs);
  fs.mkdirSync(assetsDir(cwd), { recursive: true });
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  const captured = readCaptured(cwd);
  let n = 0;
  const copies = sorted.map((img) => {
    // A note can gain images twice (collect + merge): never overwrite a copy.
    let dest;
    do {
      n += 1;
      dest = path.join(assetsDir(cwd), `${stamp}-${n}${path.extname(img.file).toLowerCase()}`);
    } while (fs.existsSync(dest));
    fs.copyFileSync(img.file, dest);
    // The copy's age is the capture time: Windows keeps the source mtime on a
    // copy, and pruneAssets must not take an image a live note points at.
    try { const t = new Date(); fs.utimesSync(dest, t, t); } catch { /* best effort */ }
    captured[img.file] = dest;
    return dest;
  });
  const tmp = `${capturedPath(cwd)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(captured, null, 2), 'utf8');
  fs.renameSync(tmp, capturedPath(cwd));
  return copies;
}

/**
 * The unclaimed images written within the window of `at` — the ones pasted
 * into the prompt submitted at that moment.
 * @param {{tmpRoot?:string, windowMs?:number, dirs?:string[]}} [opts]
 */
function imagesNear(cwd, sessionId, at, opts = {}) {
  const dirs = opts.dirs || sessionImageDirs(sessionId, opts.tmpRoot);
  const fits = typeof opts.windowMs === 'number'
    ? (img) => Math.abs(img.mtimeMs - at) <= opts.windowMs
    : (img) => isCertainImageGap(img.mtimeMs, at);
  return unclaimedImages(cwd, dirs).filter(fits);
}

/**
 * Copy this session's images pasted at `at` next to the notes.
 * @returns {string[]} absolute paths of the copies
 */
function captureSessionImages(cwd, sessionId, at, opts = {}) {
  return claimImages(cwd, imagesNear(cwd, sessionId, at, opts), at);
}

/**
 * Merge-time assignment: every unclaimed image goes to the note whose
 * timestamp is NEAREST to it — two notes seconds apart must not both reach
 * for one image, and the earlier one must not win just by coming first. An
 * image nearer to the marker prompt than to any note belongs to that prompt
 * and is left alone; one further than IMAGE_LATE_MATCH_MAX_MS from every note
 * is not guessed at.
 *
 * @param {{at:string}[]} notes
 * @param {{file:string, mtimeMs:number}[]} images
 * @param {number} markerAt epoch ms of the prompt that fired the merge
 * @returns {Map<number, {img:object, gapMs:number}[]>} note index → its images
 */
function assignImagesToNotes(notes, images, markerAt) {
  const times = notes.map(n => Date.parse(n.at));
  const byNote = new Map();
  for (const img of images) {
    let best = -1;
    let gap = Infinity;
    times.forEach((t, i) => {
      const d = Math.abs(img.mtimeMs - t);
      if (Number.isFinite(d) && d < gap) { gap = d; best = i; }
    });
    if (best < 0 || gap > IMAGE_LATE_MATCH_MAX_MS) continue;
    if (Number.isFinite(markerAt) && Math.abs(img.mtimeMs - markerAt) < gap) continue;
    if (!byNote.has(best)) byNote.set(best, []);
    byNote.get(best).push({ img, gapMs: gap });
  }
  return byNote;
}

/** Image copies older than this are removed when a collection is archived. */
const ASSET_MAX_AGE_DAYS = 30;

/**
 * Remove image copies older than `maxAgeDays` and forget them in the manifest.
 * Runs when a merge archives its notes: by then every copy of THAT collection
 * is at most a few days old, so only collections long since implemented lose
 * their images. The manifest keeps its source entries (so an old image is
 * never claimed again) but drops the pointer to the deleted copy.
 *
 * @returns {string[]} removed copy paths
 */
function pruneAssets(cwd, { maxAgeDays = ASSET_MAX_AGE_DAYS, now = Date.now() } = {}) {
  const dir = assetsDir(cwd);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const cutoff = now - maxAgeDays * 86_400_000;
  const removed = [];
  // AUD-C031: an image a note still names — in the live queue or in any
  // archived collection — is never old enough to go. An archive is the record
  // of what was asked for; its "[Anhang-Datei]" line must keep resolving.
  let referenced = null;
  const isReferenced = (name) => {
    if (referenced === null) {
      referenced = '';
      try {
        for (const f of fs.readdirSync(claudeDir(cwd))) {
          if (f === 'batch.md' || /^batch-.+\.md$/.test(f)) {
            referenced += fs.readFileSync(path.join(claudeDir(cwd), f), 'utf8');
          }
        }
      } catch { referenced = false; /* one of them cannot be read: it may name any image, so none goes */ }
    }
    return referenced === false || referenced.includes(name);
  };
  for (const name of names) {
    if (name === 'captured.json' || !IMAGE_EXT.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && st.mtimeMs < cutoff && !isReferenced(name)) { fs.unlinkSync(file); removed.push(file); }
    } catch { /* vanished */ }
  }
  if (removed.length) {
    const gone = new Set(removed);
    const captured = readCaptured(cwd);
    // A truthy marker, not null: the source must still count as taken.
    for (const [src, copy] of Object.entries(captured)) if (gone.has(copy)) captured[src] = 'pruned';
    const tmp = `${capturedPath(cwd)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(captured, null, 2), 'utf8');
    fs.renameSync(tmp, capturedPath(cwd));
  }
  return removed;
}

/** The note lines that tie copies to their note — the merge opens each one. */
function attachmentFileLines(copies) {
  return copies.map(p => `[Anhang-Datei] ${p}`).join('\n');
}

/**
 * Append lines to the note stamped `at` in `.claude/batch.md`, in place. The
 * merge's late image matches used to live only in the injected context, so the
 * archived collection — the record of what was asked — named no image for a
 * note whose screenshot the merge had opened. Written via rename; a note that
 * is no longer in the file (edited away) is left alone.
 * @returns {boolean} whether the note was found and extended
 */
function addNoteLines(cwd, at, lines) {
  if (!lines.length) return false;
  const file = notesPath(cwd);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const header = (raw.match(new RegExp(`<!-- ${at.replace(/[.+]/g, '\\$&')}(?: s:[\\w-]+)? -->`)) || [])[0];
  if (!header) return false;
  const start = raw.indexOf(header);
  const next = raw.slice(start + header.length).search(NEXT_HEAD_RE);
  const end = next < 0 ? raw.length : start + header.length + next;
  const body = raw.slice(0, end).replace(/\s+$/, '');
  const out = `${body}${eol}${lines.join(eol)}${eol}${raw.slice(end).replace(/^\s*/, next < 0 ? '' : eol)}`;
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

// ── images from the transcript ─────────────────────────────────────────────

const MEDIA_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };

/**
 * Images the user sent that the harness never put in its images folder — a
 * prompt sent while a turn was still running arrives as a `queued_command`
 * attachment, and its image exists only as base64 in the session transcript
 * (2026-10-03: the turn filed the note with "[Anhang-Datei] (keine …)", the
 * merge would have had a description and no picture). Decodes every image of a
 * human prompt (typed or queued; never a tool result) into batch-assets, once
 * per image content — the manifest keys it by hash, so a second call returns
 * the same copy.
 *
 * @param {string} cwd
 * @param {string} transcriptPath the hook payload's `transcript_path`
 * @returns {{at:string, text:string, files:string[]}[]} prompts with images, oldest first
 */
function rescueTranscriptImages(cwd, transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return [];
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  const prompts = [];
  for (const line of raw.split('\n')) {
    if (!line.includes('"type":"image"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    let blocks = null;
    const a = o && o.attachment;
    if (a && a.type === 'queued_command' && Array.isArray(a.prompt)) blocks = a.prompt;
    else if (o && o.type === 'user' && o.message && Array.isArray(o.message.content)
      && !o.message.content.some(c => c && c.type === 'tool_result')) blocks = o.message.content;
    if (!blocks) continue;
    const images = blocks.filter(b => b && b.type === 'image' && b.source && typeof b.source.data === 'string');
    if (!images.length) continue;
    const text = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
    prompts.push({ at: o.timestamp || (a && a.timestamp) || '', text, images });
  }
  if (!prompts.length) return [];
  const crypto = require('crypto');
  fs.mkdirSync(assetsDir(cwd), { recursive: true });
  const captured = readCaptured(cwd);
  let changed = false;
  const out = prompts.map((p) => {
    const t = Date.parse(p.at);
    const stamp = (Number.isFinite(t) ? new Date(t) : new Date()).toISOString().replace(/[:.]/g, '-');
    const files = p.images.map((img, k) => {
      const key = `transcript:${crypto.createHash('sha1').update(img.source.data).digest('hex')}`;
      if (typeof captured[key] === 'string' && captured[key] !== 'pruned' && fs.existsSync(captured[key])) return captured[key];
      const dest = path.join(assetsDir(cwd), `${stamp}-t${k + 1}${MEDIA_EXT[img.source.media_type] || '.png'}`);
      fs.writeFileSync(dest, Buffer.from(img.source.data, 'base64'));
      captured[key] = dest;
      changed = true;
      return dest;
    });
    return { at: p.at, text: p.text, files };
  });
  if (changed) {
    const tmp = `${capturedPath(cwd)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(captured, null, 2), 'utf8');
    fs.renameSync(tmp, capturedPath(cwd));
  }
  return out;
}

/** Whitespace-, case- and punctuation-insensitive form for comparing a note to its prompt. */
function normalizeForMatch(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Does `note` hold an image it cannot show? A note with an `[Anhang]`
 * description, or an `[Anhang-Datei]` line, but no `[Anhang-Datei]` path that
 * still exists on disk.
 */
function noteLacksImageFile(note) {
  const lines = String(note.text || '').split(/\r?\n/);
  const fileLines = lines.filter(l => /^\s*\[Anhang-Datei\]/.test(l));
  const hasLive = fileLines.some((l) => {
    const p = l.replace(/^\s*\[Anhang-Datei\]\s*/, '').replace(/\s+\(.*$/, '').trim();
    try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
  });
  if (hasLive) return false;
  return fileLines.length > 0 || lines.some(l => /^\s*\[Anhang\]/.test(l));
}

/**
 * Match rescued transcript prompts to the notes that lack their image. The
 * link is the TEXT, not the time: an attachment note is written by the turn,
 * often minutes after the prompt, but its text is the prompt verbatim (the
 * attachment guard demands it). A prompt matches when the first 60 normalised
 * characters of one contain those of the other.
 * @returns {Map<number, string[]>} note index → image copies
 */
function matchRescuedToNotes(notes, rescued) {
  const byNote = new Map();
  const used = new Set();
  notes.forEach((note, i) => {
    if (!noteLacksImageFile(note)) return;
    const body = normalizeForMatch(String(note.text).split(/\r?\n/).filter(l => !/^\s*\[Anhang/.test(l)).join(' '));
    if (body.length < 8) return;
    const hit = rescued.find((p, k) => {
      if (used.has(k)) return false;
      const pt = normalizeForMatch(p.text);
      if (pt.length < 8) return false;
      return body.includes(pt.slice(0, 60)) || pt.includes(body.slice(0, 60));
    });
    if (!hit) return;
    used.add(rescued.indexOf(hit));
    byNote.set(i, hit.files);
  });
  return byNote;
}

// ── activity clock ─────────────────────────────────────────────────────────

function touchActivity(cwd, when) {
  const t = typeof when === 'number' ? when : Date.now();
  fs.mkdirSync(path.dirname(activityPath(cwd)), { recursive: true });
  fs.writeFileSync(activityPath(cwd), String(t), 'utf8');
  return t;
}

/** @returns {number|null} epoch ms of the last real user prompt */
function readActivity(cwd) {
  try {
    const n = Number(fs.readFileSync(activityPath(cwd), 'utf8').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// ── classification ─────────────────────────────────────────────────────────

function isMachinePrompt(text) {
  if (typeof text !== 'string' || !text) return false;
  return MACHINE_PATTERNS.some(rx => rx.test(text));
}

/**
 * An expanded slash command carries a <command-name> tag — the raw text is NOT
 * literally "/do-batch off". Comparing against the typed form would miss
 * exactly the escape hatch it is meant to protect.
 */
function isExpandedCommand(text) {
  return typeof text === 'string' && text.includes('<command-name>');
}

function hasAttachment(text, hookInput) {
  if (hookInput && typeof hookInput === 'object') {
    for (const key of ['attachments', 'images', 'files']) {
      const v = hookInput[key];
      if (Array.isArray(v) ? v.length > 0 : v) return true;
    }
  }
  if (typeof text !== 'string' || !text) return false;
  return ATTACHMENT_PATTERNS.some(rx => rx.test(text));
}

/**
 * Best-effort references for whatever is attached to this prompt.
 *
 * An attached prompt is passed through instead of collected (blocking would
 * erase the image), so the only way it can still reach the merge is as a note
 * the TURN writes. That note is useless without a pointer back to the file it
 * belonged to — "make it like the screenshot" with no screenshot named is
 * exactly the lost linkage this exists to prevent.
 *
 * @returns {string[]} paths / filenames / urls, de-duplicated, capped
 */
function attachmentRefs(text, hookInput) {
  const refs = [];
  if (hookInput && typeof hookInput === 'object') {
    for (const key of ['attachments', 'images', 'files']) {
      const v = hookInput[key];
      if (!v) continue;
      for (const item of (Array.isArray(v) ? v : [v])) {
        if (typeof item === 'string') { refs.push(item); continue; }
        if (item && typeof item === 'object') {
          const p = item.path || item.file_path || item.filename || item.name || item.url;
          if (p) refs.push(String(p));
        }
      }
    }
  }
  if (typeof text === 'string') {
    for (const m of text.matchAll(/(^|\s)@([\p{L}\p{M}\p{N}_.\-/\\]+\.[A-Za-z0-9]{1,8})(\s|$)/gu)) refs.push(m[2]);
  }
  return [...new Set(refs.filter(Boolean))].slice(0, 20);
}

const MARKER_MAX_LENGTH = 32;

/**
 * Normalise and sanity-check a marker the user typed themselves.
 *
 * The three offered options are suggestions, not a closed set — a free-text
 * answer ("Let's go") is a legitimate marker and must survive to the config
 * file. Only genuinely unusable input is rejected, and always with a reason
 * the skill can quote back.
 *
 * The one hard exception to "the user's own answer wins": a marker the harness
 * intercepts before the hook runs (see HARNESS_RESERVED_PREFIXES) cannot work at
 * all, so it is rejected rather than accepted with a warning.
 *
 * @returns {{ok:true,marker:string,warning:?'wordy'}|{ok:false,reason:'empty'|'too-long'|'harness-reserved'}}
 */
function validateMarker(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'empty' };
  const marker = raw.trim().replace(/\s+/g, ' ');
  if (!marker) return { ok: false, reason: 'empty' };
  if (marker.length > MARKER_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  if (HARNESS_RESERVED_PREFIXES.includes(marker[0])) {
    return { ok: false, reason: 'harness-reserved' };
  }
  // A letters-only phrase can also be the honest start of a collected prompt.
  // Word-boundary matching keeps that rare, but the user should hear it once.
  const wordy = /^[\p{L}\p{N} ]+$/u.test(marker) && marker.toLowerCase() !== DEFAULTS.marker ? 'wordy' : null;
  return { ok: true, marker, warning: wordy };
}

/**
 * Anchored matcher for a marker.
 *
 * Case-insensitive and whitespace-tolerant, because a phrase marker is retyped
 * by hand every time: "let's go" must fire a marker stored as "Let's go", or
 * the prompt is silently collected instead of executed — the exact lock-out the
 * failsafe bounds exist to make impossible.
 *
 * A marker ending in a word character additionally requires a word boundary, so
 * `go` does not fire on "google das mal".
 *
 * Trailing punctuation is optional on both sides (#599): a legacy marker `go:`
 * fires on a typed `go`, and a marker `go` fires on `go:`. The typed
 * punctuation is part of the match, so `stripMarker` never leaves it at the
 * start of the payload. A marker that is punctuation only keeps its full text,
 * and a symbol marker (`>>`) gains no optional tail.
 *
 * The default marker `go` fires whenever "go" is the FIRST WORD of the prompt,
 * in any language and whatever follows: `go`, `go!`, `go, ohne B3`, `go mach X`,
 * `Go ahead`. Not "google ...", "gopher", "Go-Live" or "go.mod" (word boundary).
 */
const MARKER_TAIL = /[:;,.!?]+$/;

function markerMatch(text, marker) {
  if (typeof text !== 'string' || !text) return null;
  const v = validateMarker(marker);
  if (!v.ok) return null;
  const stem = v.marker.replace(MARKER_TAIL, '').trimEnd() || v.marker;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  const wordEnd = /[\p{L}\p{N}_]$/u.test(stem);
  // "Go-Live", "go/no-go", "go.mod" are other words, not the marker.
  const boundary = wordEnd ? '(?![\\p{L}\\p{N}_]|[-/.\'’][\\p{L}\\p{N}])' : '';
  const tail = wordEnd || stem !== v.marker ? '(?:\\s*[:;,.!?]+)?' : '';
  const m = new RegExp(`^\\s*${escaped}${boundary}${tail}`, 'iu').exec(text);
  return m;
}

function startsWithMarker(text, marker) {
  return markerMatch(text, marker) !== null;
}

function stripMarker(text, marker) {
  const s = String(text ?? '');
  const m = markerMatch(s, marker);
  return m ? s.slice(m[0].length).trimStart() : s;
}

/**
 * The marker in force: always the fixed `go`. A marker pinned in an older mode
 * file is ignored.
 *
 * @param {string} _cwd
 * @returns {string}
 */
function effectiveMarker(_cwd) {
  return DEFAULTS.marker;
}

// ── invocation routing ─────────────────────────────────────────────────────

/** First-token routes of `/do-batch <arg>`, mirroring the skill's Step 1. */
const BATCH_ROUTES = {
  on:     /^(on|an|start)$/i,
  off:    /^(off|aus|stop)$/i,
  go:     /^(go|los|merge)$/i,
  status: /^status$/i,
  help:   /^(help|hilfe|\?)$/i,
};

/**
 * Routes the hook absorbs itself while the mode is already ON.
 *
 * `/do-batch`, `/do-batch on` and `/do-batch <text>` while
 * collecting are not requests for a turn: the user either forgot the mode is
 * on, or is filing a note through the command. `help` is a static text.
 * Letting any of them reach the model costs a full turn — the exact cost the
 * mode exists to avoid. `off`, `go` and `status` are the exits and
 * stay passthrough, as does anything carrying an attachment (Step 2.6).
 */
const REARM_ROUTES = new Set(['bare', 'on', 'content', 'help']);

/**
 * Is this prompt a `/do-batch` invocation, and which route does it take?
 *
 * Accepts the expanded form (`<command-name>` tag, what the harness delivers)
 * and the raw form (`/do-batch …` at line start) so the decision does not
 * depend on which one a given runtime hands over. Routes on the FIRST token
 * only; everything after it is `residue` — note content, never an instruction.
 *
 * @param {string} text
 * @returns {{route:'bare'|'on'|'off'|'go'|'status'|'content',residue:string}|null}
 */
function parseBatchCommand(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s.trim()) return null;
  let args;
  const cmd = /<command-name>\s*\/?([\w.:-]+)\s*<\/command-name>/i.exec(s);
  if (cmd) {
    if (!/(?:^|[:/])(?:do|claude)-batch$/i.test(cmd[1])) return null;
    const a = /<command-args>([\s\S]*?)<\/command-args>/i.exec(s);
    args = a ? a[1] : '';
  } else {
    const raw = /^\s*\/(?:devops:)?(?:do|claude)-batch(?=\s|$)([\s\S]*)$/i.exec(s);
    if (!raw) return null;
    args = raw[1];
  }
  args = args.trim();
  if (!args) return { route: 'bare', residue: '' };
  const m = /^(\S+)([\s\S]*)$/.exec(args);
  for (const [route, rx] of Object.entries(BATCH_ROUTES)) {
    if (rx.test(m[1])) return { route, residue: m[2].trim() };
  }
  return { route: 'content', residue: args };
}

// ── mode summary ───────────────────────────────────────────────────────────

/**
 * Icons of the collect panels. Chosen so none of them is already taken by
 * another devops surface (session titles, completion card, concept, ship) —
 * a 📥 or ⏳ here would read as a session state instead of a note.
 */
const PANEL_ICONS = Object.freeze({
  saved: '💾', stored: '🗂️', image: '🖼️', question: '💭', notice: '🔔',
  fire: '🎬', stop: '🛑', autoEnd: '🕰️', running: '📌',
});

/** Auto-end warning thresholds for the per-note panel. */
const AUTO_END_WARN_NOTES = 5;
const AUTO_END_WARN_MS = 30 * 60_000;

/**
 * The three command lines every collect panel ends with: how to fire, how to
 * only stop, when the mode ends on its own. One source, so the per-note
 * panel, the rearm panel and the status block can never drift apart.
 *
 * @param {{marker?:string,expiryHours?:number,maxNotes?:number}} p
 */
function renderCommandLines(p = {}) {
  const marker = p.marker || DEFAULTS.marker;
  const hours = p.expiryHours ?? DEFAULTS.expiryHours;
  const max = p.maxNotes ?? DEFAULTS.maxNotes;
  const I = PANEL_ICONS;
  return [
    `${I.fire} Umsetzen:  "${marker} <text>" oder /do-batch go (merged main, plant EINE Umsetzung)`,
    `${I.stop} Stoppen:   /do-batch off (Notizen bleiben) · /do-batch on sammelt weiter`,
    `${I.autoEnd} Auto-Ende: ${hours} h oder ${max} Notizen · /do-batch status · help`,
  ].join('\n');
}

/**
 * The block that explains the running mode — shown at activation, by
 * `/do-batch status` and when a re-activation is absorbed: the state line,
 * what happens to a prompt, then the command lines.
 *
 * @param {{marker:string,count?:number,expiryHours?:number,maxNotes?:number}} p
 */
function renderModeSummary(p) {
  const marker = p.marker || DEFAULTS.marker;
  const count = typeof p.count === 'number' ? ` · ${p.count} Notiz(en)` : '';
  return [
    `${PANEL_ICONS.running} devops: Sammelmodus AKTIV${count} · Marker "${marker}"`,
    `${PANEL_ICONS.stored} Jeder Prompt ohne Marker wird Notiz — das rote Panel dabei ist Absicht, kein Fehler.`,
    '',
    renderCommandLines(p),
  ].join('\n');
}

/**
 * The one-line auto-end warning, or '' while the end is not near: at most
 * AUTO_END_WARN_NOTES notes or AUTO_END_WARN_MS left.
 *
 * @param {{count:number,maxNotes?:number,expiresAt?:string,now?:number}} p
 */
function renderAutoEndNotice(p) {
  const max = p.maxNotes ?? DEFAULTS.maxNotes;
  const left = max - p.count;
  if (left > 0 && left <= AUTO_END_WARN_NOTES) {
    return `${PANEL_ICONS.notice} Nur noch ${left} ${left === 1 ? 'Notiz' : 'Notizen'} bis zum Auto-Ende — Notizen bleiben erhalten.`;
  }
  const end = p.expiresAt ? Date.parse(p.expiresAt) : NaN;
  const ms = end - (p.now ?? Date.now());
  if (Number.isFinite(ms) && ms > 0 && ms <= AUTO_END_WARN_MS) {
    return `${PANEL_ICONS.notice} Auto-Ende in ${Math.max(1, Math.round(ms / 60_000))} min — Notizen bleiben erhalten.`;
  }
  return '';
}

/**
 * The long form of the summary — `/do-batch help`. Two lists: what the
 * user does, step by step, and what Claude does at each of those steps. Shown
 * by the hook while collecting (costs nothing) and by the skill otherwise.
 *
 * @param {{marker?:string,expiryHours?:number,maxNotes?:number}} [p]
 */
function renderHelp(p = {}) {
  const marker = p.marker || DEFAULTS.marker;
  const hours = p.expiryHours ?? DEFAULTS.expiryHours;
  const max = p.maxNotes ?? DEFAULTS.maxNotes;
  return [
    'devops: do-batch — Sammelmodus: erst sammeln, dann EINMAL gebündelt umsetzen.',
    '',
    'A) Was DU machst',
    '1. /do-batch                 Einschalten. Text hinter dem',
    `                             Aufruf wird sofort Notiz #1. Ausführungs-Wort: "${marker}".`,
    '2. Prompts tippen            Jeder Prompt ohne Marker wird Notiz. Das rote',
    '                             "Eingabe blockiert"-Panel ist normal, kein Fehler.',
    '                             Screenshots und @Dateien gehen zu Claude durch, der',
    '                             sie nur als Notiz ablegt — nicht bearbeitet.',
    `${`3. "${marker} <text>"`.padEnd(29)}Umsetzung starten (oder /do-batch go). Text hinter`,
    '                             dem Marker ist Anweisung für diese Phase.',
    '4. Plan übernehmen           Claude legt EINEN Plan vor und übergibt ihn: offene',
    '                             Entscheidungen → Concept-Seite, sonst → do-run',
    '                             (dessen Fragen sind die Freigabe). Der Modus ist aus.',
    '',
    'Weitere Befehle: /do-batch off (nur stoppen, Notizen bleiben) · on (weiter',
    'sammeln, auch nach dem Auto-Ende) · status',
    `· help. Auto-Ende nach ${hours} Stunden oder ${max} Notizen — der Marker erreicht`,
    'die Notizen auch danach.',
    '',
    'B) Was CLAUDE macht',
    '1. Einschalten     Modus-Datei schreiben, .claude/batch.md aus',
    '                   git ausschließen, Erinnerungs-Watchdog starten.',
    '2. Sammeln         Ein Hook stoppt den Prompt VOR dem Modell (kostet nichts) und',
    '                   hängt ihn wörtlich an .claude/batch.md an.',
    '3. Auslösen        main in den Branch mergen (Konflikte zuerst lösen), alle',
    '                   Notizen lesen, Abdeckungsliste #1…#N mit Disposition, Machbarkeit',
    '                   gegen den echten Code prüfen, Widersprüche einzeln nennen, EINEN',
    '                   Plan vorlegen.',
    '4. Übergeben       Notizen archivieren (nie löschen), Modus aus, Watchdog stoppen,',
    '                   dann den Plan weiterreichen: offene Entscheidungen → Concept-',
    '                   Seite, sonst → do-run ohne dessen Frage "Was?". do-batch setzt',
    '                   selbst nichts um.',
  ].join('\n');
}

/** `renderModeSummary` filled from the live state of `cwd`. */
function describeMode(cwd) {
  const mode = readMode(cwd);
  const cfg = loadConfig();
  let expiryHours = cfg.expiryHours;
  if (mode?.startedAt && mode?.expiresAt) {
    const h = (Date.parse(mode.expiresAt) - Date.parse(mode.startedAt)) / 3600_000;
    if (Number.isFinite(h) && h > 0) expiryHours = Math.round(h * 10) / 10;
  }
  return renderModeSummary({
    marker: effectiveMarker(cwd),
    count: countNotes(cwd),
    expiryHours,
    maxNotes: mode?.maxNotes ?? cfg.maxNotes,
  });
}

/**
 * Advisory only — never used to decide collect vs. execute. The hook does not
 * guess what a question is; this only enriches the acknowledgement so a
 * forgotten marker on a real question is visible instead of silent.
 */
function looksLikeQuestion(text) {
  if (typeof text !== 'string' || !text) return false;
  return text.trimEnd().endsWith('?');
}

/**
 * Does this prompt turn collect mode ON — and does it carry work on top?
 *
 * The failure this exists for: the user activates the mode and already types
 * their first observations into the SAME prompt. Collection is not armed yet,
 * so the collect hook cannot catch them; the model sees actionable text, starts
 * working it, and skips the skill's own dialogs. The notes are never filed, the
 * mode is on but empty, and the whole point of batching is gone.
 *
 * The hook cannot fix that by storing the text itself: at UserPromptSubmit time
 * nothing has activated yet, and a note written for a prompt that turns out to
 * be a question ABOUT the mode would be pure corruption. So this only reports
 * the shape, and the hook injects a guard telling the turn what to do with it.
 *
 * `payload` is best-effort and exists for the length heuristic — the split into
 * activation vs. content is made in the turn, against the user's actual words.
 *
 * @param {string} text raw prompt text
 * @returns {{activating:boolean,viaCommand:boolean,carriesContent:boolean,payload:string}}
 */
function detectActivation(text) {
  const none = { activating: false, viaCommand: false, carriesContent: false, payload: '' };
  const s = typeof text === 'string' ? text : '';
  if (!s.trim()) return none;
  // A cron or an AFK resume that happens to say "batch-mode" is not a user
  // turning the mode on, and nothing in such a turn would read the guard's
  // self-escape clause. Same exclusion the collect path already makes.
  if (isMachinePrompt(s)) return none;

  let residue;
  // The command itself, in every form the runtimes hand over (expanded, raw,
  // `/devops:do-batch`): the same reading `classify` uses.
  const inv = parseBatchCommand(s);
  // Any other expanded slash command: none of this applies.
  if (!inv && /<command-name>/i.test(s)) return none;
  const viaCommand = Boolean(inv);
  if (inv) {
    // Text beside an exit (`off`, `go`, `status`, `help`) is no first note.
    residue = ['bare', 'on', 'content'].includes(inv.route) ? inv.residue : '';
  } else {
    const hit = ACTIVATION_PATTERNS.map(rx => rx.exec(s)).find(Boolean);
    if (!hit) return none;
    // Naming the mode is not asking for it. Without this, ordinary prose about
    // the feature ("wir sollten den Sammelmodus dokumentieren, aber davor …")
    // drew the guard into a turn that had nothing to do with collecting.
    if (!SELF_ACTIVATING_PATTERNS.some(rx => rx.test(s))) {
      const clause = clauseAround(s, hit.index).replace(hit[0], ' ');
      if (!ACTIVATION_INTENT.test(clause)) return none;
    }
    residue = s;
    for (const rx of ACTIVATION_PATTERNS) {
      residue = residue.replace(new RegExp(rx.source, 'gi'), ' ');
    }
  }

  const payload = residue.replace(ROUTE_WORDS, ' ').replace(/[\s.,;:!?]+/g, ' ').trim();
  // "Was macht der Sammelmodus?" is a question ABOUT the mode, not an activation
  // carrying notes. Short + interrogative is the reliable shape of that; a long
  // one still trips the guard, which is harmless — the guard says to ignore it
  // when the prompt is not actually activating.
  // Text handed to the command is a note, also when it asks something.
  const asking = !viaCommand && looksLikeQuestion(s) && payload.length < 40;
  return {
    activating: true,
    viaCommand,
    carriesContent: !asking && payload.length >= ACTIVATION_CONTENT_MIN,
    payload: residue.trim(),
  };
}

/**
 * The single decision.
 *
 * Order matters. The marker is checked BEFORE the attachment rule, because the
 * two rules exist for opposite reasons: attachments pass through so a blocked
 * prompt can never erase an image, but an execute prompt is never blocked in
 * the first place. Checking attachments first meant `>> so wie hier [Image #1]`
 * — the most natural way to fire a merge — silently downgraded to a plain turn:
 * no notes injected, and the model truthfully reporting that it sees no batch
 * while ten notes sat in the file.
 *
 * `rearm`: a `/do-batch` invocation that would only switch on a mode that
 * is already on (bare, `on`, or free text = a note). The hook absorbs it —
 * stores the residue as a note, answers with the mode summary, exit 2 — so
 * repeating the activation never costs a turn. The exits (`off`, `go`,
 * `status`, `marker`) and anything with an attachment stay `passthrough`.
 *
 * A card's open prompt (`Im Standardbrowser öffnen: <url>`) is never a note:
 * prompt.flow.open-url opens the page and blocks it itself.
 *
 * `foreign` (#841): the notes belong to another session (`isForeignSession`).
 * A bare marker then yields `foreign` instead of `execute` — the caller
 * passes the prompt through and archives orphaned notes; it never merges.
 *
 * @returns {'passthrough'|'collect'|'execute'|'rearm'|'foreign'}
 */
function classify({ text, hookInput, marker, modeActive, foreign }) {
  if (isMachinePrompt(text)) return 'passthrough';
  if (parseOpenUrlPrompt(text)) return 'passthrough';
  const inv = parseBatchCommand(text);
  if (inv) {
    // `/do-batch go` fires the SAME merge as the marker (AUD-C027): late image
    // matching, the main sync and the hand-off gate all live in the hook.
    if (inv.route === 'go' && !hasAttachment(text, hookInput)) return 'execute';
    if (modeActive && REARM_ROUTES.has(inv.route) && !hasAttachment(text, hookInput)) return 'rearm';
    return 'passthrough';
  }
  if (isExpandedCommand(text)) return 'passthrough';
  // The marker fires the merge even with the mode already off: an expired or
  // note-capped mode must not swallow the user's only way to reach the queue.
  // The caller decides whether notes actually exist.
  // #841: not for a session that did not collect them. Only the explicit
  // `/do-batch go` above adopts another session's notes.
  if (startsWithMarker(text, marker)) return foreign ? 'foreign' : 'execute';
  if (!modeActive) return 'passthrough';
  if (hasAttachment(text, hookInput)) return 'passthrough';
  return 'collect';
}

/**
 * Will this prompt be collected — i.e. blocked, erased, and never producing a
 * turn? Every state-writing UserPromptSubmit hook must no-op when this is true.
 *
 * Hooks in one event group run in PARALLEL and are NOT short-circuited by a
 * sibling's block, so without this guard they burn one-shot state (a
 * deep-knowledge doc marked "already injected", a tracked issue marked "already
 * seen", a git merge) on a prompt that no longer exists. The payload they emit
 * goes nowhere, but the state change sticks — a silent degradation with no
 * error anywhere.
 *
 * A card's open prompt counts too, mode on or off: prompt.flow.open-url blocks
 * it the same way (it only lets it through when the browser cannot start).
 *
 * Fails open: any error means "not collected", so a bug here can never suppress
 * a hook on an ordinary turn.
 *
 * @param {object} hookInput parsed hook stdin JSON
 * @returns {boolean}
 */
function willBeCollected(hookInput) {
  try {
    if (!hookInput || typeof hookInput !== 'object') return false;
    // A coordinator note is a colleague's turn, never a note of the user's (lib/project-thread.js).
    const thread = require('./project-thread');
    if (thread.isColleagueOrigin(thread.promptFields(hookInput).prompt_origin)) return false;
    const text = hookInput.prompt || hookInput.user_message || hookInput.message || '';
    if (parseOpenUrlPrompt(text)) return true;
    const cwd = hookInput.cwd || process.cwd();
    if (!isCollecting(cwd, hookInput.session_id, text)) return false;
    const verdict = classify({ text, hookInput, marker: effectiveMarker(cwd), modeActive: true });
    return verdict === 'collect' || verdict === 'rearm';
  } catch {
    return false;
  }
}

module.exports = {
  shareNotes, restoreNotes,
  DEFAULTS,
  HARNESS_RESERVED_PREFIXES,
  MACHINE_PATTERNS,
  ATTACHMENT_PATTERNS,
  ACTIVATION_PATTERNS,
  ACTIVATION_CONTENT_MIN,
  configPath, claudeDir, notesPath, modePath, activityPath, lockPath,
  loadConfig, saveConfig,
  readMode, isModeActive, expiryReason, activate, deactivate, isForeignSession, claimMode, hasLeft, isCollecting, splitNotes, countOwnNotes, adoptNotes,
  appendNote, readNotes, countNotes, clearNotes, archiveNotes, stripHarnessBlocks,
  IMAGE_MATCH_WINDOW_MS, IMAGE_LATE_MATCH_MAX_MS, assetsDir, sessionImageDirs, listImagesIn, unclaimedImages,
  claimImages, imagesNear, captureSessionImages, assignImagesToNotes, attachmentFileLines,
  IMAGE_LEAD_MS, isCertainImageGap, addNoteLines,
  rescueTranscriptImages, noteLacksImageFile, matchRescuedToNotes,
  ASSET_MAX_AGE_DAYS, pruneAssets,
  touchActivity, readActivity,
  isMachinePrompt, isExpandedCommand, hasAttachment, attachmentRefs, detectActivation,
  parseBatchCommand, REARM_ROUTES, renderModeSummary, describeMode, renderHelp,
  PANEL_ICONS, renderCommandLines, renderAutoEndNotice,
  startsWithMarker, stripMarker, looksLikeQuestion,
  validateMarker, markerMatch, effectiveMarker, MARKER_MAX_LENGTH,
  classify, willBeCollected,
};
