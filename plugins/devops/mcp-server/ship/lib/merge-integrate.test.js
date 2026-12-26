import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mergeOnto, mergeVersionFiles, swapConflictSides, survivalGate, gateDetail, recordDecisions } from "./merge-integrate.js";

let repo;
const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (files) => { for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); } };
const commit = (branch, files, msg) => { g("checkout", "-q", branch); write(files); g("add", "-A"); g("commit", "-qm", msg); return g("rev-parse", "HEAD"); };
const publish = () => g("update-ref", "refs/remotes/origin/main", "main");
const pkg = (v) => `{\n  "name": "x",\n  "version": "${v}"\n}\n`;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "merge-int-"));
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t"); g("config", "user.email", "t@t");
  // Repo-level, so mergeOnto's own git calls agree with g(): Git for Windows
  // ships core.autocrlf=true system-wide, which would re-check-out CRLF files.
  g("config", "core.autocrlf", "false");
  write({ "package.json": pkg("1.0.0"), "CHANGELOG.md": "# Changelog\n\n## [1.0.0] — 2026-11-01\n\n- first\n", "a.js": "a();\n", "ui.css": ".b {\n  color: blue;\n}\n" });
  g("add", "-A"); g("commit", "-qm", "base");
  g("branch", "feat");
});
afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe("mergeOnto", () => {
  test("clean merge: integrates by merge (no rewrite), snapshots the intent ref", () => {
    commit("main", { "a.js": "a();\nup();\n" }, "feat: up"); publish();
    const own = commit("feat", { "b.js": "b();\n" }, "feat: b");
    const r = mergeOnto("main", repo, { fetch: false });
    expect(r).toMatchObject({ ok: true, merged: true, method: "merge", pushed: false, intent: own });
    expect(g("rev-parse", "refs/devops/intent/feat")).toBe(own);
    expect(g("merge-base", "--is-ancestor", own, "HEAD")).toBe(""); // own commits kept, nothing rewritten
    expect(g("rev-list", "--count", "HEAD..origin/main")).toBe("0");
  });

  test("already up to date: no merge, intent still recorded", () => {
    publish();
    const own = commit("feat", { "b.js": "b();\n" }, "feat: b");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, merged: false, upToDate: true, intent: own });
  });

  test("a code conflict aborts and restores the branch — never leaves a merge open", () => {
    commit("main", { "ui.css": ".b {\n  color: red;\n}\n" }, "feat: red"); publish();
    const own = commit("feat", { "ui.css": ".b {\n  color: yellow;\n}\n" }, "feat: yellow");
    const r = mergeOnto("main", repo, { fetch: false });
    expect(r).toMatchObject({ ok: false, reason: "code-conflict", files: ["ui.css"] });
    expect(g("rev-parse", "HEAD")).toBe(own);
    expect(g("status", "--porcelain")).toBe("");
  });

  test("dirty tree refuses", () => {
    write({ "a.js": "dirty();\n" });
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: false, reason: "dirty-tree" });
  });

  test("only version files collide: resolved to the base, bumped again by our kind", () => {
    commit("main", { "package.json": pkg("1.1.0"), "CHANGELOG.md": "# Changelog\n\n## [1.1.0] — 2026-11-02\n\n- theirs\n\n## [1.0.0] — 2026-11-01\n\n- first\n" }, "chore(release): v1.1.0"); publish();
    commit("feat", { "package.json": pkg("1.1.0"), "CHANGELOG.md": "# Changelog\n\n## [1.1.0] — 2026-11-03\n\n- ours\n\n## [1.0.0] — 2026-11-01\n\n- first\n", "b.js": "b();\n" }, "chore(release): v1.1.0 ours");
    const r = mergeVersionFiles({ upstream: "origin/main", cwd: repo });
    expect(r).toMatchObject({ ok: true, from: "1.1.0", to: "1.2.0", bump: "minor", method: "merge" });
    expect(JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version).toBe("1.2.0");
    const cl = fs.readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
    expect(cl.indexOf("- ours")).toBeLessThan(cl.indexOf("- theirs"));
    expect(cl).toContain("## [1.2.0]");
    expect(g("status", "--porcelain")).toBe("");
  });
});

describe("mergeOnto — files the ship rewrites itself", () => {
  const map = (n) => `# Project map\n- file-${n}.js\n`;
  const notes = (n) => `{\n  "releases": ["v${n}"]\n}\n`;

  test("project map and a devops-generated file collide: the base's side wins, no conflict stop", () => {
    commit("main", { ".gitattributes": "public/release-notes.json devops-generated\n", ".claude/project-map.md": map(0), "public/release-notes.json": notes(0) }, "chore: generated files");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { ".claude/project-map.md": map(1), "public/release-notes.json": notes(1) }, "chore(release): theirs"); publish();
    const own = commit("feat", { ".claude/project-map.md": map(2), "public/release-notes.json": notes(2), "b.js": "b();\n" }, "feat: mine");
    const r = mergeOnto("main", repo, { fetch: false });
    expect(r).toMatchObject({ ok: true, merged: true, regenerated: [".claude/project-map.md", "public/release-notes.json"] });
    expect(fs.readFileSync(path.join(repo, ".claude/project-map.md"), "utf8")).toBe(map(1));
    expect(fs.readFileSync(path.join(repo, "public/release-notes.json"), "utf8")).toBe(notes(1));
    expect(fs.existsSync(path.join(repo, "b.js"))).toBe(true); // own work kept
    expect(g("merge-base", "--is-ancestor", own, "HEAD")).toBe("");
    expect(g("status", "--porcelain")).toBe("");
  });

  test("an unmarked JSON file with the same collision still stops as a code conflict", () => {
    commit("main", { "public/other.json": notes(0) }, "chore: file");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { "public/other.json": notes(1) }, "chore: theirs"); publish();
    const own = commit("feat", { "public/other.json": notes(2) }, "feat: mine");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: false, reason: "code-conflict", files: ["public/other.json"] });
    expect(g("rev-parse", "HEAD")).toBe(own);
  });

  test("a generated file next to a real code conflict: stops, and names the generated one", () => {
    commit("main", { ".claude/project-map.md": map(0) }, "chore: map");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { ".claude/project-map.md": map(1), "ui.css": ".b {\n  color: red;\n}\n" }, "feat: red"); publish();
    const own = commit("feat", { ".claude/project-map.md": map(2), "ui.css": ".b {\n  color: yellow;\n}\n" }, "feat: yellow");
    const r = mergeOnto("main", repo, { fetch: false });
    expect(r).toMatchObject({ ok: false, reason: "code-conflict", generatedFiles: [".claude/project-map.md"] });
    expect(r.files.sort()).toEqual([".claude/project-map.md", "ui.css"]);
    expect(g("rev-parse", "HEAD")).toBe(own);
    expect(g("status", "--porcelain")).toBe("");
  });

  test("the base deleted the generated file the branch changed: it stays deleted", () => {
    commit("main", { ".claude/project-map.md": map(0) }, "chore: map");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    g("checkout", "-q", "main"); g("rm", "-q", ".claude/project-map.md"); g("commit", "-qm", "chore: drop the map"); publish();
    commit("feat", { ".claude/project-map.md": map(2) }, "feat: mine");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, regenerated: [".claude/project-map.md"] });
    expect(fs.existsSync(path.join(repo, ".claude/project-map.md"))).toBe(false);
    expect(g("status", "--porcelain")).toBe("");
  });

  test("both sides appended to the decision ledger: the union, base entries first", () => {
    const led = (entries) => `${JSON.stringify({ version: 1, aspects: { "ui.css›.b›color": entries } }, null, 2)}\n`;
    const e = (ship, value) => ({ ship, by: "t", value, decided: true, at: "2026-12-01T00:00:00.000Z" });
    commit("main", { ".claude/merge-decisions.json": led([e("pr-1", "blue")]) }, "chore(merge): ledger");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { ".claude/merge-decisions.json": led([e("pr-1", "blue"), e("pr-2", "red")]) }, "chore(merge): theirs"); publish();
    commit("feat", { ".claude/merge-decisions.json": led([e("pr-1", "blue"), e("pr-3", "yellow")]) }, "chore(merge): ours");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, regenerated: [".claude/merge-decisions.json"] });
    const chain = JSON.parse(fs.readFileSync(path.join(repo, ".claude/merge-decisions.json"), "utf8")).aspects["ui.css›.b›color"];
    expect(chain.map((x) => x.ship)).toEqual(["pr-1", "pr-2", "pr-3"]);
    expect(g("status", "--porcelain")).toBe("");
  });

  test("the base deleted the ledger the branch appended to: the branch's decisions stay", () => {
    const led = (entries) => `${JSON.stringify({ version: 1, aspects: { "ui.css›.b›color": entries } }, null, 2)}\n`;
    const e = (ship, value) => ({ ship, by: "t", value, decided: true, at: "2026-12-01T00:00:00.000Z" });
    commit("main", { ".claude/merge-decisions.json": led([e("pr-1", "blue")]) }, "chore(merge): ledger");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    g("checkout", "-q", "main"); g("rm", "-q", ".claude/merge-decisions.json"); g("commit", "-qm", "chore: drop the ledger"); publish();
    commit("feat", { ".claude/merge-decisions.json": led([e("pr-1", "blue"), e("pr-3", "yellow")]) }, "chore(merge): ours");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, regenerated: [".claude/merge-decisions.json"] });
    const chain = JSON.parse(fs.readFileSync(path.join(repo, ".claude/merge-decisions.json"), "utf8")).aspects["ui.css›.b›color"];
    expect(chain.map((x) => x.ship)).toEqual(["pr-1", "pr-3"]);
    expect(g("status", "--porcelain")).toBe("");
  });

  test("the base's ledger does not parse: the branch's decisions stay instead of the broken file", () => {
    const led = (entries) => `${JSON.stringify({ version: 1, aspects: { "ui.css›.b›color": entries } }, null, 2)}\n`;
    const e = (ship, value) => ({ ship, by: "t", value, decided: true, at: "2026-12-01T00:00:00.000Z" });
    commit("main", { ".claude/merge-decisions.json": led([e("pr-1", "blue")]) }, "chore(merge): ledger");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { ".claude/merge-decisions.json": "{ broken\n" }, "chore(merge): broken"); publish();
    commit("feat", { ".claude/merge-decisions.json": led([e("pr-1", "blue"), e("pr-3", "yellow")]) }, "chore(merge): ours");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, regenerated: [".claude/merge-decisions.json"] });
    const chain = JSON.parse(fs.readFileSync(path.join(repo, ".claude/merge-decisions.json"), "utf8")).aspects["ui.css›.b›color"];
    expect(chain.map((x) => x.ship)).toEqual(["pr-1", "pr-3"]);
  });
});

describe("mergeOnto — local files git ignores", () => {
  const read = (f) => fs.readFileSync(path.join(repo, f), "utf8");
  const mainAdds = (files) => {
    write({ ".git/info/exclude": ".env.local\nbuild/\n" });
    g("checkout", "-q", "main"); write(files); g("add", "-A", "-f"); g("commit", "-qm", "feat: main adds"); publish();
    g("checkout", "-q", "feat");
  };

  test("the base adds a file that lies here ignored: nothing merged, the file named and untouched", () => {
    mainAdds({ ".env.local": "from main\n", "build/größe.txt": "from main\n" });
    const own = commit("feat", { "b.js": "b();\n" }, "feat: b");
    write({ ".env.local": "SECRET\n", "build/größe.txt": "mine\n" });
    const r = mergeOnto("main", repo, { fetch: false });
    expect(r).toMatchObject({ ok: false, reason: "ignored-overwrite" });
    expect(r.files.sort()).toEqual([".env.local", "build/größe.txt"]);
    expect(g("rev-parse", "HEAD")).toBe(own);
    expect(read(".env.local")).toBe("SECRET\n");
    expect(read("build/größe.txt")).toBe("mine\n");
  });

  test("identical content merges, and survives an aborted merge", () => {
    mainAdds({ ".env.local": "same\n", "ui.css": ".b {\n  color: red;\n}\n" });
    commit("feat", { "ui.css": ".b {\n  color: yellow;\n}\n" }, "feat: yellow");
    write({ ".env.local": "same\n" });
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: false, reason: "code-conflict" });
    expect(read(".env.local")).toBe("same\n");
    commit("feat", { "ui.css": ".b {\n  color: red;\n}\n" }, "feat: red as well");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, merged: true });
    expect(read(".env.local")).toBe("same\n");
  });
});

describe("mergeOnto — conflicted paths and hunks read exactly", () => {
  test("a generated file with a non-ASCII, glob-like name is recognised and resolved", () => {
    const f = "public/größe [a].json";
    commit("main", { ".gitattributes": "public/*.json devops-generated\n", [f]: "0\n" }, "chore: generated");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { [f]: "1\n" }, "chore: theirs"); publish();
    commit("feat", { [f]: "2\n" }, "feat: mine");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: true, regenerated: [f] });
    expect(fs.readFileSync(path.join(repo, f), "utf8")).toBe("1\n");
  });

  test("a code conflict in a non-ASCII file names it readably", () => {
    commit("main", { "größe.js": "0\n" }, "feat: file");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    commit("main", { "größe.js": "1\n" }, "feat: theirs"); publish();
    commit("feat", { "größe.js": "2\n" }, "feat: mine");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: false, files: ["größe.js"] });
  });

  test("a version file one side deleted has no hunk: stop, never 'resolved' by keeping it", () => {
    commit("main", { "README.md": "# x\n" }, "docs: readme");
    g("checkout", "-q", "feat"); g("merge", "-q", "--no-edit", "main");
    g("checkout", "-q", "main"); g("rm", "-q", "README.md"); g("commit", "-qm", "docs: drop readme"); publish();
    const own = commit("feat", { "README.md": "# x\nmore\n" }, "docs: more");
    expect(mergeOnto("main", repo, { fetch: false })).toMatchObject({ ok: false, reason: "non-version-hunk", files: ["README.md"] });
    expect(g("rev-parse", "HEAD")).toBe(own);
    expect(g("status", "--porcelain")).toBe("");
  });
});

describe("swapConflictSides", () => {
  const hunk = (ours, base, theirs) => ["<<<<<<< HEAD", ...ours, "||||||| base", ...base, "=======", ...theirs, ">>>>>>> origin/main"].join("\n");

  test("a longer ======= rule is content", () => {
    expect(swapConflictSides(hunk(["T", "=========="], ["B"], ["U", "=========="])))
      .toBe("<<<<<<< HEAD\nU\n==========\n|||||||\nB\n=======\nT\n==========\n>>>>>>> origin/main");
  });

  test("an underline that makes the split unclear → null, no guess", () => {
    expect(swapConflictSides(hunk(["T"], ["B"], ["U", "======="]))).toBeNull();
    expect(swapConflictSides("<<<<<<< HEAD\nx\n=======\ny\n")).toBeNull();
  });

  test("puts theirs first and ours last, keeping the diff3 base", () => {
    const merged = "x\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> origin/main\ny";
    expect(swapConflictSides(merged)).toBe("x\n<<<<<<< HEAD\ntheirs\n|||||||\nold\n=======\nours\n>>>>>>> origin/main\ny");
  });
});

describe("survivalGate + recordDecisions", () => {
  beforeEach(() => {
    commit("main", { "ui.css": ".b {\n  color: red;\n}\n" }, "feat: red (#12)"); publish();
    commit("feat", { "ui.css": ".b {\n  color: yellow;\n}\n" }, "feat: yellow");
    g("update-ref", "refs/devops/intent/feat", "HEAD");
    g("merge", "-q", "-s", "ours", "--no-edit", "origin/main"); // the silent-discard resolution
  });

  test("blocks on the lost hunk; a resolved id or a ledger decision clears it", () => {
    const gate = survivalGate({ cwd: repo, base: "main", branch: "feat" });
    expect(gate.ok).toBe(false);
    expect(gate.open).toHaveLength(1);
    const d = gateDetail(gate, "preflight");
    expect(d.lost[0]).toMatchObject({ file: "ui.css", verdict: "same-aspect-candidate", upstreamPr: 12, missing: ["color: red;"] });
    const id = d.lost[0].id;
    // A "restored" claim without the content back in the tree never clears the hunk.
    expect(survivalGate({ cwd: repo, base: "main", branch: "feat", resolved: [{ hunk: id, action: "restored" }] }).ok).toBe(false);
    expect(survivalGate({ cwd: repo, base: "main", branch: "feat", resolved: [{ hunk: id, action: "decided" }] }).ok).toBe(true);

    const rec = recordDecisions(repo, [{ hunk: id, action: "decided", aspect: "ui.css›.b›color", value: "color: yellow", chain: [{ ship: "#12", by: "alice", value: "color: red" }] }], { by: "bob", ship: "feat" });
    expect(rec).toEqual({ written: true, count: 1, committed: true });
    expect(g("log", "-1", "--format=%s")).toBe("chore(merge): record merge decisions");
    const ledger = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "merge-decisions.json"), "utf8"));
    expect(ledger.aspects["ui.css›.b›color"].map((e) => e.by)).toEqual(["alice", "bob"]);
    // Rerere-like: the ledger alone now settles the same hunk on the next integration.
    expect(survivalGate({ cwd: repo, base: "main", branch: "feat" })).toMatchObject({ ok: true, resolvedCount: 1 });
    expect(recordDecisions(repo, [{ hunk: id, action: "decided", aspect: "ui.css›.b›color", value: "x" }]).count).toBe(0);
  });

  test("restored items are not written to the ledger", () => {
    expect(recordDecisions(repo, [{ hunk: "h", action: "restored" }])).toEqual({ written: false, count: 0, committed: false });
  });

  test("no origin/<base> → fails open with skipped", () => {
    expect(survivalGate({ cwd: repo, base: "nope" })).toMatchObject({ ok: true, open: [] });
    expect(survivalGate({ cwd: repo, base: "nope" }).skipped).toBeTruthy();
  });
});
