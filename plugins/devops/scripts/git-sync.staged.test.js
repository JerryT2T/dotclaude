import { describe, test, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { git, runSync, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

/**
 * git refuses a real merge onto an index that differs from HEAD, even when the
 * staged file has nothing to do with the merge. The sync sets the staged
 * entries aside for the merge; whatever happens, staged stays staged.
 */

afterAll(cleanupWorlds);

/** What is staged, unstaged and untracked — blob ids, not only names. */
const work = async wt => ({
  staged: await git(wt, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames"]),
  unstaged: await git(wt, ["diff"]),
  status: await git(wt, ["status", "--porcelain", "--untracked-files=all"]),
});
const keptRefs = wt => git(wt, ["for-each-ref", "refs/devops/staged"]);

/** Every shape of staged work, none of it touched by main. */
async function stagedWork(wt) {
  write(wt, "untouched.txt", "staged v1\n");
  write(wt, "new.txt", "new\n");
  await git(wt, ["add", "untouched.txt", "new.txt"]);
  write(wt, "untouched.txt", "edited v2\n");
  await git(wt, ["rm", "--quiet", "--cached", "gone.txt"]);
  await git(wt, ["mv", "moved.txt", "größe [x].txt"]);
  write(wt, "intent.txt", "intent\n");
  await git(wt, ["add", "-N", "intent.txt"]);
  write(wt, "scratch.log", "scratch\n");
}
async function world() {
  const w = await makeWorld();
  write(w.wt, "gone.txt", "gone\n");
  write(w.wt, "moved.txt", "moved\n");
  await commitAll(w.wt, "own commit: no fast-forward");
  return { ...w, sync: () => runSync(w.wt, path.join(w.root, "result")) };
}

describe("staged changes the merge has nothing to do with", () => {
  test("the merge lands and staged stays staged, unstaged unstaged", async () => {
    const { wt, other, sync } = await world();
    await advanceOrigin(other, "from-main.txt", "main\n", "main moves");
    await stagedWork(wt);
    const before = await work(wt);

    const report = await sync();
    expect(report).toContain("✓ origin/main → feature: 1 commit(s)");
    expect(report).not.toContain("✗");
    expect(read(wt, "from-main.txt")).toBe("main\n");
    expect(await work(wt)).toEqual(before);
    expect(await git(wt, ["show", ":untouched.txt"])).toBe("staged v1");
    expect(await git(wt, ["log", "--format=%s"])).not.toContain("wip(sync)");
    expect(await keptRefs(wt)).toBe("");
  });

  test("the merge conflicts: everything as before", async () => {
    const { wt, other, sync } = await world();
    await advanceOrigin(other, "base.txt", "main\n", "main edits base.txt");
    write(wt, "base.txt", "feature\n");
    await git(wt, ["commit", "--quiet", "-am", "feature edits base.txt"]);
    await stagedWork(wt);
    const before = { ...(await work(wt)), head: await git(wt, ["rev-parse", "HEAD"]) };

    expect(await sync()).toContain("⚠ origin/main → feature: 1 file(s)");
    expect({ ...(await work(wt)), head: await git(wt, ["rev-parse", "HEAD"]) }).toEqual(before);
    expect(await keptRefs(wt)).toBe("");
  });

  test("together with an overlapping edit: only the overlap is parked and committed", async () => {
    const { wt, other, sync } = await world();
    const lines = (a, b) => `${a}\n${"m\n".repeat(10)}${b}\n`;
    await advanceOrigin(other, "lines.txt", lines("1", "2"), "main adds lines.txt");
    await git(wt, ["pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main"]);
    await advanceOrigin(other, "lines.txt", lines("ONE", "2"), "main edits the top");
    await stagedWork(wt);
    const before = await work(wt);
    write(wt, "lines.txt", lines("1", "TWO"));

    const report = await sync();
    expect(report).toContain("parked in a local wip(sync) commit");
    expect(read(wt, "lines.txt")).toBe(lines("ONE", "TWO"));
    expect(await work(wt)).toEqual(before);
    const wip = (await git(wt, ["log", "--format=%H %s"])).split("\n").find(l => l.includes("wip(sync)")).split(" ")[0];
    expect(await git(wt, ["show", "--name-only", "--format=", wip])).toBe("lines.txt");
  });

  test("a staged version that differs from the parked file is not dropped silently", async () => {
    const { wt, other, sync } = await world();
    await advanceOrigin(other, "gen.txt", "same\n", "main adds gen.txt");
    write(wt, "gen.txt", "staged only\n");
    await git(wt, ["add", "gen.txt"]);
    write(wt, "gen.txt", "same\n");

    const report = await sync();
    expect(report).toContain("✓ origin/main → feature");
    const ref = /refs\/devops\/staged\/\S+?(?=[:)\s])/.exec(report)[0];
    expect(await git(wt, ["show", `${ref}:gen.txt`])).toBe("staged only");
  });

  test("a fast-forward keeps the staged change too", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "from-main.txt", "main\n", "main moves");
    write(wt, "untouched.txt", "staged\n");
    await git(wt, ["add", "untouched.txt"]);
    const before = await work(wt);
    expect(await runSync(wt, path.join(root, "result"))).toContain("✓");
    expect(await work(wt)).toEqual(before);
    expect(fs.existsSync(path.join(wt, "from-main.txt"))).toBe(true);
  });
});
