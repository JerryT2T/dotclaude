import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "child_process";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { SCRIPT, git, runSync, runSyncExplain, write, read, commitAll, makeWorld, advanceOrigin, cleanupWorlds } from "./__fixtures__/git-sync-world.js";

const { JOURNAL, LOCK_MARK } = createRequire(import.meta.url)("../hooks/lib/git-sync-land.js");

/**
 * A landing that is cut off at any step, meets files it cannot delete or
 * rename, or shares its pid with another process: the next sync ends in the
 * same state, no lock stays, and no commit made in between reverts main.
 */

afterAll(cleanupWorlds);

const FAULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "git-sync-faults.cjs").replace(/\\/g, "/");
const fault = o => ({ NODE_OPTIONS: `--require "${FAULTS}"`, GIT_SYNC_FAULT: JSON.stringify(o) });
const litter = gitDir => fs.readdirSync(gitDir).filter(f => /^devops-git-sync|^index\.lock/.test(f));
const lines = (a, b) => `${a}\n${"m\n".repeat(10)}${b}\n`;
const linux = test.skipIf(process.platform !== "linux");
const posix = test.skipIf(process.platform === "win32");

/** Diverged: base.txt, new.txt and the top of lines.txt come in. */
async function world() {
  const w = await makeWorld();
  await advanceOrigin(w.other, "lines.txt", lines("1", "2"), "main adds lines.txt");
  await git(w.wt, ["pull", "--quiet", "origin", "main"]);
  write(w.wt, "own.txt", "own\n");
  await commitAll(w.wt, "own commit");
  await advanceOrigin(w.other, "lines.txt", lines("ONE", "2"), "main edits the top");
  await advanceOrigin(w.other, "base.txt", "BASE\n", "main edits base.txt");
  await advanceOrigin(w.other, "new.txt", "new\n", "main adds new.txt");
  const gitDir = await git(w.wt, ["rev-parse", "--absolute-git-dir"]);
  return {
    ...w, gitDir, start: await git(w.wt, ["rev-parse", "HEAD"]), result: path.join(w.root, "result"),
    lock: path.join(gitDir, "index.lock"), journal: path.join(gitDir, JOURNAL),
  };
}
/** Back to the start: a staged file with a later edit, and an overlapping edit. */
async function rewind({ wt, start, result }) {
  await git(wt, ["reset", "--quiet", "--hard", start]);
  await git(wt, ["clean", "-fdq"]);
  write(wt, "untouched.txt", "staged\n");
  await git(wt, ["add", "untouched.txt"]);
  write(wt, "untouched.txt", "edited later\n");
  write(wt, "lines.txt", lines("1", "TWO"));
  fs.rmSync(result, { force: true });
}
const isMerged = wt => {
  expect(read(wt, "lines.txt")).toBe(lines("ONE", "TWO"));
  expect(read(wt, "base.txt")).toBe("BASE\n");
  expect(read(wt, "new.txt")).toBe("new\n");
  expect(read(wt, "untouched.txt")).toBe("edited later\n");
};
const die = (w, dieAt) => runSync(w.wt, w.result, fault({ dieAt })).then(() => false, () => true);

describe("killed before every single step of a landing", { timeout: 600_000 }, () => {
  test("the next sync ends merged, with the staged and the later content", async () => {
    const w = await world();
    let died = 0;
    for (let at = 1; ; at++) {
      await rewind(w);
      if (!await die(w, at)) break;
      died++;
      const report = await runSync(w.wt, w.result);
      try {
        isMerged(w.wt);
        expect(await git(w.wt, ["show", ":untouched.txt"])).toBe("staged");
        expect(await git(w.wt, ["status", "--porcelain"])).toBe("MM untouched.txt");
        expect(litter(w.gitDir)).toEqual([]);
        expect(report).not.toContain("✗");
      } catch (e) { e.message = `killed before step ${at}: ${report}\n${e.message}`; throw e; }
    }
    expect(died).toBeGreaterThan(10);
  });

  test("the lock is deleted by hand and one staged file committed: main is never reverted", async () => {
    const w = await world();
    for (let at = 1; ; at++) {
      await rewind(w);
      if (!await die(w, at)) break;
      fs.rmSync(w.lock, { force: true });
      await git(w.wt, ["commit", "--quiet", "-m", "theirs"]);
      const report = await runSync(w.wt, w.result);
      try {
        isMerged(w.wt);
        expect(await git(w.wt, ["show", "HEAD:base.txt"])).toBe("BASE");
        expect(await git(w.wt, ["show", "HEAD:untouched.txt"])).toBe("staged");
        expect(await git(w.wt, ["status", "--porcelain"])).toBe("M untouched.txt");
        expect(await git(w.wt, ["rev-list", "--count", "HEAD..origin/main"])).toBe("0");
        expect(litter(w.gitDir)).toEqual([]);
      } catch (e) { e.message = `killed before step ${at}: ${report}\n${e.message}`; throw e; }
    }
  });
});

describe("killed between index and HEAD, the lock deleted by hand", { timeout: 180_000 }, () => {
  /** Kill it there: the old index is kept, the private one has become the live one. */
  async function cut(w) {
    for (let at = 8; at < 40; at++) {
      await rewind(w);
      expect(await die(w, at)).toBe(true);
      const left = litter(w.gitDir);
      if (left.some(f => f.endsWith(".old")) && !left.some(f => f.endsWith(".index"))) break;
      await runSync(w.wt, w.result);
    }
    expect(await git(w.wt, ["rev-parse", "HEAD"])).toBe(w.start);
    expect(await git(w.wt, ["show", ":base.txt"])).toBe("BASE");
    fs.unlinkSync(w.lock);
  }

  test("an edit staged in one incoming file, another one unstaged: HEAD follows, only the edit is staged", async () => {
    const w = await world();
    await cut(w);
    write(w.wt, "new.txt", "mine\n");
    await git(w.wt, ["add", "new.txt"]);
    await git(w.wt, ["reset", "--quiet", "--", "base.txt"]);
    expect(await runSync(w.wt, w.result)).toContain("✓ earlier-sync → feature: an earlier sync was cut off at its last step");
    expect(await git(w.wt, ["status", "--porcelain"])).toBe("M  new.txt\nMM untouched.txt");
    expect(read(w.wt, "base.txt")).toBe("BASE\n");
    expect(read(w.wt, "lines.txt")).toBe(lines("ONE", "TWO"));
    expect(await git(w.wt, ["show", ":new.txt"])).toBe("mine");
    expect(await git(w.wt, ["rev-list", "--count", "HEAD..origin/main"])).toBe("0");
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("its pid is given to a new process during the recovery: its files go all the same", async () => {
    for (const lock of [false, true]) {
      const w = await world();
      await rewind(w);
      expect(await die(w, 6)).toBe(true);
      if (!lock) fs.unlinkSync(w.lock);
      expect(litter(w.gitDir).filter(f => /\d\.(index|old|lock)$/.test(f))).toHaveLength(3);
      expect(await runSync(w.wt, w.result, fault({ reused: true }))).toContain("✓ origin/main → feature");
      expect(litter(w.gitDir)).toEqual([]);
    }
  });

  test("everything unstaged with `git reset`: the files go back, the sync merges again", async () => {
    const w = await world();
    await cut(w);
    await git(w.wt, ["reset", "--quiet"]);
    const report = await runSync(w.wt, w.result);
    expect(report).toContain("✓ earlier-sync → feature");
    expect(report).toContain("✓ origin/main → feature");
    isMerged(w.wt);
    expect(await git(w.wt, ["diff", "--cached", "--name-only"])).toBe("");
    expect(litter(w.gitDir)).toEqual([]);
  });
});

describe("files that cannot be deleted, renamed or written", { timeout: 180_000 }, () => {
  const LOCK = "[\\\\/]index\\.lock$";

  test("index.lock is open elsewhere for a moment: removed all the same", async () => {
    const w = await world();
    await rewind(w);
    const report = await runSync(w.wt, w.result, fault({ fail: { call: "unlinkSync", file: LOCK, times: 3 } }));
    expect(report).toContain("✓ origin/main → feature");
    expect(report).not.toContain("✗");
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("it stays open: said, the journal is kept, the next sync removes it", async () => {
    const w = await world();
    await rewind(w);
    const report = await runSync(w.wt, w.result, fault({ fail: { call: "unlinkSync", file: LOCK, times: 99 } }));
    expect(report).toContain("✓ origin/main → feature");
    expect(report).toMatch(/✗ index-lock → feature: .*index\.lock could not be removed \(EBUSY\)/);
    expect(fs.existsSync(w.journal)).toBe(true);
    // Still open: said again, and nothing is merged on top.
    expect(await runSyncExplain(w.wt, fault({ fail: { call: "unlinkSync", file: LOCK, times: 99 } }))).toMatch(/✗ earlier-sync → feature: .*could not be removed/);
    expect(await runSyncExplain(w.wt)).toContain("= origin/main already in feature");
    isMerged(w.wt);
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("a power cut emptied our lock: proven by its second name and removed", async () => {
    for (const keepJournal of [true, false]) {
      const w = await world();
      await rewind(w);
      expect(await die(w, 8)).toBe(true);
      expect(fs.statSync(w.lock).size).toBeGreaterThan(0);
      fs.truncateSync(w.lock, 0);
      if (!keepJournal) fs.truncateSync(w.journal, 0);
      await runSync(w.wt, w.result);
      isMerged(w.wt);
      expect(litter(w.gitDir)).toEqual([]);
    }
  });

  test("no hard links and the write into the new lock fails: the empty lock does not stay", async () => {
    const w = await world();
    await rewind(w);
    const noLinks = path.join(w.root, "no-links.cjs");
    fs.writeFileSync(noLinks, `require("fs").linkSync = () => { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); };\n`);
    const env = fault({ fail: { call: "writeSync", file: LOCK, times: 2 } });
    env.NODE_OPTIONS += ` --require "${noLinks.replace(/\\/g, "/")}"`;
    expect(await runSync(w.wt, w.result, env)).toContain("✓ origin/main → feature");
    isMerged(w.wt);
    expect(litter(w.gitDir)).toEqual([]);
  });

  test("the index cannot be renamed, or HEAD cannot be moved: all is as before, the next sync merges", async () => {
    const w = await world();
    const refLock = path.join(await git(w.wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "refs", "heads", "feature.lock");
    for (const what of ["index", "HEAD"]) {
      await rewind(w);
      const before = await git(w.wt, ["status", "--porcelain"]);
      if (what === "HEAD") fs.writeFileSync(refLock, "");
      const env = what === "index" ? fault({ fail: { call: "renameSync", file: "devops-git-sync-\\d+\\.index$", times: 99 } }) : {};
      const report = await runSync(w.wt, w.result, env);
      fs.rmSync(refLock, { force: true });
      expect(report).toContain("everything was put back");
      expect(await git(w.wt, ["status", "--porcelain"])).toBe(before);
      expect(read(w.wt, "lines.txt")).toBe(lines("1", "TWO"));
      expect(read(w.wt, "base.txt")).toBe("base\n");
      expect(litter(w.gitDir)).toEqual([]);
      expect(await runSync(w.wt, w.result)).toContain("✓ origin/main → feature");
      isMerged(w.wt);
    }
  });
});

describe("is the other sync still running?", { timeout: 180_000 }, () => {
  /** A journal and its lock by a sync with this identity; nothing was written yet. */
  async function left(w, identity) {
    await git(w.wt, ["fetch", "--quiet", "origin"]);
    const j = {
      pid: process.pid, at: Date.now(), ...identity, branch: "feature", head: w.start, ours: w.start,
      target: await git(w.other, ["rev-parse", "HEAD"]), overlap: [], identical: [], source: "origin/main",
    };
    fs.writeFileSync(w.journal, JSON.stringify(j));
    fs.writeFileSync(w.lock, `${LOCK_MARK}${j.pid} ${JSON.stringify(j)}\n`);
  }
  const host = `${process.platform}:${os.hostname()}`;
  const HOUR = 3_600_000;
  const taken = async w => {
    expect(await runSync(w.wt, w.result)).toContain("✓ origin/main → feature");
    expect(litter(w.gitDir)).toEqual([]);
  };
  const respected = async w => {
    expect(await runSyncExplain(w.wt)).toContain("skipped: another sync is running");
    expect(fs.existsSync(w.lock)).toBe(true);
  };

  test("pid alive since before the note: for as long as a landing can take, no longer", async () => {
    const w = await world();
    await left(w, { host });
    await respected(w);
    await left(w, { host, at: Date.now() - 12 * 60_000 });
    await taken(w);
  });

  test("the pid was given to a process started after the note: taken over at once", async () => {
    const w = await world();
    const at = Date.now();
    await new Promise(r => setTimeout(r, 4000));
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 150000)"], { stdio: "ignore" });
    try {
      await left(w, { host, pid: other.pid, at });
      await taken(w);
    } finally { other.kill(); }
  });

  test("another machine on the same files: its pid says nothing here", async () => {
    const w = await world();
    await left(w, { host: "linux:elsewhere", pid: 2 ** 30 });
    await respected(w);
    await left(w, { host: "linux:elsewhere", pid: 2 ** 30, at: Date.now() - HOUR });
    await taken(w);
  });

  linux("the pid was given to a new process: taken over at once; the same process: never", async () => {
    const w = await world();
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const ns = fs.readlinkSync("/proc/self/ns/pid");
    const start = fs.readFileSync("/proc/self/stat", "latin1").split(") ").pop().split(" ")[19];
    await left(w, { host, boot, ns, start, at: Date.now() - 5 * HOUR });
    await respected(w);
    await left(w, { host, boot, ns, start: "1" });
    await taken(w);
  });

  linux("the machine was restarted since: taken over at once", async () => {
    const w = await world();
    await left(w, { host, boot: "an earlier boot" });
    await taken(w);
  });
});

describe("signals and orphans", { timeout: 180_000 }, () => {
  /** A sync whose checkout waits in a filter until `go` exists. */
  async function held(w) {
    await rewind(w);
    const [mark, go] = ["held", "go"].map(n => path.join(w.root, n));
    const info = await git(w.wt, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]);
    fs.mkdirSync(path.dirname(info), { recursive: true });
    fs.writeFileSync(info, "new.txt filter=hold\n");
    await git(w.wt, ["config", "filter.hold.smudge", `touch "${mark}"; while [ ! -e "${go}" ]; do sleep 0.1; done; cat`]);
    const child = spawn(process.execPath, [SCRIPT], { cwd: w.wt, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e", DEVOPS_GIT_SYNC_RESULT_FILE: path.join(w.root, "held-result") } });
    const gone = new Promise(resolve => child.on("exit", (code, signal) => resolve(code ?? signal)));
    while (!fs.existsSync(mark)) await new Promise(r => setTimeout(r, 50));
    return { child, gone, go };
  }

  posix("SIGTERM or SIGHUP while landing: the landing is finished, nothing stays", async () => {
    const w = await world();
    for (const signal of ["SIGTERM", "SIGHUP"]) {
      const { child, gone, go } = await held(w);
      child.kill(signal);
      await new Promise(r => setTimeout(r, 300));
      fs.writeFileSync(go, "");
      await gone;
      isMerged(w.wt);
      expect(litter(w.gitDir)).toEqual([]);
      fs.unlinkSync(go);
      fs.unlinkSync(path.join(w.root, "held"));
    }
  });

  posix("only the sync was killed, its git still writes: step aside until that is over", async () => {
    const w = await world();
    const { child, gone, go } = await held(w);
    child.kill("SIGKILL");
    await gone;
    expect(await runSyncExplain(w.wt)).toContain("skipped: another sync is running");
    expect(fs.existsSync(w.lock)).toBe(true);
    fs.writeFileSync(go, "");
    await new Promise(r => setTimeout(r, 1500));
    expect(await runSync(w.wt, w.result)).toContain("✓ earlier-sync → feature");
    isMerged(w.wt);
    expect(litter(w.gitDir)).toEqual([]);
  });
});
