import { describe, test, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { git, runSync, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

/**
 * git treats an ignored file as expendable: a merge that brings a file of the
 * same name overwrites it without a word. For a sync nobody watches that is
 * somebody's .env.local gone behind a ✓.
 */

afterAll(cleanupWorlds);

async function world(ignore) {
  const w = await makeWorld();
  write(w.wt, ".gitignore", ignore);
  await commitAll(w.wt, "ignore");
  return { ...w, sync: () => runSync(w.wt, path.join(w.root, "result")) };
}
async function mainAdds(other, file, content) {
  fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  await advanceOrigin(other, file, content, `main adds ${file}`);
}
const refused = async (wt, before, report, name) => {
  expect(report).toContain("✗ origin/main → feature");
  expect(report).toContain(name);
  expect(report).toContain("ignored by git");
  expect(await git(wt, ["rev-parse", "HEAD"])).toBe(before);
  expect(await git(wt, ["status", "--porcelain"])).toBe("");
};

describe("an ignored local file the merge would overwrite", () => {
  test("different content → no merge, ✗ names the file, the file stays", async () => {
    const { wt, other, sync } = await world(".env.local\n");
    await mainAdds(other, ".env.local", "from main\n");
    write(wt, ".env.local", "SECRET=mine\n");
    const before = await git(wt, ["rev-parse", "HEAD"]);
    await refused(wt, before, await sync(), ".env.local");
    expect(read(wt, ".env.local")).toBe("SECRET=mine\n");
  });

  test("inside an ignored folder", async () => {
    const { wt, other, sync } = await world("build/\n");
    await mainAdds(other, "build/out/größe.txt", "from main\n");
    fs.mkdirSync(path.join(wt, "build/out"), { recursive: true });
    write(wt, "build/out/größe.txt", "mine\n");
    write(wt, "build/other.txt", "mine\n");
    const before = await git(wt, ["rev-parse", "HEAD"]);
    const report = await sync();
    await refused(wt, before, report, "build/out/größe.txt");
    expect(report).not.toContain("other.txt");
    expect(read(wt, "build/out/größe.txt")).toBe("mine\n");
  });

  test("a folder of ignored files where main adds a file, and the other way round", async () => {
    const { wt, other, sync } = await world("cache\ndata\n");
    await mainAdds(other, "cache", "a file on main\n");
    await mainAdds(other, "data/x.txt", "a folder on main\n");
    fs.mkdirSync(path.join(wt, "cache"));
    write(wt, "cache/mine.txt", "mine\n");
    write(wt, "data", "mine\n");
    const before = await git(wt, ["rev-parse", "HEAD"]);
    const report = await sync();
    await refused(wt, before, report, "cache/mine.txt");
    expect(report).toMatch(/\bdata\b/);
    expect(read(wt, "cache/mine.txt")).toBe("mine\n");
    expect(read(wt, "data")).toBe("mine\n");
  });

  test("identical content passes", async () => {
    const { wt, other, sync } = await world(".env.local\n");
    await mainAdds(other, ".env.local", "same\n");
    write(wt, ".env.local", "same\n");
    expect(await sync()).toContain("✓ origin/main → feature: 1 commit(s)");
    expect(read(wt, ".env.local")).toBe("same\n");
    expect(await git(wt, ["status", "--porcelain"])).toBe("");
  });

  test("identical content is still there when the merge conflicts elsewhere", async () => {
    const { wt, other, sync } = await world(".env.local\n");
    await mainAdds(other, ".env.local", "same\n");
    await advanceOrigin(other, "base.txt", "main\n", "main edits base.txt");
    write(wt, "base.txt", "feature\n");
    await commitAll(wt, "feature edits base.txt");
    write(wt, ".env.local", "same\n");
    expect(await sync()).toContain("⚠ origin/main → feature");
    expect(read(wt, ".env.local")).toBe("same\n");
  });

  test("a fast-forward of main itself refuses as well", async () => {
    const { root, primary, other } = await makeWorld();
    fs.appendFileSync(path.join(await git(primary, ["rev-parse", "--absolute-git-dir"]), "info", "exclude"), "\n.env.local\n");
    await mainAdds(other, ".env.local", "from main\n");
    write(primary, ".env.local", "mine\n");
    const report = await runSync(primary, path.join(root, "result"));
    expect(report).toContain("✗ origin/main → main");
    expect(read(primary, ".env.local")).toBe("mine\n");
  });
});
