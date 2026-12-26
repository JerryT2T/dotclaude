import { test, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";

// The month-end audit is a thin wrapper over claude-api-agent: it must pass
// its budget and the read-only task through, write the report only on rc 0,
// and hand any other rc back unchanged (the caller's fallback contract).

const require = createRequire(import.meta.url);
const audit = require("./api-credit-audit.js");
const safe = require("./claude-api-safe.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "api-credit-audit-"));
const home = path.join(tmp, "home");
const proj = path.join(tmp, "myrepo");
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
fs.mkdirSync(proj, { recursive: true });

function enable() {
  fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ apiCredit: { enabled: true } }));
  fs.writeFileSync(path.join(home, ".claude", "devops-api.env"), "DEVOPS_ANTHROPIC_API_KEY=sk-test\n");
}

test("switch off → the agent's rc 126, no report written", async () => {
  const rc = await audit.run([], { env: {}, home, cwd: proj, err: () => {}, out: () => {} });
  expect(rc).toBe(safe.RC.DISABLED);
  expect(fs.existsSync(path.join(home, ".claude", "devops-audits"))).toBe(false);
});

test("success → report under ~/.claude/devops-audits/<repo>-<day>.md; budget and focus reach the request", async () => {
  enable();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "- high · a.js:1 · bug" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }) };
  };
  const out = [];
  const rc = await audit.run(["--focus", "auth", "--max-usd", "3"], {
    env: {}, home, cwd: proj, now: Date.parse("2026-10-31T12:00:00Z"), fetchImpl, featureOpts: { channel: "stable" }, err: () => {}, out: (s) => out.push(s),
  });
  expect(rc).toBe(0);
  const file = path.join(home, ".claude", "devops-audits", "myrepo-2026-10-31.md");
  expect(fs.readFileSync(file, "utf8")).toContain("- high · a.js:1 · bug");
  expect(out.join("")).toContain(file);
  expect(JSON.stringify(calls[0].messages[0].content)).toMatch(/Focus especially on: auth/);
});

test("--batch with useBatch false (flag off) runs the normal agent audit and says why on stderr", async () => {
  enable();
  fs.writeFileSync(path.join(proj, "a.js"), "console.log(1)\n");
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "- low · a.js:1 · x" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }) };
  };
  const errs = [];
  const rc = await audit.run(["--batch"], {
    env: {}, home, cwd: proj, now: Date.parse("2026-11-01T12:00:00Z"), fetchImpl, featureOpts: { channel: "stable" }, err: (s) => errs.push(s), out: () => {},
  });
  expect(rc).toBe(0);
  expect(errs.join("")).toMatch(/batch skipped \(R1/);
  expect(calls.every((u) => !u.includes("/batches"))).toBe(true);
  expect(fs.readFileSync(path.join(home, ".claude", "devops-audits", "myrepo-2026-11-01.md"), "utf8")).toContain("a.js:1");
});

test("buildPacks skips secret-shaped files and groups by top-level dir", () => {
  const r = path.join(tmp, "packrepo");
  fs.mkdirSync(path.join(r, "src"), { recursive: true });
  fs.writeFileSync(path.join(r, "src", "x.js"), "x");
  fs.writeFileSync(path.join(r, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(r, "top.js"), "t");
  const packs = audit.buildPacks(r);
  expect(packs.map((p) => p.name).sort()).toEqual(["(root)", "src"]);
  expect(packs.flatMap((p) => p.files)).not.toContain(".env");
  expect(JSON.stringify(audit.packRequest(packs[0], "m", null).params.system)).toContain('"ttl":"1h"');
});

test("--batch with all rules true: packs go through the batch, no agent loop", async () => {
  enable();
  const r = path.join(tmp, "bigrepo");
  fs.mkdirSync(path.join(r, "src"), { recursive: true });
  fs.writeFileSync(path.join(r, "src", "x.js"), "x");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => b });
    if (init.method === "POST") return j({ id: "b1" });
    if (url.endsWith("/results")) return j(JSON.stringify({ custom_id: "pack-1", result: { type: "succeeded", message: { model: "m", content: [{ type: "text", text: "- high · src/x.js:1 · batch finding" }], usage: { input_tokens: 5, output_tokens: 5 } } } }));
    return j({ processing_status: "ended", results_url: "https://api.anthropic.com/v1/messages/batches/b1/results" });
  };
  // One tiny pack never passes R4: open the policy through a stubbed decide.
  const policy = require("./batch-policy.js");
  const orig = policy.decide;
  policy.decide = () => ({ useBatch: true, reason: "test", estUsd: 5, estSavingUsd: 5 });
  try {
    const rc = await audit.run(["--batch", "--root", r], {
      env: {}, home, cwd: proj, now: Date.parse("2026-11-02T12:00:00Z"), fetchImpl, featureOpts: { channel: "alpha" }, err: () => {}, out: () => {},
      batchOpts: { sleep: async () => {}, firstPollMs: 1 },
    });
    expect(rc).toBe(0);
  } finally { policy.decide = orig; }
  expect(calls.some((c) => c.endsWith("/v1/messages"))).toBe(false);
  expect(fs.readFileSync(path.join(home, ".claude", "devops-audits", "bigrepo-2026-11-02.md"), "utf8")).toContain("batch finding");
});

test("an ended batch whose results cannot be fetched is not audited (and paid) a second time", async () => {
  enable();
  const r = path.join(tmp, "lostrepo");
  fs.mkdirSync(path.join(r, "src"), { recursive: true });
  fs.writeFileSync(path.join(r, "src", "x.js"), "x\n");
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    const j = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (init.method === "POST") return j({ id: "msgbatch_lost" });
    if (url.endsWith("/results")) return j({}, false, 500);
    return j({ processing_status: "ended" });
  };
  const policy = require("./batch-policy.js");
  const real = policy.decide;
  policy.decide = () => ({ useBatch: true });
  const errs = [];
  try {
    const rc = await audit.run(["--batch", "--root", r], {
      env: {}, home, cwd: proj, now: Date.parse("2026-11-03T12:00:00Z"), fetchImpl, featureOpts: { channel: "alpha" },
      batchOpts: { sleep: async () => {}, firstPollMs: 1 }, err: (s) => errs.push(s), out: () => {},
    });
    expect(rc).toBe(0);
  } finally { policy.decide = real; }
  expect(urls.every((u) => u.includes("/batches"))).toBe(true);
  const report = fs.readFileSync(path.join(home, ".claude", "devops-audits", "lostrepo-2026-11-03.md"), "utf8");
  expect(report).toMatch(/not collected[\s\S]*--collect msgbatch_lost/);
  expect(errs.join("")).toContain("msgbatch_lost");
});

test("a re-run over the same files collects the open batch, even when the policy says no", async () => {
  enable();
  const r = path.join(tmp, "openrepo");
  fs.mkdirSync(path.join(r, "src"), { recursive: true });
  fs.writeFileSync(path.join(r, "src", "x.js"), "open batch\n");
  let up = false;
  const urls = [];
  let posts = 0;
  const fetchImpl = async (url, init) => {
    urls.push(url);
    const j = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (init.method === "POST") { posts++; return j({ id: "msgbatch_open" }); }
    if (url.endsWith("/results")) return up ? j(JSON.stringify({ custom_id: "pack-1", result: { type: "succeeded", message: { model: "m", content: [{ type: "text", text: "- low · late finding" }], usage: {} } } })) : j({}, false, 500);
    return j({ processing_status: "ended" });
  };
  const policy = require("./batch-policy.js");
  const real = policy.decide;
  const o = { env: {}, home, cwd: proj, fetchImpl, featureOpts: { channel: "alpha" }, batchOpts: { sleep: async () => {}, firstPollMs: 1 }, err: () => {}, out: () => {} };
  try {
    policy.decide = () => ({ useBatch: true, estUsd: 3 });
    await audit.run(["--batch", "--root", r], { ...o, now: Date.parse("2026-11-04T12:00:00Z") });
    up = true;
    policy.decide = () => ({ useBatch: false, reason: "R2 month budget left" });
    expect(await audit.run(["--batch", "--root", r], { ...o, now: Date.parse("2026-11-04T13:00:00Z") })).toBe(0);
  } finally { policy.decide = real; }
  expect(posts).toBe(1);
  expect(urls.every((u) => u.includes("/batches"))).toBe(true);
  expect(fs.readFileSync(path.join(home, ".claude", "devops-audits", "openrepo-2026-11-04.md"), "utf8")).toContain("late finding");
});

test("--max-usd reaches the batch policy as its per-run cap (default 5)", async () => {
  enable();
  const policy = require("./batch-policy.js");
  const orig = policy.decide;
  const jobs = [];
  policy.decide = (job) => { jobs.push(job); return { useBatch: false, reason: "R2 test", estUsd: 0, estSavingUsd: 0 }; };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "- low · a.js:1 · x" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) });
  try {
    const o = { env: {}, home, cwd: proj, fetchImpl, featureOpts: { channel: "alpha" }, err: () => {}, out: () => {} };
    await audit.run(["--batch", "--max-usd", "2"], { ...o, now: Date.parse("2026-11-06T12:00:00Z") });
    await audit.run(["--batch"], { ...o, now: Date.parse("2026-11-07T12:00:00Z") });
  } finally { policy.decide = orig; }
  expect(jobs.map((j) => j.maxUsd)).toEqual([2, 5]);
});

test("unfinished packs: ≤200 files are named one by one; more → whole repo, nothing dropped, the report says so", async () => {
  enable();
  const policy = require("./batch-policy.js");
  const orig = policy.decide;
  policy.decide = () => ({ useBatch: true, reason: "test", estUsd: 1, estSavingUsd: 1 });
  try {
    for (const [name, count, day] of [["fewfiles", 3, "2026-11-08"], ["manyfiles", audit.MAX_FOCUS_FILES + 1, "2026-11-09"]]) {
      const r = path.join(tmp, name);
      fs.mkdirSync(path.join(r, "src"), { recursive: true });
      for (let i = 0; i < count; i++) fs.writeFileSync(path.join(r, "src", `f${i}.js`), `x${i}`);
      const agentBodies = [];
      const fetchImpl = async (url, init) => {
        const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => b });
        if (url.endsWith("/v1/messages")) {
          agentBodies.push(init.body);
          return j({ content: [{ type: "text", text: "- low · src/f0.js:1 · normal path" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
        }
        if (init.method === "POST") return j({ id: "b1" });
        if (url.endsWith("/results")) return j(""); // the pack did not finish
        return j({ processing_status: "ended", results_url: "https://api.anthropic.com/v1/messages/batches/b1/results" });
      };
      const rc = await audit.run(["--batch", "--root", r], {
        env: {}, home, cwd: proj, now: Date.parse(`${day}T12:00:00Z`), fetchImpl, featureOpts: { channel: "alpha" }, err: () => {}, out: () => {},
        batchOpts: { sleep: async () => {}, firstPollMs: 1 },
      });
      expect(rc, name).toBe(0);
      const prompt = agentBodies[0];
      const report = fs.readFileSync(path.join(home, ".claude", "devops-audits", `${name}-${day}.md`), "utf8");
      expect(report, name).toContain("normal path");
      if (count <= audit.MAX_FOCUS_FILES) {
        expect(prompt).toContain("ONLY these files");
        expect(prompt).toContain("src/f2.js");
        expect(report).toContain("audited file by file");
      } else {
        expect(prompt).not.toContain("ONLY these files");
        expect(prompt).toContain("Start with these top-level areas: src");
        expect(report).toContain(`${count} files`);
        expect(report).toContain("whole repository");
      }
    }
  } finally { policy.decide = orig; }
});

test("parseArgs keeps the defaults", () => {
  expect(audit.parseArgs([])).toEqual({ root: null, maxUsd: 5, model: null, focus: null, batch: null });
  expect(audit.parseArgs(["--no-batch"]).batch).toBe(false);
});

test("no flag: alpha asks the policy on its own, stable never does and prints nothing about it", async () => {
  enable();
  const policy = require("./batch-policy.js");
  const orig = policy.decide;
  let asked = 0;
  policy.decide = () => { asked++; return { useBatch: false, reason: "R4 test", estUsd: 0, estSavingUsd: 0 }; };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "- low · a.js:1 · x" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) });
  try {
    const errsStable = [];
    expect(await audit.run([], { env: {}, home, cwd: proj, now: Date.parse("2026-11-03T12:00:00Z"), fetchImpl, featureOpts: { channel: "stable" }, err: (x) => errsStable.push(x), out: () => {} })).toBe(0);
    expect(asked).toBe(0);
    expect(errsStable.join("")).not.toMatch(/batch/i);
    expect(await audit.run([], { env: {}, home, cwd: proj, now: Date.parse("2026-11-04T12:00:00Z"), fetchImpl, featureOpts: { channel: "alpha" }, err: () => {}, out: () => {} })).toBe(0);
    expect(asked).toBe(1);
    expect(await audit.run(["--no-batch"], { env: {}, home, cwd: proj, now: Date.parse("2026-11-05T12:00:00Z"), fetchImpl, featureOpts: { channel: "alpha" }, err: () => {}, out: () => {} })).toBe(0);
    expect(asked).toBe(1);
  } finally { policy.decide = orig; }
});
