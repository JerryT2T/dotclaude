import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the real hook with --force against a throwaway HOME and a local git
// "remote". Not on Windows: a version change raises a real desktop toast there.
const HOOK = path.join(__dirname, "ss.plugin.update.js");
let root, home, remote, clone, plugins;

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const registry = () => JSON.parse(fs.readFileSync(path.join(plugins, "installed_plugins.json"), "utf8")).plugins;

function release(version, channel = "stable") {
  for (const name of ["devops", "local-llm"]) {
    write(path.join(remote, "plugins", name, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
    write(path.join(remote, "plugins", name, "skills", "demo", "SKILL.md"), `# ${version}\n`);
  }
  git(remote, "add", "-A");
  git(remote, "commit", "-qm", version);
  git(remote, "tag", `${channel}/v${version}`);
}

function runHook(extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: path.join(root, "tmp"), GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), CLAUDE_PLUGIN_ROOT: path.resolve(__dirname, "..", ".."), ...extra };
  delete env.CLAUDE_CODE_REMOTE;
  return spawnSync(process.execPath, [HOOK, "--force"], { cwd: home, env, encoding: "utf8", input: "{}" });
}

/** env whose `git` runs the shell line `body(<real git>)` first. */
function gitWrapper(body) {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const file = path.join(root, "bin", "git");
  write(file, `#!/bin/sh\n${body(real)}\nexec ${real} "$@"\n`);
  fs.chmodSync(file, 0o755);
  return { PATH: `${path.dirname(file)}:${process.env.PATH}` };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plugin-update-")));
  home = path.join(root, "home");
  remote = path.join(root, "remote");
  plugins = path.join(home, ".claude", "plugins");
  clone = path.join(plugins, "marketplaces", "acme");
  fs.mkdirSync(path.join(root, "tmp"));
  fs.mkdirSync(remote);
  git(remote, "init", "-q", "-b", "main");
  release("1.0.0");
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(root, "clone", "-q", remote, clone);
  const installPath = path.join(plugins, "cache", "acme", "devops", "1.0.0");
  fs.cpSync(path.join(clone, "plugins", "devops"), installPath, { recursive: true });
  write(path.join(plugins, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "devops@acme": [{ scope: "user", installPath, version: "1.0.0" }] } }));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("ss.plugin.update --force", () => {
  test("updates the installed plugin and installs none the person never installed", () => {
    release("1.1.0");
    const r = runHook();
    expect(r.stdout).toContain("**devops**: 1.0.0 → 1.1.0");
    expect(registry()["devops@acme"][0].version).toBe("1.1.0");
    expect(Object.keys(registry())).toEqual(["devops@acme"]);
    expect(r.stdout).not.toContain("local-llm");
    expect(fs.existsSync(path.join(plugins, "cache", "acme", "local-llm"))).toBe(false);
  });

  test("a plugin switched on in the settings whose registry entry got lost comes back", () => {
    write(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "local-llm@acme": true } }));
    release("1.1.0");
    runHook();
    expect(registry()["local-llm@acme"][0].version).toBe("1.1.0");
  });

  test("a tag fetch that failed on a clone without tags never pulls the alpha tip onto a stable machine", () => {
    fs.rmSync(clone, { recursive: true, force: true });
    git(root, "clone", "-q", "--no-tags", remote, clone); // what a shallow marketplace clone looks like
    release("1.1.0", "alpha");
    const r = runHook(gitWrapper(() => `[ "$1" = fetch ] && { echo "fatal: timed out" >&2; exit 128; }`));
    expect(r.stderr).toContain("git fetch --tags failed");
    expect(registry()["devops@acme"][0].version).toBe("1.0.0");
  });

  test("a checkout cut off halfway is not built into the cache; the next run finishes it", () => {
    release("1.1.0");
    const manifest = "plugins/devops/.claude-plugin/plugin.json";
    const r = runHook(gitWrapper((real) => `[ "$1" = checkout ] && { ${real} show stable/v1.1.0:${manifest} > ${manifest}; exit 128; }`));
    expect(r.stderr).toContain("pin to stable/v1.1.0 failed");
    expect(registry()["devops@acme"][0].version).toBe("1.0.0");
    runHook();
    expect(registry()["devops@acme"][0].version).toBe("1.1.0");
    expect(fs.readFileSync(path.join(registry()["devops@acme"][0].installPath, "skills", "demo", "SKILL.md"), "utf8")).toBe("# 1.1.0\n");
  });

  test("a second run right after an update has nothing to do and says nothing", () => {
    release("1.1.0");
    runHook();
    expect(runHook().stdout).toBe("");
  });

  test("a pin file written by PowerShell (BOM) keeps its channel", () => {
    write(path.join(plugins, ".channels.json"), "\uFEFF" + JSON.stringify({ acme: "alpha" }));
    release("1.1.0", "alpha");
    runHook();
    expect(registry()["devops@acme"][0].version).toBe("1.1.0");
  });
});
