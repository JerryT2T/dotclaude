import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./ss.tokens.scan.js", import.meta.url));
let root, home;
const put = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), data);
};
function scan() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, DEVOPS_DEFERRED_PHASE: "inline" };
  spawnSync(process.execPath, [HOOK], { cwd: root, env, input: "{}", encoding: "utf8" });
  return JSON.parse(fs.readFileSync(path.join(root, ".claude", "token-config.json"), "utf8")).expensiveFiles.map((f) => f.path);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tokens-scan-")));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "tokens-home-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
});
afterEach(() => { for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true }); });

describe("ss.tokens.scan — repos with big binaries", () => {
  test("a Unity repo lists its big scene, not 20 textures or the Library cache", () => {
    const asset = Buffer.alloc(60_000, 1);
    asset[10] = 0;
    for (let i = 0; i < 25; i++) put(`Assets/Textures/t${i}.psd`, asset);
    put("Assets/Scenes/Main.unity", "m_ObjectHideFlags: 0\n".repeat(2000));
    put("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.3.1f1\n");
    put("Library/cache.txt", "x".repeat(90_000));
    const files = scan();
    expect(files[0]).toBe("Assets/Scenes/Main.unity");
    expect(files.some((f) => /\.psd$|^Library\//.test(f))).toBe(false);
  });

  test("a virtualenv is skipped, an ordinary Library folder is not", () => {
    put("myenv/pyvenv.cfg", "home = /usr\n");
    put("myenv/lib/big.py", "x".repeat(50_000));
    put("Library/books.csv", "a,b\n".repeat(5000));
    expect(scan()).toEqual(["Library/books.csv"]);
  });
});
