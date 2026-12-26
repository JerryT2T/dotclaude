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
