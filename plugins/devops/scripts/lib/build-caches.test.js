import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { measureTree, cacheKeepReason, clearCache } = require("./build-caches.js");

let base;
let root;
const put = (rel, size = 10) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size)); return p; };
const measure = (dir = root) => measureTree(dir, Date.now() + 60_000);

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bcache-")));
  root = path.join(base, "wt");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "target\nnode_modules\nLibrary\n");
  put("Cargo.toml");
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

describe("measureTree", () => {
  test("names the caches beside their marker file, with their size", () => {
    fs.rmSync(path.join(root, ".git"), { recursive: true });
    put("target/debug/a", 100);
    put("web/package.json");
    put("web/node_modules/x/node_modules/y/i.js", 50);
    put("docs/target/kept", 7); // no Cargo.toml beside it
    put("dist/release.zip", 30);
    const m = measure();
    expect(m.bytes).toBe(10 + 100 + 10 + 50 + 7 + 30);
    expect(m.caches.sort((a, b) => a.bytes - b.bytes)).toEqual([{ rel: "web/node_modules", bytes: 50 }, { rel: "target", bytes: 100 }]);
  });

  test("hard links count only when all of them lie inside", () => {
    const outside = path.join(base, "store.bin");
    fs.writeFileSync(outside, Buffer.alloc(1000));
    const a = put("target/deps/a", 200);
    fs.linkSync(a, path.join(root, "target", "a-copy"));
    fs.linkSync(outside, path.join(root, "target", "from-store"));
    const before = measure();
    expect(before.caches).toEqual([{ rel: "target", bytes: 200 }]);
    fs.rmSync(outside);
    expect(measure().caches[0].bytes).toBe(1200);
  });

  test("a spent budget is no size", () => {
    expect(measureTree(root, Date.now() - 1)).toBeNull();
  });
});

describe("clearCache", () => {
  test("removes the folder and nothing else; a link inside goes as a link", () => {
    put("target/a");
    put("src/main.rs");
    const shared = path.join(base, "shared");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, "keep"), "x");
    fs.symlinkSync(shared, path.join(root, "target", "ln"), "junction");
    expect(clearCache(root, "target")).toBeNull();
    expect(fs.existsSync(path.join(root, "target"))).toBe(false);
    expect(fs.existsSync(path.join(root, "src", "main.rs"))).toBe(true);
    expect(fs.existsSync(path.join(shared, "keep"))).toBe(true);
  });

  test("a cache that is itself a link, or lies behind one, stays", () => {
    const shared = path.join(base, "shared");
    fs.mkdirSync(path.join(shared, "target"), { recursive: true });
    fs.writeFileSync(path.join(shared, "Cargo.toml"), "");
    fs.symlinkSync(path.join(shared, "target"), path.join(root, "target"), "junction");
    fs.symlinkSync(shared, path.join(root, "sub"), "junction");
    expect(clearCache(root, "target")).toBe("link");
    expect(clearCache(root, "sub/target")).toBe("link");
    expect(measure().caches).toEqual([]);
    expect(fs.existsSync(path.join(shared, "target"))).toBe(true);
  });

  test("tracked files, another checkout, a fresh build and a foreign path stay", () => {
    put("target/a");
    expect(cacheKeepReason(root, "target", { idleMs: 60_000 })).toBe("recently-written");
    expect(cacheKeepReason(root, "target", { checkouts: [path.join(root, "target", "wt2")] })).toBe("holds-a-checkout");
    expect(cacheKeepReason(root, "../wt/target")).toBe("not-a-cache");
    expect(cacheKeepReason(root, "dist")).toBe("not-a-cache");
    expect(cacheKeepReason(root, "node_modules")).toBe("gone");
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "");
    expect(cacheKeepReason(root, "target")).toBe("not-ignored");
    execFileSync("git", ["add", "-f", "target/a"], { cwd: root });
    expect(clearCache(root, "target")).toBe("tracked-files");
    expect(fs.existsSync(path.join(root, "target", "a"))).toBe(true);
  });

  test("a worktree or clone inside the checkout owns its caches", () => {
    const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, stdio: "ignore" });
    git(root, "commit", "-q", "--allow-empty", "-m", "x");
    git(root, "worktree", "add", "-q", path.join(root, "wts", "inner"), "-b", "inner");
    fs.mkdirSync(path.join(root, "vendor", "x"), { recursive: true });
    git(path.join(root, "vendor", "x"), "init", "-q");
    for (const at of ["wts/inner", "vendor/x"]) { put(`${at}/package.json`, 1); put(`${at}/node_modules/a.js`, 100); }
    put("web/package.json", 1);
    put("web/node_modules/a.js", 5);
    const m = measure();
    expect(m.caches).toEqual([{ rel: "web/node_modules", bytes: 5 }]);
    expect(m.bytes).toBeGreaterThanOrEqual(101); // the clone's files are this checkout's
    expect(m.bytes - measureTree(path.join(root, "vendor"), Date.now() + 60_000).bytes - measureTree(path.join(root, ".git"), Date.now() + 60_000).bytes).toBe(10 + 1 + 5);
    for (const at of ["wts/inner", "vendor/x"]) {
      expect(clearCache(root, `${at}/node_modules`)).toBe("holds-a-checkout");
      expect(fs.existsSync(path.join(root, at, "node_modules", "a.js"))).toBe(true);
    }
  });

  test("a folder an interrupted check left renamed is found and removed", () => {
    put("web/package.json", 1);
    put("web/node_modules.devops-probe/a.js", 5);
    expect(measure().caches).toEqual([{ rel: "web/node_modules.devops-probe", bytes: 5 }]);
    expect(clearCache(root, "web/node_modules.devops-probe")).toBeNull();
    expect(fs.existsSync(path.join(root, "web", "node_modules.devops-probe"))).toBe(false);
    expect(fs.existsSync(path.join(root, "web", "package.json"))).toBe(true);
  });

  test.runIf(process.platform === "win32")("a folder a process stands in stays", () => {
    put("target/a");
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.stdout.write('up');setTimeout(()=>{},20000)"], { cwd: path.join(root, "target"), stdio: ["ignore", "pipe", "ignore"] });
    return new Promise((resolve) => { child.stdout.once("data", resolve); }).then(() => {
      expect(clearCache(root, "target")).toBe("in-use");
      expect(fs.existsSync(path.join(root, "target", "a"))).toBe(true);
    }).finally(() => new Promise((resolve) => { child.once("exit", resolve); child.kill(); }));
  });
});
