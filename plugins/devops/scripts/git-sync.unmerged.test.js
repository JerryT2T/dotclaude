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

const unwound = async wt => {
  expect(fs.existsSync(await git(wt, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]))).toBe(false);
  expect(await git(wt, ["status", "--porcelain"])).toBe("");
};

/** Bring `file` to both sides, so what follows is a three-way conflict. */
async function shared(w, file, content) {
  await advanceOrigin(w.other, file, content, `main adds ${file}`);
  await git(w.wt, ["pull", "--quiet", "origin", "main"]);
}

describe("marker look-alikes and bytes", () => {
  const BLANKS = "  ";

  test("a ======= underline inside the hunk never moves the split", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    await shared(w, "doc.md", "Title\n=======\ntext\n");
    // Only trailing blanks here; main rewrites the whole block. The markers
    // hold several ======= lines: which one separates is not decidable.
    write(wt, "doc.md", `Title${BLANKS}\n=======${BLANKS}\ntext${BLANKS}\n`);
    await commitAll(wt, "trailing blanks");
    await advanceOrigin(other, "doc.md", "New title\n=======\nnew text\n", "main rewrites doc.md");

    const report = await runSync(wt, path.join(root, "result"));
    if (report.includes("⚠")) {
      expect(read(wt, "doc.md")).toBe(`Title${BLANKS}\n=======${BLANKS}\ntext${BLANKS}\n`);
    } else {
      expect(read(wt, "doc.md")).toBe("New title\n=======\nnew text\n");
    }
    await unwound(wt);
  });

  test("a -merge file whose own content shows conflict markers is not 'resolved' from them", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    const doc = tail => `<<<<<<< ours\nx\n||||||| base\nx\n=======\ny\n>>>>>>> theirs\n${tail}\n`;
    await advanceOrigin(other, ".gitattributes", "docs.txt -merge\n", "attributes");
    await shared(w, "docs.txt", doc("base"));
    await advanceOrigin(other, "docs.txt", doc("main"), "main edits docs");
    write(wt, "docs.txt", doc("feature"));
    await commitAll(wt, "feature edits docs");

    const report = await runSync(wt, path.join(root, "result"));
    expect(report).toContain("⚠ origin/main → feature: 1 file(s) with ambiguous conflicts");
    expect(read(wt, "docs.txt")).toBe(doc("feature"));
    await unwound(wt);
  });

  test("a longer ========== rule is content, not the separator", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    await shared(w, "doc.md", "Title\n==========\ntext\n");
    write(wt, "doc.md", `Title${BLANKS}\n==========${BLANKS}\ntext${BLANKS}\n`);
    await commitAll(wt, "trailing blanks");
    await advanceOrigin(other, "doc.md", "New title\n==========\nnew text\n", "main rewrites doc.md");

    const report = await runSync(wt, path.join(root, "result"));
    expect(report).toContain("auto-resolved");
    expect(read(wt, "doc.md")).toBe("New title\n==========\nnew text\n");
    await unwound(wt);
  });

  test("main's deletion of a line leaves no blank line behind", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    await shared(w, "list.txt", "a\nb\nc\n");
    write(wt, "list.txt", `a\nb${BLANKS}\nc\n`);
    await commitAll(wt, "trailing blanks on b");
    await advanceOrigin(other, "list.txt", "a\nc\n", "main drops b");

    const report = await runSync(wt, path.join(root, "result"));
    expect(report).toContain("auto-resolved");
    expect(read(wt, "list.txt")).toBe("a\nc\n");
  });

  test("bytes that are not UTF-8 survive an auto-resolve", async () => {
    const w = await makeWorld();
    const { root, wt, other } = w;
    const latin1 = s => Buffer.from(s, "latin1");
    await shared(w, "de.txt", latin1("Grüße\nm1\nm2\nm3\nm4\nzeile\n"));
    fs.writeFileSync(path.join(wt, "de.txt"), latin1("Grüße\nm1\nm2\nm3\nm4\nzeile  \n"));
    await commitAll(wt, "trailing blanks");
    await advanceOrigin(other, "de.txt", latin1("Grüße\nm1\nm2\nm3\nm4\nZEILE\n"), "main edits");

    const report = await runSync(wt, path.join(root, "result"));
    expect(report).toContain("auto-resolved");
    const got = fs.readFileSync(path.join(wt, "de.txt")).toString("latin1").replace(/\r\n/g, "\n");
    expect(got).toBe("Grüße\nm1\nm2\nm3\nm4\nZEILE\n");
  });
});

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
