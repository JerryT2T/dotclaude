#!/usr/bin/env node
/**
 * @script concept-artifact
 * @version 0.4.0
 * @plugin devops
 * @description The artifact copy of a concept page (#589) — the no-bridge path
 *   of `/auto-concept`, and the default in a Claude Projects thread. The
 *   decisions land in the artifact's `db` store instead of the localhost
 *   bridge.
 *
 *   The engine page stays byte-for-byte what `docs/concepts/` holds. The build
 *   inserts ONE wrapper `<script>` right after the opening `<head>` tag, so it
 *   runs before any engine code, and writes the copy next to the source as
 *   `<name>.artifact.html`. The wrapper is `scripts/lib/concept-artifact-page.js`
 *   (store layout and rules there): one document per submission, one draft
 *   document per page load, live sync between viewers, the offline queue
 *   driven without a heartbeat, and `/reload` from the newest `_processed_at`.
 *
 *   The session side has no live channel: nothing wakes it when someone
 *   submits. It keeps a small record per concept under
 *   `.claude/concepts/<slug>/artifact.json` (url, processed submission ids),
 *   which `ss.concept.resume` reads on every session start, so a restarted or
 *   replaced session still knows where to look.
 *
 *   Usage:
 *     concept-artifact.js --artifact <page.html> [--out <path>] [--thread]
 *         build the copy → { ok, source, out, capabilities, icon, readBack }
 *     concept-artifact.js record --page <page.html> --url <artifact url> [--root <dir>]
 *         after the first publish: remember the artifact for this concept
 *     concept-artifact.js digest --page <page.html> --submissions <file> [--drafts <file>] [--session <id>] [--root <dir>]
 *         the ArtifactData listings saved to files → what to process, who
 *         sent what, notes typed after the last submit, and the ack writes;
 *         with --session it first takes the pickup claim (#1284) and hands
 *         back nothing to process while another session holds it
 *     concept-artifact.js claim --page <page.html> --session <id> [--root <dir>]
 *         take the pickup claim alone (one owning session per submission)
 *     concept-artifact.js mark --page <page.html> --ids <id,id> [--session <id>] [--root <dir>]
 *         after processing: record those submissions as done, release the claim
 *     concept-artifact.js close --page <page.html> [--root <dir>]
 *         the concept is closed: no more session-start hints
 *     concept-artifact.js watch --page <page.html> [--root <dir>]
 *         is a watcher alive? Else hand out the launch data for one: the
 *         `devops:concept-watcher` agent and the backstop cron (lib/concept-watcher.js)
 *     concept-artifact.js wait --page <page.html> --watcher <id> [--first] [--root <dir>]
 *         run by the watcher: hold the pause, print `QUERY <filter>` or `END <reason>`
 *     concept-artifact.js unwatch --page <page.html> [--watcher <id>] [--root <dir>]
 *         the watcher ended: drop its beat
 *   Prints one JSON object on stdout (`wait`: one line). Exit 2 on bad arguments.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const page = require('./lib/concept-artifact-page');
const { patchCsp } = require('./lib/concept-csp');
const W = require('./lib/concept-watcher');
const { isCloud } = require('../hooks/lib/environment');
const { CLOUD_WAKE } = require('../hooks/lib/concept-armed');
const { storeName } = require('../hooks/lib/concept-state');
const { rootKey, savePointer, restoreRecords } = require('../hooks/lib/concept-pointer');

const START = '<!-- concept-artifact:wrapper:start -->';
const END = '<!-- concept-artifact:wrapper:end -->';
const ICON = 'compass';
const CAPABILITIES = { db: {}, user: {}, comments: {}, assets: {} };
const SUBS = 'submissions';
const DRAFTS = 'drafts';

const PAGE_SRC = fs.readFileSync(path.join(__dirname, 'lib', 'concept-artifact-page.js'), 'utf8');

/**
 * The read-back protocol the wrapper and this CLI speak. Bump it whenever the
 * session-side steps change: a session that learned an older one from its
 * context before a mid-session plugin update gets the hint (#1241).
 * 2 = submissions + record → digest → pickup ack → mark → unacked batch.
 */
const PROTOCOL = 2;
const PROTOCOL_HINT = 'The artifact read-back protocol changed since this concept was last published (plugin update mid-session?). Forget the read-back steps from earlier in this session: record → digest → ops.pickup ack → mark → ops.unacked batch; re-read artifact-fallback.md § Read back before the next step. No concept/decisions document is written any more.';

function pluginVersion() {
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version || ''); } catch { return ''; }
}

const BUILD_SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
function safeBuild(build) { return BUILD_SAFE.test(String(build || '')) ? String(build) : ''; }

// Inlined verbatim. `</script` inside the source would end the tag early.
function wrapperJs(build, thread = false) {
  return `(function () {\n${PAGE_SRC.replace(/<\/script/gi, '<\\/script')}\ninstallConceptArtifact(window, { build: '${safeBuild(build)}'${thread ? ', thread: true' : ''} });\n})();`;
}
const WRAPPER_JS = wrapperJs('');

/** `build` stamps this build, so an open view can tell that a newer one was published (#1241). */
function wrapperBlock(build, thread = false) {
  const b = safeBuild(build);
  return `${START}<script${b ? ` data-ca-build="${b}"` : ''}>${wrapperJs(b, thread)}</script>${END}`;
}

/** Remove a previously inserted wrapper so a re-run replaces instead of stacking. */
function stripWrapper(html) {
  const s = html.indexOf(START);
  if (s < 0) return html;
  const e = html.indexOf(END, s);
  if (e < 0) return html;
  return html.slice(0, s) + html.slice(e + END.length);
}

/**
 * Insert the wrapper right after the opening <head> tag (else <html>).
 * @returns {{ok:true,html:string}|{ok:false,reason:string}}
 */
function wrap(source, build, thread = false) {
  const html = patchCsp(stripWrapper(String(source)));
  const m = /<head(\s[^>]*)?>/i.exec(html) || /<html(\s[^>]*)?>/i.exec(html);
  if (!m) return { ok: false, reason: 'no-head' };
  const at = m.index + m[0].length;
  return { ok: true, html: html.slice(0, at) + wrapperBlock(build, thread) + html.slice(at) };
}

function defaultOut(src) {
  const ext = path.extname(src);
  return path.join(path.dirname(src), `${path.basename(src, ext)}.artifact${ext || '.html'}`);
}

function parseArgs(argv) {
  const opts = { cmd: 'build', artifact: null, out: null, page: null, url: null, submissions: null, drafts: null, ids: null, root: null, session: null, watcher: null, first: false, thread: false };
  let i = 0;
  if (argv[0] && !argv[0].startsWith('--')) { opts.cmd = argv[0]; i = 1; }
  for (; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--artifact') { opts.artifact = v || null; i++; }
    else if (k === '--out') { opts.out = v || null; i++; }
    else if (k === '--page') { opts.page = v || null; i++; }
    else if (k === '--url') { opts.url = v || null; i++; }
    else if (k === '--submissions') { opts.submissions = v || null; i++; }
    else if (k === '--drafts') { opts.drafts = v || null; i++; }
    else if (k === '--ids') { opts.ids = v || null; i++; }
    else if (k === '--root') { opts.root = v || null; i++; }
    else if (k === '--session') { opts.session = v || null; i++; }
    else if (k === '--watcher') { opts.watcher = v || null; i++; }
    else if (k === '--first') opts.first = true;
    else if (k === '--thread') opts.thread = true;
  }
  return opts;
}

// --- the session's record per concept --------------------------------------

/** `docs/concepts/x.html` and `x.artifact.html` are the same concept. */
function slugOf(pagePath, root) {
  const p = String(pagePath || '');
  return storeName(p.slice(0, p.length - path.extname(p).length).replace(/\.artifact$/, ''), root || process.cwd());
}

function recordPath(pagePath, root) {
  return path.join(root || process.cwd(), '.claude', 'concepts', slugOf(pagePath, root), 'artifact.json');
}

function readRecord(pagePath, root) {
  restoreRecords(root || process.cwd()); // cloud: a replaced container lost it
  try { return JSON.parse(fs.readFileSync(recordPath(pagePath, root), 'utf8')); } catch { return null; }
}

/** The refusal for a record that is there but cannot be read (Windows: held open): starting a new one would drop the url and every processed id. */
function lockedRecord(opts) {
  const f = recordPath(opts.page, opts.root);
  for (let i = 0; ; i++) {
    try { fs.readFileSync(f); return null; } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (i >= 5) return { ok: false, reason: `the record ${f} cannot be read right now (${e.code}): nothing was changed, call again` };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function writeRecord(pagePath, root, rec) {
  const f = recordPath(pagePath, root);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, f);
  savePointer(root || process.cwd(), rec);
  return f;
}

const URL_RE = /^https:\/\/claude\.ai\/(code\/)?artifact\/[A-Za-z0-9-]{6,}\/?$/;

// --- ownership across restarts (#1284) --------------------------------------
//
// The owner of an artifact concept is its project folder plus its slug, not a
// session: the record lives in that folder, so every session working there
// (the original one, its successor after a restart, a resumed one) owns it.
// A session in another folder never does. Exactly one of the owners picks a
// submission up: `claim` takes `.claude/concepts/<slug>/pickup.lock`
// atomically, `mark` (or the lock aging past CLAIM_TTL_MS) releases it.

/** A pickup claim older than this belongs to a session that died mid-pickup. */
const CLAIM_TTL_MS = 10 * 60 * 1000;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function lockPath(pagePath, root) {
  return path.join(path.dirname(recordPath(pagePath, root)), 'pickup.lock');
}

function readLock(pagePath, root) {
  try { return JSON.parse(fs.readFileSync(lockPath(pagePath, root), 'utf8')); } catch { return null; }
}

/** The record names another folder as owner: this session must leave it alone. */
function foreignOwner(rec, root) {
  return !!(rec && rec.owner && rec.owner.root && rec.owner.root !== rootKey(root));
}

/**
 * Take the pickup claim for this session. Refused while another session holds
 * a fresh claim, or when the record belongs to another folder.
 * @returns {{ok:boolean, claimed?:boolean, foreign?:boolean, claimedBy?:string, since?:string, reason?:string}}
 */
function claim(opts, now = Date.now()) {
  if (!opts.page || !opts.session) return { ok: false, reason: 'claim needs --page and --session' };
  if (!SESSION_RE.test(String(opts.session))) return { ok: false, reason: 'not a session id' };
  const rec = readRecord(opts.page, opts.root);
  if (foreignOwner(rec, opts.root)) return { ok: false, foreign: true, owner: rec.owner.root, reason: 'this concept belongs to another project folder' };
  const file = lockPath(opts.page, opts.root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify({ session: String(opts.session), at: new Date(now).toISOString() });
  try {
    fs.writeFileSync(file, body, { flag: 'wx' });
    return { ok: true, claimed: true, file };
  } catch (e) {
    if (e.code !== 'EEXIST') return { ok: false, reason: 'lock unwritable', error: e.message };
  }
  const held = readLock(opts.page, opts.root);
  const refused = (h) => ({ ok: false, claimedBy: h.session, since: h.at, reason: 'another session is picking this concept up' });
  if (held && held.session === String(opts.session)) {
    // Ours: refreshing it races nobody.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    return { ok: true, claimed: true, file };
  }
  const age = held ? now - Date.parse(held.at || '') : Infinity;
  if (held && Number.isFinite(age) && age < CLAIM_TTL_MS) return refused(held);
  // Stale or unreadable: move it aside (only one rename of the same source
  // can succeed), then create anew with `wx` — two sessions taking over at
  // once never both get the claim.
  try { fs.renameSync(file, `${file}.stale.${process.pid}.${now}`); } catch { /* someone else moved it */ }
  try {
    fs.writeFileSync(file, body, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') return { ok: false, reason: 'lock unwritable', error: e.message };
    const winner = readLock(opts.page, opts.root);
    return winner ? refused(winner) : { ok: false, reason: 'claim raced, try again' };
  }
  for (const n of fs.readdirSync(path.dirname(file))) {
    if (n.startsWith('pickup.lock.stale.')) { try { fs.unlinkSync(path.join(path.dirname(file), n)); } catch { /* gone */ } }
  }
  return { ok: true, claimed: true, file, ...(held ? { tookOverFrom: held.session } : {}) };
}

/** Release the claim — only this session's, or any when no session is named. */
function release(opts) {
  const held = readLock(opts.page, opts.root);
  if (!held && !fs.existsSync(lockPath(opts.page, opts.root))) return false;
  if (opts.session && held && held.session !== String(opts.session)) return false;
  try { fs.unlinkSync(lockPath(opts.page, opts.root)); return true; } catch { return false; }
}

function record(opts) {
  if (!opts.page || !opts.url) return { ok: false, reason: 'record needs --page and --url' };
  if (!URL_RE.test(opts.url)) return { ok: false, reason: 'not a claude.ai artifact url' };
  const locked = lockedRecord(opts);
  if (locked) return locked;
  const prev = readRecord(opts.page, opts.root) || {};
  const now = new Date().toISOString();
  const rec = {
    slug: slugOf(opts.page, opts.root),
    page: String(opts.page).replace(/\\/g, '/').replace(/\.artifact\.html$/, '.html'),
    url: opts.url,
    // #1284: the folder owns the concept, whichever session runs there.
    owner: { root: rootKey(opts.root), slug: slugOf(opts.page, opts.root) },
    recorded_at: prev.recorded_at || now,
    updated_at: now,
    open: true,
    processed: Array.isArray(prev.processed) ? prev.processed : [],
    ...(prev.seen ? { seen: prev.seen } : {}),
    protocol: PROTOCOL,
    plugin_version: pluginVersion(),
  };
  const hint = protocolHint(prev);
  const file = writeRecord(opts.page, opts.root, rec);
  return {
    ok: true,
    file,
    record: rec,
    ...(hint ? { protocolHint: hint } : {}),
    // A redeploy is the next round; the waiting page switches on _processed_at
    // (the wrapper's build-stamp check is only the fallback).
    ...(prev.url ? { release: 'This redeploy is the next round: digest a fresh submissions listing, mark --ids <markIds>, then send ops.unacked as one ArtifactData batch, so every waiting view switches to the new round.' } : {}),
    // Nothing else wakes the session on a submit. Named here because this is
    // the last step every publisher runs.
    next: isCloud() ? cloudNext(opts.root, rec)
      : 'MANDATORY before the turn ends: run `concept-artifact.js watch --page <page>` and start what it hands out, the concept-watcher agent (haiku, looks every 4 min) and the backstop CronCreate (artifact-fallback.md § Wake), no stop while the page is open; and tell the person once to say here when they have decided.',
  };
}

/** What `record` asks for in a cloud container: keep the pointer, wake without a cron. */
function cloudNext(root, rec) {
  const kept = savePointer(root || process.cwd(), rec);
  const keep = kept && kept.kind === 'branch'
    ? `Commit and push ${path.relative(root || process.cwd(), kept.file).replace(/\\/g, '/')} with the page, else this record dies with the container. `
    : kept && kept.kind === 'withheld'
      ? 'This repo is public (or its visibility is unknown), so the link to the page is not stored in it: never commit it. Say in one line that another session needs the link from this chat (in a project also `list_project_artifacts`). '
      : '';
  return `${keep}In a ${CLOUD_WAKE}`;
}

/** The hint when the record was written under another protocol or plugin version (#1241). */
function protocolHint(rec) {
  if (!rec || !rec.url) return null;
  if (rec.protocol === PROTOCOL && (!rec.plugin_version || rec.plugin_version === pluginVersion())) return null;
  return PROTOCOL_HINT;
}

/**
 * True when the built page holds a final report or a round after `round`.
 * An unreadable page or an unknown round counts as true: the guard only stops
 * a mark it can prove early, never one it cannot judge.
 */
function hasRoundAfter(page, root, round) {
  const n = Number(round);
  if (!Number.isFinite(n)) return true;
  let html;
  try { html = fs.readFileSync(path.resolve(root || process.cwd(), page), 'utf8'); } catch { return true; }
  if (/\sdata-final-report[\s=>]/.test(html)) return true;
  return [...html.matchAll(/data-iteration="(\d+)"/g)].some((m) => Number(m[1]) > n);
}

function mark(opts) {
  if (!opts.page || !opts.ids) return { ok: false, reason: 'mark needs --page and --ids' };
  const locked = lockedRecord(opts);
  if (locked) return locked;
  // No record (a thread that never ran record): start one, the ids matter more than the url.
  const rec = readRecord(opts.page, opts.root) || { slug: slugOf(opts.page, opts.root), page: String(opts.page).replace(/\\/g, '/'), url: null, open: true, processed: [] };
  const ids = String(opts.ids).split(',').map((s) => s.trim()).filter(Boolean);
  // An implement order is processed only once its result is on the page: a
  // `_processed_at` releases the waiting panel and reloads every open view, so
  // marking it before the final report (or the next round) is built shows the
  // person the same round again, open to submit, instead of "in Umsetzung".
  const pending = rec.implement_order;
  if (pending && !opts.force && (ids.includes(pending.id) || ids.includes(pending.doc_id)) && !hasRoundAfter(opts.page, opts.root, pending.round)) {
    return { ok: false, reason: `implement order ${pending.id} (round ${pending.round}) is not done on the page: build and publish the final report (or the next round) first, then mark. --force only to drop the order.` };
  }
  const set = new Set(rec.processed || []);
  ids.forEach((id) => set.add(id));
  rec.processed = [...set].slice(-500);
  rec.updated_at = new Date().toISOString();
  rec.last_processed_at = rec.updated_at;
  // The implement order (#1240) ends with its submission.
  const order = rec.implement_order;
  if (order && (set.has(order.id) || set.has(order.doc_id))) delete rec.implement_order;
  const file = writeRecord(opts.page, opts.root, rec);
  // The pickup is over: the next submission may go to any owning session.
  // Only this session's own claim; a mark without --session leaves another
  // session's claim alone (it ages out after CLAIM_TTL_MS).
  if (opts.session) release(opts);
  // The db half follows from a fresh listing: digest's ops.unacked carries
  // the writes with the versions ArtifactData requires (if_version).
  return { ok: true, file, processed: ids, next: 'list "submissions" again, digest, send ops.unacked as one ArtifactData batch' };
}

function close(opts) {
  if (!opts.page) return { ok: false, reason: 'close needs --page' };
  const rec = readRecord(opts.page, opts.root);
  if (!rec) return { ok: false, reason: 'no record' };
  rec.open = false;
  rec.closed_at = new Date().toISOString();
  delete rec.implement_order;
  release({ page: opts.page, root: opts.root });
  const watching = W.clearWatcher(watchDir(opts));
  return {
    ok: true,
    file: writeRecord(opts.page, opts.root, rec),
    next: `CronDelete the read-back check of this page${watching ? ' and TaskStop its concept-watcher agent' : ''}.`,
  };
}

// --- digest: what a read-back hands the session -----------------------------

/**
 * Documents out of an ArtifactData listing. Its text, as observed
 * (2026-11-23): a heading line, a BEGIN/END banner, and one JSON object per
 * line, `{"id", "data", "version", "updatedAt"}`. Also taken: one JSON value
 * (an array, or an object with `documents` / `docs` / `items` / `results` /
 * `rows`), entries named `doc_id` / `fields` / `value` or bare bodies.
 * @returns {{id:string, data:object, version:(number|null)}[]}
 */
function parseDocs(raw) {
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch {
      v = v.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    }
  }
  // A listing of exactly one document is itself valid JSON: that document, not a wrapper.
  if (v && !Array.isArray(v) && typeof v === 'object' && v.id && v.data && typeof v.data === 'object' && !Array.isArray(v.data)) v = [v];
  if (v && !Array.isArray(v) && typeof v === 'object') {
    v = v.documents || v.docs || v.items || v.results || v.rows || v.data || [];
  }
  if (!Array.isArray(v)) return [];
  return v.map((e) => {
    if (!e || typeof e !== 'object') return null;
    const body = [e.data, e.fields, e.value].find((x) => x && typeof x === 'object' && !Array.isArray(x)) || e;
    const id = String(e.id || e.doc_id || e.docId || (e.path && String(e.path).split('/').pop()) || body.submission_id || body.tab || '');
    const version = Number.isInteger(e.version) ? e.version : null;
    return { id, data: body, version };
  }).filter(Boolean);
}

function clip(s, n = 300) {
  const t = typeof s === 'string' ? s : JSON.stringify(s);
  return t && t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * @param {{submissions:*, drafts?:*, processed?:string[], now?:number}} input
 */
function digestDocs({ submissions, drafts, processed = [], now = Date.now() }) {
  const done = new Set(processed);
  const subs = parseDocs(submissions).map((d) => ({ ...d, sid: String(d.data.submission_id || d.id) }));
  const open = subs
    .filter((d) => !d.data._processed_at && d.data.submitted !== false && !done.has(d.sid) && !done.has(d.id))
    .sort((a, b) => (Number(a.data._storedAtMs) || 0) - (Number(b.data._storedAtMs) || 0));
  // A tab that sent the same round twice (a re-send after "not stored")
  // meant its newer payload; the older one is reported, not processed.
  const newestPer = new Map();
  open.forEach((d) => newestPer.set(`${d.data.iteration}|${d.data._tab || d.id}`, d.sid));
  const process = open.filter((d) => newestPer.get(`${d.data.iteration}|${d.data._tab || d.id}`) === d.sid);
  const superseded = open.filter((d) => !process.includes(d));
  const rounds = {};
  process.forEach((d) => {
    const r = String(d.data.iteration == null ? '?' : d.data.iteration);
    rounds[r] = rounds[r] || { iteration: r, submissions: [], actions: [], senders: [] };
    rounds[r].submissions.push(d.sid);
    if (!rounds[r].actions.includes(d.data.action)) rounds[r].actions.push(d.data.action);
    const who = d.data._by || d.data._tab || d.sid;
    if (!rounds[r].senders.includes(who)) rounds[r].senders.push(who);
  });
  const roundList = Object.values(rounds).map((r) => ({ ...r, several: r.submissions.length > 1 }));

  const draftDocs = parseDocs(drafts).map((d) => d.data);
  const lastSubmitAt = subs.reduce((m, d) => Math.max(m, Number(d.data._storedAtMs) || 0), 0);
  const merged = page.mergeDrafts(draftDocs).values;
  const lateEdits = Object.keys(merged)
    .filter((k) => merged[k].s > lastSubmitAt)
    .map((k) => ({ key: k, value: clip(merged[k].v), by: merged[k].by || merged[k].tab, at: new Date(merged[k].s).toISOString() }));
  const overwritten = [];
  draftDocs.forEach((d) => (Array.isArray(d.superseded) ? d.superseded : []).forEach((s) => {
    if (s && s.key) overwritten.push({ key: s.key, value: clip(s.value), by: d.by || d.tab, replaced_by_tab: s.by_tab, at: s.at ? new Date(s.at).toISOString() : null });
  }));

  const iso = new Date(now).toISOString();
  // ArtifactData batch `writes` entries; an existing document needs its
  // last-read version, or the whole batch writes nothing.
  const op = (d, data) => ({ op: 'update', collection: SUBS, doc_id: d.id, data, ...(d.version ? { if_version: d.version } : {}) });
  // Processed here (mark ran) but the db never heard it (the session stopped
  // between mark and its writes): the page would wait forever. Re-send.
  const unacked = subs.filter((d) => !d.data._processed_at && (done.has(d.sid) || done.has(d.id)))
    .map((d) => op(d, { _processed_at: iso }));
  return {
    ok: true,
    count: { stored: subs.length, open: open.length, process: process.length },
    process: process.map((d) => ({ id: d.sid, doc_id: d.id, iteration: d.data.iteration, action: d.data.action, by: d.data._by || '', tab: d.data._tab || '', stored_at: d.data._artifactStoredAt || null, wake: d.data._wake || null })),
    superseded: superseded.map((d) => ({ id: d.sid, doc_id: d.id, iteration: d.data.iteration, by: d.data._by || d.data._tab || '' })),
    rounds: roundList,
    lateEdits,
    overwritten,
    ops: {
      // Every open submission is acked together (superseded ones too): the
      // round they belong to is handled once.
      pickup: open.filter((d) => !d.data._picked_up_at).map((d) => op(d, { _picked_up_at: iso })),
      unacked,
    },
    markIds: open.map((d) => d.id).join(','),
    // #1240: the implement click arrives here, so its mandate does too. A rule
    // only in the skill files lost to an older "concept only" brief and an
    // overlapping thread in a session that never loaded them.
    ...implementOrder(process),
  };
}

/** The mandate the digest carries when a submission to process is an implement click (#1240). */
function implementOrder(process) {
  const impl = process.find((d) => d.data && d.data.action === 'implement');
  // `iterate` beside `implement` in one round: the reply asks which counts
  // (artifact-fallback.md § Read back step 4), so no mandate then.
  if (!impl || process.some((d) => d.data && d.data.action && d.data.action !== 'implement')) return {};
  const who = impl.data._by ? ` by ${impl.data._by}` : '';
  const round = impl.data.iteration != null ? ` (round ${impl.data.iteration})` : '';
  return {
    implement: true,
    next: `MANDATORY — IMPLEMENT ORDER${who}${round}: this click is the person's approval for the whole approved scope. ` +
      'It is newer than, and overrides, any earlier "concept only" brief or coordinator note. Start the build in THIS turn ' +
      '(auto-concept SKILL.md Step 5b: reality check, then auto-agents), on the default execution place. Do NOT ask whether, ' +
      'where or how to implement — no request_decision, no AskUserQuestion, no "shall I". Another open concept or thread on ' +
      'the same files is no reason to ask: build this one, keep the overlap easy to swap, name it in the PR and the report.',
  };
}

/** A saved listing (text file) or an ArtifactData out_dir (one JSON file per document). */
function readJsonFile(file) {
  if (!file) return null;
  const f = path.resolve(file);
  if (fs.statSync(f).isDirectory()) {
    return fs.readdirSync(f).filter((n) => n.endsWith('.json')).map((n) => ({
      id: n.slice(0, -5),
      data: JSON.parse(fs.readFileSync(path.join(f, n), 'utf8')),
    }));
  }
  return fs.readFileSync(f, 'utf8');
}

function digest(opts) {
  if (!opts.page || !opts.submissions) return { ok: false, reason: 'digest needs --page and --submissions <file>' };
  let subs;
  let drafts;
  try {
    subs = readJsonFile(opts.submissions);
    drafts = readJsonFile(opts.drafts);
  } catch (e) { return { ok: false, reason: 'unreadable', error: e.message }; }
  const rec = readRecord(opts.page, opts.root);
  // #1284: with --session, exactly one owning session processes a submission.
  if (opts.session) {
    const c = claim(opts);
    if (!c.ok) {
      return {
        ok: true,
        count: { stored: 0, open: 0, process: 0 },
        process: [],
        ops: { pickup: [], unacked: [] },
        markIds: '',
        held: c,
        next: c.foreign
          ? 'This concept belongs to another project folder: do not read, ack or process its submissions here.'
          : `Session ${c.claimedBy} is picking this concept up (since ${c.since}): process nothing, ack nothing; check again at the next read-back.`,
        record: rec ? rec.url : null,
      };
    }
  } else if (foreignOwner(rec, opts.root)) {
    return { ok: false, foreign: true, reason: 'this concept belongs to another project folder' };
  }
  const out = digestDocs({ submissions: subs, drafts, processed: (rec && rec.processed) || [] });
  if (out.implement) recordImplementOrder(opts, rec, out);
  recordSeen(opts, subs);
  const watch = rec && rec.url && rec.open === true && !W.isAlive(W.readWatcher(watchDir(opts)))
    ? { watch: 'No watcher runs for this page: run `concept-artifact.js watch --page <page>` and start its agent before this turn ends.' } : {};
  return { ...out, record: rec ? rec.url : null, ...watch };
}

/** Remember what this read-back saw, so the watcher only reports what came after it. */
function recordSeen(opts, subs) {
  try {
    const rec = readRecord(opts.page, opts.root); // fresh: the implement order may just have been written
    if (!rec) return;
    writeRecord(opts.page, opts.root, { ...rec, seen: W.seenOf(parseDocs(subs)) });
  } catch { /* the watcher then reports a submission twice, nothing is lost */ }
}

// --- the watcher (lib/concept-watcher.js) -----------------------------------

function watchDir(opts) { return path.dirname(recordPath(opts.page, opts.root)); }

function watch(opts, now = Date.now()) {
  if (!opts.page) return { ok: false, reason: 'watch needs --page' };
  const rec = readRecord(opts.page, opts.root);
  if (!rec || !URL_RE.test(String(rec.url || ''))) return { ok: false, reason: 'no record with an artifact url: run record first' };
  if (rec.open !== true) return { ok: false, reason: 'this concept is closed' };
  if (foreignOwner(rec, opts.root)) return { ok: false, foreign: true, reason: 'this concept belongs to another project folder' };
  if (isCloud()) return { ok: false, cloud: true, reason: CLOUD_WAKE };
  const page = rec.page || opts.page;
  const root = path.resolve(opts.root || process.cwd());
  if (!W.isShellSafe(page, root, __filename)) {
    return { ok: false, reason: 'a path holds a quote, $ or backtick, which the printed commands cannot carry: arm a CronCreate every 5 minutes that reads the store back instead' };
  }
  const dir = watchDir(opts);
  if (W.isAlive(W.readWatcher(dir), now)) return { ok: true, alive: true, next: 'A watcher runs already: start none.' };
  const id = `w${now.toString(36)}${process.pid.toString(36)}`;
  W.writeWatcher(dir, { id, started_at: now, at: now });
  return {
    ok: true,
    alive: false,
    ...W.launchSpec({ id, page, url: rec.url, script: path.resolve(__filename), root }),
    next: 'Now: one Agent call with `agent` exactly as given, and one CronCreate with `cron` unless this session already has it. ' +
      'The agent is infrastructure: no agent card, never in `pending`. It ends with one word: NEW → read back now (artifact-fallback.md § Read back), ' +
      'EXPIRED or ERROR → run watch again and start the new agent, REPLACED or CLOSED → nothing, UNAVAILABLE, or this session knows no such agent → CronCreate with `fallback` in place of `cron`.',
  };
}

function unwatch(opts) {
  if (!opts.page) return { ok: false, reason: 'unwatch needs --page' };
  return { ok: true, cleared: W.clearWatcher(watchDir(opts), opts.watcher) };
}

/**
 * An implement click to process becomes an open order in the concept's record
 * (#1240): `pre.concept.implement-order` holds back a decision card or question
 * until the build started or `mark` ran. A re-digest of the same click keeps
 * the order as it is, so the tree it was clicked on stays the baseline.
 */
function recordImplementOrder(opts, prev, out) {
  try {
    const p = out.process.find((x) => x.action === 'implement');
    if (!p) return;
    const rec = prev || { slug: slugOf(opts.page, opts.root), page: String(opts.page).replace(/\\/g, '/'), url: null, open: true, processed: [] };
    if (rec.implement_order && rec.implement_order.id === p.id) return;
    const root = opts.root || process.cwd();
    rec.implement_order = require('../hooks/lib/implement-order').newOrder({ id: p.id, docId: p.doc_id, round: p.iteration, by: p.by, root });
    writeRecord(opts.page, opts.root, rec);
  } catch { /* the mandate in `next` still stands */ }
}

function build(opts) {
  if (!opts.artifact) return { ok: false, reason: 'missing --artifact <page.html>' };
  const src = path.resolve(opts.artifact);
  let source;
  try { source = fs.readFileSync(src, 'utf8'); } catch (e) { return { ok: false, reason: 'unreadable', error: e.message }; }
  const build = Date.now().toString(36);
  const res = wrap(source, build, opts.thread);
  if (!res.ok) return res;
  const out = path.resolve(opts.out || defaultOut(src));
  fs.writeFileSync(out, res.html);
  const hint = protocolHint(readRecord(src, opts.root));
  return {
    ok: true,
    source: src,
    out,
    build,
    protocol: PROTOCOL,
    ...(hint ? { protocolHint: hint } : {}),
    capabilities: CAPABILITIES,
    // The browser tab of claude.ai/artifact/… shows the icon the FIRST publish
    // names; the page itself runs in a sandboxed frame, so a <link rel="icon">
    // in it never reaches the tab. "compass" matches the concept's 🧭.
    icon: ICON,
    readBack: [
      { tool: 'ArtifactData', action: 'list', collection: SUBS, query: { limit: 1000 }, save: 'the result text verbatim to a file (it carries the versions the acks need)' },
      { tool: 'ArtifactData', action: 'list', collection: DRAFTS, query: { limit: 1000 }, out_dir: '<scratchpad>/<slug>-drafts' },
    ],
    note: 'Publish `out` with the Artifact tool, capabilities {db:{},user:{},comments:{},assets:{}} and, on the first publish, icon "compass" (a redeploy keeps both); then `record --page <page> --url <artifact url>`. Read back with readBack (artifact-fallback.md § Read back). No bridge; record names the read-back check you must arm.',
  };
}

function run(opts) {
  switch (opts.cmd) {
    case 'build': return build(opts);
    case 'record': return record(opts);
    case 'digest': return digest(opts);
    case 'mark': return mark(opts);
    case 'close': return close(opts);
    case 'claim': return claim(opts);
    case 'watch': return watch(opts);
    case 'unwatch': return unwatch(opts);
    default: return { ok: false, reason: `unknown command ${opts.cmd}` };
  }
}

module.exports = {
  wrap, stripWrapper, wrapperBlock, wrapperJs, protocolHint, pluginVersion, PROTOCOL, run, parseArgs, parseDocs, digestDocs, record, mark, close, digest, slugOf, recordPath, readRecord,
  claim, release, rootKey, lockPath, CLAIM_TTL_MS, watch, unwatch, watchDir,
  START, END, WRAPPER_JS, CAPABILITIES, URL_RE,
};

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === 'wait') {
    if (!opts.page || !opts.watcher) { process.stdout.write('END ERROR wait needs --page and --watcher\n'); process.exit(2); }
    W.waitStep({ dir: watchDir(opts), id: opts.watcher, first: opts.first, readRecord: () => readRecord(opts.page, opts.root) })
      .then((line) => process.stdout.write(`${line}\n`));
  } else {
    const result = run(opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exit(2);
  }
}
