import { describe, test, expect, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { git, runSync, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

const require = createRequire(import.meta.url);
const L = require("../hooks/lib/git-sync-land.js");
const { gitRunner } = require("../hooks/lib/git-sync-recover.js");

/**
 * Another session works in the same worktree while the sync merges. Whatever
 * it does and whenever: a commit holds everything that was staged or fails
 * loudly, and a saved file is never overwritten.
 */

afterAll(cleanupWorlds);

const ENV = {
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
};
const tryGit = (cwd, args) => {
  try { execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", windowsHide: true, env: { ...process.env, ...ENV } }); return ""; }
  catch (e) { return String(e.stderr || e.message); }
};
const lines = (a, b) => `${a}\n${"m\n".repeat(10)}${b}\n`;

/** Diverged branch; `base.txt` comes in, `lines.txt` is changed on both sides (uncommitted here). */
async function world() {
  const w = await makeWorld();
  await advanceOrigin(w.other, "lines.txt", lines("1", "2"), "main adds lines.txt");
  await git(w.wt, ["pull", "--quiet", "origin", "main"]);
  write(w.wt, "own.txt", "own\n");
  await commitAll(w.wt, "own commit: no fast-forward");
  await advanceOrigin(w.other, "lines.txt", lines("ONE", "2"), "main edits the top");
  await advanceOrigin(w.other, "base.txt", "from main\n", "main edits base.txt");
  await git(w.wt, ["fetch", "--quiet", "origin"]);
  return { ...w, start: await git(w.wt, ["rev-parse", "HEAD"]), gitDir: await git(w.wt, ["rev-parse", "--absolute-git-dir"]) };
}
/** Back to the start: a.txt staged, b.txt untracked, an overlapping edit. */
async function rewind({ wt, start }) {
  await git(wt, ["reset", "--quiet", "--hard", start]);
  await git(wt, ["clean", "-fdq"]);
  write(wt, "a.txt", "staged earlier\n");
  await git(wt, ["add", "a.txt"]);
  write(wt, "b.txt", "b\n");
  write(wt, "lines.txt", lines("1", "TWO"));
}
/** One merge through the module, with `act` right before git call number `at`. */
async function mergeOnce({ wt, gitDir }, { at, act }) {
  let calls = 0;
  const ctx = {
    top: wt, gitDir, branch: "feature", noHooks: [],
    runner: env => {
      const real = gitRunner({ cwd: wt, timeoutMs: 60_000, env: { ...process.env, ...ENV, LC_ALL: "C", ...env } });
      return (args, o) => { if (++calls === at) act(); return real(args, o); };
    },
  };
  const source = "origin/main";
  const head = await git(wt, ["rev-parse", "HEAD"]);
  const parked = L.parkCommit(ctx, { head, overlap: ["lines.txt"], source });
  const merged = L.mergeCommits(ctx, { ours: parked.ours, theirs: await git(wt, ["rev-parse", source]), source });
  if (!merged.ok) return { result: merged, calls }; // the save itself conflicts: git-sync.js stops here, too
  const result = L.land(ctx, { head, ours: parked.ours, target: merged.commit, overlap: ["lines.txt"], identical: [], source, isBusy: () => null });
  return { result, calls };
}
const litter = gitDir => fs.readdirSync(gitDir).filter(f => /^devops-git-sync|^index\.lock/.test(f));

describe("another session, before every single git call of the merge", { timeout: 300_000 }, () => {
  test("`git add b && git commit`: a commit holds the staged file too, or fails loudly", async () => {
    const w = await world();
    const { wt, gitDir } = w;
    const seen = { landed: 0, moved: 0, refused: 0 };
    for (let at = 1, last = Infinity; at <= last; at++) {
      await rewind(w);
      let error = null;
      const { result, calls } = await mergeOnce(w, { at, act: () => { error = tryGit(wt, ["add", "b.txt"]) || tryGit(wt, ["commit", "--quiet", "-m", "theirs"]); } });
      last = calls;
      if (at > calls) break;
      const step = `before call ${at} of ${calls}`;
      if (error) {
        expect(error, step).toMatch(/index\.lock|cannot lock ref/);
        expect(await git(wt, ["diff", "--cached", "--name-only"]), step).toBe("a.txt");
        seen.refused++;
      } else {
        const sha = await git(wt, ["log", "--format=%H", "--grep=^theirs$", "HEAD"]);
        expect(await git(wt, ["show", "--name-only", "--format=", sha]), step).toBe("a.txt\nb.txt");
      }
      expect(result.ok || Boolean(result.moved), `${step}: ${JSON.stringify(result)}`).toBe(true);
      expect(read(wt, "lines.txt"), step).toBe(lines(result.ok ? "ONE" : "1", "TWO"));
      expect(read(wt, "base.txt"), step).toBe(result.ok ? "from main\n" : "base\n");
      expect(litter(gitDir), step).toEqual([]);
      seen[result.ok ? "landed" : "moved"]++;
    }
    // Both sides of the lock were really hit.
    expect(seen.moved).toBeGreaterThan(5);
    expect(seen.refused).toBeGreaterThan(3);
    expect(seen.landed).toBe(seen.refused);
  });

  test("a save into a file the merge writes: refused or saved after it, never overwritten", async () => {
    const w = await world();
    const { wt, gitDir } = w;
    let refused = 0;
    for (const file of ["base.txt", "lines.txt"]) {
      for (let at = 1, last = Infinity; at <= last; at++) {
        await rewind(w);
        const { result, calls } = await mergeOnce(w, { at, act: () => write(wt, file, `saved before call ${at}\n`) });
        last = calls;
        if (at > calls) break;
        const step = `${file} before call ${at} of ${calls}: ${JSON.stringify(result)}`;
        const parked = file === "lines.txt" && result.ok && read(wt, file) !== `saved before call ${at}\n`;
        // Saved before it was parked: then the parked commit has it.
        if (parked) expect(await git(wt, ["show", `HEAD^1:${file}`]), step).toBe(`saved before call ${at}`);
        else expect(read(wt, file), step).toBe(`saved before call ${at}\n`);
        if (!result.ok && result.refused) { refused++; expect(result.refused, step).toEqual([file]); }
        expect(await git(wt, ["diff", "--cached", "--name-only"]), step).toBe("a.txt");
        expect(litter(gitDir), step).toEqual([]);
      }
    }
    expect(refused).toBeGreaterThan(10);
  });

  test("somebody deletes our lock and stages: that is never replaced by our index", async () => {
    const w = await world();
    const { wt, gitDir } = w;
    let hit = 0;
    for (let at = 1, last = Infinity; at <= last; at++) {
      await rewind(w);
      let staged = false;
      const { result, calls } = await mergeOnce(w, { at, act: () => {
        const lock = path.join(gitDir, "index.lock");
        if (!fs.existsSync(lock)) return;
        fs.unlinkSync(lock);
        staged = !tryGit(wt, ["add", "b.txt"]);
      } });
      last = calls;
      if (!staged) continue;
      hit++;
      const step = `before call ${at} of ${calls}: ${JSON.stringify(result)}`;
      expect(await git(wt, ["ls-files", "b.txt"]), step).toBe("b.txt");
      expect(read(wt, "lines.txt"), step).toBe(lines(result.ok ? "ONE" : "1", "TWO"));
      expect(litter(gitDir), step).toEqual([]);
    }
    expect(hit).toBeGreaterThan(5);
  });
});

describe("the whole sync, while another session works", () => {
  /** A `git` in front of the real one that runs `script` once, when `match` is called. */
  function shim(root, match, script) {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = fs.mkdtempSync(path.join(root, "bin-"));
    fs.writeFileSync(path.join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *"${match}"*) if mkdir "${bin}/once" 2>/dev/null; then g="${real}"; saved="$GIT_INDEX_FILE"; unset GIT_INDEX_FILE; ${script}; [ -z "$saved" ] || export GIT_INDEX_FILE="$saved"; fi;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  }
  const posix = test.skipIf(process.platform === "win32");

  posix("a commit during the merge is merged too, complete", async () => {
    const w = await world();
    await rewind(w);
    const report = await runSync(w.wt, path.join(w.root, "result"), shim(w.root, " merge-tree ", `"$g" add b.txt && "$g" commit --quiet -m theirs`));
    expect(report).toContain("✓ origin/main → feature: 2 commit(s) (uncommitted work parked");
    const sha = await git(w.wt, ["log", "--format=%H", "--grep=^theirs$"]);
    expect(await git(w.wt, ["show", "--name-only", "--format=", sha])).toBe("a.txt\nb.txt");
    expect(read(w.wt, "lines.txt")).toBe(lines("ONE", "TWO"));
    expect(await git(w.wt, ["status", "--porcelain"])).toBe("");
  });

  posix("a save during the merge is parked and merged, not overwritten", async () => {
    const w = await world();
    await rewind(w);
    write(w.root, "newer", lines("1", "THREE!"));
    const report = await runSync(w.wt, path.join(w.root, "result"), shim(w.root, " read-tree -m -u ", `cat "${w.root}/newer" > "${w.wt}/lines.txt"`));
    expect(report).toContain("✓ origin/main → feature");
    expect(read(w.wt, "lines.txt")).toBe(lines("ONE", "THREE!"));
  });

  posix("an ignored file that appears during the merge is not overwritten", async () => {
    const w = await world();
    await advanceOrigin(w.other, "local.cfg", "from main\n", "main adds local.cfg");
    await rewind(w);
    fs.appendFileSync(path.join(await git(w.wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "info", "exclude"), "local.cfg\n");
    const report = await runSync(w.wt, path.join(w.root, "result"), shim(w.root, " merge-tree ", `echo secret > "${w.wt}/local.cfg"`));
    expect(report).toContain("✗ origin/main → feature: not merged");
    expect(report).toContain("local.cfg");
    expect(read(w.wt, "local.cfg")).toBe("secret\n");
    expect(await git(w.wt, ["rev-parse", "HEAD"])).toBe(w.start);
  });

  posix("somebody merges the same parent meanwhile: no second merge commit", async () => {
    const w = await world();
    const report = await runSync(w.wt, path.join(w.root, "result"),
      shim(w.root, " rev-parse --verify --quiet HEAD ", `"$g" merge --quiet -m theirs origin/main`));
    expect(report).toBe("");
    expect(await git(w.wt, ["log", "-1", "--format=%s"])).toBe("theirs");
  });

  posix("a git without `merge-tree --write-tree` is named, nothing is touched", async () => {
    const w = await world();
    await rewind(w);
    const before = await git(w.wt, ["status", "--porcelain"]);
    const report = await runSync(w.wt, path.join(w.root, "result"), shim(w.root, " merge-tree ", "echo usage >&2; exit 129"));
    expect(report).toContain("✗ origin/main → feature: the background sync needs git 2.38 or newer");
    expect(await git(w.wt, ["status", "--porcelain"])).toBe(before);
  });
});

describe("what the merge writes under another name or mode", { timeout: 120_000 }, () => {
  const sync = w => runSync(w.wt, path.join(w.root, "result"));

  test("ORIG_HEAD is the commit before the merge", async () => {
    const w = await world();
    expect(await sync(w)).toContain("✓ origin/main");
    expect(await git(w.wt, ["rev-parse", "ORIG_HEAD"])).toBe(w.start);
  });

  test("an uncommitted edit in a file this branch renamed: the real reason is named, at once", async () => {
    const w = await world();
    await git(w.wt, ["mv", "lines.txt", "renamed.txt"]);
    await commitAll(w.wt, "rename");
    write(w.wt, "renamed.txt", lines("1", "MINE"));
    const report = await sync(w);
    expect(report).toContain("✗ origin/main → feature: not merged: the merge writes renamed.txt (renamed or moved on this branch), which has uncommitted changes; commit them");
    expect(read(w.wt, "renamed.txt")).toBe(lines("1", "MINE"));
    expect(await git(w.wt, ["status", "--porcelain"])).toBe("M renamed.txt");
  });

  test("a staged chmod with core.fileMode=false is parked and merged", async () => {
    const w = await world();
    await git(w.wt, ["config", "core.fileMode", "false"]);
    await git(w.wt, ["update-index", "--chmod=+x", "base.txt"]);
    expect(await sync(w)).toContain("✓ origin/main → feature: 2 commit(s) (uncommitted work parked");
    expect(await git(w.wt, ["ls-tree", "HEAD", "base.txt"])).toMatch(/^100755 /);
    expect(read(w.wt, "base.txt")).toBe("from main\n");
    expect(await git(w.wt, ["status", "--porcelain"])).toBe("");
  });

  test("an ignored file where a folder rename puts an incoming one is not overwritten", async () => {
    const w = await world();
    fs.mkdirSync(path.join(w.wt, "od"));
    for (const n of ["a", "b", "c"]) write(w.wt, `od/${n}`, `${n} content of ${n}\n`);
    await commitAll(w.wt, "od");
    await git(w.wt, ["push", "--quiet", "origin", "HEAD:main"]).catch(() => {});
    await git(w.wt, ["pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main"]);
    await git(w.wt, ["push", "--quiet", "origin", "HEAD:main"]);
    await git(w.wt, ["config", "merge.directoryRenames", "true"]);
    await git(w.wt, ["mv", "od", "nd"]);
    write(w.wt, ".gitignore", "nd/new\n");
    await commitAll(w.wt, "rename the folder");
    await advanceOrigin(w.other, "od/new", "incoming\n", "main adds od/new");
    write(w.wt, "nd/new", "precious\n");
    const report = await sync(w);
    expect(report).toContain("ignored by git and exist nowhere else: nd/new");
    expect(read(w.wt, "nd/new")).toBe("precious\n");
  });

  test("submodule.recurse=true: only the entry moves, the submodule stays on its branch", async () => {
    const w = await world();
    const sub = path.join(w.root, "sub-origin");
    await git(w.root, ["init", "--quiet", "--initial-branch=main", sub]);
    write(sub, "s.txt", "1\n");
    await commitAll(sub, "s1");
    const file = ["-c", "protocol.file.allow=always"];
    await git(w.other, [...file, "submodule", "--quiet", "add", sub, "sub"]);
    await commitAll(w.other, "main adds sub");
    await git(w.other, ["push", "--quiet", "origin", "main"]);
    expect(await sync(w)).toContain("✓ origin/main");
    await git(w.wt, [...file, "submodule", "--quiet", "update", "--init"]);
    const at = path.join(w.wt, "sub");
    await git(at, ["checkout", "--quiet", "-B", "mywork"]);
    const before = await git(at, ["rev-parse", "HEAD"]);

    write(path.join(w.other, "sub"), "s.txt", "2\n");
    await commitAll(path.join(w.other, "sub"), "s2");
    await git(at, ["fetch", "--quiet", path.join(w.other, "sub"), "HEAD"]);
    await commitAll(w.other, "main moves sub");
    await git(w.other, ["push", "--quiet", "origin", "main"]);
    await git(w.wt, ["config", "submodule.recurse", "true"]);
    expect(await sync(w)).toContain("✓ origin/main");
    expect(await git(at, ["symbolic-ref", "--short", "HEAD"])).toBe("mywork");
    expect(await git(at, ["rev-parse", "HEAD"])).toBe(before);
    expect(await git(w.wt, ["ls-tree", "HEAD", "sub"])).toContain(await git(path.join(w.other, "sub"), ["rev-parse", "HEAD"]));
  });
});
