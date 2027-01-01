import { afterEach, beforeEach, describe, test, expect } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// No YAML parser is a dependency of the plugin: the structure that matters is
// read from the indentation of the top-level blocks and the step text.
const text = readFileSync(fileURLToPath(new URL("../../../templates/tag-on-version.yml", import.meta.url)), "utf8");
const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

/** The indented body of a top-level `key:` block. */
function block(key) {
  const m = code.match(new RegExp(`^${key}:[^\n]*\n((?:[ \t]+[^\n]*\n|\n)*)`, "m"));
  return m ? m[1] : null;
}

describe("templates/tag-on-version.yml (#1212)", () => {
  test("triggers on a push to main", () => {
    expect(block("on")).toMatch(/^ {2}push:\n {4}branches: \[main\]/m);
  });

  test("the job may write contents (the tag) and start workflows, nothing else", () => {
    expect(block("permissions").trim().split("\n").map((l) => l.replace(/#.*/, "").trim())).toEqual(["contents: write", "actions: write"]);
  });

  test("creates the tag only when it is missing; a failed check is not a missing tag", () => {
    const guard = code.indexOf("git ls-remote --exit-code --tags");
    expect(guard).toBeGreaterThan(-1);
    expect(code.indexOf("exit 0", guard)).toBeLessThan(code.indexOf("git tag -a", guard));
    // exit 2 = no match; any other status must stop before tagging
    expect(code).toMatch(/"\$STATUS" -ne 2\s*\]; then\s*\n[^\n]*::error::[^\n]*\n\s*exit 1/);
    expect(code.indexOf('-ne 2')).toBeLessThan(code.indexOf("git tag -a"));
    expect(code).toMatch(/git push origin "refs\/tags\/\$\{TAG\}"/);
  });

  test("the prefix is a literal in the file, not a workflow input (push has no inputs)", () => {
    expect(code).not.toMatch(/inputs\./);
    expect(code).toMatch(/^ {2}TAG_PREFIX: ""$/m);
    expect(code).toMatch(/^ {2}VERSION_FILE: "package\.json"$/m);
  });

  test("version and prefix are validated before use", () => {
    expect(code).toMatch(/grep -Eq '\^\[0-9\]\+\\.\[0-9\]\+\\.\[0-9\]\+\$'/);
    expect(code).toMatch(/grep -Eq '\^\(\[a-z\]\+\/\)\?\$'/);
    expect(code.indexOf("TAG_PREFIX must be")).toBeLessThan(code.indexOf('TAG="'));
  });

  test("no ${{ }} expression is interpolated into a shell script; values come through env", () => {
    const runs = [...code.matchAll(/run: \|\n((?: {10}[^\n]*\n|\n)+)/g)].map((m) => m[1]);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(r).not.toMatch(/\$\{\{/);
    expect(code).toMatch(/env:\n\s+VERSION: \$\{\{ steps\.version\.outputs\.version \}\}/);
  });

  test("runs for main only, also on a manual dispatch", () => {
    expect(code).toMatch(/if: github\.ref == 'refs\/heads\/main'/);
  });

  test("the tag message carries the channel", () => {
    expect(code).toMatch(/-m "\{\\"version\\":\\"\$\{VERSION\}\\",\\"channel\\":\\"\$\{CHANNEL\}\\"\}"/);
    expect(code).toMatch(/CHANNEL="\$\{CHANNEL:-stable\}"/);
  });

  test("the trigger check is the one of promote-tag.yml, and this repo runs the template", () => {
    const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replaceAll("\r\n", "\n");
    const helper = (s) => s.slice(s.indexOf("          # Workflows that start on one"), s.indexOf("\n          JS\n"));
    expect(helper(text.replaceAll("\r\n", "\n"))).toBe(helper(read("../../../templates/promote-tag.yml")));
    expect(helper(text).length).toBeGreaterThan(1000);
    const literal = (s) => s.replace(/^ {2}(TAG_PREFIX|VERSION_FILE): .*$/gm, "");
    expect(literal(read("../../../../../.github/workflows/tag-on-version.yml"))).toBe(literal(text.replaceAll("\r\n", "\n")));
  });

  test("documents the GITHUB_TOKEN limit", () => {
    expect(text).toMatch(/GITHUB_TOKEN[^\n]*does NOT trigger other\s+# workflows/);
  });
});

// The real script against a real bare remote, with a stand-in for `gh`.
describe.skipIf(process.platform === "win32")("tag-on-version.yml script", { timeout: 60_000 }, () => {
  const all = text.replaceAll("\r\n", "\n");
  const script = all.slice(all.lastIndexOf("run: |\n") + 7).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  const BUILD = "on:\n  push:\n    tags: ['v*']\n";
  let dir, work;
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const remote = (name) => git("ls-remote", "--tags", "origin", `refs/tags/${name}^{}`).split("\t")[0];
  const run = (env = {}) => spawnSync("bash", ["-e", "-c", script], {
    cwd: work, encoding: "utf8",
    env: { ...process.env, VERSION: "1.2.0", TAG_PREFIX: "", VERSION_FILE: "package.json", GITHUB_SHA: git("rev-parse", "HEAD"), GITHUB_REF_NAME: "main", GITHUB_RUN_ATTEMPT: "1", GITHUB_EVENT_NAME: "push", GH_TOKEN: "x", GH_LOG: join(dir, "gh"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, ...env },
  });
  const started = () => (existsSync(join(dir, "gh")) ? readFileSync(join(dir, "gh"), "utf8").trim() : "");
  const setUp = (release) => {
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    writeFileSync(join(work, "package.json"), '{\n  "version": "1.2.0"\n}\n');
    if (release) writeFileSync(join(work, ".github/workflows/release.yml"), release);
    git("add", "-A"); git("commit", "-q", "-m", "v1.2.0"); git("push", "-q", "-u", "origin", "main");
    return git("rev-parse", "HEAD");
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tagonv-"));
    work = join(dir, "work");
    mkdirSync(join(dir, "bin")); mkdirSync(work);
    writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash
if [ "$1 $2" = "run list" ]; then
  if [ -f "$GH_LOG" ]; then echo "[{\\"status\\":\\"completed\\",\\"conclusion\\":\\"$GH_CONCLUSION\\"}]"; else echo "[]"; fi | jq "\${@: -1}"; exit 0
fi
[ -z "$GH_REFUSE" ] || exit 1
echo "$*" >> "$GH_LOG"
`);
    chmodSync(join(dir, "bin", "gh"), 0o755);
    execFileSync("git", ["init", "-q", "--bare", join(dir, "origin.git")]);
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", join(dir, "origin.git"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("no workflow waits for the tag: the tag is set, nothing is started, a repeat does nothing", () => {
    const sha = setUp();
    const r = run();
    expect(r.stderr).not.toMatch(/::error::/);
    expect(r.status).toBe(0);
    expect(remote("v1.2.0")).toBe(sha);
    expect(run().stdout).toMatch(/nothing to do/);
    expect(started()).toBe("");
  });

  // Run 52582944352 (2026-12-29): the ship's own tag arrived between the check and the push, the run went red.
  test("the ship set the same tag in the meantime: green; on another commit: an error", () => {
    const sha = setUp();
    const racer = (commit) => {
      const hook = join(work, ".git/hooks/pre-push");
      mkdirSync(join(work, ".git/hooks"), { recursive: true });
      writeFileSync(hook, `#!/bin/bash\ngit -C "${join(dir, "origin.git")}" -c user.name=s -c user.email=s@s tag -a -m x v1.2.0 ${commit}\n`);
      chmodSync(hook, 0o755);
    };
    racer(sha);
    const r = run();
    expect(r.stdout).toMatch(/set by the ship in the meantime/);
    expect(r.status).toBe(0);
    execFileSync("git", ["-C", join(dir, "origin.git"), "tag", "-d", "v1.2.0"]);
    git("tag", "-d", "v1.2.0");
    writeFileSync(join(work, "other.txt"), "x");
    git("add", "-A"); git("commit", "-q", "-m", "other"); rmSync(join(work, ".git/hooks/pre-push"));
    git("push", "-q", "origin", "main");
    racer(git("rev-parse", "HEAD"));
    const bad = run();
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/::error::Could not set v1\.2\.0/);
  });

  test("a build on v* tags is started on the tag; with alpha/ it is left alone", () => {
    const sha = setUp(`${BUILD}  workflow_dispatch:\n`);
    expect(run({ TAG_PREFIX: "alpha/" }).status).toBe(0);
    expect(started()).toBe("");
    expect(run().status).toBe(0);
    expect(remote("v1.2.0")).toBe(sha);
    expect(started()).toBe("workflow run release.yml --ref v1.2.0");
  });

  test("one that cannot be started: no tag, a clear error", () => {
    setUp(BUILD);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/::error::release\.yml starts on v1\.2\.0.*workflow_dispatch/);
    expect(remote("v1.2.0")).toBe("");
  });

  test("a start that failed is made up for by a repeated run", () => {
    setUp(`${BUILD}  workflow_dispatch:\n`);
    expect(run({ GH_REFUSE: "1" }).status).not.toBe(0);
    expect(run().stdout).toMatch(/nothing to do/);
    const once = "workflow run release.yml --ref v1.2.0";
    expect(run({ GITHUB_RUN_ATTEMPT: "2" }).status).toBe(0);
    expect(started()).toBe(once);
    expect(run({ GITHUB_RUN_ATTEMPT: "2", GH_CONCLUSION: "success" }).stdout).toMatch(/runs or ran/);
    expect(started()).toBe(once);
    expect(run({ GITHUB_RUN_ATTEMPT: "2", GH_CONCLUSION: "failure" }).status).toBe(0);
    expect(started()).toBe(`${once}\n${once}`);
  });
});
