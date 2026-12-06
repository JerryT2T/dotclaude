import { describe, it, expect, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { enterShipTurn, leaveShipTurnFor, listTurns, turnDir, beatShipTurns, deadReason, MAX_AGE_MS } from "./ship-turn.js";

const dirs = [];
function repo() {
  const d = mkdtempSync(join(tmpdir(), "ship-turn-"));
  dirs.push(d);
  execFileSync("git", ["init", "-q"], { cwd: d, windowsHide: true });
  return d;
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
afterEach(() => { delete process.env.DEVOPS_SHIP_TURN; });

const fast = { pollMs: 2, maxPollMs: 2, heartbeatMs: 0 };
const tickets = (cwd) => { try { return readdirSync(turnDir(cwd)).filter((n) => n.endsWith(".json")).sort(); } catch { return []; } };
/** A ticket of some other ship, `agoMs` old. */
function plant(cwd, { agoMs = 60_000, ...o } = {}) {
  const dir = turnDir(cwd);
  mkdirSync(dir, { recursive: true });
  const at = Date.now() - agoMs;
  const iso = new Date(at).toISOString();
  const file = join(dir, `${String(at).padStart(15, "0")}-${(o.token || "aaaa0000aaaa0000")}.json`);
  writeFileSync(file, JSON.stringify({ token: "aaaa0000aaaa0000", pid: process.pid, host: hostname(), branch: "other", worktree: "/other", enqueuedAt: iso, heartbeatAt: new Date().toISOString(), ttlMs: 600_000, ...o }));
  return file;
}

describe("ship-turn", () => {
  it("the first ship gets the turn at once; leaving removes the ticket", async () => {
    const cwd = repo();
    const a = await enterShipTurn(cwd, { branch: "a", worktree: "/a", ...fast });
    expect(a).toMatchObject({ outcome: "first", held: true, position: 1, ahead: [] });
    expect(tickets(cwd)).toHaveLength(1);
    expect(a.leave()).toBe(true);
    expect(tickets(cwd)).toHaveLength(0);
    expect(a.leave()).toBe(false);
  });

  it("first come, first served: three ships get the turn in the order they came", async () => {
    const cwd = repo();
    const order = [];
    const a = await enterShipTurn(cwd, { branch: "a", worktree: "/a", ...fast });
    let t = Date.now();
    const later = (name) => enterShipTurn(cwd, { branch: name, worktree: `/${name}`, ...fast, now: () => ++t }).then((h) => { order.push(name); return h; });
    const pb = later("b");
    await new Promise((r) => setTimeout(r, 15));
    const pc = later("c");
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual([]); // both wait while a holds the turn
    a.leave();
    const b = await pb;
    expect(b).toMatchObject({ outcome: "waited", position: 2, held: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(["b"]); // c still waits behind b
    b.leave();
    const c = await pc;
    expect(c).toMatchObject({ outcome: "waited", position: 3 });
    expect(order).toEqual(["b", "c"]);
    c.leave();
  });

  it("a new ticket that reads as first looks once more: an earlier number written late goes first", async () => {
    const cwd = repo();
    let calls = 0;
    // The other ship drew its number first but writes its file only now; later it leaves.
    const sleep = async () => {
      calls++;
      if (calls === 1) plant(cwd, { agoMs: 5_000, branch: "feat/earlier", worktree: "/w0" });
      else for (const n of tickets(cwd)) if (n.includes("aaaa0000aaaa0000")) rmSync(join(turnDir(cwd), n), { force: true });
    };
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, sleep });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(b).toMatchObject({ outcome: "waited", position: 2, held: true });
    b.leave();
  });

  it("reports who is ahead while waiting", async () => {
    const cwd = repo();
    plant(cwd, { branch: "feat/first", worktree: "/w1" });
    const seen = [];
    let n = 0;
    const b = await enterShipTurn(cwd, {
      branch: "b", worktree: "/b", ...fast,
      onWait: (info) => { seen.push(info); if (++n === 3) leaveShipTurnFor(cwd, { branch: "feat/first" }); },
    });
    expect(seen[0]).toMatchObject({ position: 2, ahead: [{ branch: "feat/first", worktree: "/w1" }] });
    expect(b.outcome).toBe("waited");
    b.leave();
  });

  it("a ticket whose process is gone never blocks", async () => {
    const cwd = repo();
    plant(cwd, { pid: 999999 });
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", pidAlive: (pid) => pid !== 999999, ...fast });
    expect(b.outcome).toBe("first");
    expect(tickets(cwd)).toHaveLength(1); // the dead one was removed
    b.leave();
  });

  it("an expired heartbeat, an expired park and a too-old ticket are dead; a running park is not", () => {
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const base = { pid: process.pid, host: hostname(), enqueuedAt: iso(now - 1000), heartbeatAt: iso(now), ttlMs: 60_000 };
    expect(deadReason(base, { now })).toBeNull();
    expect(deadReason({ ...base, heartbeatAt: iso(now - 61_000) }, { now })).toBe("heartbeat-expired");
    expect(deadReason({ ...base, pid: null, parkedUntil: iso(now + 5000) }, { now })).toBeNull();
    expect(deadReason({ ...base, pid: null, parkedUntil: iso(now - 1) }, { now })).toBe("park-expired");
    expect(deadReason({ ...base, enqueuedAt: iso(now - MAX_AGE_MS - 1) }, { now })).toBe("too-old");
    expect(deadReason({ ...base, host: "elsewhere", pid: 1 }, { now, pidAlive: () => false })).toBeNull(); // another host: only the heartbeat counts
  });

  it("the wait is bounded: past waitMs the ticket is parked and keeps its place for the next call", async () => {
    const cwd = repo();
    const head = plant(cwd, { branch: "head" });
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, waitMs: 20, parkMs: 60_000 });
    expect(b).toMatchObject({ outcome: "timeout", held: false, parked: true, position: 2 });
    expect(tickets(cwd)).toHaveLength(2);
    // a third ship comes in the meantime
    const pc = enterShipTurn(cwd, { branch: "c", worktree: "/c", ...fast, waitMs: 5_000 });
    await new Promise((r) => setTimeout(r, 10));
    // b's next call takes the parked ticket over: still ahead of c
    rmSync(head);
    const b2 = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast });
    expect(b2).toMatchObject({ outcome: "first", held: true });
    expect(tickets(cwd)).toHaveLength(2);
    let cDone = false;
    pc.then(() => { cDone = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(cDone).toBe(false);
    b2.leave();
    const c = await pc;
    expect(c.outcome).toBe("waited");
    c.leave();
  });

  it("park keeps the head's place across a decision point; an expired park frees it", async () => {
    const cwd = repo();
    // A scripted clock: the park must not depend on how fast the disk is.
    let t = Date.now();
    const clock = { now: () => t, sleep: async (ms) => { t += Math.max(1, ms); } };
    const a = await enterShipTurn(cwd, { branch: "a", worktree: "/a", ...fast, ...clock });
    expect(a.park(40)).toBe(true);
    const parked = listTurns(turnDir(cwd), { now: t })[0].ticket;
    expect(parked).toMatchObject({ branch: "a", pid: null });
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, ...clock, waitMs: 5_000 });
    expect(b.outcome).toBe("waited"); // waited out the 40 ms park, then a's ticket was dead
    expect(b.waitedMs).toBeGreaterThanOrEqual(30);
    b.leave();
  });

  it("a live ticket of the same branch in another process is not taken over", async () => {
    const cwd = repo();
    plant(cwd, { branch: "b", worktree: "/b", pid: process.pid + 1 });
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", pidAlive: () => true, ...fast, waitMs: 15 });
    expect(b.outcome).toBe("timeout");
    expect(tickets(cwd)).toHaveLength(2);
  });

  it("onWait may abort the wait: the ticket is dropped", async () => {
    const cwd = repo();
    plant(cwd, {});
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, onWait: () => "abort" });
    expect(b).toMatchObject({ outcome: "aborted", held: false, position: 2 });
    expect(tickets(cwd)).toHaveLength(1);
  });

  it("a throwing onWait never breaks the wait", async () => {
    const cwd = repo();
    const head = plant(cwd, {});
    let n = 0;
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, onWait: () => { if (++n === 2) rmSync(head); throw new Error("reporter"); } });
    expect(b.outcome).toBe("waited");
    b.leave();
  });

  it("beat refreshes the heartbeat; beatShipTurns reaches every held ticket", async () => {
    const cwd = repo();
    let t = Date.now();
    const a = await enterShipTurn(cwd, { branch: "a", worktree: "/a", ...fast, now: () => t });
    const file = join(turnDir(cwd), tickets(cwd)[0]);
    const before = JSON.parse(readFileSync(file, "utf8")).heartbeatAt;
    t += 60_000;
    beatShipTurns();
    const after = JSON.parse(readFileSync(file, "utf8")).heartbeatAt;
    expect(Date.parse(after) - Date.parse(before)).toBe(60_000);
    a.leave();
    expect(a.beat()).toBe(false);
  });

  it("ship_cleanup's leaveShipTurnFor drops the branch's tickets, parked ones too", async () => {
    const cwd = repo();
    const a = await enterShipTurn(cwd, { branch: "a", worktree: "/a", ...fast });
    a.park(60_000);
    plant(cwd, { branch: "other", agoMs: 10 });
    expect(leaveShipTurnFor(cwd, { branch: "a" })).toBe(1);
    expect(listTurns(turnDir(cwd)).map((x) => x.ticket.branch)).toEqual(["other"]);
  });

  it("fails open: switched off, outside a repo, or a lost ticket", async () => {
    const cwd = repo();
    process.env.DEVOPS_SHIP_TURN = "0";
    expect(await enterShipTurn(cwd, { branch: "a", ...fast })).toMatchObject({ outcome: "disabled", held: false, reason: "switched off" });
    delete process.env.DEVOPS_SHIP_TURN;
    expect((await enterShipTurn(cwd, { branch: "a", enabled: false, ...fast })).outcome).toBe("disabled");
    const outside = mkdtempSync(join(tmpdir(), "ship-turn-norepo-"));
    dirs.push(outside);
    const env = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();
    try { expect((await enterShipTurn(outside, { branch: "a", ...fast })).outcome).toBe("disabled"); }
    finally { if (env === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = env; }
    // someone removes our ticket while we wait: go on without a turn
    plant(cwd, {});
    let n = 0;
    const b = await enterShipTurn(cwd, { branch: "b", worktree: "/b", ...fast, onWait: () => { if (++n === 2) leaveShipTurnFor(cwd, { branch: "b" }); } });
    expect(b).toMatchObject({ outcome: "disabled", reason: "turn ticket lost", held: false });
    expect(existsSync(turnDir(cwd))).toBe(true);
  });
});
