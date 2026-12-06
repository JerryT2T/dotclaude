import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const dr = require("./deferred-results.js");
const worker = require("./deferred-worker.js");

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "deferred-test-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("deferred-results store", () => {
  test("write then collect delivers once, ordered by name", () => {
    dr.write("s1", "b-hook", "B", dir);
    dr.write("s1", "a-hook", "A", dir);
    dr.write("s2", "a-hook", "OTHER", dir);
    expect(dr.collect("s1", { dir })).toEqual(["A", "B"]);
    expect(dr.collect("s1", { dir })).toEqual([]);
    expect(dr.collect("s2", { dir })).toEqual(["OTHER"]);
  });

  test("a result that arrives later is delivered later, not twice", () => {
    dr.write("s1", "a", "first", dir);
    expect(dr.collect("s1", { dir })).toEqual(["first"]);
    dr.write("s1", "b", "second", dir);
    expect(dr.collect("s1", { dir })).toEqual(["second"]);
    expect(dr.collect("s1", { dir })).toEqual([]);
  });

  test("empty output stores nothing", () => {
    expect(dr.write("s1", "a", "  \n", dir)).toBe(false);
    expect(dr.collect("s1", { dir })).toEqual([]);
  });

  test("files older than 24 h are pruned, even of a session that never prompts", () => {
    dr.write("gone", "a", "x", dir);
    const f = dr.resultFile("gone", "a", dir);
    const old = new Date(Date.now() - dr.MAX_AGE_MS - 60_000);
    fs.utimesSync(f, old, old);
    dr.collect("other", { dir });
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe("deferOrRun", () => {
  test("hands the payload to the spawner on the hook path", () => {
    const seen = [];
    delete process.env.DEVOPS_DEFERRED_PHASE;
    const r = dr.deferOrRun({ name: "n", script: "/x.js", input: JSON.stringify({ session_id: "sid9" }), spawn: (p) => seen.push(p) });
    expect(r).toBe(true);
    expect(seen[0]).toMatchObject({ name: "n", script: "/x.js", sessionId: "sid9" });
  });

  test("does not defer in the worker, inline, or when the spawn fails", () => {
    const spawn = () => { throw new Error("no"); };
    delete process.env.DEVOPS_DEFERRED_PHASE;
    expect(dr.deferOrRun({ name: "n", script: "x", inline: true, input: "", spawn })).toBe(false);
    expect(dr.deferOrRun({ name: "n", script: "x", input: "", spawn })).toBe(false);
    process.env.DEVOPS_DEFERRED_PHASE = "bg";
    try { expect(dr.deferOrRun({ name: "n", script: "x", input: "", spawn: () => {} })).toBe(false); }
    finally { delete process.env.DEVOPS_DEFERRED_PHASE; }
  });
});

describe("deferred-worker", () => {
  test("runs the script in bg phase and stores its stdout under the session", () => {
    const script = path.join(dir, "h.js");
    fs.writeFileSync(script, "process.stdout.write(process.env.DEVOPS_DEFERRED_PHASE + ':' + require('fs').readFileSync(0,'utf8'))");
    const sid = "wtest" + process.pid;
    expect(worker.run({ name: "h", script, input: "payload", sessionId: sid, cwd: dir })).toBe(true);
    expect(dr.collect(sid)).toEqual(["bg:payload"]);
  });

  test("a failing script stores nothing", () => {
    const script = path.join(dir, "f.js");
    fs.writeFileSync(script, "process.stdout.write('x'); process.exit(1)");
    const sid = "wfail" + process.pid;
    expect(worker.run({ name: "f", script, sessionId: sid, cwd: dir })).toBe(false);
    expect(dr.collect(sid)).toEqual([]);
  });
});

describe("re-check on delivery (#1299)", () => {
  const finalizer = (body) => {
    const script = path.join(dir, `fin-${Math.random().toString(36).slice(2, 8)}.js`);
    fs.writeFileSync(script, `module.exports.finalize = ${body};`);
    return script;
  };
  test("a revalidate result is what the script's finalize makes of it at collect time", () => {
    const script = finalizer("(d) => 'now:' + d.items.filter((x) => x !== 'gone').join(',')");
    dr.write("s1", "r", JSON.stringify({ revalidate: true, items: ["a", "gone", "b"] }), dir, { script });
    expect(dr.collect("s1", { dir })).toEqual(["now:a,b"]);
  });
  test("finalize returning nothing, or throwing, drops the result; never the unchecked text", () => {
    dr.write("s1", "a", JSON.stringify({ revalidate: true }), dir, { script: finalizer("() => null") });
    dr.write("s1", "b", JSON.stringify({ revalidate: true }), dir, { script: finalizer("() => { throw new Error('x'); }") });
    dr.write("s1", "c", JSON.stringify({ revalidate: true }), dir, { script: path.join(dir, "missing.js") });
    expect(dr.collect("s1", { dir })).toEqual([]);
  });
  test("plain text and JSON without revalidate pass as stored", () => {
    const script = finalizer("() => 'never'");
    dr.write("s1", "a", "plain", dir, { script });
    dr.write("s1", "b", '{"x":1}', dir, { script });
    dr.write("s1", "c", JSON.stringify({ revalidate: true }), dir);
    expect(dr.collect("s1", { dir })).toEqual(["plain", '{"x":1}', '{"revalidate":true}']);
  });
  test("the worker records the script, so its finalize runs on delivery", () => {
    const script = finalizer("(d) => 'checked:' + d.n");
    fs.appendFileSync(script, "\nif (require.main === module) process.stdout.write(JSON.stringify({ revalidate: true, n: 7 }));");
    const sid = "wfin" + process.pid;
    expect(worker.run({ name: "v", script, sessionId: sid, cwd: dir })).toBe(true);
    expect(dr.collect(sid)).toEqual(["checked:7"]);
  });
});

describe("SessionStart hooks that defer", () => {
  // sessionCwd drains stdin; a deferOrRun that reads it again gets '' outside
  // the dispatcher (no session id, wrong cwd, result never delivered).
  test("a hook that reads stdin via sessionCwd hands the payload to deferOrRun", () => {
    const ssDir = path.join(path.dirname(require.resolve("./deferred-results.js")), "..", "session-start");
    const files = fs.readdirSync(ssDir).filter((f) => /^ss\..+\.js$/.test(f) && !f.endsWith(".test.js"));
    const offenders = files.filter((f) => {
      const src = fs.readFileSync(path.join(ssDir, f), "utf8");
      if (!/sessionCwd\(/.test(src)) return false;
      const calls = src.split("deferOrRun({").slice(1).map((s) => s.slice(0, s.indexOf("})")));
      return calls.some((c) => !/\binput:/.test(c));
    });
    expect(offenders).toEqual([]);
  });
});
