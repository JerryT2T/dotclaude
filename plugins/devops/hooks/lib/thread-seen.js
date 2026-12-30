'use strict';
/**
 * @module thread-seen
 * @version 0.7.0
 * @plugin devops
 * @description "A Claude Project thread ran on this machine" — a persisted
 *   marker, so the cloud-copy lag is judged by whether cloud threads exist, not
 *   by this session's own channel.
 *
 *   The live signal is lib/project-thread.js: every thread session leaves a
 *   `dotclaude-devops-project-thread-<session>` flag in the tmp dir. That flag
 *   dies with the next reboot or tmp cleanup, so `recordThreadSeen` copies it
 *   into `~/.claude/devops-thread-seen.json` (written by ss.project.setup at
 *   every session start, and by anything that knows better — pass `force`).
 *   `threadSeen` only reads that file: no tmp scan, hermetic in tests.
 *
 *   The same file records which Claude Projects (`chan_…` ids) already got the
 *   one-time setup hint (`projects`: id → ISO time, `projectHinted` /
 *   `markProjectHinted`). A second sibling map, `blockChecked` (id →
 *   `<value>@v<N>`), records for which location value and block version the
 *   "Where threads run" check was last asked of a project, and `blockAsked` (id →
 *   `{ n, at }`) how often and when: a request the coordinator never carried out
 *   is asked again (`blockDue`). The Desktop Home
 *   reads `projectNames` (id → string). The wake envelope carries no
 *   name, so `setProjectName` records the folder a thread first works in
 *   (prompt.thread.notices), the name the user gives
 *   (`scripts/thread-location.js name`) or the project's own name: a thread's
 *   transcript carries it (`Project: "Name" (id: …)`), but only after the first
 *   prompt, so the hook notes the transcript (`nameSources`, id → path) and
 *   `resolveNames` reads it when the Home pane lists the projects. `nameFrom`
 *   (id → folder | app | user) says who gave the name; the user's own stays.
 *   Only real project ids are recorded (`isProjectId`): test and eval runs use
 *   made-up ones such as `chan_x`, which stood in Home as projects (2026-12-30).
 *   `recordThreadSeen` rewrites the file as
 *   `{...known, …}` and so keeps every sibling map.
 *
 *   Pure fs, no dependencies — desktop-copy.js and cloud-update.js both read it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = 'devops-thread-seen.json';
/** Same prefix as THREAD_FLAG in lib/project-thread.js. */
const FLAG_PREFIX = 'dotclaude-devops-project-thread-';

/** A project id as claude.ai gives it: `chan_` and 24 letters or digits (20 as the lower bound). */
const PROJECT_ID = /^chan_[A-Za-z0-9]{20,}$/;
const isProjectId = (id) => typeof id === 'string' && PROJECT_ID.test(id);

const stateFile = (home) => path.join(home, '.claude', FILE);

/** Is a thread flag of any session in `tmpDir`? */
function liveFlag(tmpDir) {
  try {
    return fs.readdirSync(tmpDir).some((n) => n.startsWith(FLAG_PREFIX) && !n.endsWith('.tmp'));
  } catch {
    return false;
  }
}

/**
 * Write the marker in one step (temp file + rename): several thread sessions
 * write this file, and a torn one would read as "no thread ever ran".
 */
function save(home, data) {
  const file = stateFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Random part on purpose: a pid-only name makes this file a "pid-tmp writer" (dispatch/lanes.js), and every
  // hook that can reach project-thread.js would then share one sequential lane.
  const tmp = `${file}.${process.pid}.${require('crypto').randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

/** The persisted marker, or null. */
function readMarker(home = os.homedir()) {
  try {
    const m = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
    return m && typeof m.firstSeen === 'string' ? m : null;
  } catch {
    return null;
  }
}

/** Did a thread ever run on this machine (per the persisted marker)? */
function threadSeen(home = os.homedir()) {
  return readMarker(home) !== null;
}

/**
 * Persist the marker when a thread flag is live (or `force`). Writes only the
 * first time and when `lastSeen` is a day old — a session start must stay cheap.
 * @returns {boolean} whether a thread is known on this machine afterwards
 */
function recordThreadSeen({ home = os.homedir(), tmpDir = os.tmpdir(), now = Date.now(), force = false } = {}) {
  const known = readMarker(home);
  if (!force && !liveFlag(tmpDir)) return known !== null;
  const iso = new Date(now).toISOString();
  if (known && now - Date.parse(known.lastSeen || known.firstSeen) < 24 * 60 * 60 * 1000) return true;
  try {
    save(home, { ...(known || {}), firstSeen: known ? known.firstSeen : iso, lastSeen: iso });
  } catch { /* advisory: the next session tries again */ }
  return true;
}

/**
 * The `<value>@v<N>` the location-block check was last emitted for in this project, or null.
 * @returns {string|null}
 */
function blockChecked(id, home = os.homedir()) {
  const m = readMarker(home);
  const v = id && m && m.blockChecked && typeof m.blockChecked === 'object' ? m.blockChecked[id] : undefined;
  return typeof v === 'string' ? v : null;
}

/** A check for the same stamp repeats after a day, three times in all: the thread stays silent once the block is there. */
const BLOCK_ASK_MAX = 3;
const BLOCK_ASK_GAP_MS = 24 * 60 * 60 * 1000;

/** Is the location-block check due for `id`: a new stamp, or an earlier check a day ago with asks left? */
function blockDue(id, stamp, { home = os.homedir(), now = Date.now() } = {}) {
  if (blockChecked(id, home) !== stamp) return true;
  const asked = (readMarker(home).blockAsked || {})[id];
  if (!asked || typeof asked.n !== 'number') return false;
  return asked.n < BLOCK_ASK_MAX && now - Date.parse(asked.at) >= BLOCK_ASK_GAP_MS;
}

/**
 * Record that the location-block check for `id` was emitted for `stamp` (`<value>@v<N>`).
 * Keeps every other field and sibling map.
 * @returns {boolean} whether the record was written
 */
function markBlockChecked(id, stamp, { home = os.homedir(), now = Date.now() } = {}) {
  if (!isProjectId(id) || !stamp) return false;
  const iso = new Date(now).toISOString();
  const known = readMarker(home) || { firstSeen: iso, lastSeen: iso };
  const map = known.blockChecked && typeof known.blockChecked === 'object' ? known.blockChecked : {};
  const asked = known.blockAsked && typeof known.blockAsked === 'object' ? known.blockAsked : {};
  const n = map[id] === stamp && asked[id] && typeof asked[id].n === 'number' ? asked[id].n + 1 : 1;
  try {
    save(home, { ...known, blockChecked: { ...map, [id]: stamp }, blockAsked: { ...asked, [id]: { n, at: iso } } });
    return true;
  } catch { return false; }
}

/** Did this project already get the setup hint? */
function projectHinted(id, home = os.homedir()) {
  const m = readMarker(home);
  return !!(id && m && m.projects && typeof m.projects === 'object' && Object.prototype.hasOwnProperty.call(m.projects, id));
}

/**
 * Record `id` as hinted (keeps everything else in the file; creates the marker when absent).
 * @returns {boolean} whether the record was written
 */
function markProjectHinted(id, { home = os.homedir(), now = Date.now() } = {}) {
  if (!isProjectId(id)) return false;
  const iso = new Date(now).toISOString();
  const known = readMarker(home) || { firstSeen: iso, lastSeen: iso };
  const projects = known.projects && typeof known.projects === 'object' ? known.projects : {};
  try {
    save(home, { ...known, projects: { ...projects, [id]: iso } });
    return true;
  } catch { return false; }
}

/** A display name: one line, no control characters, at most NAME_MAX characters. */
const NAME_MAX = 40;
function cleanName(name) {
  // eslint-disable-next-line no-control-regex
  return String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

/** The display name recorded for a project (`projectNames`: id → string), or ''. */
function projectName(id, home = os.homedir()) {
  const m = readMarker(home);
  const v = id && m && m.projectNames && typeof m.projectNames === 'object' ? m.projectNames[id] : undefined;
  return typeof v === 'string' ? v : '';
}

/**
 * Record a display name for a project. The wake envelope carries only the id,
 * so the name comes from the folder a thread works in (`overwrite: false`, the
 * first one stays) or from the user (`scripts/thread-location.js name`).
 * `from` says who gave it (`nameFrom`). Keeps every other field and sibling map.
 * @returns {boolean} whether the record was written
 */
function setProjectName(id, name, { home = os.homedir(), now = Date.now(), overwrite = true, from = 'user' } = {}) {
  const clean = cleanName(name);
  if (!isProjectId(id) || !clean) return false;
  const iso = new Date(now).toISOString();
  const known = readMarker(home) || { firstSeen: iso, lastSeen: iso };
  const map = known.projectNames && typeof known.projectNames === 'object' ? known.projectNames : {};
  if (!overwrite && typeof map[id] === 'string' && map[id]) return false;
  const by = mapOf(known, 'nameFrom');
  if (map[id] === clean && by[id] === from) return true;
  try {
    save(home, { ...known, projectNames: { ...map, [id]: clean }, nameFrom: { ...by, [id]: from } });
    return true;
  } catch { return false; }
}

const mapOf = (m, key) => (m && m[key] && typeof m[key] === 'object' ? m[key] : {});

/** Note the transcript the project's own name can be read from; not for a name the user gave. */
function noteNameSource(id, transcript, { home = os.homedir(), now = Date.now() } = {}) {
  if (!isProjectId(id) || typeof transcript !== 'string' || !transcript) return false;
  const iso = new Date(now).toISOString();
  const known = readMarker(home) || { firstSeen: iso, lastSeen: iso };
  const map = mapOf(known, 'nameSources');
  if (mapOf(known, 'nameFrom')[id] === 'user' || map[id] === transcript) return false;
  try {
    save(home, { ...known, nameSources: { ...map, [id]: transcript } });
    return true;
  } catch { return false; }
}

/** The session context with the project's name stands near the start of a transcript (at 240 KB when measured). */
const NAME_HEAD_BYTES = 2 * 1024 * 1024;

/** The name claude.ai gives project `id`, from the head of one of its threads' transcripts, or ''. */
function appName(id, transcript) {
  if (!isProjectId(id)) return '';
  let fd;
  try {
    fd = fs.openSync(transcript, 'r');
    const buf = Buffer.alloc(NAME_HEAD_BYTES);
    const head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, NAME_HEAD_BYTES, 0));
    // One JSON string per line: the quotes around the name are escaped once.
    const m = new RegExp(`Project: \\\\"([^\\n]{1,400}?)\\\\" \\(id: \`${id}\`\\)`).exec(head);
    if (!m) return '';
    try { return cleanName(JSON.parse(`"${m[1]}"`)); } catch { return ''; }
  } catch { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** Read every noted transcript once and store the projects' own names; a transcript without one yet stays noted. */
function resolveNames(home = os.homedir()) {
  const names = {};
  for (const [id, file] of Object.entries(mapOf(readMarker(home), 'nameSources'))) {
    const name = appName(id, file);
    if (name) names[id] = name;
    else if (!fs.existsSync(file)) names[id] = '';
  }
  if (!Object.keys(names).length) return;
  const known = readMarker(home);
  if (!known) return;
  const out = { ...known, projectNames: { ...mapOf(known, 'projectNames') }, nameFrom: { ...mapOf(known, 'nameFrom') }, nameSources: { ...mapOf(known, 'nameSources') } };
  for (const [id, name] of Object.entries(names)) {
    delete out.nameSources[id];
    if (!name || out.nameFrom[id] === 'user') continue;
    out.projectNames[id] = name;
    out.nameFrom[id] = 'app';
  }
  try { save(home, out); } catch { /* the next list tries again */ }
}

module.exports = { FILE, FLAG_PREFIX, NAME_MAX, readMarker, threadSeen, recordThreadSeen, liveFlag, projectHinted, markProjectHinted, blockChecked, blockDue, markBlockChecked, projectName, setProjectName, isProjectId, noteNameSource, appName, resolveNames };
