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
const { restoreRecords } = require('./concept-pointer');

const MARKER = 'dotclaude-devops-concept-armed';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const URL_RE = /^https:\/\/claude\.ai\/(code\/)?artifact\/[A-Za-z0-9-]{6,}\/?$/;
/** Tools that arm a read-back check: a session cron, a wake-up, a remote send_later. */
const ARM_RE = /^(?:CronCreate|ScheduleWakeup|mcp__[\w-]+__send_later)$/;

/** Open artifact concepts of `root` (`.claude/concepts/<slug>/artifact.json`, open, valid url, < 30 days). */
function openArtifactConcepts(root, now = Date.now()) {
  restoreRecords(root || process.cwd());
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

/** A cloud container takes agents and crons with it when it goes idle. */
const CLOUD_WAKE = 'cloud container: a watcher agent or cron dies with it, start neither. Call send_later (30 minutes, prompt opening ' +
  '"Read-back check"); refused or no such tool: tell the person once to say here when they have decided, and promise no read-back.';

function blockReason(concepts, { cloud = false } = {}) {
  const list = concepts.map((c) => `${c.slug} (${c.url})`).join(', ');
  if (cloud) return `[stop.concept.armed] An artifact concept page is open: ${list}, with no read-back check armed. In a ${CLOUD_WAKE} Then read the store once. This fires once per session start.`;
  return [
    `[stop.concept.armed] An artifact concept page is open: ${list}. Nothing wakes this session when the person submits`,
    'there (a Claude Project thread is never woken, the page\'s comment wake reaches cloud sessions only), and this',
    'session has no read-back check armed: a submit would wait unread until someone asks.',
    'Arm it now: run `concept-artifact.js watch --page <page>` and start what it hands out, the concept-watcher agent',
    '(haiku, looks every 4 minutes) and the backstop CronCreate (auto-concept artifact-fallback.md § Wake); then',
    'read the store once right away, since a submit may already wait. If the page is finished, close it instead',
    '(concept-artifact.js close). This fires once per session start.',
  ].join('\n');
}

module.exports = { MARKER, ARM_RE, CLOUD_WAKE, openArtifactConcepts, blockReason };
