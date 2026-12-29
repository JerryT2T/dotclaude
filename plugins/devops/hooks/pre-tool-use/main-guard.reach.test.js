import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * pre.main.guard as a real process:
 * C a push that lands on main / the default branch, from any branch;
 * D the harmless forms of a write command on main;
 * E a switch to main inside the command, followed by a write.
 * Fixture: `m` on main, `f` on feat/x (both with remote-tracking refs), `t`
 * on feat/x with the default branch `trunk`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "pre.main.guard.js");
const TIMEOUT = 120_000;
let root, m, f, t;

const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });

function initRepo(dir, { branch, base = "main" } = {}) {
  mkdirSync(join(dir, "sub"), { recursive: true });
  git(["init", "-q", "-b", base, "."], dir);
  git(["config", "user.email", "t@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "x.txt"), "x\n");
  git(["add", "."], dir);
  git(["commit", "-qm", "c1"], dir);
  git(["remote", "add", "origin", join(root, "nowhere.git")], dir);
  git(["update-ref", `refs/remotes/origin/${base}`, "HEAD"], dir);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`], dir);
  if (branch) git(["switch", "-q", "-c", branch], dir);
}

function sh(command, cwd, { tool = "Bash", env = {} } = {}) {
  const e = { ...process.env, ...env };
  if (!("DEVOPS_ALLOW_MAIN" in env)) delete e.DEVOPS_ALLOW_MAIN;
  const r = spawnSync(process.execPath, [MAIN], { input: JSON.stringify({ tool_name: tool, cwd, tool_input: { command } }), encoding: "utf8", env: e, timeout: 30_000 });
  return { status: r.status, stderr: r.stderr || "" };
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "mgreach-")));
  m = join(root, "m");
  f = join(root, "f");
  t = join(root, "t");
  initRepo(m);
  initRepo(f, { branch: "feat/x" });
  initRepo(t, { branch: "feat/x", base: "trunk" });
}, TIMEOUT);

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe("C — from a feature branch, a push that lands on main is blocked", () => {
  test.each([
    ["git push --force origin main"],
    ["git push origin main"],
    ["git push origin HEAD:main"],
    ["git push origin @:main"],
    ["git push -f origin feat/x:main"],
    ["git push origin +feat/x:refs/heads/main"],
    ["git push origin HEAD:heads/main"],
    ["git push origin :main"],
    ["git push origin --delete main"],
    ["git push -d origin master"],
    ["git push origin feat/x HEAD:master"],
    ["git push origin 'HEAD:main'"],
    ["git push \"origin\" \"HEAD:main\" 2>&1 | tail -3"],
    ["git push -o ci.skip origin HEAD:main"],
    ["git push --repo=origin HEAD:x HEAD:main"],
    ["git push --all origin"],
    ["git push --mirror origin"],
    ["git push origin :"],
    ["git push origin 'refs/heads/*:refs/heads/*'"],
    ["git push https://github.com/o/r HEAD:main"],
    ["git -P push origin HEAD:main"],
    ["bash -c 'git push origin HEAD:main'"],
    ["echo \"$(git push origin HEAD:main)\""],
    ["cd sub && git push origin HEAD:main"],
    ["# it's done\ngit push origin 'HEAD:main'"],
    ["git push origin feat/x && git push origin main"],
  ])("%j", (command) => {
    const r = sh(command, f);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("BLOCKED");
  }, TIMEOUT);

  test.each([
    ["git tag -a alpha/v0.36.0 -m x HEAD && git push -q origin refs/tags/alpha/v0.36.0", 0],
    ["v=0.36.0; git push origin refs/tags/alpha/v$v", 0],
    ["git push origin refs/tags/v1:refs/tags/v1 refs/tags/v2", 0],
    ["git push origin refs/tags/v1 main", 2],
    ["git push origin refs/tags/v1:refs/heads/main", 2],
    ["git push origin refs/tags/v1:main", 2],
    ["git push --force origin refs/tags/v1", 2],
    ["git push origin +refs/tags/v1", 2],
    ["git push origin refs/tags/v1 && git commit -am x", 2],
    ["git push origin", 2],
  ])("tags only, on main: %j -> %i", (command, status) => {
    expect(sh(command, m).status).toBe(status);
  }, TIMEOUT);

  test("the default branch of the remote counts like main", () => {
    expect(sh("git push origin HEAD:trunk", t).status).toBe(2);
    expect(sh("git push origin trunk", t).status).toBe(2);
    expect(sh("git push origin HEAD:trunk", f).status).toBe(0);
  }, TIMEOUT);

  test("a bare push whose configured target is main", () => {
    const u = join(root, "u");
    initRepo(u, { branch: "feat/x" });
    git(["config", "branch.feat/x.remote", "origin"], u);
    git(["config", "branch.feat/x.merge", "refs/heads/main"], u);
    expect(sh("git push", u).status).toBe(0); // push.default=simple: git refuses it by itself
    git(["config", "push.default", "upstream"], u);
    expect(sh("git push", u).status).toBe(2);
    expect(sh("git push origin", u).status).toBe(2);
    expect(sh("git push origin feat/x", u).status).toBe(0);
  }, TIMEOUT);

  test.each([
    ["git push"],
    ["git push origin"],
    ["git push -u origin feat/x"],
    ["git push -u origin HEAD"],
    ["git push origin HEAD:feat/y"],
    ["git push --force-with-lease origin feat/x"],
    ["git push origin main:feat/y"],
    ["git push --dry-run origin HEAD:main"],
    ["git push origin feat/main"],
    ["git push origin HEAD:refs/heads/feat/main"],
    ["git push origin v1.2.3"],
    ["git push origin refs/tags/main"],
    ["git push origin tag main"],
    ["git push origin alpha/v1.2.3"],
    ["git push --tags origin"],
    ["git push origin --delete feat/y"],
    ["git push origin :feat/y"],
    ["git push -u origin feat/x 2>&1 | tail -3"],
    ["git push -u origin feat/x > main"],
    ["git push -u origin feat/x # not main"],
    ["git push origin \"$(git branch --show-current)\""],
    ["git commit -F - <<'EOF'\nfix: x\n\ngit push origin main\nEOF"],
    ["git commit -m \"don't git push origin main\""],
    ["gh pr create --base main --head feat/x"],
    ["git fetch origin main && git merge origin/main && git push origin feat/x"],
  ])("free: %j", (command) => {
    expect(sh(command, f).status).toBe(0);
  }, TIMEOUT);

  test("exceptions: DEVOPS_ALLOW_MAIN, the ship sentinel, the first push of a new repo", () => {
    expect(sh("git push origin HEAD:main", f, { env: { DEVOPS_ALLOW_MAIN: "1" } }).status).toBe(0);
    const s = join(root, "s");
    initRepo(s, { branch: "feat/x" });
    mkdirSync(join(s, ".claude"));
    writeFileSync(join(s, ".claude", ".ship-in-progress"), JSON.stringify({ ts: Date.now(), pid: process.pid }));
    expect(sh("git push origin HEAD:main", s).status).toBe(0);
    const n = join(root, "n");
    initRepo(n, { branch: "feat/x" });
    git(["symbolic-ref", "-d", "refs/remotes/origin/HEAD"], n);
    git(["update-ref", "-d", "refs/remotes/origin/main"], n);
    expect(sh("git push -u origin main", n).status).toBe(0); // own repo, one commit, nothing pushed yet
    expect(sh("git push -f origin main", n).status).toBe(2);
    expect(sh(`git -C "${n}" push -u origin main`, f).status).toBe(0); // another repo, first push
    expect(sh("git push origin HEAD:main", root).status).toBe(0); // no repo here
  }, TIMEOUT);
});

describe("D — harmless forms on main", () => {
  test.each([
    ["git clean -n"],
    ["git clean -nd"],
    ["git clean --dry-run -dx"],
    ["git clean -ndx sub"],
    ["git restore --staged x.txt"],
    ["git restore --staged ."],
    ["git restore -S -- x.txt"],
    ["git apply --check p.patch"],
    ["git -C sub apply --check p.patch 2>&1"],
    ["git merge --abort"],
    ["git rebase --abort"],
    ["git cherry-pick --abort"],
    ["git revert --abort"],
    ["git am --abort"],
    ["git merge --abort 2>/dev/null; git status"],
    ["bash -c 'git clean -n'"],
  ])("free: %j", (command) => {
    expect(sh(command, m).status).toBe(0);
  }, TIMEOUT);

  test.each([
    ["git clean -f"],
    ["git clean -fd"],
    ["git clean -fe n"],
    ["git clean -f -e -n"],
    ["git clean -fen"],
    ["git clean -n && git clean -f"],
    ["git clean -n $F"],
    ["git clean"],
    ["git restore x.txt"],
    ["git restore --staged --worktree x.txt"],
    ["git restore -SW x.txt"],
    ["git restore -S -W x.txt"],
    ["git restore --worktree x.txt"],
    ["git restore -- --staged"],
    ["git apply p.patch"],
    ["git apply --check --apply p.patch"],
    ["git apply --check p.patch && git apply p.patch"],
    ["git apply -- --check"],
    ["git merge --continue"],
    ["git merge --abort feat"],
    ["git merge feat/x"],
    ["git merge -m '--abort' feat/x"],
    ["git rebase --abort && git rebase x"],
    ["git rebase --skip"],
    ["git cherry-pick --quit abc"],
    ["git revert HEAD"],
    ["git am p.mbox"],
    ["git -P commit -m x"],
    ["git --no-optional-locks commit -m x"],
    ["git -C ${DIR} commit -m x"],
    ["git -C \"$(pwd)\" commit -m x"],
    ["# don't\ngit reset --hard 'HEAD~1'"],
    ["echo 'say \"hi' && git commit -am \"x\""],
    ["echo \"$(git commit -m x)\""],
    ["cat <<EOF\n$(git commit -m x)\nEOF"],
    ["git push origin v1.0.0"],
    ["echo \"$(git push origin main)\"; git push origin --delete feat/y"],
    ["bash -c 'git push origin main'; git push origin --delete feat/y"],
    ["git switch -c feat/z && git commit -m x"],
    ["git reset \"--hard\""],
    ["git reset -q --hard"],
    ["git reset HEAD~1 --hard"],
    ["git checkout ."],
    ["git checkout -f"],
    ["git checkout -qf"],
    ["git checkout --force feat/z"],
    ["git switch --discard-changes feat/z"],
    ["git checkout HEAD ."],
    ["git checkout HEAD~1 x.txt"],
    ["git checkout x.txt"],
    ["git checkout '*.txt'"],
  ])("still blocked: %j", (command) => {
    expect(sh(command, m).status).toBe(2);
  }, TIMEOUT);

  test.each([
    ["git status && git log --oneline -5 && git diff"],
    ["printf '%s' '\"'; echo \"then run: ; git commit\""],
    ["cat > n.md <<'EOF'\nit's\ngit commit -m x\nEOF"],
    ["git fetch origin && git switch -c feat/z origin/main"],
    ["git log --format='%h \"%s' | head -3; echo \"; git merge x\""],
    ["git stash list; git branch -vv; git show HEAD@{0}"],
    ["git worktree add ../w -b feat/w origin/main && cd ../w"],
    ["gh pr list --json title --jq '.[] | \"; git commit \\(.title)\"'"],
    ["git push origin --delete feat/y"],
    ["git checkout feat/z"],
    ["git checkout -q -b feat/z origin/main"],
    ["git checkout -bf-x"],
    ["git checkout --track origin/feat"],
    ["git checkout sub-branch; git switch feat/z"],
    ["git reset HEAD x.txt; git reset -q"],
    ["git reset --soft HEAD~1"],
  ])("everyday, free: %j", (command) => {
    expect(sh(command, m).status).toBe(0);
  }, TIMEOUT);

  test("PowerShell one-liners", () => {
    const ps = { tool: "PowerShell" };
    for (const c of [
      "Write-Host \"C:\\dir\\\"; Write-Host '; git commit'",
      "Get-ChildItem | Where-Object { $_.Name -like '*.md' } | ForEach-Object { git log -1 -- $_.Name }",
      "$b = @'\ndon't; git commit\n'@; Write-Host $b",
      "Set-Location 'sub'; git status",
    ]) expect(sh(c, m, ps).status, c).toBe(0);
    for (const c of [
      "Write-Host 'C:\\dir\\'; git commit -m 'x'",
      "git add -A; if ($?) { git commit -m \"it's\" }",
      "$b = @'\ndon't\n'@; git commit -m $b",
    ]) expect(sh(c, m, ps).status, c).toBe(2);
  }, TIMEOUT);
});

describe("E — a switch to main inside the command is followed", () => {
  test.each([
    ["git switch main && git commit -m x"],
    ["git checkout main && git merge feat/x && git push"],
    ["git checkout main && git merge feat/x"],
    ["git checkout -q main; git merge feat/x"],
    ["git switch main\ngit cherry-pick abc"],
    ["git checkout main -- && git commit -m x"],
    ["git checkout main && cd sub && git commit -m x"],
    ["cd sub && git checkout main && cd .. && git commit -m x"],
    ["git -P switch main && git -P commit -m x"],
    ["bash -c 'git switch main && git commit -m x'"],
    ["(git switch main); git commit -m x"],
    ["git checkout --track origin/main && git commit -m x"],
    ["git switch -c y && git switch main && git commit -m x"],
    ["git checkout -B main && git commit -m x"],
    ["git switch main && git switch - && git switch - && git commit -m x"],
    ["git switch main && git push"],
    ["git switch main && git push origin HEAD"],
  ])("blocked: %j", (command) => {
    expect(sh(command, f).status).toBe(2);
  }, TIMEOUT);

  test("only the directory that was switched", () => {
    expect(sh(`git -C "${m}" switch main && git commit -m x`, f).status).toBe(0);
    expect(sh(`git switch main && git -C "${t}" commit -m x`, f).status).toBe(0);
    expect(sh(`git -C "${f}" switch main && git -C "${f}" commit -m x`, root).status).toBe(2);
  }, TIMEOUT);

  test.each([
    ["git checkout main -- x.txt && git commit -m x"],
    ["git checkout main x.txt && git commit -m x"],
    ["git checkout -- main && git commit -m x"],
    ["git switch main && git switch feat/x && git commit -m x"],
    ["git switch main && git switch - && git commit -m x"],
    ["git switch main && git switch -c feat/y && git commit -m x"],
    ["git checkout -b main-fix && git commit -m x"],
    ["git switch -c feat/y main && git commit -m x"],
    ["git switch -c feat/y origin/main && git commit -m x"],
    ["git switch main && git pull --ff-only"],
    ["git switch main && git merge --ff-only origin/main"],
    ["git checkout main && git pull && git log -3"],
    ["git switch main && git push origin --delete feat/y"],
    ["echo 'git switch main' && git commit -m x"],
    ["git commit -m x && git switch main"],
    ["git merge main && git commit -m x"],
  ])("free: %j", (command) => {
    expect(sh(command, f).status).toBe(0);
  }, TIMEOUT);
});

describe("F — on main, a checkout of a name only the shell knows", () => {
  test.each([
    ["git checkout $(git branch --list \"feat*\" | head -1)"],
    ["git checkout \"$(git describe --tags --match \"v*\" --abbrev=0)\""],
    ["git checkout ${B##*/}"],
    ["git checkout \"${BRANCH:?missing}\""],
    ["git checkout -q $FLAGS feature"],
    ["git switch -cstuff"],
    ["${GH:-gh} issue comment 5 --body \"first; git commit -m x\""],
  ])("%s passes", (cmd) => { expect(sh(cmd, m).status, cmd).toBe(0); }, TIMEOUT);

  test.each([
    ["git checkout $SHA x.txt"],
    ["git checkout $(git rev-parse HEAD~1) x.txt"],
    ["git checkout $D/*"],
    ["git switch -fc stuff"],
    ["${GIT:-git} commit -m \"a b\""],
  ])("%s is blocked", (cmd) => { expect(sh(cmd, m).status, cmd).toBe(2); }, TIMEOUT);
});
