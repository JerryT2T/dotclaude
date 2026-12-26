import { describe, test, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { git, runSync, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

/**
 * Conflicts that do not look like the textbook marker block: no markers at all
 * (modify/delete, binary), markers mixed with look-alike content, bytes that
 * are not UTF-8, and paths git quotes or prints relative to another directory.
 */

afterAll(cleanupWorlds);

/** Bring `file` to both sides, so what follows is a three-way conflict. */
async function shared(w, file, content) {
  await advanceOrigin(w.other, file, content, `main adds ${file}`);
  await git(w.wt, ["pull", "--quiet", "origin", "main"]);
}

describe("paths", () => {
  test("a non-ASCII name is resolved and reported like any other", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    await shared(w, "größe.txt", "eins\n");
    write(wt, "größe.txt", "eins  \n");
    await commitAll(wt, "trailing blanks");
    await advanceOrigin(other, "größe.txt", "zwei\n", "main edits");
    expect(await runSync(wt, path.join(root, "r1"))).toContain("auto-resolved");
    expect(read(wt, "größe.txt")).toBe("zwei\n");

    write(wt, "größe.txt", "drei\n");
    await commitAll(wt, "real edit");
    await advanceOrigin(other, "größe.txt", "vier\n", "main edits again");
    const report = await runSync(wt, path.join(root, "r2"));
    expect(report).toContain("⚠");
    expect(report).toContain("größe.txt");
  });

  test("run from a subdirectory: conflicts resolve against the repo root", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "BASE\n", "main rewrites the line");
    write(wt, "base.txt", "base  \n");
    fs.mkdirSync(path.join(wt, "sub"));
    write(wt, "sub/x.txt", "x\n");
    await commitAll(wt, "trailing blanks and a subdirectory");

    expect(await runSync(path.join(wt, "sub"), path.join(root, "result"))).toContain("auto-resolved");
    expect(read(wt, "base.txt")).toBe("BASE\n");
  });

  test("run from a subdirectory: an untracked overlap inside it is seen", async () => {
    const { root, wt, other } = await makeWorld();
    fs.mkdirSync(path.join(other, "sub"));
    await advanceOrigin(other, "sub/gen.txt", "from main\n", "main adds sub/gen.txt");
    fs.mkdirSync(path.join(wt, "sub"));
    write(wt, "sub/gen.txt", "built here\n");

    const report = await runSync(path.join(wt, "sub"), path.join(root, "result"));
    expect(report).toContain("⚠ origin/main → feature: 1 file(s)");
    expect(read(wt, "sub/gen.txt")).toBe("built here\n");
  });
});
