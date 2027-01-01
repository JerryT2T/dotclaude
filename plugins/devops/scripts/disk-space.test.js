import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { reading, measure, GB } = require("./disk-space.js");

let home;
const at = (...p) => path.join(home, ...p).replace(/\\/g, "/");
const put = (rel, size = 10) => { const p = at(rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size)); };
const statfs = (freeGB, totalGB) => () => ({ bsize: 4096, bavail: (freeGB * GB) / 4096, blocks: (totalGB * GB) / 4096 });
const dataFile = () => at(".claude", "disk-space.json");
const NOW = Date.parse("2026-12-31T12:00:00Z");

beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "disk-"))); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe("reading (#1466)", () => {
  const ask = (o) => reading({ home, now: NOW, platform: "win32", projects: ["P:/a", "p:/b", "C:/c"], limitGB: 20, startMeasure: () => true, ...o });

  test("one entry per drive; enough space says nothing more and measures nothing", () => {
    let started = 0;
    const r = ask({ statfs: statfs(100, 232), startMeasure: () => { started++; return true; } });
    expect(r.drives.map((d) => [d.root, d.low])).toEqual([["P:/", false], ["C:/", false]]);
    expect(r.drives[0].groups).toBeUndefined();
    expect(started).toBe(0);
  });

  test("a low drive names what fills it, largest first, on that drive only", () => {
    fs.mkdirSync(at(".claude"));
    fs.writeFileSync(dataFile(), JSON.stringify({
      finishedAt: NOW - 1000,
      projects: { "P:/a": { at: NOW, bytes: 1, caches: 0, worktrees: [{ path: "P:/a/w", bytes: 50 * GB, caches: 41 * GB }] }, "C:/c": { at: NOW, bytes: 1, caches: 0, worktrees: [{ path: "x", bytes: GB, caches: GB }] } },
      places: { "P:/$Recycle.Bin": { group: "trash", dir: "P:/$Recycle.Bin", bytes: 12.4 * GB }, "P:/packages/uv": { group: "packages", dir: "P:/packages/uv", bytes: 10.6 * GB }, "C:/npm": { group: "packages", dir: "C:/npm", bytes: 99 * GB } },
    }));
    const r = ask({ projects: ["P:/a"], statfs: statfs(3, 232) });
    expect(r.drives).toEqual([expect.objectContaining({ root: "P:/", low: true, measuring: false })]);
    expect(r.drives[0].groups.map((g) => [g.name, Math.round((g.bytes / GB) * 10) / 10])).toEqual([["worktree-caches", 41], ["trash", 12.4], ["packages", 10.6]]);
  });

  test("a low drive without sizes starts one measurement, not a second while it runs or within a day", () => {
    let started = 0;
    const go = (data) => { fs.mkdirSync(at(".claude"), { recursive: true }); fs.writeFileSync(dataFile(), JSON.stringify(data)); return ask({ statfs: statfs(3, 232), startMeasure: () => { started++; return true; } }).drives.map((d) => d.measuring); };
    expect(go({})).toEqual([true, true]);
    expect(started).toBe(1);
    expect(go({ startedAt: NOW - 60_000 })).toEqual([true, true]);
    expect(go({ finishedAt: NOW - 60_000 })).toEqual([false, false]);
    expect(started).toBe(1);
  });

  test("0 switches it off", () => {
    expect(ask({ limitGB: 0, statfs: () => { throw new Error("not asked"); } })).toEqual({ limitGB: 0, drives: [] });
  });
});

describe("measure", () => {
  test("sizes per project and worktree, a worktree inside the project counted once", () => {
    put("p1/main.js", 100);
    put("p1/.claude/worktrees/w1/package.json", 5);
    put("p1/.claude/worktrees/w1/node_modules/x.js", 70);
    put("bin/old", 30);
    const r = measure({ home, projects: [at("p1")], places: [{ group: "trash", dir: at("bin") }], worktrees: () => [at("p1/.claude/worktrees/w1")] });
    expect(r.notReached).toEqual([]);
    expect(r.projects).toEqual([expect.objectContaining({ path: at("p1"), bytes: 175, caches: 0, worktrees: [{ path: at("p1/.claude/worktrees/w1"), bytes: 75, caches: 70 }] })]);
    const data = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    expect(data.places[at("bin")].bytes).toBe(30);
    expect(data.startedAt).toBeUndefined();
  });

  test("a spent budget names what it did not reach and starts there next time", () => {
    for (const p of ["p1", "p2"]) put(`${p}/f`, 10);
    let t = 1000;
    const base = { home, projects: [at("p1"), at("p2")], places: [], worktrees: () => [] };
    // every look at the clock costs 1: enough for one project
    const first = measure({ ...base, budgetMs: 5, clock: () => t++ });
    expect(first.projects.map((p) => p.path)).toEqual([at("p1")]);
    expect(first.notReached).toEqual([at("p2")]);
    const second = measure({ ...base, budgetMs: 5, clock: () => t++ });
    expect(second.projects.map((p) => p.path).sort()).toEqual([at("p1"), at("p2")]);
    expect(second.notReached).toEqual([at("p1")]);
  });

  test("a folder too big for the budget loses its turn to the others", () => {
    for (let i = 0; i < 12; i++) put(`big/d${i}/f`, 1);
    put("small/f", 10);
    for (let i = 0; i < 12; i++) put(`cache/d${i}/f`, 1);
    let t = 1000;
    const run = () => measure({ home, projects: [at("big"), at("small")], places: [{ group: "packages", dir: at("cache") }], worktrees: () => [], budgetMs: 12, clock: () => t++ });
    expect(run().projects).toEqual([]);
    expect(run().projects.map((p) => p.path)).toEqual([at("small")]);
  });
});
