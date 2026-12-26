import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

/**
 * What the protective guards read out of a shell command, per class of misread:
 * A quotes / comments / here-docs, B the colleague rights, F wrappers and
 * substitutions. Pure matchers; the hook processes are in main-guard.*.test.js.
 */

const require = createRequire(import.meta.url);
const { isManualShipCommand, matchesGitCommand, gitCommandRe, WORD_END } = require("./ship-guard-match.js");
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
  ])("seen: %j", (cmd) => expect(takesWholeSide(cmd)).toBe(true));
  test.each([
    ["echo '\"'; echo \"; git checkout --theirs a\""],
    ["git commit -m \"never git checkout --theirs\""],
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
      // about 1 s on a slow machine; a quadratic scan needs minutes
      expect(performance.now() - from).toBeLessThan(15_000);
    }
  }, 60_000);
});
