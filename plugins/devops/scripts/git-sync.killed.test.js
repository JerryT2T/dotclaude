import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "child_process";
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { SCRIPT, git, runSync, runSyncExplain, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

const { JOURNAL, LOCK_MARK, privateIndexName } = createRequire(import.meta.url)("../hooks/lib/git-sync-land.js");

/**
 * A sync killed while it computes leaves nothing behind. One killed while it
 * lands leaves its lock, its journal and maybe some files: the next sync
 * finishes or undoes that.
 */

afterAll(cleanupWorlds);

const DEAD = 2 ** 30;
const state = async wt => ({
  head: await git(wt, ["rev-parse", "HEAD"]),
  staged: await git(wt, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames"]),
  unstaged: await git(wt, ["diff"]),
  status: await git(wt, ["status", "--porcelain", "--untracked-files=all"]),
});

/** Diverged, with a staged file, an overlapping edit, and `z-slow.txt` coming in last. */
async function world() {
  const w = await makeWorld();
  const { root, wt, other } = w;
  const body = (a, b) => `${a}\n${"m\n".repeat(10)}${b}\n`;
  await advanceOrigin(other, "lines.txt", body("1", "2"), "main adds lines.txt");
  await git(wt, ["pull", "--quiet", "origin", "main"]);
  write(wt, "own.txt", "own\n");
  await commitAll(wt, "own commit");
  await advanceOrigin(other, "lines.txt", body("ONE", "2"), "main edits the top");
  await advanceOrigin(other, "base.txt", "BASE\n", "main edits base.txt");
  await advanceOrigin(other, "z-slow.txt", "slow\n", "main adds z-slow.txt");
  write(wt, "untouched.txt", "staged\n");
  await git(wt, ["add", "untouched.txt"]);
  write(wt, "untouched.txt", "edited later\n");
  write(wt, "lines.txt", body("1", "TWO"));
  const gitDir = await git(wt, ["rev-parse", "--absolute-git-dir"]);
  const info = await git(wt, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]);
  fs.mkdirSync(path.dirname(info), { recursive: true });
  return { ...w, body, gitDir, info, lock: path.join(gitDir, "index.lock"), journal: path.join(gitDir, JOURNAL), result: path.join(root, "result") };
}
const litter = gitDir => fs.readdirSync(gitDir).filter(f => /^devops-git-sync|^index\.lock/.test(f));

/** Run the sync and kill it, git child included, once a merge driver or filter holds it. */
async function killWhenHeld({ wt, root, info }, config, attributes) {
  const mark = path.join(root, "held").replace(/\\/g, "/");
  await git(wt, ["config", config, `echo $PPID > "${mark}"; sleep 5; exit 1`]);
  fs.writeFileSync(info, attributes);
  const child = spawn(process.execPath, [SCRIPT], {
    cwd: wt, stdio: "ignore", windowsHide: true,
    env: {
      ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
      DEVOPS_GIT_SYNC_RESULT_FILE: path.join(root, "killed-result"),
    },
  });
  const gone = new Promise(resolve => child.on("exit", resolve));
  while (!fs.existsSync(mark) || !fs.readFileSync(mark, "utf8").trim()) await new Promise(r => setTimeout(r, 50));
  child.kill("SIGKILL");
  await gone;
  try { process.kill(Number(fs.readFileSync(mark, "utf8")), "SIGKILL"); } catch { /* gone */ }
  await new Promise(r => setTimeout(r, 300));
  fs.writeFileSync(info, "");
  // git's own input files for the merge driver, orphaned with it.
  for (const f of fs.readdirSync(wt)) if (f.startsWith(".merge_file_")) fs.unlinkSync(path.join(wt, f));
}
const posix = test.skipIf(process.platform === "win32"); // the git child is killed by its POSIX pid

describe("after a sync was killed", () => {
  posix("while computing the merge: nothing was touched, the next sync merges", async () => {
    const w = await world();
    const before = await state(w.wt);
    await killWhenHeld(w, "merge.hold.driver", "lines.txt merge=hold\n");
    expect(await state(w.wt)).toEqual(before);
    expect(fs.existsSync(w.lock)).toBe(false);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✓ origin/main → feature");
    expect(report).not.toContain("earlier-sync");
    expect(litter(w.gitDir)).toEqual([]);
  });

  posix("while writing files: they go back, then the sync goes on", async () => {
    const w = await world();
    await killWhenHeld(w, "filter.hold.smudge", "z-slow.txt filter=hold\n");
    expect(fs.existsSync(w.lock)).toBe(true);
    expect(read(w.wt, "base.txt")).toBe("BASE\n"); // half-written

    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✓ earlier-sync → feature: an earlier sync was cut off; the 2 file(s) it had already written are back as they were");
    expect(report).toContain("✓ origin/main → feature: 3 commit(s)");
    expect(read(w.wt, "lines.txt")).toBe(w.body("ONE", "TWO"));
    expect(await git(w.wt, ["show", ":untouched.txt"])).toBe("staged");
    expect(read(w.wt, "untouched.txt")).toBe("edited later\n");
    expect(await git(w.wt, ["status", "--porcelain"])).toBe("MM untouched.txt");
    expect(litter(w.gitDir)).toEqual([]);
  });

  /**
   * A merge whose files are all written. `index: true`: the live index is new
   * too, only HEAD is old; false: HEAD and index are old.
   */
  async function cutOff(w, { index = false, lock = true } = {}) {
    const old = fs.readFileSync(path.join(w.gitDir, "index"));
    const head = await git(w.wt, ["rev-parse", "HEAD"]);
    expect(await runSync(w.wt, w.result)).toContain("✓ origin/main");
    const after = await state(w.wt);
    const j = {
      pid: DEAD, at: Date.now(), branch: "feature", head, ours: await git(w.wt, ["rev-parse", "HEAD^1"]), target: after.head,
      overlap: ["lines.txt"], identical: [], source: "origin/main",
    };
    await git(w.wt, ["update-ref", "HEAD", head]);
    if (!index) fs.writeFileSync(path.join(w.gitDir, "index"), old);
    fs.writeFileSync(w.journal, JSON.stringify(j));
    if (lock) fs.writeFileSync(w.lock, `${LOCK_MARK}${DEAD} ${JSON.stringify(j)}\n`);
    fs.unlinkSync(w.result);
    return { after, j };
  }

  for (const lock of [true, false]) {
    test(`right before HEAD moved${lock ? "" : ", and somebody removed the lock"}: the merge is completed`, async () => {
      const w = await world();
      const { after, j } = await cutOff(w, { index: true, lock });
      expect(await runSync(w.wt, w.result)).toContain("✓ earlier-sync → feature: an earlier sync was cut off at its last step; its merge of origin/main is complete now");
      expect(await state(w.wt)).toEqual(after);
      expect(await git(w.wt, ["rev-parse", "ORIG_HEAD"])).toBe(j.ours);
      expect(litter(w.gitDir)).toEqual([]);
    });
  }

  test("index new, lock removed, one file committed: said, nothing of main is reverted", async () => {
    const w = await world();
    await cutOff(w, { index: true, lock: false });
    await git(w.wt, ["commit", "--quiet", "-m", "theirs", "--", "untouched.txt"]);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✗ earlier-sync → feature: an earlier sync was cut off and HEAD moved before it was finished");
    expect(await git(w.wt, ["show", "HEAD:z-slow.txt"])).toBe("slow");
    expect(read(w.wt, "lines.txt")).toBe(w.body("ONE", "TWO"));
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("the journal is empty, NUL-filled or gone: our lock carries it", async () => {
    for (const text of ["", "\0\0\0\0", null]) {
      const w = await world();
      const { after } = await cutOff(w, { index: true });
      if (text === null) fs.unlinkSync(w.journal); else fs.writeFileSync(w.journal, text);
      expect(await runSync(w.wt, w.result)).toContain("is complete now");
      expect(await state(w.wt)).toEqual(after);
      expect(litter(w.gitDir)).toEqual([]);
    }
  }, 180_000);

  test("journal and the lock's own notes are gone: our lock is removed and that is said", async () => {
    const w = await world();
    fs.writeFileSync(w.journal, "\0\0\0\0");
    fs.writeFileSync(w.lock, `${LOCK_MARK}${DEAD}\n`);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✗ earlier-sync → feature: an earlier sync was cut off, its journal is unreadable; its index.lock is removed");
    expect(report).toContain("✓ origin/main → feature");
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("an index.lock that is not provably ours stays, whatever the journal says", async () => {
    const w = await world();
    await cutOff(w, { index: true, lock: false });
    for (const text of ["", "DIRC of another git"]) {
      fs.writeFileSync(w.lock, text);
      expect(await runSyncExplain(w.wt)).toContain("skipped: another git command holds the index");
      expect(fs.readFileSync(w.lock, "utf8")).toBe(text);
      expect(fs.existsSync(w.journal)).toBe(true);
    }
    // An empty one nobody touches any more is named, in the background, too.
    fs.writeFileSync(w.lock, "");
    expect(await runSync(w.wt, w.result)).toBe("");
    fs.utimesSync(w.lock, new Date(), new Date(Date.now() - 120_000));
    expect(await runSync(w.wt, w.result)).toMatch(/✗ index-lock → feature: an earlier sync was cut off, and an empty .*index\.lock stops every git command here/);
    expect(fs.existsSync(w.lock)).toBe(true);
  });

  test("without a remote and on a detached HEAD: cleaned up all the same", async () => {
    const w = await world();
    const { after } = await cutOff(w, { index: true });
    await git(w.wt, ["remote", "remove", "origin"]);
    expect(await runSyncExplain(w.wt)).toContain("✓ earlier-sync → feature");
    expect(await state(w.wt)).toEqual(after);

    await git(w.wt, ["checkout", "--quiet", "--detach"]);
    fs.writeFileSync(w.lock, `${LOCK_MARK}${DEAD}\n`);
    await runSyncExplain(w.wt);
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("a file edited since the kill is named and kept, the parked state gets a ref", async () => {
    const w = await world();
    await cutOff(w);
    write(w.wt, "base.txt", "typed after the kill\n");
    const report = await runSync(w.wt, w.result);
    const ref = /refs\/devops\/parked\/\S+?(?=:)/.exec(report)[0];
    expect(report).toContain("✗ earlier-sync → feature");
    expect(read(w.wt, "base.txt")).toBe("typed after the kill\n");
    expect(await git(w.wt, ["show", `${ref}:lines.txt`])).toBe(w.body("1", "TWO").trim());
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("the other sync is alive: step aside, touch nothing", async () => {
    const w = await world();
    const { j } = await cutOff(w);
    fs.writeFileSync(w.journal, JSON.stringify({ ...j, pid: process.pid, at: Date.now() }));
    expect(await runSyncExplain(w.wt)).toContain("skipped: another sync is running");
    expect(fs.existsSync(w.lock)).toBe(true);
    expect(fs.existsSync(w.journal)).toBe(true);
  });
});

describe("a 0.462.0 sync was killed, then the plugin was updated", () => {
  const OLD = "devops-git-sync-parked.json";
  const refs = wt => git(wt, ["for-each-ref", "refs/devops/staged"]);
  /** As it left things: staged entries set aside on a ref, the overlapping edit in a wip commit. */
  async function left(w, { park = false, ...change } = {}) {
    const { wt, gitDir } = w;
    const before = await git(wt, ["rev-parse", "HEAD"]);
    const tree = await git(wt, ["write-tree"]);
    const ref = `refs/devops/staged/feature/${tree.slice(0, 12)}`;
    const entry = async rev => ({ file: "untouched.txt", mode: "100644", id: await git(wt, ["rev-parse", `${rev}:untouched.txt`]) });
    const j = {
      pid: DEAD, at: Date.now(), branch: "feature", before, overlap: park ? ["lines.txt"] : [], tree, ref,
      entries: [{ file: "untouched.txt", head: await entry("HEAD"), mine: await entry(tree) }], ...change,
    };
    await git(wt, ["update-ref", ref, tree]);
    await git(wt, ["reset", "--quiet"]);
    if (park) await git(wt, ["commit", "--quiet", "-m", "wip(sync): park work before merging origin/main", "--", "lines.txt"]);
    fs.writeFileSync(path.join(gitDir, OLD), JSON.stringify(j));
    return ref;
  }

  test("staged again, the parked commit is named, then the sync goes on", async () => {
    const w = await world();
    await left(w, { park: true });
    const report = await runSync(w.wt, w.result);
    expect(report).toMatch(/✓ earlier-sync → feature: an earlier sync was cut off; staged changes are staged again; your uncommitted work is in local commit [0-9a-f]{7}/);
    expect(report).toContain("✓ origin/main → feature");
    expect(await git(w.wt, ["show", ":untouched.txt"])).toBe("staged");
    expect(read(w.wt, "untouched.txt")).toBe("edited later\n");
    expect(read(w.wt, "lines.txt")).toBe(w.body("ONE", "TWO"));
    expect(await refs(w.wt)).toBe("");
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("staged anew since, or another branch now: untouched, the ref is named once", async () => {
    for (const act of [["add", "untouched.txt"], ["checkout", "--quiet", "-b", "elsewhere"]]) {
      const w = await world();
      const ref = await left(w);
      await git(w.wt, act);
      const staged = await git(w.wt, ["diff", "--cached"]);
      const report = await runSync(w.wt, w.result);
      expect(report).toContain("✗ earlier-sync → ");
      expect(report).toContain(ref);
      expect(await git(w.wt, ["diff", "--cached"])).toBe(staged);
      expect(await git(w.wt, ["show", `${ref}:untouched.txt`])).toBe("staged");
      fs.rmSync(w.result, { force: true });
      expect(await runSync(w.wt, w.result)).not.toContain("earlier-sync");
    }
  });

  test("its merge is still open: named once, staged again after it", async () => {
    const w = await world();
    const ref = await left(w);
    const marker = path.join(w.gitDir, "MERGE_HEAD");
    fs.writeFileSync(marker, `${await git(w.wt, ["rev-parse", "HEAD"])}\n`);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("git merge --abort");
    expect(report).toContain(ref);
    fs.unlinkSync(w.result);
    expect(await runSync(w.wt, w.result)).toBe("");
    fs.unlinkSync(marker);
    expect(await runSync(w.wt, w.result)).toContain("staged changes are staged again");
  });
});
