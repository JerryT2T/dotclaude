/**
 * gen-project-map — stable project name in the map header (issue #303).
 *
 * The header used to be `basename(projectRoot)`, so regenerating the map from a
 * harness worktree (`.claude/worktrees/<random-slug>/`) stamped the slug into the
 * committed `.claude/project-map.md`. These tests build throw-away git repos under
 * os.tmpdir() and run the real script against them — no network, no repo mutation.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, "gen-project-map.mjs");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Minimal repo with one tracked file (the script exits 1 on an empty tree). */
function makeRepo(root) {
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  writeFileSync(join(root, "README.md"), "# fixture\n");
  git(root, "add", "README.md");
  git(root, "commit", "-q", "-m", "init");
}

function headerOf(root) {
  execFileSync(process.execPath, [SCRIPT, root], { stdio: ["ignore", "pipe", "pipe"] });
  const map = readFileSync(join(root, ".claude", "project-map.md"), "utf8");
  const line = map.split("\n").find((l) => l.startsWith("# Project Map — "));
  expect(line, "map header line missing").toBeTruthy();
  return line.slice("# Project Map — ".length);
}

describe("gen-project-map header name (issue #303)", () => {
  let base;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "gen-project-map-"));
  });
  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("prefers package.json name over the directory name", () => {
    const root = join(base, "dir-name-is-not-the-project");
    makeRepo(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "acme-app" }));
    expect(headerOf(root)).toBe("acme-app");
  });

  it("uses the main checkout's directory name, not the worktree slug, when there is no package.json", () => {
    const main = join(base, "my-project");
    makeRepo(main);
    const wt = join(main, ".claude", "worktrees", "devops-extensions-review-7524ba");
    mkdirSync(dirname(wt), { recursive: true });
    git(main, "worktree", "add", "-q", "-b", "claude/session-x", wt);

    expect(headerOf(wt)).toBe("my-project");
    // And it is identical to what the main checkout produces — no per-worktree churn.
    expect(headerOf(main)).toBe("my-project");
  });

  it("finds package.json in the main checkout even when the worktree lacks it", () => {
    const main = join(base, "scoped-main");
    makeRepo(main);
    writeFileSync(join(main, "package.json"), JSON.stringify({ name: "@acme/web" }));
    git(main, "add", "package.json");
    git(main, "commit", "-q", "-m", "pkg");
    const wt = join(main, ".claude", "worktrees", "slug-1234ab");
    mkdirSync(dirname(wt), { recursive: true });
    git(main, "worktree", "add", "-q", "--detach", wt);
    // The worktree checkout carries package.json too (tracked), but remove it
    // to prove the main-checkout lookup is what answers.
    rmSync(join(wt, "package.json"));
    expect(headerOf(wt)).toBe("@acme/web");
  });

  it("falls back to the plain directory name for a repo without package.json", () => {
    const root = join(base, "plain-repo");
    makeRepo(root);
    expect(headerOf(root)).toBe(basename(root));
  });
});

describe("gen-project-map project hints (.claude/project-map.hints.json)", () => {
  let base;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "gen-project-map-hints-"));
  });
  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function repoWithDirs(name, hints) {
    const root = join(base, name);
    makeRepo(root);
    for (const f of ["lib/a.js", "src/deep/b.js", "other/lib/c.js"]) {
      mkdirSync(join(root, dirname(f)), { recursive: true });
      writeFileSync(join(root, f), "x\n");
    }
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "files");
    if (hints !== undefined) {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "project-map.hints.json"), hints);
    }
    execFileSync(process.execPath, [SCRIPT, root], { stdio: ["ignore", "pipe", "pipe"] });
    return readFileSync(join(root, ".claude", "project-map.md"), "utf8");
  }

  it("prefers a full-path hint over a bare name over the generic hint", () => {
    const map = repoWithDirs("a", JSON.stringify({ lib: "Billing core", "other/lib": "Legacy adapters", "src/deep": "Parser internals" }));
    expect(map).toMatch(/^lib\/ {2}\(1\) — Billing core$/m);
    expect(map).toMatch(/^ {2}lib\/ {2}\(1\) — Legacy adapters$/m);
    expect(map).toMatch(/^ {2}deep\/ {2}\(1\) — Parser internals$/m);
  });

  it("falls back to the generic hint without a hints file or with a malformed one", () => {
    expect(repoWithDirs("b")).toMatch(/^lib\/ {2}\(1\) — Library code$/m);
    expect(repoWithDirs("c", "{not json")).toMatch(/^lib\/ {2}\(1\) — Library code$/m);
  });
});

describe("gen-project-map --check", () => {
  it("exits 1 when missing or stale, 0 when current, and never writes", () => {
    const base = mkdtempSync(join(tmpdir(), "gen-project-map-check-"));
    try {
      const root = join(base, "repo");
      makeRepo(root);
      const run = () => {
        try {
          execFileSync(process.execPath, [SCRIPT, "--check", root], { stdio: ["ignore", "pipe", "pipe"] });
          return 0;
        } catch (e) {
          return e.status;
        }
      };
      expect(run()).toBe(1);
      expect(() => readFileSync(join(root, ".claude", "project-map.md"), "utf8")).toThrow();
      execFileSync(process.execPath, [SCRIPT, root], { stdio: ["ignore", "pipe", "pipe"] });
      expect(run()).toBe(0);
      writeFileSync(join(root, ".claude", "project-map.md"), "<!-- AUTO-GENERATED -->\nstale\n");
      expect(run()).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("gen-project-map --out", () => {
  it("renders to the given file and leaves .claude/project-map.md untouched", () => {
    const base = mkdtempSync(join(tmpdir(), "gen-project-map-out-"));
    try {
      const root = join(base, "repo");
      makeRepo(root);
      mkdirSync(join(root, ".claude"), { recursive: true });
      const inTree = join(root, ".claude", "project-map.md");
      writeFileSync(inTree, "tracked copy\n");
      const out = join(base, "elsewhere", "map.md");
      // Option before the root: the value must not be mistaken for the project root.
      execFileSync(process.execPath, [SCRIPT, "--out", out, root], { stdio: ["ignore", "pipe", "pipe"] });
      expect(readFileSync(out, "utf8")).toContain("1 tracked files.");
      expect(readFileSync(inTree, "utf8")).toBe("tracked copy\n");

      const out2 = join(base, "eq.md");
      execFileSync(process.execPath, [SCRIPT, root, `--out=${out2}`], { stdio: ["ignore", "pipe", "pipe"] });
      expect(readFileSync(out2, "utf8")).toBe(readFileSync(out, "utf8"));
      expect(readFileSync(inTree, "utf8")).toBe("tracked copy\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("gen-project-map content", () => {
  const roots = [];
  const repo = () => { const r = mkdtempSync(join(tmpdir(), "gen-map-")); roots.push(r); makeRepo(r); return r; };
  const run = (...args) => execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

  it("folders with umlauts keep their name and place", () => {
    const root = repo();
    mkdirSync(join(root, "src", "Größe"), { recursive: true });
    writeFileSync(join(root, "src", "Größe", "a.ts"), "x\n");
    git(root, "add", "-A");
    run(root);
    const map = readFileSync(join(root, ".claude", "project-map.md"), "utf8");
    expect(map).toContain("\nsrc/  (1) — Source code\n  Größe/  (1)\n");
  });

  it("a hand-written map is left alone", () => {
    const root = repo();
    mkdirSync(join(root, ".claude"));
    const file = join(root, ".claude", "project-map.md");
    writeFileSync(file, "# Our map\n\nWritten by a person.\n");
    run(root);
    expect(readFileSync(file, "utf8")).toBe("# Our map\n\nWritten by a person.\n");
  });
});
