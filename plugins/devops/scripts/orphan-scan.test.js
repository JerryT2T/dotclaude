import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const { findRepos, scanOne, cleanLanded, parseArgs, scanAll, reparseFolders } = createRequire(import.meta.url)("./orphan-scan.js");

const DAY = 86_400_000;
const dirs = [];
afterEach(() => {
  while (dirs.length) try { fs.rmSync(dirs.pop(), { recursive: true, force: true }); } catch { /* temp */ }
});
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const mkRoot = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orphan-")));
  dirs.push(d);
  return d;
};

function repoIn(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".claude/\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "0\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c0");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return dir;
}
function commitOn(dir, branch, file, content, subject = "work", fromMain = true) {
  git(dir, "checkout", "-q", "-b", branch, ...(fromMain ? ["main"] : []));
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject);
  git(dir, "checkout", "-q", "main");
}
/** main gains a commit (origin/main follows), so `main~1` is a distinct landed commit. */
function advanceMain(dir) {
  fs.writeFileSync(path.join(dir, "a.txt"), "advanced\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "advance");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
}
const offlineMerged = () => ({ bySha: new Set(), byName: new Map() });
const opts = { fetch: false, projectsDir: null, fetchMerged: offlineMerged, fetchOpen: () => null };

describe("orphan-scan", () => {
  test("findRepos dedupes linked worktrees onto their main checkout and skips non-repos", () => {
    const root = mkRoot();
    const a = repoIn(root, "a");
    repoIn(root, "b");
    fs.mkdirSync(path.join(root, "plain"));
    const wt = path.join(root, "a-wt");
    git(a, "worktree", "add", "-q", "-b", "side", wt);
    const found = findRepos(root).map((p) => path.basename(p)).sort();
    expect(found).toEqual(["a", "b"]);
  });

  test("report entry: at-risk branch, parked (with stale nudge), stash count, landed leftovers", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "feat/unpushed", "u.txt", "u\n");
    commitOn(r, "wip/old", "w.txt", "w\n", "half done");
    git(r, "branch", "landed-one", "main");
    // age the parked tip beyond 30 days
    const old = new Date(Date.now() - 45 * DAY).toISOString();
    git(r, "checkout", "-q", "wip/old");
    execFileSync("git", ["commit", "-q", "--amend", "--no-edit", "--date", old], { cwd: r, env: { ...process.env, GIT_COMMITTER_DATE: old }, stdio: "ignore" });
    git(r, "checkout", "-q", "main");
    fs.writeFileSync(path.join(r, "a.txt"), "dirty\n");
    git(r, "stash", "push", "-q", "-m", "s1");

    const { entry } = await scanOne(r, opts);
    expect(entry.atRisk).toEqual([expect.objectContaining({ branch: "feat/unpushed", state: "unlanded", pushed: false })]);
    expect(entry.parked).toEqual([expect.objectContaining({ branch: "wip/old", legacy: true, nudge: "behalten, integrieren oder verwerfen" })]);
    expect(entry.stashes).toBe(1);
    expect(entry.landedLeftovers).toBe(1);
  });

  test("past the per-repo budget every unit is kept unclassified and counted as truncated", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "feat/unpushed", "u.txt", "u\n");
    git(r, "branch", "landed-one", "main");
    const { entry, cls } = await scanOne(r, { ...opts, budgetMs: -1 });
    expect(entry.truncated).toBe(2);
    expect(entry.units).toEqual({ total: 2, scanned: 0 });
    expect(entry.atRisk).toEqual([]);
    expect(entry.landedLeftovers).toBe(0);
    expect(cls.keep.every((k) => k.reason === "scan-budget")).toBe(true);
    const full = await scanOne(r, opts);
    expect(full.entry.truncated).toBeUndefined();
  });

  // The audit's scan ran 240 s on a 180 s budget and left no report: parked refs had no limit (2026-12-31).
  test("past the overall budget parked refs stay unchecked and make the report partial", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "parked/a", "a.txt", "a\n");
    commitOn(r, "parked/b", "b.txt", "b\n");
    const late = await scanOne(r, { ...opts, overallDeadline: -1 });
    expect(late.entry.parked).toEqual([]);
    expect(late.entry.uncheckedRefs).toBe(2);
    const { partial } = await scanAll([r], { budgetMs: 1000, clock: () => 0, scan: async () => late });
    expect(partial).toMatchObject({ uncheckedRefs: 2, reason: expect.stringContaining("time budget") });
    const full = await scanOne(r, opts);
    expect(full.entry.parked).toHaveLength(2);
    expect(full.entry.uncheckedRefs).toBeUndefined();
  });

  test("overall budget: a slow fake repo leaves the rest unchecked and the report is partial, not empty", async () => {
    let t = 0;
    const clock = () => t;
    const scan = async (repo) => {
      t += 40_000; // every repo takes 40 s
      return { entry: { path: repo, atRisk: [], units: { total: 4, scanned: 4 } } };
    };
    const progress = [];
    const r = await scanAll(["/r/a", "/r/b", "/r/c", "/r/d"], { budgetMs: 70_000, clock, scan, onProgress: (e, p) => progress.push([e.length, p && p.inProgress]) });
    expect(r.entries.map((e) => e.path)).toEqual(["/r/a", "/r/b"]);
    expect(r.partial).toMatchObject({ reposScanned: 2, reposTotal: 4, unchecked: ["/r/c", "/r/d"], unitsScanned: 8, unitsTotal: 8, budgetMs: 70_000 });
    expect(progress).toEqual([[1, true], [2, true]]);
    const full = await scanAll(["/r/a"], { budgetMs: 70_000, clock: () => 0, scan });
    expect(full.partial).toBeNull();
  });

  test("a repo that classified fewer units than it has, or a throwing repo, makes the report partial", async () => {
    const scan = async (repo) => {
      if (repo === "/r/x") throw new Error("broken");
      return { entry: { path: repo, atRisk: [], units: { total: 5, scanned: 3 } } };
    };
    const r = await scanAll(["/r/a", "/r/x"], { clock: () => 0, scan });
    expect(r.partial).toMatchObject({ reposScanned: 1, reposTotal: 2, unchecked: ["/r/x"], unitsScanned: 3, unitsTotal: 5 });
  });

  test("a broken repo is named as broken, not as a spent time budget", async () => {
    const scan = async (repo) => {
      if (repo === "/r/x") throw new Error("broken");
      if (repo === "/r/y") return null;
      return { entry: { path: repo, atRisk: [], units: { total: 5, scanned: 5 } } };
    };
    const r = await scanAll(["/r/a", "/r/x", "/r/y"], { clock: () => 0, scan });
    expect(r.partial).toMatchObject({ unchecked: ["/r/x", "/r/y"], failed: ["/r/x", "/r/y"] });
    expect(r.partial.reason).not.toContain("time budget");
    expect(r.partial.reason).toContain("2 repo(s) could not be scanned");
  });

  test("per-worktree budget: a slow (deep) folder is listed incomplete, never swept, others are still walked", () => {
    const root = mkRoot();
    const base = path.join(root, "repo", ".claude", "worktrees");
    const slow = path.join(base, "slow", "a", "b", "c");
    const fast = path.join(base, "fast");
    fs.mkdirSync(slow, { recursive: true });
    fs.mkdirSync(fast, { recursive: true });
    const target = path.join(root, "target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(fast, "link"), "junction");
    let t = 0;
    // every clock read costs 1 ms; slow nests 4 levels deep, fast is flat
    const clock = () => ++t;
    const out = reparseFolders(path.join(root, "repo"), { clock, folderBudgetMs: 6, deadline: Infinity });
    const byName = Object.fromEntries(out.map((f) => [path.basename(f.path), f]));
    expect(byName.slow).toMatchObject({ incomplete: true });
    expect(byName.fast.incomplete).toBeUndefined();
    expect(byName.fast.links).toEqual([path.join(fast, "link")]);
    // the overall deadline marks every folder not reached
    t = 1000;
    const late = reparseFolders(path.join(root, "repo"), { clock: () => ++t, deadline: 10, folderBudgetMs: 6 });
    expect(late.map((f) => f.incomplete)).toEqual([true, true]);
    expect(parseArgs(["--budget-ms", "5000"]).budgetMs).toBe(5000);
    expect(parseArgs([]).budgetMs).toBeGreaterThan(0);
  });

  test("main checkout on a landed local-only branch and a landed sibling worktree are reported, not removable", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    git(r, "worktree", "add", "-q", "-b", "sib", path.join(root, "app-sib"), "main");
    commitOn(r, "feat/linux", "linux.txt", "x\n");
    git(r, "checkout", "-q", "main");
    git(r, "merge", "-q", "--no-ff", "-m", "merge", "feat/linux");
    git(r, "update-ref", "refs/remotes/origin/main", "main");
    git(r, "checkout", "-q", "feat/linux");
    const { entry } = await scanOne(r, { ...opts, fetchOpen: () => ({ names: new Set(), shas: new Set(), bases: new Set() }) });
    expect(entry.mainOnLanded).toBe("feat/linux");
    expect(entry.mainOnLandedHead).toBe(git(r, "rev-parse", "HEAD"));
    expect(entry.landedOutside).toBe(1);
    expect(entry.landedLeftovers).toBe(0);
  });

  test("a remote-only branch with unlanded work and no PR is reported once it idled 7 days, not before", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "claude/cloud-session", "c.txt", "cloud\n");
    git(r, "update-ref", "refs/remotes/origin/claude/cloud-session", git(r, "rev-parse", "claude/cloud-session"));
    git(r, "checkout", "-q", "main");
    git(r, "branch", "-q", "-D", "claude/cloud-session");
    const noPr = () => ({ names: new Set(), shas: new Set() });
    const young = await scanOne(r, { ...opts, fetchOpen: noPr });
    expect(young.entry.remoteOnly).toEqual([]);
    const later = Date.now() + 8 * 86_400_000;
    const { entry } = await scanOne(r, { ...opts, now: later, fetchOpen: noPr });
    expect(entry.remoteOnly).toEqual([expect.objectContaining({ branch: "claude/cloud-session", state: "unlanded" })]);
    const withPr = await scanOne(r, { ...opts, now: later, fetchOpen: () => ({ names: new Set(["claude/cloud-session"]), shas: new Set() }) });
    expect(withPr.entry.remoteOnly).toEqual([]);
  }, 240_000);

  test("a landed branch is never listed as parked", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    git(r, "branch", "parked/shipped", "main");
    const { entry } = await scanOne(r, opts);
    expect(entry.parked).toEqual([]);
    expect(entry.landedLeftovers).toBe(1);
  });

  test("--clean-landed is a dry run by default and removes only landed units with --apply", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    git(r, "branch", "landed-one", "main");
    commitOn(r, "feat/unlanded", "u.txt", "u\n");
    const dry = await cleanLanded(r, { apply: false, ...opts });
    expect(dry.would).toEqual([{ kind: "branch", name: "landed-one" }]);
    expect(git(r, "branch", "--list", "landed-one")).toContain("landed-one");

    const done = await cleanLanded(r, { apply: true, ...opts });
    expect(done.removed).toEqual([expect.objectContaining({ kind: "branch", name: "landed-one" })]);
    const left = git(r, "for-each-ref", "refs/heads", "--format=%(refname:short)").split("\n").sort();
    expect(left).toEqual(["feat/unlanded", "main"]);
  });

  test("--clean-landed spares long-lived and upstream-backed branches at main", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    advanceMain(r);
    for (const n of ["develop", "staging", "production", "stable", "release/1.0", "has-upstream"]) {
      git(r, "branch", n, "main");
    }
    git(r, "branch", "plain-landed", "main~1");
    git(r, "update-ref", "refs/remotes/origin/has-upstream", "main");
    const done = await cleanLanded(r, { apply: true, ...opts });
    expect(done.removed.map((x) => x.name)).toEqual(["plain-landed"]);
    const left = git(r, "for-each-ref", "refs/heads", "--format=%(refname:short)").split("\n");
    expect(left).toEqual(expect.arrayContaining(["develop", "staging", "production", "stable", "release/1.0", "has-upstream"]));
  });

  test("--clean-landed removes LANDED parked, autosave, wip, backup and salvage refs", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    advanceMain(r);
    const safety = ["parked/idea", "parked/autosave/s1", "wip/x", "backup/y", "salvage/z"];
    for (const n of safety) git(r, "branch", n, "main~1");
    commitOn(r, "parked/unlanded", "u.txt", "u\n", "real parked work");
    const done = await cleanLanded(r, { apply: true, ...opts });
    expect(done.removed.map((x) => x.name).sort()).toEqual([...safety].sort());
    const left = git(r, "for-each-ref", "refs/heads", "--format=%(refname:short)").split("\n");
    expect(left).toContain("parked/unlanded");
  });

  test("--clean-landed keeps a fresh clean worktree at main and removes one idle for days", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    // the repo's commits are "now"; the scan runs 5 days later
    const later = Date.now() + 5 * DAY;
    const mk = (name, ageDays) => {
      const wt = path.join(r, ".claude", "worktrees", name);
      git(r, "worktree", "add", "-q", "-b", name, wt, "main");
      const t = new Date(later - ageDays * DAY);
      for (const f of ["index", "HEAD", path.join("logs", "HEAD")]) {
        try { fs.utimesSync(path.join(r, ".git", "worktrees", name, f), t, t); } catch { /* optional */ }
      }
      // the commit itself is at main (old); only the admin files carry the activity
      return wt;
    };
    const fresh = mk("fresh-one", 0);
    const stale = mk("stale-one", 5);
    const done = await cleanLanded(r, { apply: true, now: later, ...opts });
    expect(done.removed.filter((x) => x.kind === "worktree").map((x) => path.basename(x.path))).toEqual(["stale-one"]);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });

  describe("junctions into plugin data (#1283)", () => {
    const pluginData = (root) => {
      const target = path.join(root, "plugin-data", "node_modules");
      fs.mkdirSync(path.join(target, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(target, "pkg", "index.js"), "x");
      fs.writeFileSync(path.join(target, "a.txt"), "a");
      return target;
    };
    const intact = (target) => {
      expect(fs.readFileSync(path.join(target, "pkg", "index.js"), "utf8")).toBe("x");
      expect(fs.readFileSync(path.join(target, "a.txt"), "utf8")).toBe("a");
    };

    test("--clean-landed removes a landed worktree holding a junction; the target survives", async () => {
      const root = mkRoot();
      const r = repoIn(root, "app");
      fs.appendFileSync(path.join(r, ".git", "info", "exclude"), "node_modules\n");
      const target = pluginData(root);
      const wt = path.join(r, ".claude", "worktrees", "ended");
      git(r, "worktree", "add", "-q", "-b", "ended", wt, "main");
      const old = new Date(Date.now() - 5 * DAY);
      for (const f of ["index", "HEAD", path.join("logs", "HEAD")]) {
        try { fs.utimesSync(path.join(r, ".git", "worktrees", "ended", f), old, old); } catch { /* optional */ }
      }
      fs.symlinkSync(target, path.join(wt, "node_modules"), "junction");
      const done = await cleanLanded(r, { apply: true, now: Date.now() + 5 * DAY, ...opts });
      expect(done.skipped).toEqual([]);
      expect(done.removed.filter((x) => x.kind === "worktree").map((x) => path.basename(x.path))).toEqual(["ended"]);
      expect(fs.existsSync(wt)).toBe(false);
      intact(target);
    });

    test("--clean-landed removes an unregistered shell holding only junctions; the target survives", async () => {
      const root = mkRoot();
      const r = repoIn(root, "app");
      const target = pluginData(root);
      const shell = path.join(r, ".claude", "worktrees", "ghost");
      fs.mkdirSync(path.join(shell, "mcp-server"), { recursive: true });
      fs.symlinkSync(target, path.join(shell, "mcp-server", "node_modules"), "junction");
      const later = Date.now() + 5 * DAY;
      const dry = await cleanLanded(r, { apply: false, now: later, ...opts });
      expect(dry.would).toEqual([{ kind: "worktree-shell", path: shell }]);
      expect(fs.existsSync(shell)).toBe(true);
      const done = await cleanLanded(r, { apply: true, now: later, ...opts });
      expect(done.removed).toEqual([expect.objectContaining({ kind: "worktree-shell", path: shell, links: 1 })]);
      expect(fs.existsSync(shell)).toBe(false);
      intact(target);
    });

    test("--clean-landed never removes a shell that holds a real file", async () => {
      const root = mkRoot();
      const r = repoIn(root, "app");
      const target = pluginData(root);
      const shell = path.join(r, ".claude", "worktrees", "ghost");
      fs.mkdirSync(shell, { recursive: true });
      fs.writeFileSync(path.join(shell, "notes.txt"), "mine");
      fs.symlinkSync(target, path.join(shell, "node_modules"), "junction");
      const done = await cleanLanded(r, { apply: true, now: Date.now() + 5 * DAY, ...opts });
      expect(done.removed).toEqual([]);
      expect(fs.existsSync(path.join(shell, "notes.txt"))).toBe(true);
      intact(target);
    });
  });

  test("--clean-landed dry-run keeps an old-branch worktree with recent index or file activity", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    const later = Date.now() + 5 * DAY;
    const old = new Date(later - 5 * DAY);
    const mk = (name) => {
      const wt = path.join(r, ".claude", "worktrees", name);
      git(r, "worktree", "add", "-q", "-b", name, wt, "main");
      for (const f of ["index", "HEAD", path.join("logs", "HEAD")]) {
        try { fs.utimesSync(path.join(r, ".git", "worktrees", name, f), old, old); } catch { /* optional */ }
      }
      for (const n of fs.readdirSync(wt)) if (n !== ".git") fs.utimesSync(path.join(wt, n), old, old);
      return wt;
    };
    mk("idle-one");
    mk("index-touched");
    const edited = mk("file-edited");
    const recent = new Date(later - 10 * 60_000);
    fs.utimesSync(path.join(r, ".git", "worktrees", "index-touched", "index"), recent, recent);
    fs.utimesSync(path.join(edited, "a.txt"), recent, recent);
    const dry = await cleanLanded(r, { apply: false, now: later, ...opts });
    expect(dry.would.filter((x) => x.kind === "worktree").map((x) => path.basename(x.path))).toEqual(["idle-one"]);
  });

  test("parked/autosave/* is listed under parked in the report, not at risk", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "parked/autosave/sess1", "s.txt", "s\n", "autosave");
    const { entry } = await scanOne(r, opts);
    expect(entry.parked).toEqual([expect.objectContaining({ branch: "parked/autosave/sess1", legacy: false })]);
    expect(entry.atRisk).toEqual([]);
  });

  describe("salvage copies on the remote", () => {
    /** repo with a bare origin; `feat/x` carries one commit, pushed as origin/salvage/x. */
    function withSalvage(root) {
      const r = repoIn(root, "app");
      const bare = path.join(root, "remote.git");
      git(root, "init", "-q", "--bare", bare);
      git(r, "remote", "add", "origin", bare);
      commitOn(r, "feat/x", "x.txt", "x\n");
      git(r, "push", "-q", "origin", "feat/x:refs/heads/salvage/x");
      return r;
    }

    test("a local branch whose tip equals origin/salvage/* is parked, not at risk; the remote ref is listed", async () => {
      const r = withSalvage(mkRoot());
      const { entry } = await scanOne(r, opts);
      expect(entry.atRisk).toEqual([]);
      expect(entry.parked).toEqual(expect.arrayContaining([
        expect.objectContaining({ branch: "origin/salvage/x", remote: true }),
        expect.objectContaining({ branch: "feat/x", coveredBy: "origin/salvage/x" }),
      ]));
    });

    test("a tip that is only an ancestor of the salvage ref is covered too", async () => {
      const r = withSalvage(mkRoot());
      git(r, "checkout", "-q", "-b", "tmp", "feat/x");
      fs.writeFileSync(path.join(r, "more.txt"), "m\n");
      git(r, "add", "-A");
      git(r, "commit", "-q", "-m", "more");
      git(r, "push", "-q", "-f", "origin", "tmp:refs/heads/salvage/x");
      git(r, "checkout", "-q", "main");
      git(r, "branch", "-D", "tmp");
      const { entry } = await scanOne(r, opts);
      expect(entry.atRisk).toEqual([]);
      expect(entry.parked.find((p) => p.branch === "feat/x")).toMatchObject({ coveredBy: "origin/salvage/x" });
    });

    test("an unrelated unlanded branch stays at risk", async () => {
      const r = withSalvage(mkRoot());
      commitOn(r, "feat/other", "o.txt", "o\n");
      const { entry } = await scanOne(r, opts);
      expect(entry.atRisk.map((a) => a.branch)).toEqual(["feat/other"]);
    });

    test("uncommitted work in a worktree on a covered branch stays at risk", async () => {
      const r = withSalvage(mkRoot());
      const wt = path.join(r, ".claude", "worktrees", "sess");
      git(r, "worktree", "add", "-q", wt, "feat/x");
      fs.writeFileSync(path.join(wt, "unsaved.txt"), "u\n");
      const { entry } = await scanOne(r, opts);
      expect(entry.atRisk).toEqual([expect.objectContaining({ kind: "worktree", dirty: 1 })]);
    });

    test("--clean-landed removes a landed branch even when a salvage ref holds the same commit", async () => {
      const root = mkRoot();
      const r = withSalvage(root);
      advanceMain(r);
      git(r, "branch", "landed-pin", "main");
      git(r, "push", "-q", "origin", "landed-pin:refs/heads/salvage/pin");
      git(r, "branch", "landed-free", "main~1");
      const done = await cleanLanded(r, { apply: true, ...opts });
      expect(done.removed.map((x) => x.name).sort()).toEqual(["landed-free", "landed-pin"]);
    });
  });

  test("at-risk entries carry live and idleDays", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    commitOn(r, "feat/unpushed", "u.txt", "u\n");
    const later = Date.now() + 4 * DAY;
    const { entry } = await scanOne(r, { ...opts, now: later });
    expect(entry.atRisk).toEqual([expect.objectContaining({ branch: "feat/unpushed", live: false, idleDays: expect.any(Number) })]);
    expect(entry.atRisk[0].idleDays).toBeGreaterThan(3.5);
    expect(entry.atRisk[0].idleDays).toBeLessThan(4.5);
  });

  test("a content-landed agent worktree is no at-risk entry, a dirty one is", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    const wt = path.join(r, ".claude", "worktrees", "agent-a1b2c3d4");
    git(r, "worktree", "add", "-q", "-b", "kw/stage-a", wt, "main");
    expect((await scanOne(r, opts)).entry.atRisk).toEqual([]);
    fs.writeFileSync(path.join(wt, "x.txt"), "x\n");
    expect((await scanOne(r, opts)).entry.atRisk).toEqual([expect.objectContaining({ kind: "worktree", dirty: 1, live: false })]);
  });

  test("--clean-landed lets sub-agent worktrees obey age/count: the newest 5 stay", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    const wts = [];
    for (let i = 0; i < 7; i++) {
      const wt = path.join(r, ".claude", "worktrees", `agent-a0b0c0d${i}`);
      git(r, "worktree", "add", "-q", "-b", `kw/stage-${i}`, wt, "main");
      wts.push(wt);
    }
    // two days idle: the age gate (3) stays shut, the count rule keeps the newest five
    const done = await cleanLanded(r, { apply: false, now: Date.now() + 2 * DAY, ...opts, settings: { autoCleanGateDays: 3, autoCleanMinAgeDays: 3, autoCleanKeepNewest: 5 } });
    expect(done.would.filter((w) => w.kind === "worktree")).toHaveLength(2);
    const none = await cleanLanded(r, { apply: false, now: Date.now() + 2 * DAY, ...opts, settings: { autoCleanGateDays: 3, autoCleanMinAgeDays: 3, autoCleanKeepNewest: 9 } });
    expect(none.would.filter((w) => w.kind === "worktree")).toHaveLength(0);
  });

  test("--clean-landed ranks agent leftovers among ALL removable leftovers, as ship_hygiene does", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    for (let i = 0; i < 5; i++) git(r, "worktree", "add", "-q", "-b", `kw/stage-${i}`, path.join(r, ".claude", "worktrees", `agent-a0b0c0e${i}`), "main");
    // a newer non-agent leftover: overall six removable, keep five -> the oldest agent worktree goes too
    git(r, "worktree", "add", "-q", "-b", "feat/extra", path.join(r, ".claude", "worktrees", "extra"), "main");
    const done = await cleanLanded(r, { apply: false, now: Date.now() + 2 * DAY, ...opts, settings: { autoCleanGateDays: 3, autoCleanMinAgeDays: 3, autoCleanKeepNewest: 5 } });
    const agentsGone = done.would.filter((w) => w.kind === "worktree" && /agent-/.test(w.path));
    expect(agentsGone).toHaveLength(1);
  });

  test("a branch adding a docs/concepts page is tagged kind concept with its date (#1163)", async () => {
    const root = mkRoot();
    const r = repoIn(root, "app");
    fs.mkdirSync(path.join(r, "docs", "concepts"), { recursive: true });
    commitOn(r, "docs/posthog", "docs/concepts/2026-11-15-posthog-prüfung.html", "<section data-final-report></section>");
    commitOn(r, "feat/plain", "p.txt", "p\n");
    const { entry } = await scanOne(r, opts);
    expect(entry.atRisk.find((a) => a.branch === "docs/posthog")).toMatchObject({ kind: "concept", conceptDate: "2026-11-15", conceptFile: "docs/concepts/2026-11-15-posthog-prüfung.html" });
    expect(entry.atRisk.find((a) => a.branch === "feat/plain").kind).toBe("branch");
  });

  test("parseArgs", () => {
    expect(parseArgs(["--clean-landed", "--repo", "x", "--apply", "--no-fetch"])).toMatchObject({ cleanLanded: true, apply: true, repo: "x", fetch: false });
  });
});
