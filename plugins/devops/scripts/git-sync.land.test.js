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

  posix("a git without `merge-tree --write-tree` is named, nothing is touched", async () => {
    const w = await world();
    await rewind(w);
    const before = await git(w.wt, ["status", "--porcelain"]);
    const report = await runSync(w.wt, path.join(w.root, "result"), shim(w.root, " merge-tree ", "echo usage >&2; exit 129"));
    expect(report).toContain("✗ origin/main → feature: the background sync needs git 2.38 or newer");
    expect(await git(w.wt, ["status", "--porcelain"])).toBe(before);
  });
});
