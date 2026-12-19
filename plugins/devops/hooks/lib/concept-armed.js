/**
 * @module concept-armed
 * @description An open artifact concept page wakes no Claude Project thread and no
 *   local session: its read-back check (artifact-fallback.md § Wake) is the only
 *   pickup. That check is a session-scoped cron, so it dies with every session,
 *   and the "arm it" mandates (`concept-artifact.js record` `next`, the
 *   ss.concept.resume hint) were text only: on 2026-12-18 the audit page's
 *   "implement" submit sat unread for 14 hours, because no session ever armed
 *   the check, while the page said "sent". stop.concept.armed blocks the first
 *   stop of a session start that has an open page and no armed check.
 *
 *   The marker `dotclaude-devops-concept-armed` per session says "settled since
 *   this session started": written when a turn armed a wait or after the one
 *   block; ss.concept.resume deletes it at every session start, because the
 *   check died with the previous process.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MARKER = 'dotclaude-devops-concept-armed';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const URL_RE = /^https:\/\/claude\.ai\/(code\/)?artifact\/[A-Za-z0-9-]{6,}\/?$/;
/** Tools that arm a read-back check: a session cron, a wake-up, a remote send_later. */
const ARM_RE = /^(?:CronCreate|ScheduleWakeup|mcp__[\w-]+__send_later)$/;

/** Open artifact concepts of `root` (`.claude/concepts/<slug>/artifact.json`, open, valid url, < 30 days). */
function openArtifactConcepts(root, now = Date.now()) {
  const base = path.join(root || process.cwd(), '.claude', 'concepts');
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  const out = [];
  for (const slug of names) {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(slug)) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(base, slug, 'artifact.json'), 'utf8'));
      if (!rec || rec.open !== true || !URL_RE.test(String(rec.url || ''))) continue;
      const at = Date.parse(rec.updated_at || rec.recorded_at || '');
      if (!Number.isFinite(at) || now - at > MAX_AGE_MS) continue;
      out.push({ slug, url: rec.url });
    } catch { /* not an artifact concept */ }
  }
  return out;
}

function blockReason(concepts) {
  const list = concepts.map((c) => `${c.slug} (${c.url})`).join(', ');
  return [
    `[stop.concept.armed] An artifact concept page is open: ${list}. Nothing wakes this session when the person submits`,
    'there (a Claude Project thread is never woken, the page\'s comment wake reaches cloud sessions only), and this',
    'session has no read-back check armed: a submit would wait unread until someone asks.',
    'Arm it now: a recurring session-scoped CronCreate every 5 minutes (in a thread, send_later re-armed at 5 minutes',
    'also works) whose prompt reads the submissions back per auto-concept artifact-fallback.md § Read back; then',
    'read the store once right away, since a submit may already wait. If the page is finished, close it instead',
    '(concept-artifact.js close). This fires once per session start.',
  ].join('\n');
}

module.exports = { MARKER, ARM_RE, openArtifactConcepts, blockReason };
