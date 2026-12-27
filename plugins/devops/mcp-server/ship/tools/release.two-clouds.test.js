import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node, array: () => node, preprocess: () => node } };
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { handler as release } from "./release.js";
import { handler as cleanup } from "./cleanup.js";

/*
 * Two cloud containers ship the same repository. Everything is real git on a bare "GitHub"; only
 * `gh` is a stand-in that answers the REST routes the ship uses from that bare repository, and
 * tags are refused on push and set by the "CI", as in the cloud.
 */
const FAKE_GH = `#!${process.execPath}
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const dir = process.env.FAKE_GH_DIR, bare = path.join(dir, "origin.git"), db = path.join(dir, "prs.json");
const git = (...a) => execFileSync("git", ["-c", "user.name=ci", "-c", "user.email=ci@x", ...a], { cwd: bare, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const fail = (code, msg) => { process.stderr.write("gh: " + msg + " (HTTP " + code + ")\\n"); process.exit(1); };
const say = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
const a = process.argv.slice(2);
if (a[0] !== "api") fail(403, "GraphQL is not available");
const method = a[2], route = a[3].replace("repos/{owner}/{repo}/", "");
const body = a.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8") || "{}") : {};
const prs = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, "utf8")) : [];
const save = () => fs.writeFileSync(db, JSON.stringify(prs));
let m;
if (process.env.FAKE_ANSWER_LOST && fs.existsSync(path.join(dir, "merges.jsonl"))) fail(502, "Bad Gateway");
if (route.startsWith("pulls?state=closed")) say(prs.filter((p) => p.merged && route.includes(encodeURIComponent(p.head.ref))));
if (route.startsWith("pulls?")) say(prs.filter((p) => p.state === "open" && route.includes(encodeURIComponent(p.head.ref))));
if (route === "pulls" && method === "POST") { const p = { number: prs.length + 1, html_url: "https://github.com/o/r/pull/" + (prs.length + 1), state: "open", draft: false, merged: false, head: { ref: body.head }, title: body.title }; prs.push(p); save(); say(p); }
if ((m = /^pulls\\/(\\d+)\\/merge$/.exec(route))) {
  const p = prs[m[1] - 1], tip = git("rev-parse", p.head.ref), main = git("rev-parse", "main");
  fs.appendFileSync(path.join(dir, "merges.jsonl"), JSON.stringify(body) + "\\n");
  if (process.env.FAKE_PERSON_MERGES) {
    // somebody clicked "Merge" on GitHub first: at this head, or before its last commit arrived
    const at = process.env.FAKE_PERSON_MERGES === "older" ? git("rev-parse", tip + "~1") : tip;
    const sha = git("commit-tree", at + "^{tree}", "-p", main, "-m", "by hand");
    git("update-ref", "refs/heads/main", sha);
    Object.assign(p, { merged: true, state: "closed", merge_commit_sha: sha }); p.head.sha = at; save();
    fail(405, "Pull Request is not mergeable");
  }
  if (process.env.FAKE_LATE_PUSH) fail(409, "Head branch was modified. Review and try the merge again.");
  if (body.sha && body.sha !== tip) fail(409, "Head branch was modified. Review and try the merge again.");
  const sha = git("commit-tree", tip + "^{tree}", "-p", main, "-m", p.title);
  git("update-ref", "refs/heads/main", sha);
  Object.assign(p, { merged: true, merged_at: "2026-12-26T00:00:00Z", state: "closed", merge_commit_sha: sha }); p.head.sha = tip; save();
  const v = JSON.parse(git("show", sha + ":package.json")).version;
  try { git("tag", "-a", "alpha/v" + v, sha, "-m", "ci"); } catch { /* taken */ }
  if (process.env.FAKE_ANSWER_LOST) fail(502, "Bad Gateway");
  if (process.env.FAKE_PUSH_AFTER_MERGE) git("update-ref", "refs/heads/" + p.head.ref, git("commit-tree", tip + "^{tree}", "-p", tip, "-m", "late"));
  say({ merged: true, sha });
}
if ((m = /^pulls\\/(\\d+)$/.exec(route))) { const p = prs[m[1] - 1]; if (!p.merged) p.head.sha = git("rev-parse", p.head.ref); say({ ...p, mergeable: true }); }
if ((m = /^git\\/refs\\/heads\\/(.+)$/.exec(route))) { git("update-ref", "-d", "refs/heads/" + m[1]); process.exit(0); }
if (process.env.FAKE_TAGS_DOWN && route.startsWith("git/")) fail(502, "Bad Gateway");
if ((m = /^git\\/ref\\/tags\\/(.+)$/.exec(route))) { let s; try { s = git("rev-parse", "refs/tags/" + m[1]); } catch { fail(404, "Not Found"); } say({ ref: "refs/tags/" + m[1], object: { type: git("cat-file", "-t", s), sha: s } }); }
if ((m = /^git\\/tags\\/(.+)$/.exec(route))) say({ object: { type: "commit", sha: git("rev-parse", m[1] + "^{commit}") } });
fail(404, "Not Found");
`;

let dir;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (cwd, rel, text) => { fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true }); fs.writeFileSync(path.join(cwd, rel), text); };
const setVersion = (cwd, v) => {
  write(cwd, "package.json", `{\n  "name": "a",\n  "version": "${v}"\n}\n`);
  const log = fs.existsSync(path.join(cwd, "CHANGELOG.md")) ? fs.readFileSync(path.join(cwd, "CHANGELOG.md"), "utf8") : "";
  write(cwd, "CHANGELOG.md", `## [${v}] — 2026-12-26\n\n- ${path.basename(cwd)}\n\n${log}`);
};
function container(name) {
  const cwd = path.join(dir, name);
  execFileSync("git", ["clone", "-q", path.join(dir, "origin.git"), cwd], { stdio: "ignore" });
  git(cwd, "config", "user.name", "t"); git(cwd, "config", "user.email", "t@t"); git(cwd, "config", "merge.conflictstyle", "zdiff3");
  git(cwd, "checkout", "-qb", `claude/${name}`);
  write(cwd, `${name}.js`, `// ${name}\n`);
  git(cwd, "add", "-A"); git(cwd, "commit", "-qm", `feat: ${name}`);
  setVersion(cwd, "1.1.0");
  git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "chore: v1.1.0");
  git(cwd, "push", "-q", "-u", "origin", `claude/${name}`);
  return cwd;
}
const ship = (cwd, over = {}) => {
  const version = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).version;
  return release({ cwd, base: "main", title: `feat: ${path.basename(cwd)}`, body: "x", tag: `v${version}`, skipChecks: true, mergeStrategy: "squash", validation: [], tagRetryDelayMs: 0, tagPollAttempts: 2, tagPollDelayMs: 0, ...over });
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "two-clouds-"));
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  setVersion(seed, "1.0.0");
  write(seed, ".gitignore", ".claude/\n");
  write(seed, ".github/workflows/tag-on-version.yml", "name: Tag on version\n");
  git(seed, "add", "-A"); git(seed, "commit", "-qm", "init");
  execFileSync("git", ["clone", "-q", "--bare", seed, path.join(dir, "origin.git")], { stdio: "ignore" });
  const hook = path.join(dir, "origin.git", "hooks", "update");
  fs.writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/tags/*) echo "remote: Permission to o/r.git denied (403)" >&2; exit 1;; esac\n');
  fs.chmodSync(hook, 0o755);
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "gh"), FAKE_GH);
  fs.chmodSync(path.join(dir, "bin", "gh"), 0o755);
  vi.stubEnv("PATH", `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`);
  vi.stubEnv("FAKE_GH_DIR", dir);
  vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
  vi.stubEnv("HOME", path.join(dir, "home"));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

// `gh` is found on PATH as a script with a shebang: POSIX only, like the container it stands for.
describe.skipIf(process.platform === "win32")("two cloud containers ship at the same time", { timeout: 60_000 }, () => {
  test("the second one gets its own version, its own tag, and loses nothing of the first", async () => {
    const a = container("a");
    const b = container("b"); // both bumped 1.0.0 → 1.1.0
    const first = await ship(a);
    expect(first).toMatchObject({ success: true, merged: "main", tag: "alpha/v1.1.0", tagVerified: true });

    const refused = await ship(b);
    expect(refused).toMatchObject({ success: false, rebaseRequired: true });
    expect(refused.merged).toBeFalsy();

    const second = await ship(b); // rebuilt and tested by the caller in between
    expect(second).toMatchObject({ success: true, merged: "main", tag: "alpha/v1.2.0", tagVerified: true });
    const bare = path.join(dir, "origin.git");
    expect(git(bare, "ls-tree", "--name-only", "main").split("\n")).toEqual(expect.arrayContaining(["a.js", "b.js"]));
    expect(git(bare, "rev-parse", "alpha/v1.2.0^{commit}")).toBe(git(bare, "rev-parse", "main"));
    const merges = fs.readFileSync(path.join(dir, "merges.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(merges.every((x) => /^[0-9a-f]{40}$/.test(x.sha))).toBe(true);
  });

  test("a version another machine tagged off this branch's history stops the ship before the merge", async () => {
    const a = container("a");
    const bare = path.join(dir, "origin.git");
    const stray = git(bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "elsewhere");
    git(bare, "tag", "-a", "alpha/v1.1.0", stray, "-m", "x");
    const r = await ship(a);
    expect(r).toMatchObject({ success: false, reason: "version-taken" });
    expect(fs.existsSync(path.join(dir, "merges.jsonl"))).toBe(false);
  });

  test("a clone that tracks only main ships its branch again after the merge deleted it on origin", async () => {
    const a = container("a");
    git(a, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    expect((await ship(a)).success).toBe(true);
    // as an earlier version, or a delete on GitHub's side, leaves it behind
    git(a, "update-ref", "refs/remotes/origin/claude/a", "claude/a");
    git(a, "fetch", "-q", "origin");
    git(a, "reset", "-q", "--hard", "origin/main");
    write(a, "again.js", "// again\n");
    setVersion(a, "1.2.0");
    git(a, "add", "-A"); git(a, "commit", "-qm", "feat: again");
    expect(await ship(a)).toMatchObject({ success: true, merged: "main", tag: "alpha/v1.2.0" });
    expect(() => git(a, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/claude/a")).toThrow();
  });

  test("a merge GitHub refuses because the head moved leaves the PR open", async () => {
    const a = container("a");
    vi.stubEnv("FAKE_LATE_PUSH", "1");
    const r = await ship(a);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Head branch was modified/);
    expect(r.prLeftOpen.number).toBe(1);
  });

  test("somebody merges the PR by hand at the same head: the ship counts as landed", async () => {
    const a = container("a");
    vi.stubEnv("FAKE_PERSON_MERGES", "same");
    const r = await ship(a);
    expect(r).toMatchObject({ success: true, merged: "main", mergeSha: git(path.join(dir, "origin.git"), "rev-parse", "main").slice(0, 8) });
  });

  test("somebody merged an older state of the PR: nothing of the ship is called landed and the branch stays", async () => {
    const a = container("a");
    vi.stubEnv("FAKE_PERSON_MERGES", "older");
    const r = await ship(a);
    expect(r).toMatchObject({ success: false, reason: "merged-elsewhere" });
    expect(r.merged).toBeFalsy();
    expect(r.prLeftOpen).toBeUndefined();
    expect(r.error).toMatch(/merged by somebody else/);
    const bare = path.join(dir, "origin.git");
    expect(git(bare, "rev-parse", "claude/a")).toBe(git(a, "rev-parse", "HEAD"));
    expect(git(bare, "tag", "-l")).toBe("");
  });

  test("GitHub merges but its answer is lost: the next call finishes that merge instead of a second one", async () => {
    const a = container("a");
    vi.stubEnv("FAKE_ANSWER_LOST", "1");
    const first = await ship(a);
    expect(first).toMatchObject({ success: false, reason: "merge-unconfirmed" });
    expect(first.merged).toBeFalsy();
    expect(first.prLeftOpen).toBeUndefined();
    vi.stubEnv("FAKE_ANSWER_LOST", "");
    const main = git(path.join(dir, "origin.git"), "rev-parse", "main");
    const again = await ship(a);
    expect(again).toMatchObject({ success: true, resumedAfterMerge: true, merged: "main", mergeSha: main.slice(0, 8), tag: "alpha/v1.1.0", tagVerified: true, remoteBranchDeleted: true });
    expect(git(path.join(dir, "origin.git"), "rev-parse", "main")).toBe(main);
  });

  test("work that somebody merged by hand meanwhile gets no second, empty PR", async () => {
    const a = container("a");
    const bare = path.join(dir, "origin.git");
    git(bare, "update-ref", "refs/heads/main", git(bare, "commit-tree", "claude/a^{tree}", "-p", "main", "-m", "by hand"));
    git(a, "fetch", "-q", "origin"); git(a, "merge", "-q", "--no-edit", "origin/main");
    const r = await ship(a);
    expect(r).toMatchObject({ success: false, reason: "already-landed" });
    expect(fs.existsSync(path.join(dir, "prs.json"))).toBe(false);
  });

  test("commits another session pushed to the same branch are not overwritten", async () => {
    const a = container("a");
    const other = path.join(dir, "other");
    execFileSync("git", ["clone", "-q", "-b", "claude/a", path.join(dir, "origin.git"), other], { stdio: "ignore" });
    write(other, "other.js", "// other\n"); git(other, "add", "-A"); git(other, "commit", "-qm", "other"); git(other, "push", "-q");
    const r = await ship(a);
    expect(r).toMatchObject({ success: false, reason: "branch-moved" });
    expect(r.error).toMatch(/git merge origin\/claude\/a/);
    expect(git(path.join(dir, "origin.git"), "rev-parse", "claude/a")).toBe(git(other, "rev-parse", "HEAD"));
    git(a, "merge", "-q", "--no-edit", "origin/claude/a");
    expect((await ship(a)).success).toBe(true);
  });

  test("an own rewritten branch is still pushed over its old state", async () => {
    const a = container("a");
    git(a, "commit", "-q", "--amend", "-m", "chore: v1.1.0, again");
    write(a, "a.js", "// a2\n"); git(a, "commit", "-qa", "--amend", "--no-edit");
    expect((await ship(a)).success).toBe(true);
  });

  describe("git cannot list the tags on origin before the merge", () => {
    beforeEach(() => {
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      fs.writeFileSync(path.join(dir, "bin", "git"), `#!/bin/sh\ncase "$*" in *"ls-remote --tags"*) [ -f "${dir}/merges.jsonl" ] || exit 128;; esac\nexec "${real}" "$@"\n`);
      fs.chmodSync(path.join(dir, "bin", "git"), 0o755);
    });

    test("GitHub says it is free: the ship goes on", async () => {
      expect(await ship(container("a"))).toMatchObject({ success: true, tag: "alpha/v1.1.0" });
    });

    test("GitHub says it is taken: stopped", async () => {
      const a = container("a");
      const bare = path.join(dir, "origin.git");
      git(bare, "tag", "-a", "alpha/v1.1.0", git(bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "elsewhere"), "-m", "x");
      expect(await ship(a)).toMatchObject({ success: false, reason: "version-taken" });
    });

    test("GitHub does not say either: not merged, and the reason is that nobody could look", async () => {
      vi.stubEnv("FAKE_TAGS_DOWN", "1");
      const r = await ship(container("a"));
      expect(r).toMatchObject({ success: false, reason: "version-unchecked" });
      expect(r.error).toMatch(/could not check/i);
      expect(fs.existsSync(path.join(dir, "merges.jsonl"))).toBe(false);
    });
  });

  test("a commit pushed right after the merge keeps the branch on origin", async () => {
    const a = container("a");
    vi.stubEnv("FAKE_PUSH_AFTER_MERGE", "1");
    const r = await ship(a);
    expect(r).toMatchObject({ success: true, merged: "main", tagVerified: true });
    expect(r.mergeWarning).toMatch(/claude\/a got commits after the merge/);
    expect(git(path.join(dir, "origin.git"), "log", "-1", "--format=%s", "claude/a")).toBe("late");
  });

  test("after the ship a local file git ignores is not overwritten by one of that name in the base", async () => {
    const a = container("a");
    fs.appendFileSync(path.join(a, ".git", "info", "exclude"), "local.cfg\n");
    write(a, "local.cfg", "only here\n");
    expect((await ship(a)).success).toBe(true);
    const c = path.join(dir, "c");
    execFileSync("git", ["clone", "-q", path.join(dir, "origin.git"), c], { stdio: "ignore" });
    write(c, "local.cfg", "from the base\n"); git(c, "add", "-A"); git(c, "commit", "-qm", "c"); git(c, "push", "-q", "origin", "main");
    const head = git(a, "rev-parse", "HEAD");
    const r = await cleanup({ cwd: a, branch: "claude/a", base: "main", keep: true });
    expect(fs.readFileSync(path.join(a, "local.cfg"), "utf8")).toBe("only here\n");
    expect(r.branchSync).toMatchObject({ synced: false, reason: "ignored-overwrite", files: ["local.cfg"] });
    expect(r.warnings.join("\n")).toMatch(/local\.cfg/);
    expect(git(a, "rev-parse", "HEAD")).toBe(head);
  });

  test("after the ship the assigned branch stays and starts from the new base", async () => {
    const a = container("a");
    expect((await ship(a)).success).toBe(true);
    // another container lands before the cleanup: the trees differ, the work is in main all the same
    const c = path.join(dir, "c");
    execFileSync("git", ["clone", "-q", path.join(dir, "origin.git"), c], { stdio: "ignore" });
    write(c, "c.js", "// c\n"); git(c, "add", "-A"); git(c, "commit", "-qm", "c"); git(c, "push", "-q", "origin", "main");
    const r = await cleanup({ cwd: a, branch: "claude/a", base: "main", keep: true });
    expect(r.branchSync).toMatchObject({ synced: true });
    expect(git(a, "rev-parse", "--abbrev-ref", "HEAD")).toBe("claude/a");
    expect(git(a, "rev-parse", "HEAD")).toBe(git(a, "rev-parse", "origin/main"));
    expect(fs.existsSync(path.join(a, "c.js"))).toBe(true);
    expect(git(a, "status", "--porcelain")).toBe("");
  });
});
