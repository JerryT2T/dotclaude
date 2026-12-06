import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
const { prepare, verify, close, buildLaunch, openUrl } = require("./concept-open.js");
const choice = require("../hooks/lib/browser-choice.js");

const HTML = "docs/concepts/2026-01-01-demo.html";
let tmp;
let prevEnv;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "concept-open-"));
  prevEnv = process.env.CONCEPT_BRIDGE_REGISTRY_DIR;
  process.env.CONCEPT_BRIDGE_REGISTRY_DIR = path.join(tmp, "registry");
  fs.mkdirSync(path.join(tmp, "proj", "docs", "concepts"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "proj", HTML), "<html></html>");
});
afterEach(() => {
  if (prevEnv === undefined) delete process.env.CONCEPT_BRIDGE_REGISTRY_DIR;
  else process.env.CONCEPT_BRIDGE_REGISTRY_DIR = prevEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("prepare", () => {
  test("writes state, returns contract with launch commands", () => {
    const r = prepare({ cwd: path.join(tmp, "proj"), html: HTML });
    expect(r.port).toBeGreaterThanOrEqual(8700);
    expect(r.owner).toMatch(/^[0-9a-f]{8}$/);
    expect(r.url).toBe(`http://localhost:${r.port}/${HTML}`);
    const st = JSON.parse(fs.readFileSync(r.state, "utf8"));
    expect(st).toMatchObject({ port: r.port, html_path: HTML, slug: "demo", owner: r.owner });
    expect(r.launch.server).toContain(`concept-server.py" ${r.port} `);
    expect(r.launch.server).toContain(`--html "${HTML}"`);
    expect(r.launch.pulser).toContain("--mode pulse");
    expect(r.launch.waker).toContain("--mode watch");
    expect(r.launch.waker).toContain(`--owner ${r.owner}`);
    expect(r.launch.waker).toContain("concept-watch.js");
  });

  test("rejects missing html, escaping paths and missing args", () => {
    const cwd = path.join(tmp, "proj");
    expect(() => prepare({ cwd, html: "docs/nope.html" })).toThrow(/not found/);
    expect(() => prepare({ cwd, html: "../x.html" })).toThrow(/relative/);
    expect(() => prepare({ cwd })).toThrow(/--cwd/);
  });
});

function fakeBridge({ advance = true, pageStatus = 200, tabs, bridgeHtml } = {}) {
  let ts = 1000;
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith("/heartbeat")) {
      if (req.method === "POST" && advance) ts += 5;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ claude_ts: ts }));
    }
    if (req.url.startsWith("/pending") && tabs !== undefined) return res.end(JSON.stringify({ pending: false, browser_tabs: tabs, ...(bridgeHtml ? { html_path: bridgeHtml } : {}) }));
    if (req.url.startsWith("/identity")) return res.end(JSON.stringify({ pid: 4242 }));
    res.statusCode = pageStatus;
    res.end("x");
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

function stateFor(port) {
  const f = path.join(tmp, "state.json");
  fs.writeFileSync(f, JSON.stringify({ port, html_path: HTML }));
  return f;
}

const never = () => { throw new Error("must not open"); };

describe("verify", () => {
  test("ok: heartbeat advances, page 200, injected open called once", async () => {
    const srv = await fakeBridge();
    try {
      const opened = [];
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: (u) => { opened.push(u); return null; }, waitMs: 0 });
      expect(r.ok).toBe(true);
      expect(opened).toEqual([r.url]);
    } finally { srv.close(); }
  });

  test("browser choice in-app: nothing is started, the caller opens the pane; not recorded as opened", async () => {
    const srv = await fakeBridge();
    try {
      const state = stateFor(srv.address().port);
      const deps = { browser: { id: "in-app", exe: "" }, openBrowser: never, waitMs: 0 };
      const r = await verify({ state }, deps);
      expect(r).toEqual({ ok: true, url: r.url, open_in: "pane" });
      expect(JSON.parse(fs.readFileSync(state, "utf8")).opened_for_run).toBeUndefined();
      expect(await verify({ state }, deps)).toMatchObject({ ok: true, open_in: "pane" });
    } finally { srv.close(); }
  });

  test("a tab already open on the bridge is reused: no open, already_open", async () => {
    const srv = await fakeBridge({ tabs: 1 });
    try {
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: never, waitMs: 0 });
      expect(r).toMatchObject({ ok: true, already_open: true });
    } finally { srv.close(); }
  });

  test("tabs registered on a bridge serving ANOTHER page do not count: the page opens", async () => {
    const srv = await fakeBridge({ tabs: 2, bridgeHtml: "other/old-concept.html" });
    try {
      const opened = [];
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: (u) => { opened.push(u); return null; }, waitMs: 0 });
      expect(r.ok).toBe(true);
      expect(r.already_open).toBeUndefined();
      expect(opened).toHaveLength(1);
    } finally { srv.close(); }
  });

  test("tabs on a bridge reporting this state's html_path are reused", async () => {
    const srv = await fakeBridge({ tabs: 1, bridgeHtml: HTML });
    try {
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: never, waitMs: 0 });
      expect(r).toMatchObject({ ok: true, already_open: true });
    } finally { srv.close(); }
  });

  test("zero registered tabs still opens", async () => {
    const srv = await fakeBridge({ tabs: 0 });
    try {
      const opened = [];
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: (u) => { opened.push(u); return null; }, waitMs: 0 });
      expect(r.ok).toBe(true);
      expect(opened).toHaveLength(1);
    } finally { srv.close(); }
  });

  test("a second verify on the same bridge run opens no second tab", async () => {
    const srv = await fakeBridge();
    try {
      const opened = [];
      const deps = { openBrowser: (u) => { opened.push(u); return null; }, waitMs: 0 };
      const state = stateFor(srv.address().port);
      await verify({ state }, deps);
      const again = await verify({ state }, deps);
      expect(again).toMatchObject({ ok: true, already_open: true });
      expect(opened).toHaveLength(1);
      // A restarted bridge is a new run: the page opens again.
      const st = JSON.parse(fs.readFileSync(state, "utf8"));
      fs.writeFileSync(state, JSON.stringify({ ...st, opened_for_run: 12345 }));
      await verify({ state }, deps);
      expect(opened).toHaveLength(2);
    } finally { srv.close(); }
  });

  test("fails when claude_ts does not advance", async () => {
    const srv = await fakeBridge({ advance: false });
    try {
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: never, waitMs: 0 });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/did not advance/);
    } finally { srv.close(); }
  });

  test("fails on 404 without opening", async () => {
    const srv = await fakeBridge({ pageStatus: 404 });
    try {
      const r = await verify({ state: stateFor(srv.address().port) }, { openBrowser: never, waitMs: 0 });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/HTTP 404/);
    } finally { srv.close(); }
  });

  test("fails when no bridge answers", async () => {
    const r = await verify({ state: stateFor(1) }, { openBrowser: never, waitMs: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/does not answer/);
  });

  test("fails on unreadable state", async () => {
    const r = await verify({ state: path.join(tmp, "missing.json") }, { openBrowser: never, waitMs: 0 });
    expect(r.ok).toBe(false);
  });
});

test("buildLaunch quotes paths and uses forward slashes", () => {
  const l = buildLaunch({ port: 8800, cwd: "C:\\a b", html: "d/x.html", state: "C:/a b/.claude/concept-active.json", owner: "ab12cd34" });
  expect(l.server).toContain('8800 "C:/a b" --html "d/x.html"');
});

test("buildLaunch tells the bridge when the in-app pane is the chosen browser", () => {
  const a = { port: 8800, cwd: "C:/a", html: "d/x.html", state: "C:/a/.claude/concept-active.json", owner: "ab12cd34" };
  expect(buildLaunch(a).server).not.toContain("--in-app-browser");
  expect(buildLaunch({ ...a, inApp: true }).server).toMatch(/--html "d\/x\.html" --in-app-browser$/);
});

// #1030: verify owns the open on the fast path — the docs must not tell the
// model to run the manual `start msedge` on top of it (page opened twice).
describe("the real open in its own process", () => {
  const SCRIPT = path.join(import.meta.dirname, "concept-open.js");
  const launcher = (code) => [process.execPath, "-e", code];

  // Runs in a fresh node process: inside vitest other handles keep the event loop
  // alive, which is exactly what hid the silent exit.
  function runChild(body, env = {}) {
    return new Promise((resolve) => {
      const c = spawn(process.execPath, ["-e", `
        const { verify, openBrowser } = require(${JSON.stringify(SCRIPT)});
        (async () => { ${body} })();
      `], { env: { ...process.env, CONCEPT_OPEN_NO_BROWSER: "", ...env }, windowsHide: true });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("exit", (code) => resolve({ code, out }));
    });
  }

  test("openBrowser resolves after the launcher exits", async () => {
    const cmd = JSON.stringify(launcher("setTimeout(() => {}, 300)"));
    const r = await runChild(`const e = await openBrowser("u", { command: ${cmd} }); console.log("RESOLVED", e);`);
    expect(r.out).toContain("RESOLVED null");
  }, 20000);

  test("a launcher failure is reported, not swallowed", async () => {
    const cmd = JSON.stringify(launcher("process.exit(7)"));
    const r = await runChild(`const e = await openBrowser("u", { command: ${cmd} }); console.log("RESOLVED", e);`);
    expect(r.out).toMatch(/RESOLVED .*exited with 7/);
  }, 20000);

  test("a launcher that never exits does not hold the opener", async () => {
    const cmd = JSON.stringify(launcher("setTimeout(() => {}, 15000)"));
    const started = Date.now();
    const r = await runChild(`const e = await openBrowser("u", { command: ${cmd}, settleMs: 200 }); console.log("RESOLVED", e); process.exit(0);`);
    expect(r.out).toContain("RESOLVED null");
    expect(Date.now() - started).toBeLessThan(12000);
  }, 20000);

  test("verify prints its result, stamps the run, and a second verify opens nothing", async () => {
    let ts = 1;
    const srv = http.createServer((req, res) => {
      if (req.method === "POST") ts++;
      if (req.url === "/identity") return res.end(JSON.stringify({ pid: 4242 }));
      if (req.url === "/heartbeat") return res.end(JSON.stringify({ claude_ts: ts }));
      res.end("ok");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const state = path.join(tmp, "state.json");
    const marker = path.join(tmp, "opened.log");
    fs.writeFileSync(state, JSON.stringify({ port: srv.address().port, html_path: HTML }));
    const cmd = JSON.stringify(launcher(`require("fs").appendFileSync(${JSON.stringify(marker)}, "x")`));
    const body = `
      const res = await verify({ state: ${JSON.stringify(state)} }, { openBrowser: (u) => openBrowser(u, { command: ${cmd} }), waitMs: 0 });
      console.log(JSON.stringify(res));
    `;
    try {
      const first = await runChild(body);
      expect(JSON.parse(first.out)).toMatchObject({ ok: true });
      expect(JSON.parse(fs.readFileSync(state, "utf8")).opened_for_run).toBe(4242);
      const second = await runChild(body);
      expect(JSON.parse(second.out)).toMatchObject({ ok: true, already_open: true });
      expect(fs.readFileSync(marker, "utf8")).toBe("x");
    } finally {
      await new Promise((r) => srv.close(r));
    }
  }, 30000);
});

describe("docs name one owner of the open", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  test("step3-open-browser.md and SKILL.md say verify opens Edge itself", () => {
    expect(read("skills/auto-concept/deep-knowledge/step3-open-browser.md")).toMatch(/Fast path → no manual open \(#1030\)/);
    expect(read("skills/auto-concept/SKILL.md")).toMatch(/Exactly one open \(#1030\)/);
  });
});

describe("close (#1175)", () => {
  function fakeBridge({ echoClosed = true } = {}) {
    const calls = [];
    const srv = http.createServer((rq, rs) => {
      let b = "";
      rq.on("data", (c) => { b += c; });
      rq.on("end", () => {
        calls.push(`${rq.method} ${rq.url}${b ? " " + b : ""}`);
        rs.setHeader("Content-Type", "application/json");
        if (rq.url === "/pending") rs.end(JSON.stringify({ browser_tabs: 1 }));
        else if (rq.url === "/closed-ack") rs.end(JSON.stringify({ ack: calls.filter((c) => c.startsWith("GET /closed-ack")).length > 1 }));
        else if (rq.url === "/status") rs.end(JSON.stringify({ ok: true, phase: echoClosed ? "closed" : "" }));
        else rs.end(JSON.stringify({ ok: true }));
      });
    });
    return new Promise((res) => srv.listen(0, "127.0.0.1", () => res({ srv, calls, port: srv.address().port })));
  }

  test("sends reset, finalize:done, closed status, waits for the ack, then shuts down", async () => {
    const { srv, calls, port } = await fakeBridge();
    try {
      const r = await close({ port: String(port), finished: '{"state":"shipped","sub":"v1"}', version: "v1.0.0", pr: "7" }, { sleep: () => Promise.resolve() });
      expect(r).toMatchObject({ ok: true, acked: true, shutdown: true });
      const order = calls.map((c) => c.split(" ").slice(0, 2).join(" "));
      expect(order.indexOf("POST /reset")).toBeLessThan(order.indexOf("POST /progress"));
      expect(order.indexOf("POST /progress")).toBeLessThan(order.indexOf("POST /status"));
      expect(order.indexOf("GET /closed-ack")).toBeLessThan(order.indexOf("POST /shutdown"));
      expect(calls.find((c) => c.startsWith("POST /progress"))).toContain('"action":"finalize:done"');
      expect(calls.find((c) => c.startsWith("POST /status"))).toContain('"phase":"closed"');
    } finally { srv.close(); }
  });

  test("fails loudly - and does not shut down - when /status does not echo closed", async () => {
    const { srv, calls, port } = await fakeBridge({ echoClosed: false });
    try {
      const r = await close({ port: String(port) }, { sleep: () => Promise.resolve() });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/did not echo/);
      expect(calls.some((c) => c.includes("/shutdown"))).toBe(false);
    } finally { srv.close(); }
  });

  test("--version / --pr reach the page's finished result (the 'Gelandet:' line)", async () => {
    const { srv, calls, port } = await fakeBridge();
    try {
      await close({ port: String(port), finished: '{"state":"shipped"}', version: "v1.0.0", pr: "7" }, { sleep: () => Promise.resolve() });
      const status = JSON.parse(calls.find((c) => c.startsWith("POST /status")).replace(/^POST \/status /, ""));
      expect(status.finished).toMatchObject({ state: "shipped", version: "v1.0.0", pr: 7 });
    } finally { srv.close(); }
  });

  test("the CLI runs close (the command the skill docs name)", async () => {
    const { srv, calls, port } = await fakeBridge();
    try {
      const script = path.join(import.meta.dirname, "concept-open.js");
      const out = await new Promise((res) => {
        const ch = spawn(process.execPath, [script, "close", "--port", String(port), "--ack-wait-s", "1"]);
        let s = "";
        ch.stdout.on("data", (d) => { s += d; });
        ch.on("close", (code) => res({ code, s }));
      });
      expect(out.code).toBe(0);
      expect(JSON.parse(out.s)).toMatchObject({ ok: true, shutdown: true });
      expect(calls.some((c) => c.startsWith("POST /status"))).toBe(true);
    } finally { srv.close(); }
  });

  test("rejects invalid --finished JSON and a missing port", async () => {
    expect((await close({ port: "1", finished: "{nope" })).error).toMatch(/not valid JSON/);
    expect((await close({})).error).toMatch(/needs --state/);
  });
});

describe("open-url (artifact in a thread on this computer)", () => {
  test("opens a plain https url in Edge", async () => {
    const opened = [];
    const r = await openUrl({ url: "https://claude.ai/artifacts/abc" }, { env: {}, openBrowser: (u) => { opened.push(u); return null; } });
    expect(r).toMatchObject({ ok: true, opened: true });
    expect(opened).toEqual(["https://claude.ai/artifacts/abc"]);
  });
  test("a cloud session has no local browser: link only, nothing opened", async () => {
    const r = await openUrl({ url: "https://claude.ai/artifacts/abc" }, { env: { CLAUDE_CODE_REMOTE: "true" }, openBrowser: () => { throw new Error("must not open"); } });
    expect(r).toMatchObject({ ok: true, opened: false });
  });
  test("refuses anything but a plain https url", async () => {
    for (const url of ["http://x.y", "https://x.y/a b", 'https://x.y/"&calc', undefined]) {
      expect((await openUrl({ url }, { env: {}, openBrowser: () => null })).ok).toBe(false);
    }
  });
});

describe("--minimized: open without taking focus (#1293)", () => {
  const EDGE = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
  test("verify --minimized hands minimized to the open, whose Windows plan carries /min", async () => {
    const srv = await fakeBridge();
    try {
      const calls = [];
      const r = await verify({ state: stateFor(srv.address().port), minimized: true }, { env: {}, openBrowser: (u, o) => { calls.push([u, o]); return null; }, waitMs: 0 });
      expect(r.ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({ minimized: true });
      const plan = choice.openCommand({ id: "edge", exe: EDGE }, calls[0][0], { platform: "win32", minimized: calls[0][1].minimized });
      expect(plan.args).toContain("/min");
    } finally { srv.close(); }
  });
  test("without the flag the open stays activating; CONCEPT_OPEN_MINIMIZED=1 turns it on for a project", async () => {
    const srv = await fakeBridge();
    try {
      const calls = [];
      const deps = (env) => ({ env, openBrowser: (u, o) => { calls.push(o); return null; }, waitMs: 0 });
      await verify({ state: stateFor(srv.address().port) }, deps({}));
      await verify({ state: stateFor(srv.address().port) }, deps({ CONCEPT_OPEN_MINIMIZED: "1" }));
      expect(calls.map((o) => o.minimized)).toEqual([false, true]);
    } finally { srv.close(); }
  });
  test("open-url --minimized passes it through and says so", async () => {
    const calls = [];
    const r = await openUrl({ url: "https://claude.ai/artifacts/abc", minimized: true }, { env: {}, openBrowser: (u, o) => { calls.push(o); return null; } });
    expect(r).toMatchObject({ ok: true, opened: true, minimized: true });
    expect(calls).toEqual([{ minimized: true }]);
  });
  test("macOS opens in the background with open -g", () => {
    expect(choice.openCommand({ id: "brave", exe: "/Applications/Brave Browser.app" }, "u", { platform: "darwin", minimized: true }).args).toEqual(["-g", "-a", "Brave Browser", "u"]);
  });
});
