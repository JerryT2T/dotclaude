import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(__dirname, "pre.tokens.guard.js");

// Isolate ~/.claude from the machine running the tests (same idiom as the
// other pre.tokens.guard.*.test.js files).
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tokguard-big-home-"));
fs.mkdirSync(path.join(HOME_DIR, ".claude"), { recursive: true });

const dirs = [];
afterAll(() => { for (const d of [HOME_DIR, ...dirs]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

/** Temp project on max_20: 200K context, 10 % threshold = 20K tokens. */
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokguard-big-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  fs.writeFileSync(path.join(dir, ".claude", "token-config.json"), JSON.stringify({
    plan: "max_20", estimatedLimitTokens: 999999, confirmThresholdPct: 0.1, tokensPerByte: 0.25, expensiveFiles: [],
  }));
  return dir;
}

function runRead(dir, sid, filePath, extra = {}) {
  // A loaded machine can fail to start the child at all (status null): that
  // is harness pressure, not a verdict — retry, but never a child that ran.
  for (let attempt = 0; ; attempt++) {
    const tmp = path.join(dir, ".tmp");
    const res = spawnSync(process.execPath, [HOOK], {
      cwd: dir,
      input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: filePath, ...extra }, session_id: sid }),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: HOME_DIR, USERPROFILE: HOME_DIR,
        TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      },
    });
    if (res.status !== null || attempt >= 3) {
      if (res.status === null) throw new Error(`hook never started after ${attempt + 1} attempts: ${res.error}`);
      return { status: res.status, stderr: res.stderr || "" };
    }
  }
}

const blocked = (r) => r.status === 2 && /HIGH TOKEN COST/.test(r.stderr);


describe("pre.tokens.guard — a big text file is not read whole", () => {
  const big = (dir, name) => { const f = path.join(dir, name); fs.writeFileSync(f, "line of text\n".repeat(25000)); return f; };

  test("a 300 KB text Read without limit/offset is blocked even under the plan threshold, and the identical retry releases it", () => {
    const dir = project();
    const f = big(dir, "big.log");
    expect(fs.statSync(f).size).toBeGreaterThan(256 * 1024);
    expect(blocked(runRead(dir, "big-1", f))).toBe(true);
    expect(runRead(dir, "big-1", f).status).toBe(0);
  });

  test("the same file with limit or with offset goes through", () => {
    const dir = project();
    const f = big(dir, "big.log");
    expect(runRead(dir, "big-2", f, { limit: 200 }).status).toBe(0);
    expect(runRead(dir, "big-3", f, { offset: 100 }).status).toBe(0);
  });

  test("a 100 KB text file and a big notebook / PDF go through", () => {
    const dir = project();
    const small = path.join(dir, "small.txt");
    fs.writeFileSync(small, "x".repeat(100 * 1024));
    expect(runRead(dir, "big-4", small).status).toBe(0);
    for (const n of ["nb.ipynb", "doc.pdf"]) {
      const f = path.join(dir, n);
      fs.writeFileSync(f, "y".repeat(300 * 1024));
      expect(runRead(dir, "big-5-" + n, f).status).toBe(0);
    }
  });
});
