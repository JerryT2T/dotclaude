/**
 * @module ship/lib/ship-turn
 * @description Per-REPO turn order for whole ships (ship_run): first come, first
 *   served. Every ship of a repo (all worktrees share `git rev-parse
 *   --git-common-dir`) draws a ticket before its preflight; only the ship whose
 *   ticket is first integrates the base, builds, waits for CI and merges. The
 *   others wait WITHOUT building, so a ship builds once, on a base that no
 *   longer moves under it. Other repos never wait on each other.
 *
 *   Why: with 4+ ships of one repo running at once each ship built 4.7 times
 *   (p50 58 min instead of 3) — every landing moved the base under all the
 *   others, which then rebuilt in parallel and slowed each other down. The
 *   landing lock (landing-lock.js) only serializes the last stretch of
 *   ship_release and has no order; it stays as the guard for ships that do not
 *   run through ship_run.
 *
 *   Tickets are files in `<git-common-dir>/devops-ship-turns/`, named
 *   `<enqueue ms, 15 digits>-<token>.json`: the directory listing sorted by
 *   name is the order. Content: { token, pid, host, branch, worktree,
 *   enqueuedAt, heartbeatAt, ttlMs, parkedUntil? }.
 *
 *   - A ticket is DEAD when its pid is gone (same host), its heartbeat is
 *     older than ttlMs, it is older than MAX_AGE_MS, or it is parked past
 *     `parkedUntil`. Anyone removes dead tickets; a crashed ship never blocks.
 *   - PARKED = the ship's process ended but the ship goes on in a moment (the
 *     model handles a decision point and calls ship_run again, or the wait hit
 *     its bound). The ticket keeps its place until `parkedUntil`; the next
 *     call of the same branch + worktree takes it over.
 *   - Waiting is bounded (`waitMs`): past it the ticket is parked and the
 *     caller reports it, instead of holding a tool call open for hours.
 *   - Every filesystem failure fails open (`outcome: "disabled"` + `reason`):
 *     the ship then runs as it did before there was a turn order.
 *
 *   Outcomes: "first" (no wait) | "waited" | "timeout" (parked, not its turn)
 *   | "aborted" (the caller's onWait gave up, ticket dropped) | "disabled".
 *   Only "first" and "waited" hold the turn (`held: true`).
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync, openSync, writeSync, closeSync } from "node:fs";
import { resolve, join } from "node:path";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

export const TURN_DIR = "devops-ship-turns";
/** Longest wait for the turn inside one ship_run call. */
export const DEFAULT_TURN_WAIT_MS = 40 * 60_000;
/** A live ticket beats every 30 s; the pid check frees a dead ship at once, the ttl covers another host or a reused pid. */
export const TURN_HEARTBEAT_MS = 30_000;
export const TURN_TTL_MS = 10 * 60_000;
/** No ship holds or awaits a turn longer than this. */
export const MAX_AGE_MS = 4 * 60 * 60_000;
/** A parked ticket keeps its place this long by default. */
export const DEFAULT_PARK_MS = 5 * 60_000;
const YOUNG_UNREADABLE_MS = 10_000;
const BEAT_MIN_GAP_MS = 5_000;
/** How long a new ticket that reads as first waits before it looks again (see enterShipTurn). */
export const TURN_SETTLE_MS = 25;

/** Tickets this process holds — parked or dropped by the exit handler. file → { token, beat() } */
const held = new Map();
let exitHooked = false;

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const [file, t] of held) removeIfToken(file, t.token);
  });
}

/** The ticket directory for the repo of `cwd`, or null outside a git repo. */
export function turnDir(cwd) {
  try {
    const dir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      windowsHide: true, cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dir ? resolve(cwd, dir, TURN_DIR) : null;
  } catch { return null; }
}

function pidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function readTicket(file) {
  try {
    const o = JSON.parse(readFileSync(file, "utf8"));
    return o && typeof o === "object" ? o : undefined;
  } catch (e) {
    return e.code === "ENOENT" ? null : undefined; // null = gone, undefined = unreadable
  }
}

function writeTicket(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file); // atomic replace
}

function removeIfToken(file, token) {
  try {
    const o = readTicket(file);
    if (o && o.token === token) { unlinkSync(file); return true; }
  } catch { /* gone already */ }
  return false;
}

/** Why a ticket no longer counts, or null while it holds its place. */
export function deadReason(o, { now, pidAlive = pidAliveDefault }) {
  if (!(now - Date.parse(o.enqueuedAt) <= MAX_AGE_MS)) return "too-old";
  if (o.parkedUntil) return now <= Date.parse(o.parkedUntil) ? null : "park-expired";
  if (o.host === hostname() && !pidAlive(o.pid)) return "holder-dead";
  if (!(now - Date.parse(o.heartbeatAt) <= (o.ttlMs ?? TURN_TTL_MS))) return "heartbeat-expired";
  return null;
}

/**
 * The live tickets of a repo in turn order; dead ones are removed on the way.
 * @returns {Array<{ file, name, ticket }>}
 */
export function listTurns(dir, { now = Date.now(), pidAlive = pidAliveDefault } = {}) {
  let names;
  try { names = readdirSync(dir).filter((n) => /^\d{15}-[0-9a-f]+\.json$/.test(n)).sort(); } catch { return []; }
  const out = [];
  for (const name of names) {
    const file = join(dir, name);
    const o = readTicket(file);
    if (o === null) continue;
    if (o === undefined) {
      // Mid-write, or garbage. Garbage ages out; a young file keeps its place.
      try { if (now - statSync(file).mtimeMs > YOUNG_UNREADABLE_MS) { unlinkSync(file); continue; } } catch { continue; }
      out.push({ file, name, ticket: null });
      continue;
    }
    if (deadReason(o, { now, pidAlive })) { try { unlinkSync(file); } catch { /* raced */ } continue; }
    out.push({ file, name, ticket: o });
  }
  return out;
}

const who = (t) => (t ? { branch: t.branch ?? null, worktree: t.worktree ?? null, ...(t.parkedUntil ? { parked: true } : {}) } : { branch: null, worktree: null });

/**
 * Draw a ticket and wait for the turn. Always resolves; never throws.
 * @param {string} cwd
 * @param {object} [o]
 * @param {(info: { position: number, ahead: Array, waitedMs: number }) => (void|"abort"|Promise<void|"abort">)} [o.onWait]
 *   called once when the ship is not first, then on every poll. Returning "abort" parks nothing and leaves the queue
 *   (`outcome: "aborted"`), e.g. when the caller finds out the ship cannot run anyway.
 * @returns {Promise<{ outcome, waitedMs, position, ahead, reason?, held, beat(), park(ms?), leave() }>}
 */
export async function enterShipTurn(cwd, {
  branch = null, worktree = cwd, waitMs = DEFAULT_TURN_WAIT_MS, ttlMs = TURN_TTL_MS, heartbeatMs = TURN_HEARTBEAT_MS,
  parkMs = DEFAULT_PARK_MS, pollMs = 1_000, maxPollMs = 5_000, enabled = true, onWait = null,
  now = () => Date.now(), pidAlive = pidAliveDefault,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const none = (outcome, waitedMs = 0, reason, extra = {}) => ({
    outcome, waitedMs, position: 0, ahead: [], ...(reason && { reason }), ...extra,
    held: false, beat() { return false; }, park() { return false; }, leave() { return false; },
  });
  if (!enabled || process.env.DEVOPS_SHIP_TURN === "0") return none("disabled", 0, "switched off");
  const dir = turnDir(cwd);
  if (!dir) return none("disabled", 0, "no git common dir");

  const token = randomBytes(8).toString("hex");
  const start = now();
  let file = null;
  let confirmed = false;
  const fresh = (keep = {}) => {
    const t = new Date(now()).toISOString();
    return { token, pid: process.pid, host: hostname(), branch, worktree, enqueuedAt: keep.enqueuedAt || t, heartbeatAt: t, ttlMs };
  };

  try {
    mkdirSync(dir, { recursive: true });
    // A ticket this branch + worktree left behind (parked, or an earlier call that died): take its place over.
    // A live ticket of another process is never taken over: that ship is still running, this one queues behind it.
    const mine = listTurns(dir, { now: now(), pidAlive }).find(({ ticket: t }) =>
      t && t.branch === branch && t.worktree === worktree && (t.parkedUntil || (t.host === hostname() && t.pid === process.pid)));
    if (mine) {
      file = mine.file;
      confirmed = true; // a place taken over was first before
      writeTicket(file, fresh(mine.ticket));
    } else {
      file = join(dir, `${String(now()).padStart(15, "0")}-${token}.json`);
      const fd = openSync(file, "wx");
      try { writeSync(fd, JSON.stringify(fresh())); } finally { closeSync(fd); }
    }
  } catch (e) {
    return none("disabled", now() - start, `turn ticket not usable: ${e.code || e.message}`);
  }

  let timer = null;
  let lastBeat = now();
  const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
  const beat = (force = false) => {
    try {
      if (!held.has(file)) return false; // left or parked
      if (!force && now() - lastBeat < BEAT_MIN_GAP_MS) return true;
      const o = readTicket(file);
      if (!o || o.token !== token) return false;
      writeTicket(file, { ...o, heartbeatAt: new Date(now()).toISOString() });
      lastBeat = now();
      return true;
    } catch { return false; }
  };
  held.set(file, { token, beat });
  hookExit();
  if (heartbeatMs > 0) {
    timer = setInterval(() => { if (!beat(true)) stopTimer(); }, heartbeatMs);
    if (typeof timer.unref === "function") timer.unref();
  }
  const leave = () => { stopTimer(); held.delete(file); return removeIfToken(file, token); };
  /** Keep the place for `ms` although this process ends: the next call of this branch + worktree takes it over. */
  const park = (ms = parkMs) => {
    stopTimer();
    held.delete(file);
    try {
      const o = readTicket(file);
      if (!o || o.token !== token) return false;
      writeTicket(file, { ...o, pid: null, parkedUntil: new Date(now() + Math.max(0, ms)).toISOString() });
      return true;
    } catch { return false; }
  };
  const handle = (outcome, position, ahead, extra = {}) => ({ outcome, waitedMs: now() - start, position, ahead, held: true, beat: () => beat(), park, leave, ...extra });

  let delay = pollMs;
  let firstPosition = 0;
  try {
    for (;;) {
      const turns = listTurns(dir, { now: now(), pidAlive });
      const idx = turns.findIndex((t) => t.file === file);
      if (idx === -1) {
        // Our ticket is gone (removed by a cleanup, or the directory was wiped): run without a turn.
        stopTimer(); held.delete(file);
        return none("disabled", now() - start, "turn ticket lost");
      }
      const ahead = turns.slice(0, idx).map((t) => who(t.ticket));
      if (!firstPosition) firstPosition = idx + 1;
      if (idx === 0) {
        // A new ticket that reads as first looks once more: a ship that drew an earlier number in the same
        // instant may not have written its file yet, and both would start as first.
        if (!confirmed) { confirmed = true; firstPosition = 0; await sleep(TURN_SETTLE_MS); continue; }
        return handle(firstPosition === 1 ? "first" : "waited", firstPosition, []);
      }
      confirmed = true;
      if (onWait) {
        let verdict;
        try { verdict = await onWait({ position: idx + 1, ahead, waitedMs: now() - start }); } catch { /* a reporter never breaks the wait */ }
        if (verdict === "abort") { leave(); return none("aborted", now() - start, undefined, { position: firstPosition, ahead }); }
      }
      if (now() - start >= waitMs) {
        park();
        return none("timeout", now() - start, undefined, { position: idx + 1, ahead, parked: true });
      }
      await sleep(Math.min(delay, Math.max(0, waitMs - (now() - start))));
      beat();
      delay = Math.min(maxPollMs, Math.round(delay * 1.5));
    }
  } catch (e) {
    try { leave(); } catch { /* nothing to drop */ }
    return none("disabled", now() - start, `turn error: ${e.message}`);
  }
}

/** Refresh every ticket this process holds — for stretches in which no timer can fire (a synchronous CI wait). */
export function beatShipTurns() {
  for (const t of held.values()) { try { t.beat(); } catch { /* best effort */ } }
}

/**
 * Drop the tickets of a branch (a parked or crashed leftover) — called by ship_cleanup, so a ship that ended
 * for good never keeps a place. Dead tickets of anyone go too.
 */
export function leaveShipTurnFor(cwd, { branch, pidAlive = pidAliveDefault, now = Date.now() } = {}) {
  const dir = turnDir(cwd);
  if (!dir) return 0;
  let removed = 0;
  for (const { file, ticket } of listTurns(dir, { now, pidAlive })) {
    if (ticket && branch && ticket.branch === branch) {
      try { unlinkSync(file); removed++; held.delete(file); } catch { /* raced */ }
    }
  }
  return removed;
}
