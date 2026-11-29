import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { scanRepo, writeEntry, readReport } = createRequire(import.meta.url)("./backlog-scan.js");

const NOW = Date.parse("2026-11-29T12:00:00Z");
const DAY = 86_400_000;
const ago = (d) => new Date(NOW - d * DAY).toISOString();

function fakeGh(open, closed) {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
    return JSON.stringify(args.includes("open") ? open : closed);
  };
  return { gh, calls };
}

describe("scanRepo", () => {
  test("builds the entry from the two issue lists", () => {
    const open = Array.from({ length: 18 }, (_, i) => ({ createdAt: ago(i < 10 ? 60 : 2) }));
    const { gh, calls } = fakeGh(open, []);
    const e = scanRepo("P:/r", { now: NOW, gh });
    expect(e).toMatchObject({ path: "P:/r", slug: "o/r", open: 18, due: true });
    expect(calls.some((c) => c.includes("closed:>=2026-10-30"))).toBe(true);
  });

  test("a gh failure becomes an error entry, never due", () => {
    const e = scanRepo("P:/r", { now: NOW, gh: () => { throw new Error("no remote\nmore"); } });
    expect(e).toMatchObject({ path: "P:/r", due: false, error: "no remote" });
  });
});

describe("writeEntry", () => {
  test("replaces the entry of the same repo and keeps the others", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bl-")), "r.json");
    writeEntry(file, { path: "P:/a", open: 1 });
    writeEntry(file, { path: "P:/b", open: 2 });
    writeEntry(file, { path: "p:\\a\\", open: 3 });
    const r = readReport(file);
    expect(r.repos.map((x) => x.open).sort()).toEqual(process.platform === "win32" ? [2, 3] : [1, 2, 3]);
  });
});
