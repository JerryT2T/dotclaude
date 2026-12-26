import { describe, test, expect, afterAll } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { git, runSync, runSyncExplain, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

/**
 * Uncommitted work that overlaps the incoming merge is parked in a local
 * commit so the merge can run. When the merge does not land, the user must
 * find the worktree, the index and HEAD exactly as they left them — or be told
 * by name which commit holds the work.
 */

afterAll(cleanupWorlds);

/** HEAD, what is staged, what is not, and what is untracked. */
async function state(wt) {
  return {
    head: await git(wt, ["rev-parse", "HEAD"]),
    staged: await git(wt, ["diff", "--cached", "--no-ext-diff"]),
    unstaged: await git(wt, ["diff", "--no-ext-diff"]),
    status: await git(wt, ["status", "--porcelain", "--untracked-files=all"]),
    branch: await git(wt, ["symbolic-ref", "HEAD"]),
  };
}

describe("parked work after a merge that did not land", () => {
  test("conflict: HEAD, staged, unstaged and untracked state are back exactly", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "edited on main\n", "main edits base.txt");

    // Staged one version, edited again (same size, same second: racy index),
    // plus every other shape of uncommitted work.
    write(wt, "base.txt", "staged v1\n");
    await git(wt, ["add", "base.txt"]);
    write(wt, "base.txt", "edited v2\n");
    write(wt, "untouched.txt", "unrelated tracked edit\n");
    write(wt, "new-staged.txt", "new\n");
    await git(wt, ["add", "new-staged.txt"]);
    write(wt, "intent.txt", "intent to add\n");
    await git(wt, ["add", "-N", "intent.txt"]);
    write(wt, ".env.local", "TOKEN=x\n");
    const before = await state(wt);

    const report = await runSync(wt, path.join(root, "result"));

    expect(report).toContain("⚠ origin/main → feature: 1 file(s)");
    expect(report).toContain("uncommitted work is back as it was");
    expect(await state(wt)).toEqual(before);
    expect(read(wt, "base.txt")).toBe("edited v2\n");
    expect(await git(wt, ["show", ":base.txt"])).toBe("staged v1");
  });

  test("conflict with an untracked file: untracked again, same bytes", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "generated.txt", "from main\n", "main adds generated.txt");
    // Mixed line endings: a round trip through git may normalise them.
    write(wt, "generated.txt", "one\r\ntwo\n");
    const before = await state(wt);

    const report = await runSync(wt, path.join(root, "result"), {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.autocrlf", GIT_CONFIG_VALUE_1: "true",
    });

    expect(report).toContain("⚠ origin/main → feature");
    expect(await state(wt)).toEqual(before);
    expect(fs.readFileSync(path.join(wt, "generated.txt"), "latin1")).toBe("one\r\ntwo\n");
  });

  test("a deleted, uncommitted file comes back as an unstaged deletion", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "edited on main\n", "main edits base.txt");
    fs.unlinkSync(path.join(wt, "base.txt"));
    const before = await state(wt);

    expect(await runSync(wt, path.join(root, "result"))).toContain("⚠");
    expect(await state(wt)).toEqual(before);
  });

  test("a work-in-progress commit that cannot be made leaves the index untouched", async () => {
    const { wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "edited on main\n", "main edits base.txt");
    write(wt, "base.txt", "unstaged edit\n");
    const before = await state(wt);

    // No usable identity: `git commit` refuses, after everything was staged.
    const out = await runSyncExplain(wt, { GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "", GIT_AUTHOR_EMAIL: "", GIT_COMMITTER_EMAIL: "" });

    expect(out).toContain("skipped: uncommitted changes overlap");
    expect(await state(wt)).toEqual(before);
  });

  test("work that cannot be put back safely stays in the commit, which is named", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "edited on main\n", "main edits base.txt");
    write(wt, "base.txt", "work in progress\n");
    // A merge driver stands in for whoever commits while the merge runs
    // (plumbing: the merge holds the index lock).
    await git(wt, ["config", "merge.meddle.driver", 'git update-ref HEAD "$(git commit-tree -m meanwhile -p HEAD "HEAD^{tree}")"; exit 1']);
    const info = await git(wt, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]);
    fs.mkdirSync(path.dirname(info), { recursive: true });
    fs.writeFileSync(info, "base.txt merge=meddle\n");

    const report = await runSync(wt, path.join(root, "result"));

    expect(await git(wt, ["log", "-1", "--format=%s"])).toBe("meanwhile");
    expect(await git(wt, ["log", "-1", "--format=%s", "HEAD^"])).toContain("wip(sync)");
    const wip = await git(wt, ["rev-parse", "HEAD^"]);
    expect(report).toContain(`stays parked in local commit ${wip.slice(0, 7)} (HEAD moved meanwhile)`);
    expect(await git(wt, ["show", `${wip}:base.txt`])).toBe("work in progress");
  });
});

describe("a file saved after it was parked", () => {
  // A `git` in front of the real one saves the file right before `git merge` starts.
  test.skipIf(process.platform === "win32")("git refuses the merge: says so, without a command that would drop the save", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "edited on main\n", "main edits base.txt");
    write(wt, "own.txt", "own\n");
    await commitAll(wt, "own commit");
    write(wt, "base.txt", "parked\n");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" merge origin/main "*) echo "saved since it was parked" > "${path.join(wt, "base.txt")}";; esac\nexec "${real}" "$@"\n`,
      { mode: 0o755 });

    const report = await runSync(wt, path.join(root, "result"), { PATH: `${bin}${path.delimiter}${process.env.PATH}` });

    expect(report).toContain("✗ origin/main → feature: not merged, base.txt changed meanwhile");
    expect(report).toContain("stays parked in local commit");
    expect(report).not.toMatch(/git checkout|mid-checkout/);
    expect(read(wt, "base.txt")).toBe("saved since it was parked\n");
    expect(await git(wt, ["show", "HEAD:base.txt"])).toBe("parked");
  });
});

describe("what gets parked", () => {
  test("only the overlapping files, tracked or not — never .env.local", async () => {
    const { root, wt, other } = await makeWorld();
    const lines = (a, b) => `${a}\n${"m\n".repeat(10)}${b}\n`;
    await advanceOrigin(other, "lines.txt", lines("1", "2"), "main adds lines.txt");
    await git(wt, ["pull", "--quiet", "origin", "main"]);
    await advanceOrigin(other, "lines.txt", lines("ONE", "2"), "main edits the top");
    await advanceOrigin(other, "same.txt", "same\n", "main adds same.txt");
    write(wt, "lines.txt", lines("1", "TWO"));
    write(wt, "same.txt", "same\n");
    write(wt, ".env.local", "TOKEN=x\n");

    const report = await runSync(wt, path.join(root, "result"));

    expect(report).toContain("✓ origin/main → feature: 2 commit(s) (uncommitted work parked in a local wip(sync) commit)");
    expect(read(wt, "lines.txt")).toBe(lines("ONE", "TWO"));
    expect(await git(wt, ["ls-files", ".env.local"])).toBe("");
    expect(await git(wt, ["ls-files", "same.txt"])).toBe("same.txt");
    expect(read(wt, ".env.local")).toBe("TOKEN=x\n");
  });

  test("the note also comes with an auto-resolved merge", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "BASE\n", "main rewrites the line");
    write(wt, "base.txt", "base  \n");
    const report = await runSync(wt, path.join(root, "result"));
    expect(report).toContain("auto-resolved");
    expect(report).toContain("parked in a local wip(sync) commit");
  });

  test("a second parent's conflict after a first parent's merge keeps the landed merge", async () => {
    const { root, primary, other } = await makeWorld();
    await git(other, ["checkout", "--quiet", "-b", "feat"]);
    await git(other, ["push", "--quiet", "origin", "feat"]);
    await git(primary, ["fetch", "--quiet", "origin", "feat"]);
    const sub = path.join(root, "sub");
    await git(primary, ["worktree", "add", "--quiet", "-b", "feat/auth", sub, "origin/feat"]);
    write(other, "base.txt", "edited on feat\n");
    await commitAll(other, "feat edits base.txt");
    await git(other, ["push", "--quiet", "origin", "feat"]);
    await git(other, ["checkout", "--quiet", "main"]);
    await advanceOrigin(other, "from-main.txt", "main\n", "main moves");
    write(sub, "base.txt", "work in progress\n");

    const report = await runSync(sub, path.join(root, "result"));

    expect(report).toContain("✓ origin/main → feat/auth");
    expect(report).toContain("⚠ origin/feat → feat/auth");
    expect(fs.existsSync(path.join(sub, "from-main.txt"))).toBe(true);
    expect(await git(sub, ["status", "--porcelain"])).toMatch(/^M base\.txt$/);
    expect(await git(sub, ["log", "--format=%s"])).not.toContain("wip(sync)");
  });
});
