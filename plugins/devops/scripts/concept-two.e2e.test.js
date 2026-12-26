import { describe, test, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import CO from "./concept-open.js";

// Two open concepts in one directory, with real bridges and watchers. One shared
// concept-active.json held only the newest: `verify`, `close` and the resume
// after a restart then acted on the wrong page or forgot the older one.

const PLUGIN = path.resolve(import.meta.dirname, "..");
const HOOK = path.join(PLUGIN, "hooks", "session-start", "ss.concept.resume.js");
const python = ["python3", "python"].find((c) => spawnSync(c, ["--version"]).status === 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  return null;
};

describe.skipIf(!python || process.platform === "win32")("two concepts in one directory", () => {
  let dir; let a; let b; const kids = []; const saved = {};
  const start = (cmd, extra = "") => {
    const env = { ...process.env, CLAUDE_PID: String(process.pid) };
    delete env.CLAUDE_CODE_SESSION_ID;
    const k = spawn("sh", ["-c", `exec ${cmd.replace(/^python /, `${python} `)}${extra}`], { cwd: dir, env });
    k.out = "";
    k.stdout.on("data", (d) => { k.out += d; });
    k.on("exit", () => { k.over = true; });
    kids.push(k);
    return k;
  };
  const up = (c) => until(() => fetch(`http://localhost:${c.port}/heartbeat`).then((r) => r.ok, () => false));
  const down = (c) => until(() => fetch(`http://localhost:${c.port}/heartbeat`).then(() => false, () => true));
  const hook = (cwd = dir, env = {}) => spawnSync(process.execPath, [HOOK], {
    cwd, encoding: "utf8", timeout: 20_000, input: JSON.stringify({ session_id: `two-${Date.now()}`, source: "startup", cwd }),
    env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_PLUGIN_ROOT: PLUGIN, CLAUDE_PID: "1", ...env },
  }).stdout;
  const open = async (n) => {
    const c = CO.prepare({ cwd: dir, html: `docs/concepts/${n}.html` });
    c.server = start(c.launch.server);
    await up(c);
    c.waker = start(c.launch.waker, " --interval 1");
    c.pulser = start(c.launch.pulser, " --interval 1");
    return c;
  };

  beforeAll(async () => {
    for (const k of ["CONCEPT_BRIDGE_REGISTRY_DIR", "CONCEPT_OPEN_NO_BROWSER"]) saved[k] = process.env[k];
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "two-concepts-")));
    process.env.CONCEPT_BRIDGE_REGISTRY_DIR = path.join(dir, "reg");
    process.env.CONCEPT_OPEN_NO_BROWSER = "1";
    fs.mkdirSync(path.join(dir, "docs", "concepts"), { recursive: true });
    for (const n of ["a", "b"]) fs.writeFileSync(path.join(dir, "docs", "concepts", `${n}.html`), "<html></html>");
    a = await open("a");
    b = await open("b");
  }, 90_000);

  afterAll(async () => {
    for (const k of kids) if (!k.over) k.kill();
    await sleep(300);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("each verifies on its own page", async () => {
    expect(a.state).not.toBe(b.state);
    expect(await CO.verify({ state: a.state })).toMatchObject({ ok: true, url: a.url });
    expect(await CO.verify({ state: b.state })).toMatchObject({ ok: true, url: b.url });
  }, 60_000);

  test("another session leaves both alone while their watchers live", async () => {
    await until(() => fs.existsSync(path.join(dir, ".claude", `concept-waker-${b.port}.json`)));
    const out = hook();
    expect(out.match(/belongs to another running Claude session/g)).toHaveLength(2);
    expect(out).not.toMatch(/Re-arm both now/);
  }, 60_000);

  test("a submit wakes only the session that waits for that page", async () => {
    const r = await fetch(`http://localhost:${a.port}/decisions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ submitted: true, action: "iterate", iteration: 1 }),
    });
    expect(r.status).toBe(200);
    await until(() => a.waker.over);
    expect(a.waker.out).toMatch(/PENDING_SUBMISSION/);
    expect(b.waker.over).toBeFalsy();
  }, 60_000);

  test("closing the older one leaves the newer one running and remembered", async () => {
    expect(await CO.close({ state: a.state, "ack-wait-s": "1" })).toMatchObject({ ok: true, port: a.port });
    expect(CO.settle("release", { state: a.state, owner: a.owner })).toMatchObject({ ok: true });
    await down(a);
    expect(await up(b)).toBe(true);
    expect(fs.existsSync(b.state)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, ".claude", "concept-active.json"), "utf8")).slug).toBe("b");
    await until(() => a.pulser.over);
    expect(a.pulser.over).toBe(true);
    expect(b.pulser.over).toBeFalsy();
  }, 90_000);

  test("after a restart every open concept is resumed with its own port and state file", async () => {
    const c = await open("a");
    for (const k of kids) if (!k.over) k.kill("SIGKILL");
    await down(b); await down(c);
    const out = hook(dir, { CLAUDE_PID: String(process.pid) });
    expect(out).toMatch(/^2 \/auto-concept pages need attention/);
    for (const x of [b, c]) {
      expect(out).toContain(`--mode watch --port ${x.port} --state "${x.state}" --owner "${x.owner}"`);
      expect(out).toMatch(new RegExp(`concept-server\\.py" ${x.port} `));
    }
  }, 90_000);
});
