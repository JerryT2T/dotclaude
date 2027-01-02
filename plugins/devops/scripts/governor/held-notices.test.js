import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const H = require("./held-notices.js");
const { paths } = require("./config.js");

let dir, p;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "held-")); p = paths(dir); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const state = (o = {}) => fs.writeFileSync(p.state, JSON.stringify({ pid: process.pid, heartbeat: 1000, pressure: { priority: ["gpu"] }, ...o }));
const msg = { title: "A", body: "a" };

describe("held notices (#1489)", () => {
  it("waits only behind a live watcher that sees a priority app", () => {
    expect(H.hold(p, msg, { now: 1000 })).toBe(false); // no state: Claude is closed
    state();
    expect(H.hold(p, msg, { now: 1000 })).toBe(true);
    expect(H.hold(p, msg, { now: 90000 })).toBe(false); // stale heartbeat
    expect(H.hold(p, msg, { now: 1000, alive: () => false })).toBe(false);
    expect(H.hold(p, { ...msg, urgent: true }, { now: 1000 })).toBe(false);
    state({ pressure: { priority: [] } });
    expect(H.hold(p, msg, { now: 1000 })).toBe(false);
  });

  it("several become one, an outdated one is dropped, and each comes only once", () => {
    state();
    H.hold(p, msg, { now: 1000 });
    H.hold(p, { title: "B", body: "b" }, { now: 1000 });
    H.hold(p, { title: "C", body: "c", maxAgeMs: 10 }, { now: 1000 });
    expect(H.take(p, 2000)).toEqual({ title: "2 Hinweise", body: "A: a · B: b" });
    expect(H.take(p, 2000)).toBeNull();
  });
});
