/**
 * @module ship/lib/ci-quota
 * @description Machine-wide memory of an exhausted GitHub Actions quota (#752).
 *
 * When the minutes / spending limit are used up, checks fail within seconds with
 * zero steps and a billing annotation. Without a shared record every session
 * rediscovers that on its own and asks the user again. The record lives in
 * `~/.claude/devops-ci-quota.json` (override: env DEVOPS_CI_QUOTA_FILE, or the
 * `file` option), keyed by the GitHub ACCOUNT (`owner` of origin, lower-case):
 * minutes and spending limit are shared by every private repo of that account,
 * so one answer covers all of its projects, sessions and worktrees. A PUBLIC repo
 * pays no minutes: its CI goes on while the account is blocked, so it never reads
 * the account's record and has a key of its own (`owner#repo`).
 *
 * Detection is NOT done here: ci-account-limits.js (#768) is the single detector.
 * A record is only ever created when it reports kind "actions-minutes" for every
 * failed check (see MINUTES_KIND) — never from a real red check or an artifact
 * quota hit (the latter resets on its own schedule and does not stop jobs).
 * It expires at the reset date (unknown → 1st of next month, UTC) and is dropped
 * as soon as a check on the account runs for real again. The user's decision is
 * stored only on an explicit answer and can be revoked.
 *
 * The decision lives apart from the block (`decisions[key]`) and is valid for the
 * whole quota period: until the block's reset date at the time of the answer
 * (`validUntil`). The block can clear and come back within that period without a
 * new question; the first minutes block of the NEXT period asks again
 * (interactive ships) — see release-results.md § Account-limited CI.
 */

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";

export const DECISIONS = ["skip-checks", "wait"];

/** The only ci-account-limits kind that is recorded: it stops every job of the account. */
export const MINUTES_KIND = "actions-minutes";

export function storePath(file) {
  return file || process.env.DEVOPS_CI_QUOTA_FILE || join(homedir(), ".claude", "devops-ci-quota.json");
}

/** `owner/repo` (lower-case) from the origin remote, or null. */
export function repoKey(cwd, { remoteUrl } = {}) {
  let url = remoteUrl;
  if (url === undefined) {
    try {
      url = execFileSync("git", ["remote", "get-url", "origin"], { windowsHide: true,
        cwd, encoding: "utf8", timeout: 10_000, stdio: ["pipe", "pipe", "pipe"],
      }).trim();
    } catch { return null; }
  }
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url || "");
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function accountOf(key) {
  return key ? key.split("/")[0] : null;
}

/** "public" | "private" | "internal", or null without an answer (offline, no gh). An answer is asked for once per process. */
const visibilities = new Map();
function visibilityOf(repo, cwd, api) {
  if (!visibilities.has(repo)) {
    let visibility = null;
    try { visibility = api(`repos/${repo}`, cwd)?.visibility || null; } catch { /* the account's record applies */ }
    if (!visibility) return null; // the server lives for days: a moment offline must not stay the answer
    visibilities.set(repo, visibility);
  }
  return visibilities.get(repo);
}

function ghApi(path, cwd) {
  return JSON.parse(execFileSync("gh", ["api", path], {
    windowsHide: true, cwd, encoding: "utf8", timeout: 20_000, stdio: ["pipe", "pipe", "pipe"],
  }));
}

/**
 * Store key: the GitHub account (owner, lower-case) of the origin remote, or null.
 * `owner#repo` for a public repo, asked only while a block of the account is recorded.
 */
export function quotaKey(cwd, { remoteUrl, file, now, api = ghApi } = {}) {
  const repo = repoKey(cwd, { remoteUrl });
  const account = accountOf(repo);
  if (!account || !readRecord(account, { now, file })) return account;
  return visibilityOf(repo, cwd, api) === "public" ? repo.replace("/", "#") : account;
}

/**
 * May a run of this repo end the block stored under `key`? A public repo runs without paid minutes, so its green run
 * says nothing about the account (#1446): only a repo known to be private does. Without an answer the block stays.
 */
export function mayEndBlock(cwd, key, { remoteUrl, api = ghApi } = {}) {
  if (!key) return false;
  if (key.includes("#")) return true; // a public repo's own record
  return isPrivateRepo(cwd, { remoteUrl, api });
}

/** Does GitHub say the origin repo is not public? Unknown (offline, no gh, no origin): false. */
export function isPrivateRepo(cwd, { remoteUrl, api = ghApi } = {}) {
  const repo = repoKey(cwd, { remoteUrl });
  return !!repo && ["private", "internal"].includes(visibilityOf(repo, cwd, api));
}

/** 1st of the next month 00:00 UTC (the documented fallback when the reset date is unknown). */
export function nextMonthResetUtc(now = Date.now()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

function load(file) {
  let data;
  try { data = JSON.parse(readFileSync(storePath(file), "utf8")); } catch { data = null; }
  if (!data || typeof data.repos !== "object" || !data.repos) data = { version: 1, repos: {} };
  if (typeof data.decisions !== "object" || !data.decisions) data.decisions = {};
  // Stores from before #949 have no `disabledWorkflows` — read them as empty.
  if (typeof data.disabledWorkflows !== "object" || !data.disabledWorkflows || Array.isArray(data.disabledWorkflows)) data.disabledWorkflows = {};
  // Pre-TTL stores kept the decision inside the block record — move it out.
  for (const [key, rec] of Object.entries(data.repos)) {
    if (rec && rec.decision) {
      if (!data.decisions[key]) data.decisions[key] = rec.decision;
      delete rec.decision;
    }
  }
  // Per-repo stores (`owner/repo`) fold into the account: earliest detection,
  // latest reset, newest answer.
  for (const [key, rec] of Object.entries(data.repos)) {
    const acc = accountOf(key);
    if (acc === key) continue;
    const cur = data.repos[acc];
    data.repos[acc] = !cur ? rec : {
      detectedAt: [cur.detectedAt, rec.detectedAt].sort()[0],
      resetAt: [cur.resetAt, rec.resetAt].sort().pop(),
    };
    delete data.repos[key];
  }
  for (const [key, dec] of Object.entries(data.decisions)) {
    const acc = accountOf(key);
    if (acc === key) continue;
    const cur = data.decisions[acc];
    if (!cur || String(dec?.decidedAt) > String(cur.decidedAt)) data.decisions[acc] = dec;
    delete data.decisions[key];
  }
  return data;
}

/**
 * The decision's expiry: its `validUntil` (the period's reset); an answer from
 * before validUntil existed lasts until the 1st of the month after it was given.
 * A missing or garbled date expires at once.
 */
function decisionExpiresAt(dec) {
  const until = Date.parse(dec?.validUntil);
  if (Number.isFinite(until)) return until;
  const t = Date.parse(dec?.decidedAt);
  return Number.isFinite(t) ? Date.parse(nextMonthResetUtc(t)) : NaN;
}

/** This period's decision for the key, or null. Mutates `data` when expired; returns [decision, changed]. */
function activeDecision(data, key, now) {
  const dec = data.decisions[key];
  if (!dec) return [null, false];
  if (!(decisionExpiresAt(dec) > now)) { delete data.decisions[key]; return [null, true]; }
  return [{ ...dec, expiresAt: new Date(decisionExpiresAt(dec)).toISOString() }, false];
}

function save(data, file) {
  const p = storePath(file);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, p);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

/** Active record for the account, or null. An expired record is removed on the way. */
export function readRecord(key, { now = Date.now(), file } = {}) {
  if (!key) return null;
  const data = load(file);
  const rec = data.repos[key];
  if (!rec) return null;
  // `!(… > now)`: a garbled `resetAt` (NaN) expires too, instead of never.
  if (!(Date.parse(rec.resetAt) > now)) {
    delete data.repos[key];
    try { save(data, file); } catch { /* read-only home — still report expired */ }
    return null;
  }
  const [decision, changed] = activeDecision(data, key, now);
  if (changed) { try { save(data, file); } catch { /* still report it expired */ } }
  return { key, ...rec, ...(decision ? { decision } : {}) };
}

/** Record (or refresh) a detected block; this period's decision applies to it. */
export function recordBlock(key, { now = Date.now(), file, resetAt } = {}) {
  if (!key) return null;
  const data = load(file);
  const prev = data.repos[key];
  data.repos[key] = {
    detectedAt: prev?.detectedAt || new Date(now).toISOString(),
    resetAt: resetAt || nextMonthResetUtc(now),
  };
  data.lastBlocks = { ...(data.lastBlocks || {}), [key]: data.repos[key].resetAt };
  const [decision] = activeDecision(data, key, now);
  save(data, file);
  return { key, ...data.repos[key], ...(decision ? { decision } : {}) };
}

/** Store the user's explicit answer for the block's period. Only meaningful while a block is recorded; returns null otherwise. */
export function setDecision(key, value, { now = Date.now(), file } = {}) {
  if (!DECISIONS.includes(value)) throw new Error(`decision must be one of ${DECISIONS.join(", ")}`);
  const rec = readRecord(key, { now, file });
  if (!rec) return null;
  const data = load(file);
  if (!data.repos[key]) return null; // cleared by another session in between
  const validUntil = data.repos[key].resetAt;
  data.decisions[key] = { value, decidedAt: new Date(now).toISOString(), validUntil };
  save(data, file);
  return { key, ...data.repos[key], decision: { ...data.decisions[key], expiresAt: validUntil } };
}

/** Forget the user's decision; the detected block stays until it expires or checks run again. */
export function revokeDecision(key, { file } = {}) {
  if (!key) return false;
  const data = load(file);
  if (!data.decisions[key]) return false;
  delete data.decisions[key];
  save(data, file);
  return true;
}

/** How long an early quota probe verdict is reused per account (lib/ci-quota-probe.js). */
export const PROBE_TTL_MS = 10 * 60_000;

/** The cached probe verdict for the account, or null when absent/older than PROBE_TTL_MS. */
export function readProbe(key, { now = Date.now(), file } = {}) {
  if (!key) return null;
  const p = load(file).probes?.[key];
  if (!p || !(now - Date.parse(p.at) < PROBE_TTL_MS)) return null;
  return p;
}

/** Cache a probe verdict ({ status: "exhausted"|"healthy"|"unknown", ... }). Best effort. */
export function writeProbe(key, verdict, { now = Date.now(), file } = {}) {
  if (!key) return null;
  try {
    const data = load(file);
    data.probes = { ...(data.probes || {}), [key]: { ...verdict, at: new Date(now).toISOString() } };
    save(data, file);
    return data.probes[key];
  } catch { return null; }
}

/** Drop the block (checks ran with steps again). The user's answer stays valid for its period. */
export function clearRecord(key, { file } = {}) {
  if (!key) return false;
  const data = load(file);
  if (!data.repos[key]) return false;
  delete data.repos[key];
  save(data, file);
  return true;
}

/**
 * Workflows this plugin disabled while a skip-checks decision was active (#949).
 * `disabledWorkflows[owner/repo] = { ids: [{id, name, path}], disabledAt, until,
 * state }` with state "pending-disable" (write-ahead, `gh workflow disable` not
 * confirmed yet), "disabled" or "pending-enable" (re-enable failed or is
 * running; retried by the next sweep). Keyed by repo (lower-case), not account:
 * the workflows belong to a repo. The record is the only thing that may later
 * re-enable a workflow, so a workflow the user disabled by hand is never in it.
 */
export const WORKFLOW_STATES = ["pending-disable", "disabled", "pending-enable"];

/** All records, `{ "owner/repo": record }`. */
export function listDisabled({ file } = {}) {
  return load(file).disabledWorkflows;
}

/** The record for one repo, or null. */
export function readDisabled(repo, { file } = {}) {
  return (repo && load(file).disabledWorkflows[repo]) || null;
}

/**
 * Create or extend the record BEFORE the workflows are disabled (write-ahead): a
 * crash between `gh workflow disable` and a later write still leaves every id
 * recorded. New ids are merged into an existing record; enabling an id that
 * never got disabled is a no-op, so over-recording is harmless.
 */
export function recordDisabled(repo, { ids, until, state = "pending-disable", now = Date.now(), file } = {}) {
  if (!repo) return null;
  if (!WORKFLOW_STATES.includes(state)) throw new Error(`state must be one of ${WORKFLOW_STATES.join(", ")}`);
  const data = load(file);
  const prev = data.disabledWorkflows[repo];
  const merged = [...(prev?.ids || [])];
  for (const w of ids || []) if (!merged.some(m => m.id === w.id)) merged.push({ id: w.id, name: w.name, path: w.path });
  data.disabledWorkflows[repo] = {
    ids: merged,
    disabledAt: prev?.disabledAt || new Date(now).toISOString(),
    until: until || prev?.until || nextMonthResetUtc(now),
    state,
  };
  save(data, file);
  return { repo, ...data.disabledWorkflows[repo] };
}

/** Flip the state of an existing record (re-read from disk: another session may have rewritten the file). */
export function setDisabledState(repo, state, { file } = {}) {
  if (!WORKFLOW_STATES.includes(state)) throw new Error(`state must be one of ${WORKFLOW_STATES.join(", ")}`);
  const data = load(file);
  if (!data.disabledWorkflows[repo]) return null;
  data.disabledWorkflows[repo].state = state;
  save(data, file);
  return { repo, ...data.disabledWorkflows[repo] };
}

/** Drop the record — only after every recorded workflow is verifiably active again. */
export function dropDisabled(repo, { file } = {}) {
  const data = load(file);
  if (!data.disabledWorkflows[repo]) return false;
  delete data.disabledWorkflows[repo];
  save(data, file);
  return true;
}

/** How long after a period's reset a workflow that is still off is worth a question. */
export const PAUSE_ECHO_MS = 45 * 86_400_000;

/**
 * The reset date of the account's current or last pause, or null when there was none lately. Outlives the block
 * itself (`clearRecord`): a workflow the pause left off shows only afterwards (#1446).
 */
export function lastPauseReset(account, { now = Date.now(), file } = {}) {
  if (!account) return null;
  const data = load(file);
  const dates = [data.repos[account]?.resetAt, data.lastBlocks?.[account], data.decisions[account]?.validUntil]
    .filter((d) => Number.isFinite(Date.parse(d))).sort();
  const last = dates.pop();
  return last && Date.parse(last) + PAUSE_ECHO_MS > now ? last : null;
}

/** The ids of `ids` not yet reported for this pause; marks them as reported. */
export function claimHandDisabled(repo, period, ids, { file } = {}) {
  const data = load(file);
  const prev = data.reportedDisabled?.[repo];
  const known = prev?.period === period ? prev.ids : [];
  const fresh = ids.filter((id) => !known.includes(id));
  if (!fresh.length) return [];
  data.reportedDisabled = { ...(data.reportedDisabled || {}), [repo]: { period, ids: [...known, ...fresh] } };
  save(data, file);
  return fresh;
}

/** Compact, JSON-safe view for ship tool results. */
export function describeRecord(rec) {
  if (!rec) return null;
  return {
    account: rec.key,
    detectedAt: rec.detectedAt,
    resetAt: rec.resetAt,
    decision: rec.decision?.value || null,
    decidedAt: rec.decision?.decidedAt || null,
    decisionExpiresAt: rec.decision?.expiresAt || null,
  };
}
