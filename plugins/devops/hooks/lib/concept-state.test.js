import { describe, test, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import CS from "./concept-state.js";

let root;
const p = (n) => path.join(root, ".claude", n);
const mk = (name, port, owner, min = 0, extra = {}) => ({
  port, html_path: `docs/concepts/${name}.html`, slug: name, owner,
  started_at: new Date(Date.UTC(2026, 11, 26, 10, min)).toISOString(), ...extra,
});
const raw = (n, o) => { fs.mkdirSync(p(""), { recursive: true }); fs.writeFileSync(p(n), typeof o === "string" ? o : JSON.stringify(o)); };
const names = () => fs.readdirSync(p("")).filter((n) => n.startsWith("concept-active")).sort();
const slugs = (o) => CS.list(root, o).map((e) => e.state.slug);
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cstate-")); });

describe("open / list", () => {
  test("every concept has its own file, the shared one copies the newest", () => {
    const a = CS.open(root, mk("a", 8801, "aa", 0));
    const b = CS.open(root, mk("b", 8802, "bb", 1));
    expect(path.dirname(a)).toBe(p("").replace(/[\\/]$/, ""));
    expect(names()).toEqual(["concept-active.a.json", "concept-active.b.json", "concept-active.json"]);
    expect(CS.read(p("concept-active.json")).slug).toBe("b");
    expect(slugs()).toEqual(["b", "a"]);
    expect(CS.list(root).map((e) => e.path)).toEqual([b, a]);
  });

  test("a concept only an old plugin copy knows is kept when the shared file is taken over", () => {
    raw("concept-active.json", mk("old", 8700, "oo"));
    expect(slugs()).toEqual(["old"]);
    CS.open(root, mk("new", 8701, "nn", 5));
    expect(slugs()).toEqual(["new", "old"]);
  });

  test("an old copy that takes the shared file over hides nobody", () => {
    CS.open(root, mk("a", 8801, "aa"));
    raw("concept-active.json", mk("old", 8700, "oo", 9));
    expect(slugs()).toEqual(["old", "a"]);
  });

  test("an old copy that reopened the same page on another port wins", () => {
    CS.open(root, mk("a", 8801, "aa"));
    raw("concept-active.json", mk("a", 8900, "zz", 9));
    const l = CS.list(root);
    expect(l).toHaveLength(1);
    expect([l[0].state.port, path.basename(l[0].path)]).toEqual([8900, "concept-active.json"]);
  });

  test("this session's own concept comes first", () => {
    CS.open(root, mk("a", 8801, "aa", 0));
    CS.open(root, mk("b", 8802, "bb", 1));
    raw("concept-waker-8801.json", { id: 1, ts: 1, owner_pid: 4711 });
    expect(slugs({ pid: 4711 })).toEqual(["a", "b"]);
  });

  test("half-written and non-object files are skipped; no .claude is no concept", () => {
    expect(CS.list(root)).toEqual([]);
    raw("concept-active.x.json", '{"port":');
    raw("concept-active.json", "null");
    expect(CS.list(root)).toEqual([]);
    expect(CS.any(root)).toBe(true);
  });

  test("keys are safe file names and distinct", () => {
    expect(CS.keyFor("docs/concepts/2026-01-02-x.html")).toBe("2026-01-02-x");
    const u = CS.keyFor("docs/concepts/über.html");
    expect(u).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(u).not.toBe(CS.keyFor("docs/concepts/öber.html"));
  });

  test("same page name in two folders: two concepts, two files", () => {
    const a = CS.open(root, { port: 1, html_path: "docs/concepts/a/index.html", owner: "x" });
    const b = CS.open(root, { port: 2, html_path: "docs/concepts/b/index.html", owner: "y" });
    expect(a).not.toBe(b);
    for (const p of [a, b]) expect(CS.isStateFile(p)).toBe(true);
    expect(CS.list(root).map((e) => e.state.port).sort()).toEqual([1, 2]);
    CS.remove(b);
    expect(CS.list(root).map((e) => e.state.port)).toEqual([1]);
    expect(CS.isStateFile("C:\\x\\.claude\\concept-active.a.json")).toBe(true);
    expect(CS.isStateFile("/x/concept-active.a.json.tmp-1")).toBe(false);
  });
});

describe("write / remove / pause", () => {
  test("a write keeps the copy in step, never another concept's", () => {
    const a = CS.open(root, mk("a", 8801, "aa", 0));
    const b = CS.open(root, mk("b", 8802, "bb", 1));
    CS.write(b, { ...CS.read(b), opened_for_run: 7 });
    expect(CS.read(p("concept-active.json")).opened_for_run).toBe(7);
    CS.write(a, { ...CS.read(a), opened_for_run: 9 });
    expect(CS.read(p("concept-active.json")).slug).toBe("b");
    expect(CS.read(a).opened_for_run).toBe(9);
  });

  test("removing the newest hands the shared file to the one left; the last leaves nothing", () => {
    const a = CS.open(root, mk("a", 8801, "aa", 0));
    const b = CS.open(root, mk("b", 8802, "bb", 1));
    raw("concept-waker-8802.json", { ts: 1 });
    expect(CS.remove(b, { owner: "bb" }).removed).toBe(true);
    expect(fs.existsSync(p("concept-waker-8802.json"))).toBe(false);
    expect(CS.read(p("concept-active.json")).slug).toBe("a");
    CS.remove(a, { owner: "aa" });
    expect(CS.any(root)).toBe(false);
  });

  test("the shared path plus an owner finds that owner's concept", () => {
    CS.open(root, mk("a", 8801, "aa", 0));
    CS.open(root, mk("b", 8802, "bb", 1));
    const shared = p("concept-active.json");
    expect(CS.resolve(shared, { port: 8801, owner: "aa" })).toBe(p("concept-active.a.json"));
    expect(CS.remove(shared, { owner: "aa" }).removed).toBe(true);
    expect(slugs()).toEqual(["b"]);
  });

  test("another owner's concept is never removed or paused (#417)", () => {
    const a = CS.open(root, mk("a", 8801, "aa"));
    expect(CS.remove(a, { owner: "xx" })).toMatchObject({ removed: false });
    expect(CS.pause(a, { owner: "xx" })).toMatchObject({ paused: false });
    expect(slugs()).toEqual(["a"]);
    expect(CS.pause(a, { owner: "aa" }).paused).toBe(true);
    expect(CS.read(p("concept-active.json")).paused_at).toBeTruthy();
  });

  test("a page's own file is not swapped for another when it moved ports", () => {
    const a = CS.open(root, mk("a", 8801, "aa"));
    expect(CS.resolve(a, { port: 9999, owner: "aa" })).toBe(a);
  });
});

describe("a page in a folder, opened by a plugin copy that named its file after the page alone", () => {
  const shop = (port, owner, min) => mk("shop/index", port, owner, min);

  test("reopened and released: nothing is left that a session start would resume", () => {
    raw("concept-active.index.json", shop(8801, "old", 0));
    raw("concept-active.json", shop(8801, "old", 0));
    const own = CS.open(root, shop(8802, "new", 5));
    expect(names()).toEqual([path.basename(own), "concept-active.json"].sort());
    expect(CS.remove(own, { owner: "new" })).toEqual({ removed: true });
    expect(names()).toEqual([]);
  });

  test("release alone drops its older run, too; another page and a newer run stay", () => {
    const own = CS.open(root, shop(8802, "new", 5));
    raw("concept-active.index.json", shop(8801, "old", 0));
    raw("concept-active.other.json", mk("blog/index", 8803, "oo", 1));
    CS.remove(own, { owner: "new" });
    expect(names()).toEqual(["concept-active.json", "concept-active.other.json"]);
    expect(CS.read(p("concept-active.json")).port).toBe(8803);

    const again = CS.open(root, shop(8804, "new", 5));
    raw("concept-active.index.json", shop(8805, "older-copy", 9));
    CS.remove(again, { owner: "new" });
    expect(names()).toContain("concept-active.index.json");
  });
});
