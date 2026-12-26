import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { SCRIPT, git, runSync, runSyncExplain, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

/**
 * A sync that is killed between setting work aside and putting it back leaves
 * the staged state on a ref and overlapping edits in a commit. The next sync
 * puts them back or names them.
 */

afterAll(cleanupWorlds);

const JOURNAL = "devops-git-sync-parked.json";
const work = async wt => ({
  staged: await git(wt, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames"]),
  unstaged: await git(wt, ["diff"]),
  status: await git(wt, ["status", "--porcelain", "--untracked-files=all"]),
});
const refs = wt => git(wt, ["for-each-ref", "refs/devops/staged"]);

/** Diverged world with a file `slow.txt` both sides changed, whose merge driver can hold the merge. */
async function world() {
  const w = await makeWorld();
  const { root, wt, other } = w;
  await advanceOrigin(other, "slow.txt", "s\n", "main adds slow.txt");
  await git(wt, ["pull", "--quiet", "origin", "main"]);
  write(wt, "slow.txt", "feature\n");
  await commitAll(wt, "feature edits slow.txt");
  await advanceOrigin(other, "slow.txt", "main\n", "main edits slow.txt");
  await advanceOrigin(other, "base.txt", "BASE\n", "main edits base.txt");
  const gitDir = await git(wt, ["rev-parse", "--absolute-git-dir"]);
  const info = await git(wt, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]);
  fs.mkdirSync(path.dirname(info), { recursive: true });
  return { ...w, gitDir, info, result: path.join(root, "result") };
}

/** Run the sync and kill it, git child included, while the merge driver runs. */
async function killMidMerge({ wt, root, info }) {
  const mark = path.join(root, "in-merge").replace(/\\/g, "/");
  await git(wt, ["config", "merge.hold.driver", `echo $PPID > "${mark}"; sleep 5; exit 1`]);
  fs.writeFileSync(info, "slow.txt merge=hold\n");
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
  try { process.kill(Number(fs.readFileSync(mark, "utf8")), "SIGTERM"); } catch { /* gone */ }
  await new Promise(r => setTimeout(r, 500));
  fs.writeFileSync(info, "");
  // git's own input files for the merge driver, orphaned with it.
  for (const f of fs.readdirSync(wt)) if (f.startsWith(".merge_file_")) fs.unlinkSync(path.join(wt, f));
}

describe("after a sync was killed", () => {
  // The merge child has to be killed by its MSYS pid on Windows; the shapes below cover that side.
  test.skipIf(process.platform === "win32")("mid-merge: staged and overlapping work are back, then the sync goes on", async () => {
    const w = await world();
    const { wt, gitDir, result } = w;
    write(wt, "untouched.txt", "staged\n");
    await git(wt, ["add", "untouched.txt"]);
    write(wt, "untouched.txt", "edited\n");
    write(wt, "base.txt", "work in progress\n");
    const before = { ...(await work(wt)), head: await git(wt, ["rev-parse", "HEAD"]) };

    await killMidMerge(w);
    expect(await git(wt, ["log", "-1", "--format=%s"])).toContain("wip(sync)");
    expect(await refs(wt)).not.toBe("");

    const report = await runSync(wt, result);
    expect(report).toContain("✓ earlier-sync → feature: an earlier sync was cut off; your uncommitted work is back as it was; staged changes are staged again");
    expect(report).toContain("⚠ origin/main → feature"); // the sync itself ran: slow.txt really conflicts
    expect({ ...(await work(wt)), head: await git(wt, ["rev-parse", "HEAD"]) }).toEqual(before);
    expect(await refs(wt)).toBe("");
    expect(fs.existsSync(path.join(gitDir, JOURNAL))).toBe(false);
  });

  /** The state right after setAside, as a killed sync leaves it. */
  async function setAsideAndDie({ wt, gitDir }, change = {}) {
    write(wt, "untouched.txt", "staged\n");
    await git(wt, ["add", "untouched.txt"]);
    const tree = await git(wt, ["write-tree"]);
    const ref = `refs/devops/staged/feature/${tree.slice(0, 12)}`;
    const entry = async rev => ({ file: "untouched.txt", mode: "100644", id: await git(wt, ["rev-parse", `${rev}:untouched.txt`]) });
    const j = {
      pid: 2 ** 30, at: Date.now(), branch: "feature", before: await git(wt, ["rev-parse", "HEAD"]), overlap: [], tree, ref,
      entries: [{ file: "untouched.txt", head: await entry("HEAD"), mine: await entry(tree) }], ...change,
    };
    await git(wt, ["update-ref", ref, tree]);
    await git(wt, ["reset", "--quiet"]);
    fs.writeFileSync(path.join(gitDir, JOURNAL), JSON.stringify(j));
    return ref;
  }

  test("after its merge landed: staged again on the merged tree", async () => {
    const w = await world();
    await setAsideAndDie(w);
    await git(w.wt, ["commit", "--quiet", "--allow-empty", "-m", "stands in for the landed merge"]);
    expect(await runSync(w.wt, w.result)).toContain("staged changes are staged again");
    expect(await git(w.wt, ["diff", "--cached", "--name-only"])).toBe("untouched.txt");
    expect(await refs(w.wt)).toBe("");
  });

  test("something else was staged since: kept, named with the ref, and only once", async () => {
    const w = await world();
    const ref = await setAsideAndDie(w);
    write(w.wt, "untouched.txt", "newer\n");
    await git(w.wt, ["add", "untouched.txt"]);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✗ earlier-sync → feature");
    expect(report).toContain(ref);
    expect(await git(w.wt, ["show", ":untouched.txt"])).toBe("newer");
    expect(await git(w.wt, ["show", `${ref}:untouched.txt`])).toBe("staged");
    fs.unlinkSync(w.result);
    expect(await runSync(w.wt, w.result)).not.toContain("earlier-sync");
  });

  test("on another branch now: nothing restored there, named", async () => {
    const w = await world();
    const ref = await setAsideAndDie(w);
    await git(w.wt, ["checkout", "--quiet", "-b", "elsewhere"]);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✗ earlier-sync → elsewhere");
    expect(report).toContain(ref);
    expect(await git(w.wt, ["diff", "--cached", "--name-only"])).toBe("");
  });

  test("its merge is still open: named once, not touched", async () => {
    const w = await world();
    await setAsideAndDie(w);
    await git(w.wt, ["fetch", "--quiet", "origin"]);
    write(w.wt, "untouched.txt", "untouched\n");
    try { await git(w.wt, ["merge", "--no-edit", "origin/main"]); } catch { /* conflict is the point */ }
    expect(await runSync(w.wt, w.result)).toContain("git merge --abort");
    expect(read(w.wt, "slow.txt")).toContain("<<<<<<<");
    fs.unlinkSync(w.result);
    expect(await runSync(w.wt, w.result)).toBe("");
    // Once the merge is out of the way the staged state comes back.
    await git(w.wt, ["merge", "--abort"]);
    expect(await runSync(w.wt, w.result)).toContain("staged changes are staged again");
  });

  test("the other sync is alive: step aside, touch nothing", async () => {
    const w = await world();
    const ref = await setAsideAndDie(w, { pid: process.pid });
    expect(await runSyncExplain(w.wt)).toContain("skipped: another sync is running");
    expect(await refs(w.wt)).toContain(ref);
    expect(fs.existsSync(path.join(w.gitDir, JOURNAL))).toBe(true);
  });
});
