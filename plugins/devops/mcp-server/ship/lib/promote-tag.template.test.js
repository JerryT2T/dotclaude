import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tagTrigger } from "./tag-triggers.js";

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replaceAll("\r\n", "\n");
const text = read("../../../templates/promote-tag.yml");
const script = text.slice(text.lastIndexOf("run: |\n") + 7).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");

describe("templates/promote-tag.yml", () => {
  test("this repo runs the template unchanged", () => {
    expect(read("../../../../../.github/workflows/promote-tag.yml")).toBe(text);
  });

  test("manual start only, default branch only, may write contents and start workflows, nothing else", () => {
    expect(text).toMatch(/^on:\n {2}workflow_dispatch:\n {4}inputs:/m);
    expect(text).not.toMatch(/^ {2}(push|pull_request|schedule):/m);
    expect(text).toMatch(/if: github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
    expect(text).toMatch(/^permissions:\n {2}contents: write\n {2}actions: write[^\n]*\n\n/m);
  });

  test("the trigger check is the one of tag-triggers.js", () => {
    const copy = script.slice(script.indexOf("function tagTrigger"), script.indexOf("const [sha, branch"));
    expect(read("./tag-triggers.js")).toContain(`export ${copy}`);
    expect(copy).toMatch(/return \{ starts, manual, release \};\n\}\n$/);
  });

  test("this repo's release workflow can be started on the tag", () => {
    expect(tagTrigger(read("../../../../../.github/workflows/release.yml"), "v1.2.3")).toEqual({ starts: true, manual: true, release: true });
  });

  test("no expression reaches the shell script", () => {
    expect(script).not.toMatch(/\$\{\{/);
  });
});

// The real script against a real bare remote, with a stand-in for `gh`.
// Each run is some twenty git processes: more than the default 5 s on a loaded machine.
describe.skipIf(process.platform === "win32")("promote-tag.yml script", { timeout: 60_000 }, () => {
  let dir, work, sha;
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const tag = (name, at = sha) => { git("tag", "-a", name, at, "-m", "x"); git("push", "-q", "origin", `refs/tags/${name}`); };
  const commit = (files) => { for (const [f, t] of Object.entries(files)) writeFileSync(join(work, f), t); git("add", "-A"); git("commit", "-q", "-m", "c"); return git("rev-parse", "HEAD"); };
  const remote = (name) => git("ls-remote", "--tags", "origin", `refs/tags/${name}^{}`).split("\t")[0];
  const run = (VERSION, FROM, TO) => spawnSync("bash", ["-e", "-c", script], {
    cwd: work, encoding: "utf8",
    env: { ...process.env, VERSION, FROM, TO, BRANCH: "main", GH_TOKEN: "x", GH_LOG: join(dir, "gh"), PATH: `${join(dir, "bin")}:${process.env.PATH}` },
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "promote-"));
    work = join(dir, "work");
    mkdirSync(join(dir, "bin"));
    mkdirSync(work);
    writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash
if [ "$1 $2" = "run list" ]; then
  state='"completed","conclusion":"success"'; [ ! -f "$GH_LOG.state" ] || state="$(cat "$GH_LOG.state")"
  grep "workflow run $4 --ref $6\$" "$GH_LOG.runs" 2>/dev/null | sed "s/.*/{\\"databaseId\\":1,\\"status\\":STATE}/" | while IFS= read -r l; do printf '%s\\n' "\${l/STATE/$state}"; done | jq -s "\${@: -1}"; exit 0
fi
if [ "$1 $2" = "workflow run" ]; then [ ! -f "$GH_LOG.refuse" ] || exit 1; echo "$*" >> "$GH_LOG.runs"; exit 0; fi
if [ "$2" = view ]; then [ -f "$GH_LOG" ]; exit; fi
echo "$*" > "$GH_LOG"; cat "\${@: -1}" >> "$GH_LOG"
`);
    chmodSync(join(dir, "bin", "gh"), 0o755);
    execFileSync("git", ["init", "-q", "--bare", join(dir, "origin.git")]);
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", join(dir, "origin.git"));
    sha = commit({ "CHANGELOG.md": "# Log\n\n## [1.2.0] - x\n\n### Added\n- new thing\n\n## [1.1.0]\n- old\n" });
    git("push", "-q", "-u", "origin", "main");
    tag("alpha/v1.2.0");
    commit({ "later.txt": "x" }); // main moves on: the promotion must not follow it
    git("push", "-q", "origin", "main");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("alpha to beta tags the shipped commit, and a repeat changes nothing", () => {
    expect(run("1.2.0", "alpha", "beta").status).toBe(0);
    expect(remote("beta/v1.2.0")).toBe(sha);
    expect(git("tag", "-l", "--format=%(contents:subject)", "beta/v1.2.0")).toBe('{"from":"alpha","to":"beta","version":"1.2.0"}');
    expect(run("1.2.0", "alpha", "beta").stdout).toMatch(/already exists/);
    expect(existsSync(join(dir, "gh"))).toBe(false);
  });

  test("alpha to stable: beta, stable, bare tag and the release with its changelog notes", () => {
    const r = run("1.2.0", "alpha", "stable");
    expect(r.stderr).not.toMatch(/::error::/);
    expect(r.status).toBe(0);
    for (const t of ["beta/v1.2.0", "stable/v1.2.0", "v1.2.0"]) expect(remote(t)).toBe(sha);
    const gh = readFileSync(join(dir, "gh"), "utf8");
    expect(gh).toMatch(/^release create v1\.2\.0 --verify-tag/);
    expect(gh).toMatch(/- new thing/);
    expect(gh).not.toMatch(/- old/);
    expect(run("1.2.0", "alpha", "stable").status).toBe(0);
  });

  test("a newer beta stays; 1.10 counts as newer than 1.2", () => {
    tag("beta/v1.10.0");
    expect(run("1.2.0", "alpha", "beta").stderr).toMatch(/beta is already at v1\.10\.0/);
    expect(run("1.2.0", "alpha", "stable").status).toBe(0);
    expect(remote("beta/v1.2.0")).toBe("");
    expect(remote("stable/v1.2.0")).toBe(sha);
  });

  test("refusals write nothing", () => {
    expect(run("9.9.9", "alpha", "beta").stderr).toMatch(/does not exist/);
    expect(run("1.2.0; id", "alpha", "beta").stderr).toMatch(/not x\.y\.z/);
    expect(run("1.2.0", "beta", "beta").stderr).toMatch(/Invalid promotion/);
    git("checkout", "-q", "-b", "side");
    tag("alpha/v1.3.0", commit({ "side.txt": "x" }));
    expect(run("1.3.0", "alpha", "beta").stderr).toMatch(/is not on main/);
    tag("v1.2.0", git("rev-parse", "side"));
    const r = run("1.2.0", "alpha", "stable");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/immutable/);
    git("remote", "set-url", "origin", join(dir, "gone.git"));
    expect(run("1.2.0", "alpha", "beta").stderr).toMatch(/Could not read/);
  });

  test("a bare tag on another commit is found before beta and stable are set", () => {
    git("tag", "-a", "v1.2.0", "main", "-m", "x");
    git("push", "-q", "origin", "refs/tags/v1.2.0");
    const r = run("1.2.0", "alpha", "stable");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/v1\.2\.0 already exists on .*immutable/);
    for (const t of ["beta/v1.2.0", "stable/v1.2.0"]) expect(remote(t)).toBe("");
  });

  describe("a workflow of the repo waits for the version tag", () => {
    const BUILD = "on:\n  push:\n    tags: ['v*']\n";
    const JOB = "jobs:\n  a:\n    steps:\n      - run: gh release create\n";
    const ship = (release) => {
      mkdirSync(join(work, ".github/workflows"), { recursive: true });
      sha = commit({ ".github/workflows/release.yml": release, ".github/workflows/ci.yml": "on:\n  push:\n", "CHANGELOG.md": "## [1.3.0]\n" });
      git("push", "-q", "origin", "main");
      tag("alpha/v1.3.0");
    };
    const runs = () => (existsSync(join(dir, "gh.runs")) ? readFileSync(join(dir, "gh.runs"), "utf8").trim().split("\n") : []);

    test("it cannot be started by hand: no tag, no release, a clear error", () => {
      ship(BUILD + JOB);
      const r = run("1.3.0", "alpha", "stable");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/::error::release\.yml starts on v1\.3\.0.*workflow_dispatch/);
      for (const t of ["beta/v1.3.0", "stable/v1.3.0", "v1.3.0"]) expect(remote(t)).toBe("");
      expect(existsSync(join(dir, "gh"))).toBe(false);
      expect(run("1.3.0", "alpha", "beta").status).toBe(0); // its tag starts nothing
    });

    test("it is started on the tag once and publishes the release itself", () => {
      ship(`${BUILD}  workflow_dispatch:\n${JOB}`);
      expect(run("1.3.0", "alpha", "stable").status).toBe(0);
      expect(remote("v1.3.0")).toBe(sha);
      expect(runs()).toEqual(["workflow run release.yml --ref v1.3.0"]);
      expect(existsSync(join(dir, "gh"))).toBe(false);
      expect(run("1.3.0", "alpha", "stable").stdout).toMatch(/runs or ran/);
      expect(runs()).toHaveLength(1);
    });

    test("a build that failed or was cancelled is started again, a running one is not", () => {
      ship(`${BUILD}  workflow_dispatch:\n${JOB}`);
      expect(run("1.3.0", "alpha", "stable").status).toBe(0);
      const state = (s) => { writeFileSync(join(dir, "gh.state"), s); const r = run("1.3.0", "alpha", "stable"); expect(r.stderr).not.toMatch(/::error::/); return runs().length; };
      expect(state('"in_progress","conclusion":""')).toBe(1);
      expect(state('"queued","conclusion":null')).toBe(1);
      expect(state('"completed","conclusion":"failure"')).toBe(2);
      expect(state('"completed","conclusion":"cancelled"')).toBe(3);
      expect(state('"completed","conclusion":"success"')).toBe(3);
    });

    test("a failed start fails the run, and the repeat starts it", () => {
      ship(`${BUILD}  workflow_dispatch:\n${JOB}`);
      writeFileSync(join(dir, "gh.refuse"), "");
      const r = run("1.3.0", "alpha", "stable");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/could not be started on v1\.3\.0/);
      rmSync(join(dir, "gh.refuse"));
      expect(run("1.3.0", "alpha", "stable").status).toBe(0);
      expect(runs()).toHaveLength(1);
    });

    test("one that has nothing to do with releases is started, the release is made here", () => {
      mkdirSync(join(work, ".github/workflows"), { recursive: true });
      sha = commit({ ".github/workflows/deploy.yml": `${BUILD}  workflow_dispatch:\njobs: {}\n` });
      git("push", "-q", "origin", "main");
      tag("alpha/v1.4.0");
      expect(run("1.4.0", "alpha", "stable").status).toBe(0);
      expect(runs()).toEqual(["workflow run deploy.yml --ref v1.4.0"]);
      expect(readFileSync(join(dir, "gh"), "utf8")).toMatch(/^release create v1\.4\.0/);
    });
  });
});
