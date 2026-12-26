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

  /** A finished merge whose index never got its name: HEAD and files are new, the live index is old. */
  async function dieBeforeIndex(w, { lock = true } = {}) {
    const old = fs.readFileSync(path.join(w.gitDir, "index"));
    const head = await git(w.wt, ["rev-parse", "HEAD"]);
    expect(await runSync(w.wt, w.result)).toContain("✓ origin/main");
    const after = await state(w.wt);
    const j = {
      pid: DEAD, at: Date.now() + 5000, branch: "feature", head, ours: await git(w.wt, ["rev-parse", "HEAD^1"]), target: after.head,
      overlap: ["lines.txt"], identical: [], source: "origin/main",
    };
    fs.renameSync(path.join(w.gitDir, "index"), path.join(w.gitDir, privateIndexName(DEAD)));
    fs.writeFileSync(path.join(w.gitDir, "index"), old);
    fs.writeFileSync(w.journal, JSON.stringify(j));
    if (lock) fs.writeFileSync(w.lock, `${LOCK_MARK}${DEAD}\n`);
    fs.unlinkSync(w.result);
    return { after, j };
  }

  test("right before the index moved: the merge is completed", async () => {
    const w = await world();
    const { after } = await dieBeforeIndex(w);
    expect(await runSync(w.wt, w.result)).toContain("✓ earlier-sync → feature: an earlier sync was cut off at its last step");
    expect(await state(w.wt)).toEqual(after);
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("the same, and somebody removed the lock: completed as long as nobody wrote the index", async () => {
    const w = await world();
    const { after } = await dieBeforeIndex(w, { lock: false });
    expect(await runSync(w.wt, w.result)).toContain("its merge of origin/main is complete now");
    expect(await state(w.wt)).toEqual(after);
  });

  test("the same, but the index was written since: named, the newer index stays", async () => {
    const w = await world();
    const { j } = await dieBeforeIndex(w, { lock: false });
    fs.writeFileSync(w.journal, JSON.stringify({ ...j, at: Date.now() - 60_000 }));
    write(w.wt, "newer.txt", "newer\n");
    await git(w.wt, ["add", "newer.txt"]);
    expect(await runSync(w.wt, w.result)).toContain("✗ earlier-sync → feature");
    expect(await git(w.wt, ["diff", "--cached", "--name-only"])).toContain("newer.txt");
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("a file edited since the kill is named and kept, the parked state gets a ref", async () => {
    const w = await world();
    const { j } = await dieBeforeIndex(w);
    await git(w.wt, ["update-ref", "HEAD", j.head]);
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
    const { j } = await dieBeforeIndex(w);
    fs.writeFileSync(w.journal, JSON.stringify({ ...j, pid: process.pid, at: Date.now() }));
    expect(await runSyncExplain(w.wt)).toContain("skipped: another sync is running");
    expect(fs.existsSync(w.lock)).toBe(true);
    expect(fs.existsSync(w.journal)).toBe(true);
  });
});
