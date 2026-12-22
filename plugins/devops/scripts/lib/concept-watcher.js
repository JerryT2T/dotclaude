/**
 * @module concept-watcher
 * @description The cheap pickup of an artifact concept page in a session the page cannot
 *   wake (artifact-fallback.md § Wake). Until 2026-12-22 the session itself looked every
 *   5 minutes, and every look re-read its whole context (634 checks in 7 days, ~620k cached
 *   tokens each, about a tenth of all main-session usage). Now a `devops:concept-watcher`
 *   agent (haiku, almost empty context) looks every ~4 minutes and ends, which wakes the
 *   session, only when a submission is there. A 30-minute session cron stays as the backstop:
 *   it catches an agent that died silently and keeps an idle Desktop session open.
 *
 *   The decisions are made here, not by the small model: `wait` holds the pause and prints
 *   that it goes on (`AGAIN`), the exact filter for the next look, or that the watch is over. The beat file
 *   `.claude/concepts/<slug>/watcher.json` {id, started_at, looked_at, at} says which watcher is the
 *   current one and whether it lives.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FILE = 'watcher.json';
/**
 * One `wait` call. Claude Code moves a subagent's foreground command to the background after
 * 180 s, and earlier at the default Bash timeout of 120 s: the agent then ends its turn and
 * wakes the session for nothing (both live runs of 2026-12-22 did). So a pause is two calls.
 */
const PAUSE_MS = 110 * 1000;
/** Time between two looks at the store. */
const LOOK_MS = 210 * 1000;
/** No beat for this long: the watcher is dead (a beat comes every pause). */
const STALE_MS = 10 * 60 * 1000;
/** A watcher's context grows with every look; a fresh one is cheaper than an old one. */
const MAX_AGE_MS = 3 * 60 * 60 * 1000;
/** The store takes at most 30 values in a `not-in` filter. */
const MAX_IDS = 30;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const AGENT = 'devops:concept-watcher';
/** Off-minute, 30 min apart: below the ~65 min after which the Desktop app closes an idle session. */
const BACKSTOP_CRON = '7,37 * * * *';
const FALLBACK_CRON = '*/5 * * * *';

function watcherPath(dir) { return path.join(dir, FILE); }

function readWatcher(dir) {
  try {
    const w = JSON.parse(fs.readFileSync(watcherPath(dir), 'utf8'));
    return w && typeof w.id === 'string' ? w : null;
  } catch { return null; }
}

function writeWatcher(dir, w) {
  fs.mkdirSync(dir, { recursive: true });
  const f = watcherPath(dir);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(w));
  fs.renameSync(tmp, f);
}

function clearWatcher(dir, id) {
  const w = readWatcher(dir);
  if (id && w && w.id !== id) return false;
  try { fs.rmSync(watcherPath(dir), { force: true }); return Boolean(w); } catch { return false; }
}

function isAlive(w, now = Date.now()) {
  return Boolean(w && Number.isFinite(w.at) && now - w.at < STALE_MS);
}

/**
 * The store filter that matches only a submission this project has not read yet. Known ids
 * alone (independent of the viewers' clocks); with too many, the newest 30 of them plus the
 * stored time before which everything was read; with an odd id, the newest stored time that was
 * read. Ids come from the page's viewers, so only plain ones reach the prompt. What a stored
 * time can miss (a clock that runs behind), the backstop check reads.
 */
function unseenFilter(rec) {
  const seen = (rec && rec.seen) || {};
  const ids = [...new Set([...(Array.isArray(seen.ids) ? seen.ids : []), ...((rec && rec.processed) || [])].map(String))];
  if (ids.length && ids.length <= MAX_IDS && ids.every((i) => ID_RE.test(i))) {
    return [{ field: 'submission_id', op: 'not-in', value: ids }];
  }
  const newest = (Array.isArray(seen.ids) ? seen.ids : []).slice(0, MAX_IDS).map(String);
  if (newest.length === MAX_IDS && Number.isFinite(seen.floor_ms) && newest.every((i) => ID_RE.test(i))) {
    return [{ field: 'submission_id', op: 'not-in', value: newest }, { field: '_storedAtMs', op: '>', value: seen.floor_ms }];
  }
  return [{ field: '_storedAtMs', op: '>', value: ids.length ? Number(seen.stored_at_ms) || 0 : 0 }];
}

/** What a full read-back saw: every id in the listing, newest first, and the stored times the filter needs. */
function seenOf(docs) {
  const list = docs.map((d) => ({ id: String((d.data && d.data.submission_id) || d.id), at: Number(d.data && d.data._storedAtMs) || 0 }))
    .sort((a, b) => b.at - a.at);
  return {
    ids: list.map((d) => d.id),
    stored_at_ms: list.length ? list[0].at : 0,
    ...(list.length > MAX_IDS ? { floor_ms: list[MAX_IDS - 1].at } : {}),
  };
}

/** The commands put these values in double quotes: what a shell expands there must not be in them. */
function isShellSafe(...values) { return values.every((v) => !/["$`\r\n]/.test(String(v))); }

const quote = (s) => `"${String(s).replace(/\\/g, '/')}"`;

function commandBase(verb, { script, page, root }) {
  return `node ${quote(script)} ${verb} --page ${quote(page)} --root ${quote(root)}`;
}

/** The backstop / fallback cron prompt. Opens with "Read-back check": the hooks know the turn as a timer by it. */
function cronPrompt({ page, url, script, root }, withAgent = true) {
  return `Read-back check for the open concept page ${page} (${url}): read the store back per auto-concept artifact-fallback.md § Read back. ` +
    (withAgent ? `Then run ${commandBase('watch', { script, page, root })} and start its agent only when it answers alive:false. ` : 'No watcher agent works in this session: ignore a `watch` line. ') +
    'Nothing new: end the turn without a reply.';
}

/** Everything the session needs to start one watcher, ready to pass on. */
function launchSpec({ id, page, url, script, root }) {
  const wait = `${commandBase('wait', { script, page, root })} --watcher ${id}`;
  return {
    agent: {
      subagent_type: AGENT,
      model: 'haiku',
      run_in_background: true,
      description: 'Watch the open concept page',
      prompt: `Artifact: ${url}\nCollection: submissions\nWAIT command: ${wait}\nEND command: ${commandBase('unwatch', { script, page, root })} --watcher ${id}`,
    },
    cron: { cron: BACKSTOP_CRON, recurring: true, prompt: cronPrompt({ page, url, script, root }) },
    // Agent tool or type missing (a session from before the plugin update), or UNAVAILABLE.
    fallback: { cron: FALLBACK_CRON, recurring: true, prompt: cronPrompt({ page, url, script, root }, false) },
  };
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * One step of the watcher: pause (unless `now`), then say what to do. Ends early when the
 * page is closed or another watcher took over.
 * @returns {Promise<string>} `AGAIN`, `QUERY <filter json>` or `END <CLOSED|REPLACED|EXPIRED>`
 */
async function waitStep({ dir, id, first, readRecord, pauseMs = PAUSE_MS, tickMs = 5000, now = Date.now, wait = sleep }) {
  const until = now() + (first ? 0 : pauseMs);
  for (;;) {
    const rec = readRecord();
    if (!rec || rec.open !== true) return 'END CLOSED';
    const w = readWatcher(dir);
    if (w && w.id !== id) return 'END REPLACED';
    const startedAt = w && Number.isFinite(w.started_at) ? w.started_at : now();
    if (now() - startedAt >= MAX_AGE_MS) return 'END EXPIRED';
    if (now() >= until) {
      const lookedAt = w && Number.isFinite(w.looked_at) ? w.looked_at : 0;
      const look = first || now() - lookedAt >= LOOK_MS;
      writeWatcher(dir, { id, started_at: startedAt, looked_at: look ? now() : lookedAt, at: now() });
      return look ? `QUERY ${JSON.stringify(unseenFilter(rec))}` : 'AGAIN';
    }
    await wait(Math.min(tickMs, Math.max(1, until - now())));
  }
}

module.exports = {
  AGENT, BACKSTOP_CRON, FALLBACK_CRON, STALE_MS, MAX_AGE_MS, MAX_IDS, PAUSE_MS, LOOK_MS,
  isShellSafe, watcherPath, readWatcher, writeWatcher, clearWatcher, isAlive, unseenFilter, seenOf, launchSpec, waitStep,
};
