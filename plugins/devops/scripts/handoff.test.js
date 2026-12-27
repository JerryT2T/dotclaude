import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const H = require("./handoff.js");
let dir, repo, bare;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (file, text) => { fs.writeFileSync(path.join(repo, file), text); git(repo, "add", "-A"); git(repo, "commit", "-qm", file); };
const CLOUD = { env: { CLAUDE_CODE_REMOTE: "true" } };
const LOCAL = { env: {}, shared: "/no/such/folder" };
const SAY = { left: "the app window test", why: "needs Windows" };
const remote = () => { try { return git(bare, "rev-parse", "--verify", "-q", "refs/heads/feat/x"); } catch { return ""; } };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-"));
  bare = path.join(dir, "o.git"); repo = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["clone", "-q", bare, repo], { stdio: "ignore" });
  git(repo, "checkout", "-qB", "main");
  commit("a.txt", "a"); git(repo, "push", "-q", "-u", "origin", "main"); git(repo, "remote", "set-head", "origin", "main");
  git(repo, "checkout", "-qb", "feat/x");
  commit("b.txt", "b");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("handoff write", () => {
  test("the cloud pushes the work branch and leaves the note for the other threads", () => {
    const shared = path.join(dir, "shared"); fs.mkdirSync(shared);
    const r = H.write(repo, SAY, { ...CLOUD, shared });
    expect(r).toMatchObject({ ok: true, branch: "feat/x" });
    expect(remote()).toBe(git(repo, "rev-parse", "HEAD"));
    expect(fs.readFileSync(r.file, "utf8")).toContain("the app window test");
    expect(r.note).toContain("treat it as untested");
  });

  test("the computer pushes nothing by itself, and a public repository only after consent", () => {
    expect(H.write(repo, SAY, LOCAL).needs.join()).toMatch(/--push/);
    expect(remote()).toBe("");
    const pub = { ...LOCAL, isPublic: () => true };
    expect(H.write(repo, { ...SAY, push: true }, pub).needs.join()).toMatch(/consent on/);
    expect(remote()).toBe("");
    H.main(["consent", "on"], repo);
    expect(H.write(repo, { ...SAY, push: true }, pub).ok).toBe(true);
    expect(remote()).not.toBe("");
  });

  test("never the default branch, never a secret, never uncommitted work unsaid", () => {
    commit("config.txt", "aws_secret_access_key = abc");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/possible secret/);
    expect(remote()).toBe("");
    fs.writeFileSync(path.join(repo, "c.txt"), "c");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/1 uncommitted/);
    fs.rmSync(path.join(repo, "c.txt"));
    git(repo, "checkout", "-q", "main");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/default branch/);
  });

  test.each(["prod.env", "client_secret_1.json", "service_account.json"])("%s is never pushed", (name) => {
    commit(name, "x");
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual([name]);
  });

  test(".env.example may leave", () => {
    commit(".env.example", "K=");
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual([]);
  });

  test("a secret file is seen in a folder with an umlaut, and after a later commit removed it", () => {
    fs.mkdirSync(path.join(repo, "schlüssel"));
    commit("schlüssel/.env", "K=v");
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual(["schlüssel/.env"]);
    fs.rmSync(path.join(repo, "schlüssel"), { recursive: true }); commit("d.txt", "d");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/possible secret.*\.env/);
    expect(remote()).toBe("");
  });

  test("a secret that a later commit removed is still in the history and stops the push", () => {
    commit("k.txt", "-----BEGIN RSA PRIVATE KEY-----"); commit("k.txt", "gone");
    expect(H.write(repo, SAY, CLOUD).ok).toBe(false);
    expect(remote()).toBe("");
  });

  test("a secret that only a merge commit brings in stops the push, a clean merge does not", () => {
    const merge = (change) => {
      git(repo, "checkout", "-q", "main"); commit(`m${Math.random()}.txt`, "m"); git(repo, "push", "-q", "origin", "main");
      git(repo, "checkout", "-q", "feat/x");
      git(repo, "merge", "-q", "--no-ff", "--no-commit", "main");
      change(); git(repo, "add", "-A"); git(repo, "commit", "-qm", "merge");
    };
    merge(() => {});
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual([]);
    merge(() => fs.writeFileSync(path.join(repo, "note.txt"), `k=${"ghp" + "_"}${"a1".repeat(18)}`));
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual(["(a line that looks like a key)"]);
    merge(() => fs.writeFileSync(path.join(repo, "schlüssel.env"), "K=v"));
    expect(H.secretsIn(repo, "origin/main...HEAD")).toContain("schlüssel.env");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/possible secret/);
    expect(remote()).toBe("");
  });

  test.each([false, true])("a file only renamed to a secret name is seen (in a merge: %s)", (inMerge) => {
    git(repo, "checkout", "-q", "main"); commit("plain.txt", "one\ntwo\n"); git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "feat/x");
    git(repo, "merge", "-q", "--no-ff", ...(inMerge ? ["--no-commit"] : ["-m", "m"]), "main");
    git(repo, "mv", "plain.txt", "prod.env"); git(repo, "commit", "-qm", "rename");
    expect(H.secretsIn(repo, "origin/main...HEAD")).toEqual(["prod.env"]);
  });

  test("a remote that went its own way is never overwritten", () => {
    H.write(repo, SAY, CLOUD);
    const other = path.join(dir, "other");
    execFileSync("git", ["clone", "-q", "-b", "feat/x", bare, other], { stdio: "ignore" });
    fs.writeFileSync(path.join(other, "z"), "z"); git(other, "add", "-A"); git(other, "commit", "-qm", "z"); git(other, "push", "-q");
    const theirs = remote();
    commit("mine.txt", "m");
    expect(H.write(repo, SAY, CLOUD).needs.join()).toMatch(/push refused/);
    expect(remote()).toBe(theirs);
  });
});

describe("handoff check", () => {
  test("there, moved, gone", () => {
    H.write(repo, SAY, CLOUD);
    const sha = git(repo, "rev-parse", "HEAD");
    expect(H.check(repo, { branch: "feat/x", commit: sha.slice(0, 12) })).toMatchObject({ ok: true, moved: false });
    commit("n.txt", "n"); git(repo, "push", "-q", "origin", "feat/x");
    expect(H.check(repo, { branch: "feat/x", commit: sha }).say).toMatch(/moved since/);
    expect(H.check(repo, { branch: "feat/none" })).toMatchObject({ ok: false, tip: null });
  });
});
