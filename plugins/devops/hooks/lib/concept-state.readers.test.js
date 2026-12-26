import { describe, test, expect, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import CS from "./concept-state.js";
import S from "./strict-state.js";
import CO from "../../scripts/concept-open.js";
import W from "../../scripts/concept-watch.js";
import T from "../../scripts/concept-tick.js";
import D from "../../scripts/concept-drift.js";
import { activeStore, main as title } from "../post-tool-use/post.concept.title.js";
import { conceptUrl } from "../../mcp-server/lib/mode-state.js";

// Two concepts open in one directory: every reader finds the right one, also
// when only the shared path (an older plugin copy's launch) is known.

let root; let a; let b; let shared;
const mk = (n, port, min) => ({ port, html_path: `docs/concepts/${n}.html`, slug: n, owner: `o${n}`, started_at: new Date(Date.now() - min * 60_000).toISOString() });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "creaders-"));
  fs.mkdirSync(path.join(root, "docs", "concepts"), { recursive: true });
  for (const n of ["a", "b"]) fs.writeFileSync(path.join(root, "docs", "concepts", `${n}.html`), "x");
  a = CS.open(root, mk("a", 8801, 20));
  b = CS.open(root, mk("b", 8802, 10));
  shared = path.join(root, ".claude", "concept-active.json");
});

describe("readers with two open concepts", () => {
  test("a watcher and a tick started with the shared path judge their own concept", () => {
    expect(W.checkState(shared, 8801, fs.existsSync, "oa")).toBe("ok");
    fs.unlinkSync(path.join(root, "docs", "concepts", "a.html"));
    expect(W.checkState(shared, 8801, fs.existsSync, "oa")).toBe("html-gone");
    expect(W.checkState(shared, 8802, fs.existsSync, "ob")).toBe("ok");
    expect(T.inspectState(shared, 8801, fs.existsSync, "oa")).toMatchObject({ cleanup: true });
    CS.remove(a, { owner: "oa" });
    expect(W.checkState(a, 8801, fs.existsSync, "oa")).toBe("gone");
  });

  test("the reality-check baseline lands in its own concept only", () => {
    expect(D.writeBaseline(a, { baseline_sha: "abc" })).toBe(true);
    expect(CS.read(a).baseline_sha).toBe("abc");
    expect(CS.read(b).baseline_sha).toBeUndefined();
    expect(CS.read(shared)).toMatchObject({ slug: "b" });
  });

  test("the card links the page on the url's port, without a url the newest", () => {
    const url = (c) => conceptUrl(root, c);
    expect(url({ phase: "waiting" })).toBe("http://localhost:8802/docs/concepts/b.html");
    expect(url({ phase: "waiting", url: "http://localhost:8801/" })).toBe("http://localhost:8801/docs/concepts/a.html");
  });

  test("strict bound to the concepts holds while one of them is not paused", () => {
    S.activate(root, { reason: "concept", boundTo: path.join(".claude", "concept-active.json"), branch: null });
    CS.pause(b);
    expect(S.evaluate(root).active).toBe(true);
    CS.pause(a);
    expect(S.evaluate(root)).toMatchObject({ active: false, why: "binding-gone" });
    CS.remove(a); CS.remove(b);
    expect(S.bindingExists(root, path.join(".claude", "concept-active.json"))).toBe(false);
  });

  test("the title flip follows the concept this session launched, not the newest", () => {
    const store = path.join(root, ".claude", "concepts", "a");
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, "state.json"), JSON.stringify({ version: 3, decisions: '{"submitted":true}' }));
    const deps = { cwd: root, pointer: path.join(root, "ptr"), readTitle: () => "👉 ➜ 🧭 Seite" };
    expect(path.basename(activeStore(root))).toBe("b");
    expect(title({ tool_name: "Read", session_id: "s" }, deps)).toBeNull();
    const hook = { tool_name: "Bash", session_id: "s", tool_input: { command: `node concept-watch.js --mode watch --port 8801 --state "${a}"` } };
    expect(title(hook, deps)?.context).toMatch(/v3/);
  });

  test("release and pause take only a concept state file and only the owner's", () => {
    expect(CO.settle("release", { state: path.join(root, "docs", "concepts", "a.html") }).ok).toBe(false);
    expect(CO.settle("release", { state: a, owner: "zz" }).ok).toBe(false);
    expect(CO.settle("pause", { state: a, owner: "oa" }).ok).toBe(true);
    expect(CO.settle("release", { state: a, owner: "oa" }).ok).toBe(true);
    expect(CO.settle("release", { state: a, owner: "oa" }).ok).toBe(true);
    expect(CO.settle("pause", { state: a, owner: "oa" }).ok).toBe(false);
    expect(CS.list(root).map((e) => e.state.slug)).toEqual(["b"]);
  });
});
