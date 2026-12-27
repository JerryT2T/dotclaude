import { describe, test, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import {
  git,
  runSync,
  runSyncExplain,
  write,
  read,
  commitAll,
  makeWorld,
  advanceOrigin,
  cleanupWorlds,
} from "./__fixtures__/git-sync-world.js";

/**
 * What git-sync reports when the merge is not clean, and how it walks a
 * branch's parent chain. The reporting shape matters as much as the merge:
 * only a ⚠ carries the resolution procedure to the assistant, while a ✗ is
 * classified as an error and stops there.
 */

afterAll(cleanupWorlds);

// Sequential on purpose (#424): every test here spends 10-15 s in two real
// clones + the sync. Under describe.concurrent
// vitest starts every test's 60 s timer at once, so the LAST test of a group
// was charged the whole group's wall clock (65-75 s measured) and timed out on
// a loaded machine although each test alone takes a sixth of that.
describe("conflict reporting", () => {
  test("auto-resolves a trailing-whitespace-only conflict instead of asking for help", async () => {
    const { root, wt, other } = await makeWorld();
    // Same line touched on both sides, but the worktree only left trailing
    // blanks on it — nothing of meaning is lost by taking main's rewrite.
    await advanceOrigin(other, "base.txt", "BASE\n", "main rewrites the line");

    write(wt, "base.txt", "base  \t\n");
    await commitAll(wt, "worktree only adds trailing whitespace");

    const report = await runSync(wt, path.join(root, "result"));

    expect(report).toContain("✓ origin/main → feature");
    expect(report).toContain("auto-resolved");
    expect(report).not.toContain("⚠");
    // main's content won, and the merge is committed — no markers left behind.
    expect(read(wt, "base.txt")).toBe("BASE\n");
    expect(await git(wt, ["status", "--porcelain"])).toBe("");
  });

  test("an indentation change is meaning, not whitespace: ⚠, never thrown away", async () => {
    const { root, wt, other } = await makeWorld();
    const py = last => `def f(xs):\n    for x in xs:\n        g(x)\n${last}\n`;
    await advanceOrigin(other, "f.py", py("        done(1)"), "main adds f.py");
    await git(wt, ["pull", "--quiet", "origin", "main"]);
    // The branch moves done() out of the loop, main edits the same line.
    write(wt, "f.py", py("    done(1)"));
    await commitAll(wt, "dedent done()");
    await advanceOrigin(other, "f.py", py("        done(2)"), "main edits done()");
    const before = await git(wt, ["rev-parse", "HEAD"]);

    const report = await runSync(wt, path.join(root, "result"));

    expect(report).toContain("⚠ origin/main → feature: 1 file(s) with ambiguous conflicts");
    expect(report).toContain("f.py");
    expect(await git(wt, ["rev-parse", "HEAD"])).toBe(before);
    expect(read(wt, "f.py")).toBe(py("    done(1)"));
  });

  test("changes nothing when the auto-resolved commit cannot be made", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "BASE\n", "main rewrites the line");

    write(wt, "base.txt", "base  \n");
    await commitAll(wt, "worktree only adds trailing whitespace");

    // Same whitespace conflict as above, but the commit at the end of the
    // auto-resolve path cannot be made: signing is demanded and the signing
    // program does not exist. Pure git, no mocks, and it fails at exactly the
    // right moment — a conflicting merge creates no commit, so it proceeds and
    // resolves normally, and only `git commit` hits the missing signer.
    // (Withholding the committer identity instead fails the merge itself, too
    // early to exercise this path at all.)
    const report = await runSync(wt, path.join(root, "result"), {
      // gpg.format pins the OpenPGP signer: a global `gpg.format ssh` (with a
      // working gpg.ssh.program) would otherwise sign the commit just fine.
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_KEY_1: "gpg.program",
      GIT_CONFIG_VALUE_1: path.join(root, "no-such-gpg"),
      GIT_CONFIG_KEY_2: "gpg.format",
      GIT_CONFIG_VALUE_2: "openpgp",
    });

    expect(report).toContain("✗ origin/main → feature");
    expect(report).toContain("the merge commit failed");
    expect(report).toContain("nothing was changed");
    // No MERGE_HEAD survives, so the quiescence
    // gate does not read this worktree as busy and mute every future sync.
    expect(fs.existsSync(await git(wt, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]))).toBe(false);
    expect(await git(wt, ["status", "--porcelain"])).toBe("");
    expect(read(wt, "base.txt")).toBe("base  \n");
  });

  test("an ambiguous conflict is reported with its file list and aborted cleanly", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "written by main\n", "main rewrites base.txt");

    write(wt, "base.txt", "written by the feature branch\n");
    await commitAll(wt, "feature rewrites base.txt");

    const report = await runSync(wt, path.join(root, "result"));

    expect(report).toContain("⚠ origin/main → feature: 1 file(s) with ambiguous conflicts");
    expect(report).toContain("base.txt");
    // Aborted cleanly: no merge in progress, no conflict markers left behind.
    expect(await git(wt, ["status", "--porcelain"])).toBe("");
    expect(read(wt, "base.txt")).toBe("written by the feature branch\n");
  });

  test("an ambiguous conflict survives unrelated dirt in the worktree", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "base.txt", "written by main\n", "main rewrites base.txt");

    write(wt, "base.txt", "written by the feature branch\n");
    await commitAll(wt, "feature rewrites base.txt");
    // Scratch files sitting around are the normal state of a working session.
    write(wt, "scratch.log", "debug output\n");
    write(wt, "untouched.txt", "unrelated work in progress\n");

    const report = await runSync(wt, path.join(root, "result"));

    // The ⚠ must NOT be downgraded to ✗: only ⚠ carries the resolution
    // procedure to the assistant, and ✗ is classified as an error instead.
    expect(report).toContain("⚠ origin/main → feature: 1 file(s) with ambiguous conflicts");
    expect(report).not.toContain("✗");
    expect(read(wt, "scratch.log")).toBe("debug output\n");
  });

  test("an untracked file the merge would overwrite is parked, then reported as an add/add conflict (⚠), never lost", async () => {
    const { root, wt, other } = await makeWorld();
    await advanceOrigin(other, "generated.txt", "from main\n", "main adds generated.txt");

    // Same path exists locally, untracked — git alone refuses such a merge
    // without a single conflicted file (a ✗ repeating every window). The sync
    // parks the file in a local wip(sync) commit first, so the merge becomes a
    // regular add/add conflict that is reported once and loses neither side.
    write(wt, "generated.txt", "built locally\n");

    const resultFile = path.join(root, "result");
    const report = await runSync(wt, resultFile);
    expect(report).toContain("⚠ origin/main → feature");
    expect(report).toContain("generated.txt");
    expect(report).not.toContain("✗");
    expect(read(wt, "generated.txt")).toBe("built locally\n");
  });

  test("main renamed a file the worktree is editing: the edit is parked and follows the rename", async () => {
    const { root, wt, other } = await makeWorld();
    await git(other, ["mv", "base.txt", "renamed.txt"]);
    await commitAll(other, "main renames base.txt");
    await git(other, ["push", "--quiet", "origin", "main"]);

    // Dirty on the OLD path — seen as an overlap only because the incoming diff
    // is asked for with --no-renames. Parked in a wip(sync) commit, the merge
    // carries the edit over to the renamed file (or reports ⚠) — never loses it.
    write(wt, "base.txt", "work in progress\n");

    const resultFile = path.join(root, "result");
    const report = await runSync(wt, resultFile);
    expect(report).toMatch(/[✓⚠] origin\/main → feature/);
    expect(await git(wt, ["log", "--format=%s", "-5"])).toContain("wip(sync): park work before merging origin/main");
    const kept = fs.existsSync(path.join(wt, "renamed.txt")) ? read(wt, "renamed.txt") : read(wt, "base.txt");
    expect(kept).toBe("work in progress\n");
  });
});

describe("branch hierarchy", () => {
  test("merges the whole parent chain from remote-tracking refs", async () => {
    const { root, primary, other, originPath } = await makeWorld();

    // origin gets a `feat` branch, and a worktree sits on feat/auth.
    //
    // The worktree is cut from origin/feat, NOT from a local `feat` branch, and
    // that is not a test convenience: git cannot hold refs/heads/feat and
    // refs/heads/feat/auth at the same time ("cannot lock ref ... 'feat'
    // exists"). v0.3.x created exactly that local ref via `fetch origin
    // feat:feat` — so the hierarchy feature could not work even with a healthy
    // main.
    //
    // Note the shape this test pins down, because it is the ONLY one git
    // allows: the parent is pushed, the child is local-only. Pushing feat/auth
    // while origin has feat is rejected at the remote with the same D/F error,
    // so a stacked pair cannot coexist upstream at all. The parent chain is
    // therefore usable up to the moment the child branch is pushed — a
    // pre-existing limit of the naming scheme, not of the sync.
    await git(other, ["checkout", "--quiet", "-b", "feat"]);
    write(other, "feat.txt", "feat\n");
    await commitAll(other, "feat base");
    await git(other, ["push", "--quiet", "origin", "feat"]);
    await git(other, ["checkout", "--quiet", "main"]);

    const sub = path.join(root, "sub");
    await git(primary, ["fetch", "--quiet", "origin", "feat"]);
    await git(primary, ["worktree", "add", "--quiet", "-b", "feat/auth", sub, "origin/feat"]);

    // Both parents move on afterwards. advanceOrigin needs `other` on main.
    await advanceOrigin(other, "from-main.txt", "main\n", "main moves");
    await git(other, ["checkout", "--quiet", "feat"]);
    write(other, "from-feat.txt", "feat\n");
    await commitAll(other, "feat moves");
    await git(other, ["push", "--quiet", "origin", "feat"]);
    await git(other, ["checkout", "--quiet", "main"]);
    void originPath;

    const report = await runSync(sub, path.join(root, "result"));

    expect(report).toContain("origin/main → feat/auth");
    expect(report).toContain("origin/feat → feat/auth");
    expect(fs.existsSync(path.join(sub, "from-main.txt"))).toBe(true);
    expect(fs.existsSync(path.join(sub, "from-feat.txt"))).toBe(true);
    expect(report).not.toContain("⚠");
    expect(report).not.toContain("✗");
  });

  test("ignores a parent segment that does not exist upstream", async () => {
    const { root, primary, other } = await makeWorld();

    // `claude/x` — the everyday layout here. There is no `claude` branch.
    const sub = path.join(root, "claude-wt");
    await git(primary, ["worktree", "add", "--quiet", "-b", "claude/x", sub, "main"]);
    await advanceOrigin(other, "from-main.txt", "main\n", "main moves");

    const report = await runSync(sub, path.join(root, "result"));

    expect(report).toContain("✓ origin/main → claude/x: 1 commit(s)");
    expect(report).not.toContain("claude →");
    expect(report).not.toContain("✗");
  });

  test("a missing-upstream fetch stays quiet under a German locale (AUD-C059)", async () => {
    const { root, primary, other } = await makeWorld();

    // A real parent branch that existed, was fetched once (so a tracking ref
    // survives), and is then deleted upstream — the "couldn't find remote
    // ref" case isMissingUpstream must recognise regardless of the machine's
    // locale, or every fetch of it reads as a genuine failure instead of the
    // quiet "stale ref, nothing new to report" it actually is.
    await git(other, ["checkout", "--quiet", "-b", "feat"]);
    write(other, "feat.txt", "feat\n");
    await commitAll(other, "feat base");
    await git(other, ["push", "--quiet", "origin", "feat"]);
    await git(other, ["checkout", "--quiet", "main"]);

    const sub = path.join(root, "sub");
    await git(primary, ["fetch", "--quiet", "origin", "feat"]);
    await git(primary, ["worktree", "add", "--quiet", "-b", "feat/auth", sub, "origin/feat"]);
    await git(other, ["push", "--quiet", "origin", "--delete", "feat"]);

    const report = await runSyncExplain(sub, { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LANGUAGE: "de_DE" });

    // git-sync pins LC_ALL=C/LANGUAGE=C on every git call it makes (AUD-C059),
    // so the parent env's locale must not change the outcome: the deleted
    // branch's stale tracking ref is still usable and reports quietly.
    expect(report).not.toContain("failed");
    expect(report).not.toContain("skipped: fetch");
    expect(report).toMatch(/already in|origin\/feat/);
  });
});
