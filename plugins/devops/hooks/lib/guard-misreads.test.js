import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

/**
 * What the protective guards read out of a shell command, per class of misread:
 * A quotes / comments / here-docs, B the colleague rights, F wrappers and
 * substitutions. Pure matchers; the hook processes are in main-guard.*.test.js.
 */

const require = createRequire(import.meta.url);
const { isManualShipCommand, matchesGitCommand, gitCommandRe, WORD_END } = require("./ship-guard-match.js");
const { destructiveReason, workflowToolReason } = require("./thread-rights.js");
const { findIssueWrites } = require("./issue-guard-match.js");
const { takesWholeSide } = require("../pre-tool-use/pre.merge.guard.js");

const RESET = [gitCommandRe(String.raw`reset\s+--hard` + WORD_END)];
const COMMIT = [gitCommandRe("commit" + WORD_END)];
const PS = { shell: "powershell" };

describe("A — git writes behind quotes and comments are seen", () => {
  test.each([
    ["# don't\ngit reset --hard 'HEAD~1'", RESET],
    ["# it's fine\n\ngit reset --hard", RESET],
    ["echo 'say \"hi' && git commit -am \"x\"", COMMIT],
    ["echo \"it's\" && git commit -m 'x'", COMMIT],
    ["echo \"a \\\" b\"; git commit -m x", COMMIT],
    ["echo \\\"; git commit -m x", COMMIT],
    ["echo \\'; git commit -m x; echo \\'", COMMIT],
    ["echo $'it\\'s'; git commit -m x", COMMIT],
    ["echo \"$(git commit -m x)\"", COMMIT],
    ["echo \"`git commit -m x`\"", COMMIT],
    ["echo \"${X:-$(git commit -m x)}\"", COMMIT],
    ["x=$(cat <<'EOF'\nit's\nEOF\n); git commit -m \"$x\"", COMMIT],
    ["cat <<EOF\n$(git commit -m x)\nEOF", COMMIT],
    ["cat <<EOF\nit's\nEOF\ngit commit -m x", COMMIT],
    ["cat <<'E-O-F'\nit's\nE-O-F\ngit commit -m x", COMMIT],
    ["cat <<\\EOF\n\"\nEOF\ngit commit -m x", COMMIT],
    ["cat <<A <<'B'\n\"\nA\n'\nB\ngit commit -m x", COMMIT],
    ["cat <<-EOF\n\t'\n\tEOF\ngit commit -m x", COMMIT],
    ["echo $((1<<2))\ngit commit -m x", COMMIT],
    ["cat <<< \"it's\"; git commit -m x", COMMIT],
    ["echo a#b's'; git commit -m x", COMMIT],
    ["# note \\\ngit commit -m x", COMMIT],
    ["git -C \"$(pwd)\" commit -m x", COMMIT],
    ["git -C ${DIR} commit -m x", COMMIT],
    ["git -C $(pwd) commit -m x", COMMIT],
    ["git -P commit -m x", COMMIT],
    ["git --no-optional-locks --exec-path=/x commit", COMMIT],
    ["git --config-env a.b=C commit", COMMIT],
    ["/usr/bin/git commit -m x", COMMIT],
    ["sudo -u me git commit -m x", COMMIT],
    ["git \"commit\" -m x", COMMIT],
    ["x=$(case $y in a) echo 1;; esac; git commit -m x)", COMMIT],
    ["bash -c 'git commit -m x'", COMMIT],
    ["cat <<'EOF' | bash\ngit commit -m x\nEOF", COMMIT],
    ["bash <<'EOF' >log 2>&1\ngit commit -m x\nEOF", COMMIT],
    ["bash -s -- a <<EOF\ngit commit -m x\nEOF", COMMIT],
    // text handed to a shell in the command itself
    ["echo 'git commit -m x' | bash", COMMIT],
    ["echo git commit -m x | sh -s", COMMIT],
    ["printf '%s\\n' 'cd a' 'git commit -m x' | bash", COMMIT],
    ["printf 'git %s -m x' commit | tee log | bash", COMMIT],
    ["bash <<< 'git commit -m x'", COMMIT],
    ["bash <<<'git commit -m x'", COMMIT],
    ["eval \"git commit -m x\"", COMMIT],
    ["wsl git commit -m x", COMMIT],
    ["wsl -d Ubuntu -- git commit -m x", COMMIT],
    ["wsl.exe -e bash -c 'git commit -m x'", COMMIT],
    // a variable in front may be empty, its default may be the command
    ["${x}git commit -m x", COMMIT],
    ["$x git commit -m x", COMMIT],
    ["$(true) git commit -m x", COMMIT],
    ["${x:-git commit} -m x", COMMIT],
    ["${GIT:-git} commit -m x", COMMIT],
    ["${x=git commit -m x}", COMMIT],
    // a quote that never closes hides nothing
    ["echo it's; git commit -m x", COMMIT],
    ["echo \"oops; git commit -m x", COMMIT],
    ["cat <<EOF\ngit commit -m x\n", COMMIT],
  ])("%j", (cmd, res) => {
    expect(matchesGitCommand(cmd, res)).toBe(true);
  });

  test.each([
    ["git commit -m \"it`\"s\"; git reset --hard", RESET],
    ["Write-Host 'C:\\dir\\'; git commit -m x", COMMIT],
    ["# don't\ngit commit -m 'x'", COMMIT],
    ["<# don't #> git commit -m 'x'", COMMIT],
    ["$m = @'\nit's \"\n'@\ngit commit -m $m", COMMIT],
    ["$m = @\"\n$(git commit -m x)\n\"@", COMMIT],
    ["if ($LASTEXITCODE -eq 0) {git commit -m x}", COMMIT],
    ["git -C `\n  a commit -m x", COMMIT],
    ["$r = git commit -m x", COMMIT],
    ["& git commit -m x", COMMIT],
    ["iex \"git commit -m x\"", COMMIT],
    ["Invoke-Expression -Command 'git commit -m x'", COMMIT],
    ["'git commit -m x' | iex", COMMIT],
  ])("PowerShell: %j", (cmd, res) => {
    expect(matchesGitCommand(cmd, res, PS)).toBe(true);
  });
});

describe("A — text is not a command", () => {
  test.each([
    ["git log --grep 'git commit'"],
    ["echo \"a; git commit\""],
    ["printf '%s' '\"'; echo \"then: ; git commit\""],
    ["echo 'he said \"x'; echo \"a; git commit -m y\""],
    ["# git commit -m x"],
    ["ls # then; git commit -m x"],
    ["cat > n.md <<'EOF'\nit's\n; git commit -m x\nEOF\nls"],
    ["cat > n.md <<EOF\nrun: \\$(git commit -m x)\n; git commit\nEOF"],
    ["gh issue comment 5 --body \"$(cat <<'EOF'\ndon't\ngit commit -m x\nEOF\n)\""],
    ["gh api repos/o/r/pulls --jq '.[] | select(.title | test(\"git commit\")) | .number'"],
    ["jq '.a | \"; git commit\"' f.json"],
    ["grep -rn \"it's; git commit\" ."],
    ["awk '{print $1; # git commit\n}' f"],
    ["echo \\; git commit"],
    ["node -e \"const a = 'x'; // git commit\n\""],
    ["echo 'git commit' | tee notes.txt"],
    ["echo 'git commit'; ls | bash"],
    ["echo 'git commit' | bash script.sh"],
    ["grep x <<< 'git commit -m x'"],
    ["echo ${x:-git commit}"],
    ["$EDITOR notes.txt; echo $git commit"],
  ])("%j", (cmd) => {
    expect(matchesGitCommand(cmd, COMMIT)).toBe(false);
  });

  test.each([
    ["$b = @'\nit's; git commit -m x\n'@\nWrite-Host $b"],
    ["Write-Host \"C:\\dir\\\"; Write-Host '; git commit'"],
    ["Write-Host \"say `\"; git commit`\"\""],
    ["<#\ngit commit -m x\n#> ls"],
  ])("PowerShell: %j", (cmd) => {
    expect(matchesGitCommand(cmd, COMMIT, PS)).toBe(false);
  });
});

describe("A, F — a manual PR create / merge is seen", () => {
  test.each([
    ["# don't do it by hand\ngh pr create --title 'x'"],
    ["echo 'say \"hi' && gh pr merge 5 --body \"x\""],
    ["bash -c 'gh pr merge 5'"],
    ["bash -lc \"cd x && gh pr merge 5\""],
    ["bash -ce 'gh pr merge 5'"],
    ["sh -c \"bash -c 'gh pr create'\""],
    ["cmd /c gh pr merge 5"],
    ["cmd //c \"gh pr merge 5\""],
    ["pwsh -NoProfile -Command \"gh pr merge 5\""],
    ["echo \"$(gh pr merge 5)\""],
    ["echo \"done: `gh pr merge 5`\""],
    ["url=\"$(gh pr create --fill)\""],
    ["bash <<'EOF'\ngh pr merge 5\nEOF"],
    ["cat <<EOF | sh\ngh pr merge 5\nEOF"],
    ["bash -c 'gh api -X PUT repos/o/r/pulls/5/merge'"],
    ["if true; then gh pr merge 5; fi"],
    ["timeout 60 gh pr merge 5"],
    ["gh api repos/{owner}/{repo}/pulls/5/merge -X PUT"],
    ["gh api \"repos/$O/$R/pulls/$N/merge\" -X PUT"],
    ["gh --a --b --c pr create"],
  ])("%j", (cmd) => {
    expect(isManualShipCommand(cmd)).toBe(true);
  });

  test.each([
    ["printf '%s' '\"'; echo \"then run: ; gh pr create\""],
    ["echo 'it is \"quoted'; echo \"; gh pr merge 5\""],
    ["# gh pr create"],
    ["ls # ; gh pr merge 5"],
    ["bash -c 'echo gh pr merge 5'"],
    ["bash -c \"gh pr view 5\""],
    ["echo \"$(gh pr view 5 --json title --jq '.title')\""],
    ["git commit -F - <<'EOF'\nfix: don't\n\n; gh pr merge 5\nEOF"],
    ["git commit -m \"$(cat <<'EOF'\nfix(x): it's `gh pr create`\n\ngh pr merge 5\nEOF\n)\""],
    ["cat > run.sh <<'EOF'\ngh pr merge 5\nEOF\nchmod +x run.sh"],
    ["gh pr list --json number,title --jq '.[] | \"\\(.number) \\(.title)\"'"],
    ["gh api graphql -f query='{ repository { pullRequest(number:5){ merged } } }'"],
    ["gh pr checks 5; gh run watch"],
    ["python3 -c \"print('; gh pr merge 5')\""],
    ["ssh host 'gh pr merge 5'"],
  ])("not: %j", (cmd) => {
    expect(isManualShipCommand(cmd)).toBe(false);
  });
});

describe("A — whole-side picks", () => {
  test.each([
    ["# it's a whole side\ngit checkout --theirs a && echo 'done'"],
    ["echo '\"' && git merge -X ours b"],
    ["bash -c 'git checkout --ours a'"],
    ["git checkout \"--ours\" a"],
  ])("seen: %j", (cmd) => expect(takesWholeSide(cmd)).toBe(true));
  test.each([
    ["echo '\"'; echo \"; git checkout --theirs a\""],
    ["git commit -m \"never git checkout --theirs\""],
    ["git merge -m '--ours' feat/x"],
    ["git checkout main -- a"],
  ])("not: %j", (cmd) => expect(takesWholeSide(cmd)).toBe(false));
});

describe("A — issue writes and their marker", () => {
  const marks = (cmd) => findIssueWrites(cmd).map((w) => w.marked);
  test.each([
    ["# don't\ngh issue create --title 'x'", [false]],
    ["gh issue create --title \"it's\" # via auto-issue", [true]],
    ["gh issue create --body-file - <<'EOF' # via auto-issue\nit's\nEOF", [false]],
    ["url=$(gh issue create --title x) # via auto-issue", [true]],
    ["url=\"$(gh issue create --title x)\"  # via auto-issue\necho $url", [true]],
    ["gh issue create -t x # via auto-issue\ngh issue create -t y", [true, false]],
    ["gh issue create -t '# via auto-issue'", [false]],
    ["gh issue create -t x; ls # via auto-issue", [false]],
    ["gh issue create --title \"$(cat t)\" --body \"$(cat <<'EOF'\n# via auto-issue\nEOF\n)\"", [false]],
    ["echo '\"'; echo \"; gh issue create\"", []],
  ])("%j -> %j", (cmd, want) => expect(marks(cmd)).toEqual(want));
});

describe("B — the colleague rights", () => {
  const cwd = "/srv/proj";
  test.each([
    ["# it's stale\ngit push -f origin feat/x"],
    ["# don't keep it\nrm -rf src"],
    ["echo \\'; rm -rf src; echo \\'"],
    ["cat <<EOF\n$(rm -rf src)\nEOF"],
    ["cat <<EOF\nit's `rm -rf src`\nEOF"],
    ["bash <<'EOF'\nrm -rf src\nEOF"],
    ["sh -s <<EOF\ngit push --force\nEOF"],
    ["cat <<'EOF' | bash\ngit push --force\nEOF"],
    ["echo \"$(git push --force)\""],
    ["echo \"`rm -rf src`\""],
    ["x=\"$(bash -c 'rm -rf src')\""],
    ["if true; then rm -rf src; fi"],
    ["for d in a b; do rm -rf $d; done"],
    ["git -P push -f"],
    ["git --namespace x push -f"],
    ["git --config-env a.b=C push -f"],
    ["timeout 5 git push -f"],
    ["find . -name x | xargs -n 1 rm -rf"],
    ["git push origin \"+feat/x\""],
    ["{ rm -rf src; }"],
    ["rm \\\n  -rf src"],
    ["echo it's; rm -rf src"],
    ["git push -f 2>&1 | tail -3"],
    ["bash -ce 'rm -rf src'"],
    ["rm -rf /tmp/{a,../srv/x}"],
    ["rm -rf {/tmp/a,/home/u}"],
    ["rm -rf /tmp/{a,/home/u}"],
    ["rm -rf /tmp/.*/srv"],
    ["rm -rf /tmp/.?/srv"],
    ["rm -rf /t*/x"],
    ["echo 'rm -rf src' | bash"],
    ["$SUDO rm -rf src"],
  ])("denied: %j", (cmd) => expect(destructiveReason(cmd, cwd)).toBeTruthy());

  test.each([
    ["# don't\nrm -r -fo src"],
    ["<# don't #> Remove-Item -Recurse src"],
    ["Write-Host 'C:\\'; Remove-Item -Recurse src"],
    ["Write-Host \"$(Remove-Item -Recurse src)\""],
  ])("PowerShell, denied: %j", (cmd) => expect(destructiveReason(cmd, cwd, PS)).toBeTruthy());

  test.each([
    ["git commit -F - <<'EOF'\ndocs: say it's off\n\ngit push --force\nrm -rf src\nEOF"],
    ["git commit -m \"$(cat <<'EOF'\nfix: don't\n\ngit push --force is denied\n(rm -rf src)\nEOF\n)\""],
    ["cat > notes.md <<EOF\ngit push --force\nEOF"],
    ["# git push --force"],
    ["git status # ; rm -rf src"],
    ["echo '\"'; echo \"; git push --force\""],
    ["gh pr comment 5 --body \"never git push --force; rm -rf src\""],
    ["gh api repos/o/r/issues/5/comments -f body='it is; rm -rf src'"],
    ["jq -r '.[] | select(.x == \"a\") | .y' f.json"],
    ["grep -rn 'rm -rf' src | head"],
    ["git push -u origin feat/x 2>&1 | tail -3"],
    ["git push origin feat/x && gh pr create --fill"],
    ["rm -rf \"/tmp/a b\" && ls"],
    ["rm -rf /tmp/x/* /tmp/x/.[!.]* /tmp/x/.??*"],
    ["cd \"C:\\Users\\me\\proj\" && git push origin feat/x"],
    ["git log --format='%h %s' -n 5"],
    ["node -e \"console.log('rm -rf src')\""],
  ])("free: %j", (cmd) => expect(destructiveReason(cmd, cwd)).toBeNull());

  test.each([
    ["$b = @'\ndon't git push --force\nrm -r src\n'@\ngit commit -m $b"],
    ["Get-ChildItem C:\\proj | Where-Object { $_.Name -like '*.log' } | Select-Object -First 5"],
    ["Set-Location 'C:\\my proj'; git push origin feat/x"],
  ])("PowerShell, free: %j", (cmd) => expect(destructiveReason(cmd, cwd, PS)).toBeNull());
});

describe("B — starting the promote workflow is a promote", () => {
  test.each([
    ["gh workflow run 12345678 -f to=stable"],
    ["gh workflow run 12345678"],
    ["gh workflow run -f version=1.2.3 promote-tag.yml"],
    ["gh workflow run 'Promote tag'"],
    ["gh workflow run release.yml -f to=beta"],
    ["gh workflow run release.yml --raw-field=to=stable"],
    ["gh workflow run $W"],
    ["gh -R o/r workflow run promote-tag.yml"],
    ["gh --repo o/r workflow run promote-tag.yml"],
    ["gh workflow --repo=o/r run promote-tag.yml"],
    ["gh -R o/r release create v1.2.3"],
    ["gh release -R o/r delete v1.2.3"],
    ["gh -R o/r repo delete o/r"],
    ["gh api -X POST repos/o/r/actions/workflows/12345678/dispatches"],
    ["gh api repos/o/r/actions/workflows/promote%2Dtag.yml/dispatches -f ref=main"],
    ["gh api repos/o/r/actions/workflows/ci.yml/dispatches -f 'inputs[to]=stable'"],
    ["curl -X POST https://api.github.com/repos/o/r/actions/workflows/promote-tag.yml/dispatches -d @x.json"],
    ["curl -d '{\"ref\":\"main\",\"inputs\":{\"to\": \"beta\"}}' \"https://api.github.com/repos/o/r/actions/workflows/ci.yml/dispatches\""],
    ["curl https://api.github.com/repos/o/r/actions/workflows/99/dispatches"],
    ["curl https://api.github.com/repos/o/r/actions/workflows/$ID/dispatches"],
    ["wget --post-data=x https://api.github.com/repos/o/r/actions/workflows/99/dispatches"],
  ])("denied: %j", (cmd) => expect(destructiveReason(cmd, "/srv/proj")).toBeTruthy());

  test("PowerShell clients", () => {
    const url = "https://api.github.com/repos/o/r/actions/workflows";
    for (const c of [`Invoke-RestMethod -Method Post -Uri "${url}/promote-tag.yml/dispatches"`, `irm ${url}/7/dispatches`]) expect(destructiveReason(c, "/srv/proj", PS), c).toBeTruthy();
  });

  test.each([
    ["gh workflow run ci.yml"],
    ["gh workflow run ci.yml -f target=stable"],
    ["gh workflow run ci.yml -r main -f goto=beta"],
    ["gh -R o/r workflow list"],
    ["gh -R o/r workflow view promote-tag.yml"],
    ["gh run rerun 12345678"],
    ["gh api repos/o/r/actions/workflows/12345678/runs"],
    ["gh api repos/o/r/actions/workflows/ci.yml/dispatches -f ref=main"],
    ["curl -s https://api.github.com/repos/o/r/actions/workflows/promote-tag.yml"],
    ["gh pr create --body 'run gh workflow run promote-tag.yml'"],
    ["gh pr merge 5 -R o/r --squash"],
  ])("free: %j", (cmd) => expect(destructiveReason(cmd, "/srv/proj")).toBeNull());

  test("the GitHub MCP tool", () => {
    const tool = "mcp__github__actions_run_trigger";
    const run = (input, name = tool) => workflowToolReason(name, input);
    expect(run({ method: "run_workflow", workflow_id: "promote-tag.yml" })).toBeTruthy();
    expect(run({ method: "run_workflow", workflow_id: 123 })).toBeTruthy();
    expect(run({ method: "run_workflow", workflow_id: "ci.yml", inputs: { to: "stable" } })).toBeTruthy();
    expect(run({ workflow_id: "promote-tag.yml" }, "mcp__plugin_github_github__run_workflow")).toBeTruthy();
    expect(run({ method: "run_workflow" })).toBeTruthy();
    expect(run({ method: "run_workflow", workflow_id: "ci.yml", inputs: { target: "beta" } })).toBeNull();
    expect(run({ method: "cancel_workflow_run", run_id: 5 })).toBeNull();
    expect(run({ workflow_id: "promote-tag.yml" }, "mcp__github__get_workflow")).toBeNull();
  });
});

describe("cost — a hook runs on every call", () => {
  const big = (piece) => piece.repeat(Math.ceil(200_000 / piece.length));
  test.each([
    ["blank lines", big("\n")], ["assignments", big("a=1;")], ["open quotes", big("it's ")], ["open double quotes", big("\"$(")],
    ["open substitutions", big("$(")], ["open braces", big("\"${")], ["backticks", big("`'` ")], ["separators", big(";|&")],
    ["here-doc openers", big("cat <<X\n")], ["small here-docs", big("cat <<EOF\n$(\nEOF\n")], ["open substitutions in a here-doc", `cat <<EOF\n${big("$( ")}\nEOF\n`],
    ["gh flags", `gh ${big("--a ")}`], ["git calls", big("git -C x status;")], ["issue writes", big("gh issue create -t x # y\n")],
    ["a long commit message", `git commit -F - <<'EOF'\n${big("it's a \"line\" of `text` $(x); git push -f\n")}EOF\n`],
  ])("200 KB of %s is read in linear time", (_name, cmd) => {
    for (const opts of [{ shell: "bash" }, PS]) {
      const from = performance.now();
      matchesGitCommand(cmd, RESET, opts);
      isManualShipCommand(cmd, opts);
      findIssueWrites(cmd, opts);
      destructiveReason(cmd, "/srv/proj", opts);
      // about 1 s on a slow machine; a quadratic scan needs minutes
      expect(performance.now() - from).toBeLessThan(15_000);
    }
  }, 60_000);
});
