import { describe, test, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callLimitMs, runWithinLimit } from "./call-limit.js";
import { registerShipTools } from "../server.js";

const CLOUD = { CLAUDE_CODE_REMOTE: "true", MCP_TOOL_TIMEOUT: "60000" };
const answer = (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
const read = (r) => JSON.parse(r.content[0].text);

/** A step the test ends by hand. */
function step() {
  let end, note;
  const start = vi.fn((onProgress) => { note = onProgress; return new Promise((r) => { end = r; }); });
  return { start, end: (o) => end(answer(o)), note: (m) => note(m) };
}

describe("callLimitMs", () => {
  test("null on the person's computer, whatever limit is set there", () => {
    expect(callLimitMs({})).toBe(null);
    expect(callLimitMs({ MCP_TOOL_TIMEOUT: "60000" })).toBe(null);
  });
  test("a cloud container answers ten seconds before its limit; without a limit it waits", () => {
    expect(callLimitMs(CLOUD)).toBe(50_000);
    expect(callLimitMs({ CLAUDE_CODE_REMOTE: "true" })).toBe(null);
    expect(callLimitMs({ ...CLOUD, MCP_TOOL_TIMEOUT: "x" })).toBe(null);
  });
});

describe("runWithinLimit", () => {
  test("a short step returns its own result", async () => {
    const r = await runWithinLimit("ship_run", { cwd: "/short" }, async () => answer({ ok: true }), { limitMs: 5000 });
    expect(read(r)).toEqual({ ok: true });
    expect(r.content).toHaveLength(1);
  });

  test("a long step answers in time, and the next calls join it instead of starting a second one", async () => {
    const s = step();
    const p = { cwd: "/long", bump: "minor" };
    const first = runWithinLimit("ship_run", p, s.start, { limitMs: 20 });
    s.note("build: test");
    expect(read(await first)).toMatchObject({ ok: false, success: false, needs: "still-running", detail: { tool: "ship_run", step: "build: test" } });
    expect(read(await runWithinLimit("ship_run", p, s.start, { limitMs: 20 })).needs).toBe("still-running");
    const last = runWithinLimit("ship_run", p, s.start, { limitMs: 5000 });
    s.end({ ok: true, merged: "main" });
    expect(read(await last)).toEqual({ ok: true, merged: "main" });
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  test("a step that ended between two calls hands its result over once", async () => {
    const s = step();
    const p = { cwd: "/between" };
    await runWithinLimit("ship_run", p, s.start, { limitMs: 20 });
    s.end({ ok: true, n: 1 });
    expect(read(await runWithinLimit("ship_run", p, s.start, { limitMs: 5000 }))).toEqual({ ok: true, n: 1 });
    expect(read(await runWithinLimit("ship_run", p, async () => answer({ n: 2 }), { limitMs: 5000 }))).toEqual({ n: 2 });
  });

  test("other params join too, but the answer says they were not used", async () => {
    const s = step();
    await runWithinLimit("ship_run", { cwd: "/params", bump: "minor" }, s.start, { limitMs: 20 });
    const other = { cwd: "/params", bump: "patch" };
    expect(read(await runWithinLimit("ship_run", other, s.start, { limitMs: 20 })).detail.note).toMatch(/not used/);
    s.end({ ok: true });
    const r = await runWithinLimit("ship_run", other, s.start, { limitMs: 5000 });
    expect(read(r)).toEqual({ ok: true });
    expect(r.content[1].text).toMatch(/not used/);
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  test("another repo and another tool run on their own", async () => {
    const s = step();
    await runWithinLimit("ship_run", { cwd: "/one" }, s.start, { limitMs: 20 });
    expect(read(await runWithinLimit("ship_run", { cwd: "/two" }, async () => answer({ two: true }), { limitMs: 5000 }))).toEqual({ two: true });
    expect(read(await runWithinLimit("ship_build", { cwd: "/one" }, async () => answer({ build: true }), { limitMs: 5000 }))).toEqual({ build: true });
    s.end({});
  });

  test("a result delivered to a call the client gave up on stays for the next call", async () => {
    const s = step();
    const p = { cwd: "/aborted" };
    const c = new AbortController();
    const lost = runWithinLimit("ship_run", p, s.start, { limitMs: 5000, signal: c.signal });
    c.abort();
    s.end({ ok: true, n: 1 });
    await lost;
    expect(read(await runWithinLimit("ship_run", p, s.start, { limitMs: 5000 }))).toEqual({ ok: true, n: 1 });
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  test("a result nobody fetched for half an hour is not handed out as new", async () => {
    let t = 0;
    const now = () => t;
    const s = step();
    const p = { cwd: "/stale" };
    await runWithinLimit("ship_run", p, s.start, { limitMs: 20, now });
    s.end({ n: 1 });
    await new Promise((r) => setTimeout(r, 0));
    t = 31 * 60_000;
    expect(read(await runWithinLimit("ship_run", p, async () => answer({ n: 2 }), { limitMs: 5000, now }))).toEqual({ n: 2 });
  });
});

describe("the registered ship tools", () => {
  // A real child process: 3 s of work against a call limit of 2.5 s (wait 2 s).
  async function call(env, cwd) {
    const dir = mkdtempSync(join(tmpdir(), "call-limit-"));
    const cli = join(dir, "cli.mjs");
    const starts = join(dir, "starts");
    writeFileSync(cli, [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(starts)}, "x");`,
      "process.stdin.resume();",
      'setTimeout(() => { process.stdout.write(JSON.stringify({ ok: true, tool: process.argv[2] })); process.exit(0); }, 3000);',
    ].join("\n"));
    for (const k of ["CLAUDE_CODE_REMOTE", "MCP_TOOL_TIMEOUT"]) vi.stubEnv(k, env[k] ?? "");
    try {
      const tools = {};
      await registerShipTools({ registerTool: (n, _c, h) => { tools[n] = h; } }, { cliPath: cli, ensureDeps: async () => {} });
      const answers = [];
      do { answers.push(read(await tools.ship_run({ cwd }, {}))); } while (answers.at(-1).needs === "still-running" && answers.length < 20);
      return { answers, starts: readFileSync(starts, "utf8").length };
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("cloud: the call answers within its limit, the repeat brings the result of the one run", async () => {
    const r = await call({ CLAUDE_CODE_REMOTE: "true", MCP_TOOL_TIMEOUT: "2500" }, "/real-cloud");
    expect(r.answers[0].needs).toBe("still-running");
    expect(r.answers.at(-1)).toEqual({ ok: true, tool: "ship_run" });
    expect(r.starts).toBe(1);
  }, 60_000);

  test("the person's computer: one call, one result, also with a limit set", async () => {
    const r = await call({ MCP_TOOL_TIMEOUT: "2500" }, "/real-local");
    expect(r).toEqual({ answers: [{ ok: true, tool: "ship_run" }], starts: 1 });
  }, 60_000);
});
