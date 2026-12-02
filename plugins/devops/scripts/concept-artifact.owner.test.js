// #1284: an artifact concept is owned by its project folder + slug; exactly
// one session picks a submission up, also after a restart, and a session in
// another folder never does.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, claim, release, rootKey, lockPath, readRecord, CLAIM_TTL_MS } from "./concept-artifact.js";

const URL = "https://claude.ai/code/artifact/abc123def";
const PAGE = "docs/concepts/owner-x.html";
// The listing text as ArtifactData returns it: a heading, then one JSON document per line.
const SUB = "Documents in submissions:\n" + JSON.stringify({ id: "s1", data: { submission_id: "s1", iteration: 2, action: "iterate", _storedAtMs: 1 }, version: 3 });

let root;
let subsFile;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "concept-owner-"));
  subsFile = path.join(root, "subs.txt");
  fs.writeFileSync(subsFile, SUB + "\n");
  run({ cmd: "record", page: PAGE, url: URL, root });
});

afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

const digest = (session, r = root) => run({ cmd: "digest", page: PAGE, submissions: subsFile, root: r, session });

describe("artifact concept ownership (#1284)", () => {
  test("record stores the folder and slug as owner", () => {
    const rec = readRecord(PAGE, root);
    expect(rec.owner).toEqual({ root: rootKey(root), slug: "owner-x" });
  });

  test("a submission made after a restart is processed by exactly one session", () => {
    const first = digest("session-new-a");
    expect(first.process.map((p) => p.id)).toEqual(["s1"]);
    const second = digest("session-new-b");
    expect(second.process).toEqual([]);
    expect(second.held.claimedBy).toBe("session-new-a");
    expect(second.ops.pickup).toEqual([]);
  });

  test("the same session may read again while it holds the claim", () => {
    digest("session-a");
    expect(digest("session-a").process).toHaveLength(1);
  });

  test("mark releases the claim; the next submission can go to the successor", () => {
    digest("session-a");
    run({ cmd: "mark", page: PAGE, ids: "s1", root, session: "session-a" });
    expect(fs.existsSync(lockPath(PAGE, root))).toBe(false);
    expect(claim({ page: PAGE, root, session: "session-b" }).ok).toBe(true);
  });

  test("a claim of a session that died mid-pickup goes stale", () => {
    const now = Date.now();
    claim({ page: PAGE, root, session: "dead" }, now);
    const later = claim({ page: PAGE, root, session: "alive" }, now + CLAIM_TTL_MS + 1000);
    expect(later.ok).toBe(true);
    expect(later.tookOverFrom).toBe("dead");
  });

  test("a session in another folder never picks up the concept", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "concept-owner-other-"));
    try {
      // The record carried over into another folder (copied .claude dir).
      const dst = path.dirname(lockPath(PAGE, other));
      fs.mkdirSync(dst, { recursive: true });
      fs.copyFileSync(path.join(path.dirname(lockPath(PAGE, root)), "artifact.json"), path.join(dst, "artifact.json"));
      fs.writeFileSync(path.join(other, "subs.txt"), SUB + "\n");
      const res = run({ cmd: "digest", page: PAGE, submissions: path.join(other, "subs.txt"), root: other, session: "foreign" });
      expect(res.process).toEqual([]);
      expect(res.held.foreign).toBe(true);
      const bare = run({ cmd: "digest", page: PAGE, submissions: path.join(other, "subs.txt"), root: other });
      expect(bare.ok).toBe(false);
      expect(bare.foreign).toBe(true);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  test("two sessions taking over a stale claim at once: only one wins", () => {
    const now = Date.now();
    claim({ page: PAGE, root, session: "dead" }, now);
    const t = now + CLAIM_TTL_MS + 1000;
    const a = claim({ page: PAGE, root, session: "a" }, t);
    const b = claim({ page: PAGE, root, session: "b" }, t);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(b.claimedBy).toBe("a");
  });

  test("a mark without --session leaves another session's claim alone", () => {
    digest("session-a");
    run({ cmd: "mark", page: PAGE, ids: "s1", root });
    expect(fs.existsSync(lockPath(PAGE, root))).toBe(true);
  });

  test("release only frees this session's claim", () => {
    claim({ page: PAGE, root, session: "a" });
    expect(release({ page: PAGE, root, session: "b" })).toBe(false);
    expect(release({ page: PAGE, root, session: "a" })).toBe(true);
  });

  test("a digest without --session keeps the old behaviour", () => {
    expect(digest(null).process).toHaveLength(1);
  });
});
