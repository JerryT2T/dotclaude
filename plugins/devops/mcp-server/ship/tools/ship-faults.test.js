import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node, array: () => node, preprocess: () => node } };
});
vi.mock("node:child_process", async (orig) => (await import("../lib/fake-github.fixture.js")).mockChildProcess(await orig()));
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { state, setup, teardown, fault, commit, git, bare, serverMerge, serverCommit, timeoutError } from "../lib/fake-github.fixture.js";
import { releasedEarlier } from "../lib/landed-merge.js";
import { handler as run } from "./run.js";
import { handler as preflight } from "./preflight.js";
import { handler as bump } from "./version-bump.js";
import { handler as release } from "./release.js";
import { handler as cleanup } from "./cleanup.js";

const cp = createRequire(import.meta.url)("../../../hooks/lib/ship-checkpoint.js");
const any = { safeParse: (data) => ({ success: true, data }) };
const alive = (fn) => (...a) => (state.dead ? undefined : fn(...a));

/** One ship_run call on real git; only the build and the hygiene are stand-ins. */
async function ship(cwd, over = {}) {
  state.dead = false;
  const built = [];
  const tools = {
    ship_preflight: [any, preflight],
    ship_build: [any, over.buildTool || (async () => { built.push(git(cwd, "rev-parse", "HEAD^{tree}")); return { success: true, steps: [{ step: "test", success: true }], testScope: "full", fullSuiteVia: "local" }; })],
    ship_version_bump: [any, over.bumpTool || bump],
    ship_release: [any, (p) => release({ landingLockWaitSec: 1, tagVerifyAttempts: 2, tagRetryDelayMs: 0, ...p })],
    ship_cleanup: [any, over.cleanupTool || cleanup],
  };
  delete over.buildTool; delete over.bumpTool; delete over.cleanupTool;
  const r = await run({
    cwd, title: "feat: work", body: "x", bump: "minor", changelogEntry: "### Added\n- work", queued: true, skipChecks: true, build: {}, lang: "en",
    commitMessage: null, acceptGaps: false, earlyPush: false, outOfBandGlobs: null, versionFiles: [], ...over,
  }, {
    tools, recordTiming: () => {}, summarize: () => null, probe: () => ({ status: "healthy" }),
    checkpoint: { open: (c, o) => cp.openCheckpoint(c, o), write: alive(cp.writeCheckpoint), record: alive(cp.recordShipStep) },
  });
  return { ...r, built };
}

const mainVersion = () => JSON.parse(git(bare(), "show", "main:package.json")).version;
const merges = () => state.log.filter((l) => l.startsWith("gh pr merge")).length;

let cwd;
beforeEach(() => {
  vi.spyOn(Atomics, "wait").mockReturnValue("timed-out"); // no real back-off between retries
  cwd = setup();
  vi.stubEnv("CLAUDE_CODE_REMOTE", ""); vi.stubEnv("DEVOPS_GH_REST", "");
  vi.stubEnv("HOME", path.join(state.dir, "home")); vi.stubEnv("USERPROFILE", path.join(state.dir, "home"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); teardown(); });

const tagCommit = (t) => git(bare(), "rev-parse", `${t}^{commit}`);
const crash = (r) => ({ cleanupTool: async () => { state.dead = true; throw new Error(r || "gone"); } });

describe("ship_run: GitHub or git fails around the merge", { timeout: 60_000 }, () => {
  test.each([
    ["the merge answer and the state are lost", () => { fault(/^gh pr merge/, { after: timeoutError("gh") }); fault(/^gh pr view .*state/, { before: "HTTP 502", times: 3 }); }],
    ["an HTML page answers instead of the state", () => { fault(/^gh pr merge/, { after: timeoutError("gh") }); fault(/^gh pr view .*state/, { answer: "<html>unicorn</html>", times: 3 }); }],
    ["the process dies right after the merge", () => fault(/^gh pr merge/, { kill: true })],
    ["the process dies between the local tag and its push", () => fault(/^git tag -a/, { kill: true })],
  ])("%s: the next call finishes the landed ship, once", async (_name, arrange) => {
    arrange();
    const first = await ship(cwd);
    if (!first.ok) {
      expect(first.detail).toMatchObject({ reason: "merge-unconfirmed", prLeftOpen: null });
      expect(first.detail.error).toMatch(/Ship again with the same params/);
    }
    const main = git(bare(), "rev-parse", "main");
    const second = await ship(cwd);
    expect(second).toMatchObject({ ok: true, merged: "main", mergeSha: main.slice(0, 8), tag: "alpha/v1.1.0", tagVerified: true });
    expect(second.pr.number).toBe(1);
    expect(git(bare(), "rev-parse", "main")).toBe(main);
    expect(tagCommit("alpha/v1.1.0")).toBe(main);
    expect(state.prs).toHaveLength(1);
    expect(git(bare(), "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main");
  });

  test("GitHub does not say who merged what the base already holds: nothing is touched", async () => {
    fault(/^gh pr merge/, { kill: true });
    await ship(cwd);
    fault(/^gh pr list .*merged/, { before: "HTTP 502" });
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: false, detail: { reason: "merge-unconfirmed" } });
    expect(mainVersion()).toBe("1.1.0");
    expect(JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).version).toBe("1.1.0");
    expect((await ship(cwd)).tagVerified).toBe(true);
  });

  test("one 502 on the merge call does not end the ship", async () => {
    fault(/^gh pr merge/, { before: "HTTP 502: Bad Gateway" });
    expect(await ship(cwd)).toMatchObject({ ok: true, merged: "main", tagVerified: true });
    expect(merges()).toBe(2);
  });

  test("the PR was opened but its number got lost: the ship goes on with it", async () => {
    fault(/^gh pr create/, { after: timeoutError("gh") });
    expect(await ship(cwd)).toMatchObject({ ok: true, merged: "main", pr: { number: 1 } });
    expect(state.prs).toHaveLength(1);
  });

  test("somebody closed the PR: said so, not called left open", async () => {
    fault(/^gh pr merge/, { hook: () => { state.prs[0].state = "CLOSED"; } });
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: false, needs: "release-failed", detail: { reason: "pr-closed", prLeftOpen: null } });
    expect(r.detail.error).toMatch(/closed the PR/);
  });

  test("another ship lands before the merge commit is named: the tag still sits on the own merge", async () => {
    fault(/^gh pr view .*mergeCommit/, { before: "HTTP 502", times: 9 });
    let own;
    fault(/^git fetch origin main$/, { skip: 3, hook: () => { own = git(bare(), "rev-parse", "main"); serverCommit("o.js"); } });
    const r = await ship(cwd);
    expect(git(bare(), "log", "-1", "--format=%s", "main")).toBe("other: o.js");
    expect(r).toMatchObject({ ok: true, mergeSha: own.slice(0, 8), tagVerified: true });
    expect(tagCommit("alpha/v1.1.0")).toBe(own);
  });

  test("a local tag of a ship that never pushed it does not cost the new ship its tag", async () => {
    git(cwd, "tag", "-a", "alpha/v1.1.0", "-m", "x");
    expect(await ship(cwd)).toMatchObject({ ok: true, tagVerified: true });
    expect(tagCommit("alpha/v1.1.0")).toBe(git(bare(), "rev-parse", "main"));
  });
});

describe("ship_run: resuming an interrupted ship", { timeout: 60_000 }, () => {
  test("killed after the version files were raised: no second bump", async () => {
    await ship(cwd, { bumpTool: async (p) => { await bump(p); state.dead = true; throw new Error("gone"); } });
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, merged: "main", tag: "alpha/v1.1.0", tagVerified: true });
    expect(mainVersion()).toBe("1.1.0");
  });

  test("an earlier ship of the branch merged, new commits since: they are shipped, not reported as merged", async () => {
    const first = await ship(cwd, crash());
    expect(first).toMatchObject({ ok: false, needs: "tool-error", detail: { merged: "main", tagVerified: true } });
    expect(first.resume.hint).toMatch(/IS merged/);
    commit(cwd, "new.js", "// new\n", "feat: new");
    const r = await ship(cwd, { title: "feat: new", changelogEntry: "- new" });
    expect(r).toMatchObject({ ok: true, merged: "main", version: "1.2.0", tag: "alpha/v1.2.0", tagVerified: true, stagesSkipped: [] });
    expect(r.mergeSha).not.toBe(first.detail.mergeSha);
    expect(git(bare(), "show", "main:CHANGELOG.md").match(/^## .*/gm)).toEqual([expect.stringContaining("1.2.0"), expect.stringContaining("1.1.0"), expect.stringContaining("1.0.0")]);
  });

  test("the merged ship of another branch says nothing about this one", async () => {
    await ship(cwd, crash());
    git(cwd, "checkout", "-q", "-b", "feat/y", "origin/main");
    commit(cwd, "y.js", "// y\n", "feat: y");
    expect(await ship(cwd, { title: "feat: y", changelogEntry: "- y" })).toMatchObject({ ok: true, branch: "feat/y", version: "1.2.0", tag: "alpha/v1.2.0" });
    expect(git(bare(), "ls-tree", "--name-only", "main")).toMatch(/y\.js/);
  });

  test("the cleanup of a merged ship goes on, on the branch or already on the base", async () => {
    await ship(cwd, crash());
    git(cwd, "checkout", "-q", "main");
    expect(await ship(cwd)).toMatchObject({ ok: true, merged: "main", tag: "alpha/v1.1.0" });
    expect(merges()).toBe(1);
    expect(fs.existsSync(cp.checkpointPath(cwd))).toBe(false);
  });

  test("a fix committed after the bump is built before it is merged", async () => {
    fault(/^gh pr create/, { before: "HTTP 500", times: 1 });
    expect((await ship(cwd)).ok).toBe(false);
    commit(cwd, "work.js", "// fixed\n", "fix: work");
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, merged: "main", tag: "alpha/v1.1.0" });
    expect(r.built).toHaveLength(1);
    expect(r.built[0]).toBe(git(bare(), "rev-parse", "main^{tree}"));
  });

  test("killed in the bump, a fix committed after it: the fix is built before it is merged", async () => {
    await ship(cwd, { bumpTool: async (p) => { await bump(p); state.dead = true; throw new Error("gone"); } });
    commit(cwd, "work.js", "// fixed\n", "fix: work");
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, merged: "main", tag: "alpha/v1.1.0" });
    expect(r.built).toEqual([git(bare(), "rev-parse", "main^{tree}")]);
  });

  test("killed before the files were raised, another ship took that version: an own bump on top of it", async () => {
    await ship(cwd, { bumpTool: async () => { state.dead = true; throw new Error("gone"); } });
    git(cwd, "checkout", "-q", "--", "CHANGELOG.md");
    serverCommit("package.json", '{\n  "name": "a",\n  "version": "1.1.0"\n}\n');
    serverCommit("CHANGELOG.md", "# Changelog\n\n## [1.1.0] — 2026-02-01\n\n- theirs\n\n## [1.0.0] — 2026-01-01\n\n- first\n");
    git(cwd, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main");
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, version: "1.2.0", tag: "alpha/v1.2.0", tagVerified: true });
    expect(r.built).toHaveLength(1);
  });

  test.each([["the version stays", "1.0.0", null], ["the branch raised it itself", "1.5.0", "alpha/v1.5.0"]])(
    "bump none, killed after the merge, other ships landed since (%s): finished, not shipped again", async (_n, version, tag) => {
      if (tag) commit(cwd, "CHANGELOG.md", "# Changelog\n\n## [1.5.0] — 2026-02-01\n\n- own\n\n## [1.0.0] — 2026-01-01\n\n- first\n", "docs: log");
      if (tag) commit(cwd, "package.json", `{\n  "name": "a",\n  "version": "${version}"\n}\n`, "feat: raise");
      fault(/^gh pr merge/, { kill: true });
      await ship(cwd, { bump: "none" });
      const own = git(bare(), "rev-parse", "main");
      serverCommit("o.js"); serverCommit("p.js");
      const r = await ship(cwd, { bump: "none" });
      expect(r).toMatchObject({ ok: true, merged: "main", mergeSha: own.slice(0, 8), built: [], cleanup: { success: true } });
      expect(r.tag || null).toBe(tag);
      if (tag) expect(tagCommit(tag)).toBe(own);
      expect(merges()).toBe(1);
    });

  test.each([["recorded", () => crash()], ["not recorded", () => { fault(/^gh pr merge/, { kill: true }); return {}; }]])(
    "edited but not committed after the merge (%s): never reported as merged", async (_n, first) => {
      await ship(cwd, first());
      fs.appendFileSync(path.join(cwd, ".gitignore"), "edited\n");
      const r = await ship(cwd, { commitMessage: "feat: edit" });
      expect(r).toMatchObject({ ok: false, needs: "uncommitted-work", detail: { files: [".gitignore"] } });
      expect(tagCommit("alpha/v1.1.0")).toBe(git(bare(), "rev-parse", "main"));
      git(cwd, "commit", "-qam", "feat: edit");
      expect(await ship(cwd, { changelogEntry: "- edit" })).toMatchObject({ ok: true, version: "1.2.0", tag: "alpha/v1.2.0", tagVerified: true });
      expect(git(bare(), "show", "main:.gitignore")).toMatch(/edited/);
    });

  test("the branch goes on after its merge, a fix sat behind the bump: the released heading stays", async () => {
    teardown();
    const manifest = (version, extra = "") => `{\n  "name": "a",\n  "version": "${version}",\n  "a": 1,\n  "b": 2,\n  "c": 3,\n  "d": 4${extra}\n}\n`;
    cwd = setup({ files: { "package.json": manifest("1.0.0"), "CHANGELOG.md": "# Changelog\n\n## [1.0.0] — 2026-01-01\n\n- first\n" } });
    fault(/^gh pr create/, { before: "HTTP 500" });
    await ship(cwd);
    commit(cwd, "work.js", "// fixed\n", "fix: work");
    expect((await ship(cwd, crash())).detail).toMatchObject({ merged: "main" });
    commit(cwd, "package.json", manifest("1.1.0", ',\n  "private": true'), "chore: private");
    serverCommit("package.json", manifest("1.1.1"));
    serverCommit("CHANGELOG.md", git(bare(), "show", "main:CHANGELOG.md").replace("## [1.1.0]", "## [1.1.1] — 2026-12-26\n\n- theirs\n\n## [1.1.0]") + "\n");
    const r = await ship(cwd, { title: "feat: more", changelogEntry: "- more" });
    expect(r).toMatchObject({ ok: true, version: "1.2.0", tag: "alpha/v1.2.0" });
    expect(git(bare(), "show", "main:CHANGELOG.md").match(/^## \[[^\]]+/gm)).toEqual(["## [1.2.0", "## [1.1.1", "## [1.1.0", "## [1.0.0"]);
  });
});

describe("ship_run: dead right after its tag was pushed, then new commits", { timeout: 60_000 }, () => {
  let first;
  const die = async (over = {}) => {
    fault(/^git push .*alpha\//, { kill: true });
    await ship(cwd, over);
    first = git(bare(), "rev-parse", "main");
    expect(tagCommit("alpha/v1.1.0")).toBe(first);
    commit(cwd, "new.js", "// new\n", "feat: new");
  };
  const shipped = (r) => {
    expect(r).toMatchObject({ ok: true, merged: "main", version: "1.2.0", tag: "alpha/v1.2.0", tagVerified: true });
    expect(tagCommit("alpha/v1.1.0")).toBe(first);
    expect(tagCommit("alpha/v1.2.0")).toBe(git(bare(), "rev-parse", "main"));
    expect(git(bare(), "show", "main:CHANGELOG.md").match(/^## \[[^\]]+/gm)).toEqual(["## [1.2.0", "## [1.1.0", "## [1.0.0"]);
    expect(r.built).toHaveLength(1);
  };

  test.each(["squash", "merge", "rebase"])("the same params again (%s): the first ship is reported as landed, the new commits need a bump of their own", async (mergeStrategy) => {
    await die({ mergeStrategy });
    const r = await ship(cwd, { mergeStrategy });
    expect(r).toMatchObject({ ok: false, needs: "bump-required", built: [], detail: { earlierShip: { pr: { number: 1 }, merged: "main", mergeSha: first.slice(0, 8), tag: "alpha/v1.1.0" } } });
    expect(git(bare(), "rev-parse", "main")).toBe(first);
    shipped(await ship(cwd, { title: "feat: new", changelogEntry: "- new", mergeStrategy }));
  });

  test("the released merge commit of another branch, merged in here, is not called the own ship", async () => {
    git(cwd, "checkout", "-q", "-b", "feat/other", "origin/main");
    commit(cwd, "o.js", "// o\n", "feat: o");
    await ship(cwd, { mergeStrategy: "merge" });
    git(cwd, "checkout", "-q", "feat/x");
    git(cwd, "merge", "-q", "--no-edit", "origin/main");
    expect(releasedEarlier(cwd, { branch: "feat/x", base: "main", version: "1.1.0" })).toBe(null);
  });

  test("params of the new work: it is shipped at once, as a ship of its own", async () => {
    await die();
    const r = await ship(cwd, { title: "feat: new", changelogEntry: "- new" });
    shipped(r);
    expect(r.earlierShip).toMatchObject({ mergeSha: first.slice(0, 8), tag: "alpha/v1.1.0" });
  });

  test("the tags cannot be read at the start: refused before the merge, never a second v1.1.0", async () => {
    await die();
    fault(/^git ls-remote .*--tags/, { before: "fatal: unable to access" });
    expect(await ship(cwd)).toMatchObject({ ok: false, needs: "release-failed", detail: { reason: "version-taken" } });
    expect(git(bare(), "rev-parse", "main")).toBe(first);
  });
});

describe("ship_run: what changed between two calls", { timeout: 60_000 }, () => {
  test("edits made after the merge and dropped again: the ship is finished, no empty one follows", async () => {
    await ship(cwd, crash());
    const main = git(bare(), "rev-parse", "main");
    fs.appendFileSync(path.join(cwd, ".gitignore"), "edited\n");
    expect(await ship(cwd)).toMatchObject({ ok: false, needs: "uncommitted-work", detail: { files: [".gitignore"], merged: "main", tag: "alpha/v1.1.0" } });
    git(cwd, "checkout", "-q", "--", ".gitignore");
    expect(await ship(cwd)).toMatchObject({ ok: true, version: "1.1.0", tag: "alpha/v1.1.0", mergeSha: main.slice(0, 8) });
    expect(git(bare(), "rev-parse", "main")).toBe(main);
  });

  test("a new file nobody added since the merge is named", async () => {
    await ship(cwd, crash());
    fs.writeFileSync(path.join(cwd, "later.js"), "// later\n");
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, merged: "main" });
    expect(r.warnings.join("\n")).toMatch(/not part of.*later\.js/);
  });

  test("the parent branch is gone and the ship goes to main now: no question about the old base", async () => {
    git(cwd, "push", "-q", "origin", "origin/main:refs/heads/feat/parent");
    fault(/^gh pr create/, { before: "HTTP 500" });
    expect((await ship(cwd, { base: "feat/parent" })).needs).toBe("release-failed");
    git(bare(), "update-ref", "-d", "refs/heads/feat/parent");
    expect(await ship(cwd, { base: "main" })).toMatchObject({ ok: true, merged: "main", version: "1.1.0", tag: "alpha/v1.1.0", tagVerified: true });
  });

  test("bumped again behind another ship, build red: the next call keeps that bump", async () => {
    teardown();
    const shared = (top, end) => `${top}\n1\n2\n3\n4\n5\n6\n${end}\n`;
    cwd = setup({ files: { "package.json": '{\n  "name": "a",\n  "version": "1.0.0"\n}\n', "CHANGELOG.md": "# Changelog\n\n## [1.0.0] — 2026-01-01\n\n- first\n", "shared.txt": shared("a", "z") } });
    commit(cwd, "shared.txt", shared("a", "ours"), "feat: shared");
    let builds = 0;
    const buildTool = async () => {
      if (++builds === 1) {
        serverCommit("shared.txt", shared("theirs", "z"));
        serverCommit("package.json", '{\n  "name": "a",\n  "version": "1.1.0"\n}\n');
        serverCommit("CHANGELOG.md", "# Changelog\n\n## [1.1.0] — 2026-02-01\n\n- theirs\n\n## [1.0.0] — 2026-01-01\n\n- first\n");
      }
      return { success: builds === 1, steps: [{ step: "test", success: builds === 1 }], testScope: "full", fullSuiteVia: "local" };
    };
    expect(await ship(cwd, { buildTool })).toMatchObject({ ok: false, needs: "build-red" });
    expect(await ship(cwd)).toMatchObject({ ok: true, version: "1.2.0", tag: "alpha/v1.2.0", tagVerified: true });
    expect(mainVersion()).toBe("1.2.0");
    expect(git(bare(), "show", "main:CHANGELOG.md").match(/^## \[[^\]]+/gm)).toEqual(["## [1.2.0", "## [1.1.0", "## [1.0.0"]);
  });

  test("bump none, own version in an earlier commit, rebase merge, killed after it: tagged on the re-call", async () => {
    commit(cwd, "CHANGELOG.md", "# Changelog\n\n## [1.5.0] — 2026-02-01\n\n- own\n\n## [1.0.0] — 2026-01-01\n\n- first\n", "docs: log");
    commit(cwd, "package.json", '{\n  "name": "a",\n  "version": "1.5.0"\n}\n', "feat: raise");
    commit(cwd, "z.js", "// z\n", "feat: z");
    fault(/^gh pr merge/, { kill: true });
    await ship(cwd, { bump: "none", mergeStrategy: "rebase" });
    expect(await ship(cwd, { bump: "none", mergeStrategy: "rebase" })).toMatchObject({ ok: true, tag: "alpha/v1.5.0", tagVerified: true });
    expect(tagCommit("alpha/v1.5.0")).toBe(git(bare(), "rev-parse", "main"));
  });
});

describe("ship_run: odd files and a dead network", { timeout: 60_000 }, () => {
  test("a manifest and a changelog with CRLF, BOM and 4 spaces keep their form: one line changes", async () => {
    teardown();
    cwd = setup({ files: {
      "package.json": '\uFEFF{\r\n    "name": "a",\r\n    "version": "1.0.0"\r\n}\r\n',
      "CHANGELOG.md": "# Changelog\r\n\r\n## [1.0.0] — 2026-01-01\r\n\r\n- first\r\n",
    } });
    expect(await ship(cwd)).toMatchObject({ ok: true, version: "1.1.0", tag: "alpha/v1.1.0" });
    expect(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).toBe('\uFEFF{\r\n    "name": "a",\r\n    "version": "1.1.0"\r\n}\r\n');
    expect(fs.readFileSync(path.join(cwd, "CHANGELOG.md"), "utf8")).not.toMatch(/[^\r]\n/);
  });

  test("one stray CRLF line does not turn the whole file", async () => {
    teardown();
    cwd = setup({ files: {
      "package.json": '{\n  "name": "a",\r\n  "version": "1.0.0"\n}\n',
      "CHANGELOG.md": "# Changelog\n\n## [1.0.0] — 2026-01-01\n\n- first\r\n- second\n",
    } });
    expect(await ship(cwd)).toMatchObject({ ok: true, version: "1.1.0" });
    expect(fs.readFileSync(path.join(cwd, "CHANGELOG.md"), "utf8").match(/.*\r\n/g)).toEqual(["- first\r\n"]);
    expect(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).not.toMatch(/\r/);
  });

  test("a local file git ignores survives the cleanup when the base brings one of that name", async () => {
    fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "local.cfg\n");
    fs.writeFileSync(path.join(cwd, "local.cfg"), "only here\n");
    fault(/^gh pr view .*mergeCommit/, { hook: () => serverCommit("local.cfg", "from the base\n") });
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: true, merged: "main", cleanup: { success: false } });
    expect(fs.readFileSync(path.join(cwd, "local.cfg"), "utf8")).toBe("only here\n");
    expect(r.warnings.join("\n")).toMatch(/local\.cfg.*Move the named file/);
  });

  test("offline: says that nothing was merged and what to do, and goes on from there", async () => {
    const down = "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com";
    fault(/^git (fetch|push|ls-remote)/, { before: down, times: 99 });
    const r = await ship(cwd);
    expect(r).toMatchObject({ ok: false, needs: "release-failed" });
    expect(r.resume.hint).toMatch(/nothing was merged.*ship_run again/);
    state.faults.length = 0;
    expect(await ship(cwd)).toMatchObject({ ok: true, tag: "alpha/v1.1.0", built: [] });
  });
});
