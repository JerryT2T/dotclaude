import { describe, test, expect, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeFile } from "./concept-port-registry.js";

// Regression test for #225: the reload counter must survive a bridge-server
// restart in the sense that an already-open tab (which compares
// `counter > lastSeen`) still detects the next iteration. The server
// guarantees this by initializing the counter from epoch seconds, so a
// restarted server always reports a HIGHER counter than any counter handed
// out by a previous run — old tabs force-reload once and are back in sync.

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "concept-server.py");

function pythonCmd() {
  for (const cmd of ["python", "python3"]) {
    try {
      const r = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 5000 });
      if (r.status === 0) return cmd;
    } catch { /* try next */ }
  }
  return null;
}

const PY = pythonCmd();
const PORT = 18000 + (process.pid % 1000);

// Every server spawned below inherits this env, so its registry entry lands in
// a throw-away directory — never in ~/.claude/concept-bridges. The SIGKILL
// teardowns in this file skip the server's own removal paths, and before this
// override each run left its entries behind in the user's real registry.
process.env.CONCEPT_BRIDGE_REGISTRY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "concept-bridges-test-"));

// Same pattern for the durable store (#342): a server started without --html
// anchors its store at .claude/concepts/port-<n>/ in its cwd — the worktree
// this suite runs from — and every spawn below left one behind. Point each
// spawn at a throw-away store instead, so .claude/concepts/ only ever holds
// real concept sessions and the UNPROCESSED guard + orphan sweep stay meaningful.
const STORE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "concept-store-test-"));
const storeFor = (port) => path.join(STORE_ROOT, String(port));

// Snapshot of the port-* stores that already exist in the cwd before the suite
// runs (debris from older plugin versions is not this suite's to judge) — the
// afterAll asserts that THIS run added none.
const CONCEPTS_DIR = path.join(process.cwd(), ".claude", "concepts");
const listPortStores = () => {
  try { return fs.readdirSync(CONCEPTS_DIR).filter(d => /^port-\d+$/.test(d)).sort(); }
  catch { return []; }
};
const portStoresBefore = listPortStores();

afterAll(() => {
  expect(listPortStores()).toEqual(portStoresBefore);
  try { fs.rmSync(STORE_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

function startServer(extra = []) {
  const proc = spawn(PY, [SERVER, String(PORT), "--store", storeFor(PORT), ...extra], { stdio: ["ignore", "pipe", "pipe"] });
  return proc;
}

async function waitReady(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/reload`);
      if (res.ok) return res.json();
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error("bridge server did not come up");
}

function stopServer(proc) {
  return new Promise(resolve => {
    proc.once("exit", resolve);
    proc.kill();
    // Windows python sometimes ignores the soft kill — escalate.
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } }, 2000);
  });
}

describe.skipIf(!PY)("concept-server refuses to double-bind its port (A3)", () => {
  // Regression for the "connection flickers for no reason" bug: on Windows the
  // default SO_REUSEADDR let a SECOND process bind the SAME port and hijack a
  // share of the connections. The server now binds exclusively, so a duplicate
  // launch must FAIL loudly (non-zero exit) instead of silently double-binding.
  test("a second instance on the same port exits non-zero instead of sharing it", async () => {
    const BIND_PORT = PORT + 1;
    const proc1 = spawn(PY, [SERVER, String(BIND_PORT), "--store", storeFor(BIND_PORT)], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      // Wait until instance 1 actually owns the port.
      const deadline = Date.now() + 10000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${BIND_PORT}/reload`);
          if (r.ok) { up = true; break; }
        } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      expect(up).toBe(true);

      // Instance 2 must fail to bind rather than silently double-bind.
      const proc2 = spawn(PY, [SERVER, String(BIND_PORT), "--store", storeFor(BIND_PORT)], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      proc2.stderr.on("data", d => { stderr += d.toString(); });
      const exitCode = await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          try { proc2.kill("SIGKILL"); } catch { /* gone */ }
          reject(new Error("second instance did not exit — it may have silently double-bound"));
        }, 8000);
        proc2.once("exit", code => { clearTimeout(t); resolve(code); });
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toMatch(/cannot bind port/i);
    } finally {
      await stopServer(proc1);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server reload counter across restarts (#225)", () => {
  test("counter after restart is higher than any counter from the previous run", async () => {
    // Run 1: boot, bump the counter once (Claude wrote an iteration).
    const proc1 = startServer();
    let c1;
    try {
      await waitReady();
      const bump = await fetch(`http://127.0.0.1:${PORT}/reload`, { method: "POST" });
      expect(bump.ok).toBe(true);
      c1 = (await bump.json()).counter;
      expect(c1).toBeGreaterThan(0);
    } finally {
      await stopServer(proc1);
    }

    // Run 2: restart — an open tab still holds `lastSeen = c1`. The fresh
    // server must NOT hand out counters <= c1, otherwise the tab never
    // reloads again (the exact #225 incident).
    const proc2 = startServer();
    try {
      const { counter: c2 } = await waitReady();
      expect(c2).toBeGreaterThan(c1);
    } finally {
      await stopServer(proc2);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server cross-session port registry (Defect B)", () => {
  // The bridge advertises {port, pid, worktree, ...} at
  // ~/.claude/concept-bridges/<port>.json so a concurrent session can see the
  // port is taken (and pick another) instead of blindly sweeping it. The entry
  // must appear on bind and be removed on graceful /shutdown.
  test("writes its registry entry on bind and removes it on /shutdown", async () => {
    const REG_PORT = PORT + 2;
    const regFile = bridgeFile(REG_PORT);
    try { fs.unlinkSync(regFile); } catch { /* not there */ }
    const proc = spawn(PY, [SERVER, String(REG_PORT), ".", "--store", storeFor(REG_PORT)], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      const deadline = Date.now() + 10000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${REG_PORT}/reload`);
          if (r.ok) { up = true; break; }
        } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      expect(up).toBe(true);

      // Entry exists and identifies THIS server (pid + a worktree string).
      expect(fs.existsSync(regFile)).toBe(true);
      const entry = JSON.parse(fs.readFileSync(regFile, "utf8"));
      expect(entry.port).toBe(REG_PORT);
      expect(entry.pid).toBe(proc.pid);
      expect(typeof entry.worktree).toBe("string");

      // Graceful /shutdown drops the entry.
      await fetch(`http://127.0.0.1:${REG_PORT}/shutdown`, { method: "POST" });
      const goneBy = Date.now() + 5000;
      while (Date.now() < goneBy && fs.existsSync(regFile)) {
        await new Promise(r => setTimeout(r, 100));
      }
      expect(fs.existsSync(regFile)).toBe(false);
    } finally {
      try { proc.kill("SIGKILL"); } catch { /* gone */ }
      try { fs.unlinkSync(regFile); } catch { /* already cleaned */ }
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server browser_ts — the last browser poll (#363)", () => {
  test("GET /heartbeat and GET /reload stamp browser_ts; POST /heartbeat and GET /pending do not", async () => {
    const proc = startServer();
    try {
      await waitReady();                                                        // one GET /reload already happened here
      const t0 = (await (await fetch(`http://127.0.0.1:${PORT}/heartbeat`)).json());
      expect(t0.browser_ts).toBeGreaterThan(0);                                 // waitReady's GET /reload counted
      expect(t0.claude_ts).toBe(0);                                             // nobody POSTed yet

      await new Promise(r => setTimeout(r, 30));
      await fetch(`http://127.0.0.1:${PORT}/heartbeat`, { method: "POST" });    // Claude's pulser
      const p1 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json(); // Claude's waker
      expect(p1).toMatchObject({ pending: false, version: 0 });
      expect(typeof p1.browser_ts).toBe("number");
      const seenAfterClaude = p1.browser_ts;
      const p2 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p2.browser_ts).toBe(seenAfterClaude);                              // neither Claude call moved it

      await new Promise(r => setTimeout(r, 30));
      await fetch(`http://127.0.0.1:${PORT}/reload`);                          // a browser tab polled
      const p3 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p3.browser_ts).toBeGreaterThan(seenAfterClaude);
      expect(p3.action).toBe("");                                               // nothing pending → no action

      // A submission names its action on /pending so the waker's exit line can carry it.
      const post = await fetch(`http://127.0.0.1:${PORT}/decisions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submitted: true, action: "implement", decisions: [], comments: [] }),
      });
      expect(post.ok).toBe(true);
      const p4 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p4).toMatchObject({ pending: true, version: 1, action: "implement" });
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server ignores verification browsers in the tab registry", () => {
  // Regression (2026-11-22): the computed-token check loads the page in Claude's
  // built-in browser pane before `concept-open.js verify`. The pane's page polled
  // like a tab, verify saw browser_tabs > 0, answered already_open and never
  // opened Edge — the user had no page while the card said it waits for them.
  const PANE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/6.28899.2 Chrome/156.0.8078.100 Safari/537.36 MSIX MSStore";
  const EDGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0";
  const pending = async () => (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();

  test("a pane / headless / Playwright poll and its /bye leave browser_tabs, browser_ts and browser_bye_ts alone", async () => {
    const proc = startServer();
    try {
      await waitReady();
      const before = await pending();
      expect(before.browser_tabs).toBe(0);

      for (const ua of [PANE_UA, "Mozilla/5.0 HeadlessChrome/140.0.0.0 Safari/537.36", "Mozilla/5.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36", "Playwright/1.56"]) {
        const hb = await fetch(`http://127.0.0.1:${PORT}/heartbeat?tab=probe1`, { headers: { "User-Agent": ua } });
        expect(hb.ok).toBe(true);                                               // answered like any poll
        await fetch(`http://127.0.0.1:${PORT}/reload?tab=probe1`, { headers: { "User-Agent": ua } });
      }
      const probed = await pending();
      expect(probed.browser_tabs).toBe(0);
      expect(probed.browser_ts).toBe(before.browser_ts);

      // The pane closes: its unload beacon is not "the user closed the page".
      const bye = await fetch(`http://127.0.0.1:${PORT}/bye`, {
        method: "POST", headers: { "Content-Type": "application/json", "User-Agent": PANE_UA }, body: JSON.stringify({ tab: "probe1" }),
      });
      expect(bye.ok).toBe(true);
      expect((await pending()).browser_bye_ts).toBe(0);

      // The user's Edge tab still registers, and a later pane bye does not remove it.
      await fetch(`http://127.0.0.1:${PORT}/heartbeat?tab=edge1`, { headers: { "User-Agent": EDGE_UA } });
      expect((await pending()).browser_tabs).toBe(1);
      await fetch(`http://127.0.0.1:${PORT}/bye`, {
        method: "POST", headers: { "Content-Type": "application/json", "User-Agent": PANE_UA }, body: JSON.stringify({ tab: "edge1" }),
      });
      expect((await pending()).browser_tabs).toBe(1);
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server: the in-app pane chosen by the person is their tab", () => {
  const PANE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/6.28899.2 Chrome/156.0.8078.100 Safari/537.36";
  const base = () => `http://127.0.0.1:${PORT}`;
  const pending = async () => (await fetch(`${base()}/pending`)).json();

  test("with --in-app-browser the pane's poll registers and its /bye counts; ?probe=1 and X-Concept-Probe never do", async () => {
    const proc = startServer(["--in-app-browser"]);
    try {
      await waitReady();
      await fetch(`${base()}/heartbeat?tab=pane1`, { headers: { "User-Agent": PANE_UA } });
      expect((await pending()).browser_tabs).toBe(1);

      // a verification look at the page, marked as a probe, leaves the registry alone
      await fetch(`${base()}/heartbeat?tab=look1&probe=1`, { headers: { "User-Agent": PANE_UA } });
      await fetch(`${base()}/reload?tab=look2&probe=1`, { headers: { "User-Agent": PANE_UA } });
      await fetch(`${base()}/heartbeat?tab=look3`, { headers: { "User-Agent": PANE_UA, "X-Concept-Probe": "1" } });
      expect((await pending()).browser_tabs).toBe(1);

      // the pane's own unload is "the user closed the page"
      await fetch(`${base()}/bye`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": PANE_UA }, body: JSON.stringify({ tab: "pane1" }) });
      const after = await pending();
      expect(after.browser_tabs).toBe(0);
      expect(after.browser_bye_ts).toBeGreaterThan(0);
    } finally {
      await stopServer(proc);
    }
  });

  test("without the flag (Edge default) a pane user agent is still a probe, and ?probe=1 is one for any agent", async () => {
    const proc = startServer();
    try {
      await waitReady();
      await fetch(`${base()}/heartbeat?tab=pane1`, { headers: { "User-Agent": PANE_UA } });
      await fetch(`${base()}/heartbeat?tab=edge1&probe=1`, { headers: { "User-Agent": "Mozilla/5.0 Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0" } });
      expect((await pending()).browser_tabs).toBe(0);
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server per-tab registry and /bye (#397)", () => {
  test("tabs register on ?tab= polls, leave on POST /bye; /pending reports browser_tabs + browser_bye_ts", async () => {
    const proc = startServer();
    try {
      await waitReady();                                                        // a bare GET /reload — no tab id → not registered
      const p0 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p0).toMatchObject({ browser_tabs: 0, browser_bye_ts: 0 });

      await fetch(`http://127.0.0.1:${PORT}/heartbeat?tab=tabA`);              // tab A polls the indicator
      await fetch(`http://127.0.0.1:${PORT}/reload?tab=tabB`);                 // tab B polls the reload watcher
      await fetch(`http://127.0.0.1:${PORT}/heartbeat?tab=<bad id>`);          // invalid id → counted as a poll, not as a tab
      const p1 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p1.browser_tabs).toBe(2);
      expect(p1.browser_ts).toBeGreaterThan(0);

      // Tab A unloads — the beacon carries its id; B is still known → the page is open.
      const bye = await fetch(`http://127.0.0.1:${PORT}/bye`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: "tabA" }),
      });
      expect(bye.ok).toBe(true);
      expect(await bye.json()).toEqual({ ok: true, tabs: 1 });
      const p2 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p2.browser_tabs).toBe(1);
      expect(p2.browser_bye_ts).toBeGreaterThan(0);

      // A bye for an unknown / missing id still stamps browser_bye_ts and never throws.
      await new Promise(r => setTimeout(r, 20));
      const bye2 = await fetch(`http://127.0.0.1:${PORT}/bye`, { method: "POST", body: "" });
      expect(bye2.ok).toBe(true);
      const p3 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p3.browser_bye_ts).toBeGreaterThan(p2.browser_bye_ts);
      expect(p3.browser_tabs).toBe(1);                                           // B untouched

      // Last tab says bye → nothing registered.
      await fetch(`http://127.0.0.1:${PORT}/bye`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: "tabB" }),
      });
      const p4 = await (await fetch(`http://127.0.0.1:${PORT}/pending`)).json();
      expect(p4.browser_tabs).toBe(0);

      // A foreign origin is refused like every other data-bearing POST.
      const evil = await fetch(`http://127.0.0.1:${PORT}/bye`, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: JSON.stringify({ tab: "tabB" }),
      });
      expect(evil.status).toBe(403);
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server submission_id de-dup survives /reset (#finding-10)", () => {
  test("a re-POSTed submission_id is answered as a duplicate and never re-armed, across a restart too", async () => {
    const port = PORT + 3;
    const store = storeFor(port);
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    let proc = spawn(PY, [SERVER, String(port), "--store", store], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      const deadline0 = Date.now() + 10000;
      while (Date.now() < deadline0) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }

      const payload = JSON.stringify({
        submitted: true, action: "finalize", submission_id: "sub-dup-1", decisions: [], comments: [],
      });

      // First POST: accepted normally, bumps version and arms /pending.
      const post1 = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
      });
      expect(post1.ok).toBe(true);
      const body1 = await post1.json();
      expect(body1).toMatchObject({ ok: true, version: 1, durable: true });
      expect(body1.duplicate).toBeUndefined();

      // Claude processes it and resets — this is what wipes the client-side
      // "already in /decisions" check the page relies on first.
      const resetRes = await fetch(url("/reset"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }),
      });
      expect(resetRes.ok).toBe(true);
      const afterReset = await (await fetch(url("/decisions"))).json();
      expect(afterReset.submitted).toBe(false);

      // The queued retry lands AFTER the reset. The bridge must recognize the
      // id from its journal and refuse to re-arm anything.
      const post2 = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
      });
      expect(post2.ok).toBe(true);
      const body2 = await post2.json();
      expect(body2).toMatchObject({ ok: true, durable: true, duplicate: true });
      expect(body2.version).toBeUndefined();

      const afterDup = await (await fetch(url("/decisions"))).json();
      expect(afterDup.submitted).toBe(false); // still not re-armed
      const pendingAfterDup = await (await fetch(url("/pending"))).json();
      expect(pendingAfterDup).toMatchObject({ pending: false, version: 1 }); // untouched

      // A restart must still know the id — it is rebuilt from the journal,
      // not just kept in RAM.
      await stopServer(proc);
      proc = spawn(PY, [SERVER, String(port), "--store", store], { stdio: ["ignore", "pipe", "pipe"] });
      const deadline1 = Date.now() + 10000;
      while (Date.now() < deadline1) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      const post3 = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
      });
      expect(post3.ok).toBe(true);
      const body3 = await post3.json();
      expect(body3).toMatchObject({ ok: true, durable: true, duplicate: true });
      const afterRestartDup = await (await fetch(url("/decisions"))).json();
      expect(afterRestartDup.submitted).toBe(false);

      // A payload with no submission_id at all (older page build) keeps the
      // unconditional-accept behaviour — it is simply a new submission both times.
      const legacyPayload = JSON.stringify({ submitted: true, action: "iterate", decisions: [], comments: [] });
      const leg1 = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: legacyPayload,
      });
      const leg1Body = await leg1.json();
      expect(leg1Body.duplicate).toBeUndefined();
      const leg2 = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: legacyPayload,
      });
      const leg2Body = await leg2.json();
      expect(leg2Body.duplicate).toBeUndefined();
      expect(leg2Body.version).toBeGreaterThan(leg1Body.version);
    } finally {
      await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server watcher id echo — duplicate pulsers / wakers find each other", () => {
  test("POST /heartbeat?pulser= and GET /pending?waker= echo the PREVIOUS poller; an id-less poll keeps the stored one", async () => {
    const proc = startServer();
    try {
      await waitReady();
      const url = (p) => `http://127.0.0.1:${PORT}${p}`;
      const hb = async (q) => (await (await fetch(url("/heartbeat" + q), { method: "POST" })).json());
      const pd = async (q) => (await (await fetch(url("/pending" + q))).json());

      // Nobody has pulsed yet → prev is null; the id-less cron tick never sets one.
      expect((await hb("")).prev_pulser).toBeNull();
      expect((await hb("?pulser=100-1")).prev_pulser).toBeNull();
      expect((await hb("?pulser=100-1")).prev_pulser).toBe("100-1");        // sees itself
      expect((await hb("?pulser=200-2")).prev_pulser).toBe("100-1");        // the younger sees the older
      expect((await hb("")).prev_pulser).toBe("200-2");                     // a tick between two pulses …
      expect((await hb("?pulser=100-1")).prev_pulser).toBe("200-2");        // … does not hide the sibling
      expect((await hb("?pulser=bad id!")).prev_pulser).toBe("100-1");      // junk is ignored, not stored
      expect((await hb("?pulser=100-1")).prev_pulser).toBe("100-1");
      // The pulse itself still lands whatever the query says.
      expect((await (await fetch(url("/heartbeat"))).json()).claude_ts).toBeGreaterThan(0);

      // Same contract on the waker side, independent of the pulser's id.
      expect((await pd("")).prev_waker).toBeNull();
      expect((await pd("?waker=300-3")).prev_waker).toBeNull();
      expect((await pd("?waker=400-4")).prev_waker).toBe("300-3");
      const p = await pd("?waker=300-3");
      expect(p.prev_waker).toBe("400-4");
      expect(typeof p.pending).toBe("boolean");                             // the rest of /pending is untouched
      expect(typeof p.version).toBe("number");                              // (the store on this port may carry
      expect(typeof p.browser_ts).toBe("number");                           //  an earlier test's submission)
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server hardening — origin on every POST, Host check, static fallback", () => {
  test("cross-site POSTs are 403 on /reset /status /progress /heartbeat; wrong Host is 403; dot paths and listings are 404", async () => {
    const proc = startServer();
    try {
      await waitReady();
      const url = (p) => `http://127.0.0.1:${PORT}${p}`;
      for (const p of ["/reset", "/status", "/progress", "/heartbeat"]) {
        const evil = await fetch(url(p), { method: "POST", headers: { "Content-Type": "text/plain", Origin: "http://evil.example" }, body: "{}" });
        expect(evil.status, p).toBe(403);
      }
      const ok = await fetch(url("/heartbeat"), { method: "POST" });          // no Origin (curl/node) still passes
      expect(ok.status).toBe(200);

      // Host header cannot be set through fetch — use a raw http request (DNS rebinding shape).
      const http = await import("node:http");
      const rawStatus = (reqPath, host, method = "GET") => new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: PORT, path: reqPath, method, headers: { Host: host } },
          (res) => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject); req.end();
      });
      expect(await rawStatus("/heartbeat", `evil.example:${PORT}`)).toBe(403);
      expect(await rawStatus("/heartbeat", `localhost:${PORT}`)).toBe(200);
      // HEAD and OPTIONS carry the same guard — HEAD would otherwise leak file existence/size.
      expect(await rawStatus("/package.json", `evil.example:${PORT}`, "HEAD")).toBe(403);
      expect(await rawStatus("/package.json", `localhost:${PORT}`, "HEAD")).toBe(200);
      expect(await rawStatus("/decisions", `evil.example:${PORT}`, "OPTIONS")).toBe(403);
      expect(await rawStatus("/decisions", `localhost:${PORT}`, "OPTIONS")).toBe(204);

      expect((await fetch(url("/.claude/concepts/x/attachments/a.html"))).status).toBe(404);
      expect((await fetch(url("/.git"))).status).toBe(404);
      expect((await fetch(url("/plugins/"))).status).toBe(404);               // listing off
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server reports its html_path (C1 — foreign bridge on a reused port)", () => {
  test("GET/POST /heartbeat, GET /pending and GET /identity name the served concept", async () => {
    const ID_PORT = PORT + 40;
    const htmlDir = fs.mkdtempSync(path.join(os.tmpdir(), "concept-identity-"));
    const html = path.join(htmlDir, "my-concept.html");
    fs.writeFileSync(html, "<html></html>");
    const proc = spawn(PY, [SERVER, String(ID_PORT), "--store", storeFor(ID_PORT), "--html", html], { stdio: ["ignore", "pipe", "pipe"] });
    const url = (p) => `http://127.0.0.1:${ID_PORT}${p}`;
    try {
      const deadline = Date.now() + 10000;
      let up = false;
      while (Date.now() < deadline && !up) {
        try { up = (await fetch(url("/reload"))).ok; } catch { /* not up yet */ }
        if (!up) await new Promise(r => setTimeout(r, 150));
      }
      expect(up).toBe(true);
      const hbGet = await (await fetch(url("/heartbeat"))).json();
      const hbPost = await (await fetch(url("/heartbeat"), { method: "POST" })).json();
      const pending = await (await fetch(url("/pending"))).json();
      const id = await (await fetch(url("/identity"))).json();
      expect(path.isAbsolute(id.html_path)).toBe(true);
      expect(path.basename(id.html_path)).toBe("my-concept.html");
      for (const body of [hbGet, hbPost, pending]) expect(body.html_path).toBe(id.html_path);
      // /identity has no side effects: the browser poll stamp does not move.
      await new Promise(r => setTimeout(r, 20));
      await fetch(url("/identity"));
      const after = await (await fetch(url("/pending"))).json();
      expect(after.browser_ts).toBe(pending.browser_ts);
      const evil = await fetch(url("/identity"), { headers: { Origin: "http://evil.example" } });
      expect(evil.status).toBe(403);
    } finally {
      await stopServer(proc);
      fs.rmSync(htmlDir, { recursive: true, force: true });
    }
  });

  test("GET / redirects to the served page under the served directory (#1323)", async () => {
    const R_PORT = PORT + 41;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "concept-root-"));
    fs.mkdirSync(path.join(root, "docs", "concepts"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "concepts", "my page.html"), "<html></html>");
    const proc = spawn(PY, [SERVER, String(R_PORT), root, "--store", storeFor(R_PORT), "--html", "docs/concepts/my page.html"],
      { stdio: ["ignore", "pipe", "pipe"] });
    const url = (p) => `http://127.0.0.1:${R_PORT}${p}`;
    try {
      const deadline = Date.now() + 10000;
      let up = false;
      while (Date.now() < deadline && !up) {
        try { up = (await fetch(url("/reload"))).ok; } catch { /* not up yet */ }
        if (!up) await new Promise(r => setTimeout(r, 150));
      }
      expect(up).toBe(true);
      const r = await fetch(url("/"), { redirect: "manual" });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/docs/concepts/my%20page.html");
      const page = await fetch(url("/docs/concepts/my%20page.html"));
      expect(page.status).toBe(200);
    } finally {
      await stopServer(proc);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!PY)("concept-server keeps the last /reset stamp across a new submission (#1068)", () => {
  test("_processed_at survives the next submission: the browser and the title hook rely on it", async () => {
    const port = PORT + 42;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const proc = spawn(PY, [SERVER, String(port), "--store", storeFor(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const submit = () => fetch(url("/decisions"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ submitted: true, action: "finalize", decisions: [], comments: [] }),
    });
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      expect((await (await submit()).json()).version).toBe(1);
      const reset = await fetch(url("/reset"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }),
      });
      expect(reset.ok).toBe(true);
      const stamp = (await (await fetch(url("/decisions"))).json())._processed_at;
      expect(stamp).toBeTruthy();

      expect((await (await submit()).json()).version).toBe(2);
      const second = await (await fetch(url("/decisions"))).json();
      expect(second.submitted).toBe(true);
      expect(second._version).toBe(2);
      expect(second._processed_at).toBe(stamp);
    } finally {
      await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server no-new-round gate — /reset needs a /reload after an iterate submission", () => {
  test("428 until /reload advanced; no_round opt-out is journalled; finalize stays exempt", async () => {
    const port = PORT + 41;
    const store = storeFor(port);
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const proc = spawn(PY, [SERVER, String(port), "--store", store], { stdio: ["ignore", "pipe", "pipe"] });
    const post = (p, body) => fetch(url(p), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: body == null ? undefined : JSON.stringify(body),
    });
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }

      // The 2026-10-20 incident: submission → /reset without a new round.
      expect((await post("/decisions", { submitted: true, action: "iterate", iteration: "7", decisions: [], comments: [] })).ok).toBe(true);
      const blocked = await post("/reset", { version: 1 });
      expect(blocked.status).toBe(428);
      expect(await blocked.json()).toMatchObject({ ok: false, reason: "no_reload_since_submission", version: 1 });
      expect((await (await fetch(url("/pending"))).json()).pending).toBe(true); // still armed — nothing lost
      expect((await post("/reset")).status).toBe(428); // a version-less legacy reset too

      // The normal protocol: /reload, then /reset.
      expect((await post("/reload")).ok).toBe(true);
      expect((await post("/reset", { version: 1 })).ok).toBe(true);
      expect((await (await fetch(url("/pending"))).json()).pending).toBe(false);

      // A /reload BEFORE the next submission does not count for it.
      expect((await post("/decisions", { submitted: true, action: "implement", decisions: [], comments: [] })).ok).toBe(true);
      expect((await post("/reset", { version: 2 })).status).toBe(428);

      // The explicit opt-out passes and lands in the journal.
      expect((await post("/reset", { version: 2, no_round: "answered in chat" })).ok).toBe(true);
      expect(fs.readFileSync(path.join(store, "journal.jsonl"), "utf8")).toMatch(/"no_round"[^\n]*answered in chat/);

      // A version mismatch still answers 409, not 428.
      expect((await post("/decisions", { submitted: true, action: "iterate", decisions: [], comments: [] })).ok).toBe(true);
      expect((await post("/reset", { version: 2 })).status).toBe(409);

      // finalize (discard = reset-only) is exempt.
      expect((await post("/decisions", { submitted: true, action: "finalize", decisions: [], comments: [] })).ok).toBe(true);
      expect((await post("/reset", { version: 4 })).ok).toBe(true);
    } finally {
      await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server close-out result for the Fertig-Seite", () => {
  test("/status finished is echoed to the tab, junk is dropped, /closed-ack reports the tab has it", async () => {
    const port = PORT + 9;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const proc = spawn(PY, [SERVER, String(port), "--store", storeFor(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const post = (p, body) => fetch(url(p), { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const decisions = async () => (await fetch(url("/decisions"))).json();
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      expect(await (await fetch(url("/closed-ack"))).json()).toEqual({ ack: false });

      const finished = { state: "shipped", sub: "v1.2.0", links: [{ label: "PR", href: "https://x.test/1" }], next: ["Promote"] };
      expect((await post("/status", { phase: "closed", finished })).ok).toBe(true);
      expect(await decisions()).toMatchObject({ _phase: "closed", _finished: finished });

      await post("/status", { phase: "closed", finished: "not an object" });
      expect((await decisions())._finished ?? null).toBeNull();
      await post("/status", { phase: "closed", finished: { state: "closed", sub: "x".repeat(9000) } });
      expect((await decisions())._finished ?? null).toBeNull();

      // A Windows curl sends `-d '…'` in cp1252: "Übergabe" must still land, not a silent phase "".
      const cp1252 = Buffer.concat([Buffer.from('{"phase":"closed","finished":{"state":"shipped","left":["Echte '), Buffer.from([0xdc]), Buffer.from('bergabe"]}}')]);
      const r = await fetch(url("/status"), { method: "POST", headers: { "Content-Type": "application/json" }, body: cp1252 });
      expect(await r.json()).toMatchObject({ ok: true, phase: "closed" });
      expect((await decisions())._finished).toEqual({ state: "shipped", left: ["Echte Übergabe"] });
      // Broken JSON is a 400, never an "ok" that stored nothing.
      const bad = await fetch(url("/status"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{nope" });
      expect(bad.status).toBe(400);

      // The page answers without a body: the wait loop in step5-finalize.md § D ends on it.
      expect((await post("/closed-ack")).ok).toBe(true);
      expect(await (await fetch(url("/closed-ack"))).json()).toEqual({ ack: true });
    } finally {
      await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server finalize:done is the finish signal (#1175)", () => {
  test("/progress finalize:done sets phase closed with a default finished; /shutdown waits for the ack", async () => {
    const port = PORT + 11;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const proc = spawn(PY, [SERVER, String(port), "--store", storeFor(port)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CONCEPT_SHUTDOWN_ACK_WAIT_S: "3" },
    });
    const post = (p, body) => fetch(url(p), { method: "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const decisions = async () => (await fetch(url("/decisions"))).json();
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      await post("/progress", { action: "finalize", step: "ship", status: "running" });
      expect((await decisions())._phase ?? "").toBe("");
      expect((await post("/progress", { action: "finalize:done", step: "closed", status: "done" })).ok).toBe(true);
      expect(await decisions()).toMatchObject({ _phase: "closed", _finished: { state: "closed" } });
      await post("/status", { phase: "closed", finished: { state: "shipped", sub: "v1" } });
      await post("/progress", { action: "finalize:done", step: "closed", status: "done" });
      expect((await decisions())._finished).toEqual({ state: "shipped", sub: "v1" });

      expect((await post("/shutdown")).ok).toBe(true);
      await new Promise(r => setTimeout(r, 1000));
      expect(proc.exitCode).toBeNull();
      expect((await post("/closed-ack")).ok).toBe(true);
      const t0 = Date.now();
      while (proc.exitCode === null && Date.now() - t0 < 4000) await new Promise(r => setTimeout(r, 100));
      expect(proc.exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("concept-server html-gone hold - the page file vanishing mid close-out (B5)", () => {
  const run = (body) => {
    const code = [
      "import importlib.util,json,sys",
      `spec=importlib.util.spec_from_file_location('cs', ${JSON.stringify(SERVER)})`,
      "m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      body,
    ].join("\n");
    const r = spawnSync(PY, ["-c", code], { encoding: "utf8", timeout: 15000 });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout.trim().split("\n").pop());
  };

  test("a finalize in flight publishes the neutral closed state and holds the bridge until the tab acks", () => {
    const out = run(`
m._decisions=json.dumps({'submitted':True,'action':'finalize'})
a=m._html_gone_hold(0)
st=[m._phase, m._finished]
b=m._html_gone_hold(m.HTML_GONE_ACK_WAIT_S*1000+1)
m._closed_ack=True
c=m._html_gone_hold(0)
print(json.dumps([a,st,b,c]))`);
    expect(out).toEqual([true, ["closed", { state: "closed" }], false, false]);
  });

  test("a stage finalize (final:false) is no session end and needs a reload; final true/absent stay as before", () => {
    const out = run(`
n=lambda o: m._reset_needs_reload(json.dumps(o))
stage={'submitted':True,'action':'finalize','final':False,'stage':'A','next':'B'}
m._decisions=json.dumps(stage)
hold=m._html_gone_hold(0)
print(json.dumps([n(stage), m._finalize_submitted(json.dumps(stage)), hold, m._phase,
  n({'submitted':True,'action':'finalize','final':True}), n({'submitted':True,'action':'finalize'}),
  m._finalize_submitted(json.dumps({'submitted':True,'action':'finalize','final':True}))]))`);
    expect(out).toEqual([true, false, false, "", false, false, true]);
  });

  test("no finalize in flight - the old shutdown stands; a posted done phase is held too", () => {
    const out = run(`
a=m._html_gone_hold(0)
m._phase='closed'
b=m._html_gone_hold(0)
print(json.dumps([a,b,m._finished]))`);
    expect(out).toEqual([false, true, null]);
  });
});

describe.skipIf(!PY)("concept-server owner-gone mark (#1295)", () => {
  test("POST /owner-gone reports the pending submission without stamping picked-up; /heartbeat says owner_gone until the next pulse", async () => {
    const proc = startServer();
    try {
      await waitReady();
      const url = (p) => `http://127.0.0.1:${PORT}${p}`;
      const sub = await fetch(url("/decisions"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submitted: true, action: "implement", submission_id: `owner-gone-${Date.now()}`, decisions: [], comments: [] }),
      });
      expect(sub.ok).toBe(true);
      const { version } = await sub.json();
      expect((await (await fetch(url("/heartbeat"))).json()).owner_gone).toBe(false);
      const gone = await (await fetch(url("/owner-gone"), { method: "POST" })).json();
      expect(gone).toMatchObject({ ok: true, pending: true, version, action: "implement" });
      // Nobody picked it up: the page must not advance to "Claude verarbeitet".
      expect((await (await fetch(url("/decisions"))).json())._picked_up_at).toBeFalsy();
      expect((await (await fetch(url("/heartbeat"))).json()).owner_gone).toBe(true);
      // A resumed session's pulser clears it.
      await fetch(url("/heartbeat?pulser=500-5"), { method: "POST" });
      expect((await (await fetch(url("/heartbeat"))).json()).owner_gone).toBe(false);
    } finally {
      await stopServer(proc);
    }
  });
});

describe.skipIf(!PY)("concept-server never replaces an unprocessed close-out (#1289)", () => {
  test("a review after a pending finalize is refused 409 and /decisions still holds the finalize; supersedes and a re-posted finalize pass", async () => {
    const port = PORT + 43;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const proc = spawn(PY, [SERVER, String(port), "--store", storeFor(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const post = (o) => fetch(url("/decisions"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ submitted: true, decisions: [], comments: [], submission_id: `s-${Math.random()}`, ...o }),
    });
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try { if ((await fetch(url("/reload"))).ok) break; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 150));
      }
      const fin = await (await post({ action: "finalize", iteration: "8", stage: "B", final: false })).json();
      expect(fin.version).toBe(1);
      // The journal's v9..v13: five review clicks from the switch of round 6.
      for (let i = 0; i < 5; i++) {
        const r = await post({ action: "review", iteration: "6" });
        expect(r.status).toBe(409);
        expect(await r.json()).toMatchObject({ ok: false, reason: "finalize_in_flight", pending_version: 1, pending_action: "finalize" });
      }
      for (const action of ["iterate", "implement", "refine"]) expect((await post({ action })).status).toBe(409);
      const cur = await (await fetch(url("/decisions"))).json();
      expect(cur).toMatchObject({ submitted: true, action: "finalize", iteration: "8", _version: 1 });
      const pend = await (await fetch(url("/pending"))).json();
      expect(pend).toMatchObject({ pending: true, version: 1, action: "finalize" });
      // A wrong supersedes is still refused; the right one is the explicit, documented override.
      expect((await post({ action: "review", supersedes: 7 })).status).toBe(409);
      expect((await post({ action: "review", supersedes: true })).status).toBe(409);
      // A finalize over a finalize (re-post of the same close-out) stays allowed.
      expect((await (await post({ action: "finalize", iteration: "8" })).json()).version).toBe(2);
      expect((await (await post({ action: "review", iteration: "8", supersedes: 2 })).json()).version).toBe(3);
      // After the close-out is processed (/reset) anything goes again.
      await post({ action: "finalize", supersedes: 3 });
      const reset = await fetch(url("/reset"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: 4 }) });
      expect(reset.ok).toBe(true);
      expect((await post({ action: "review" })).status).toBe(200);
    } finally {
      await stopServer(proc);
    }
  }, 30000);
});

describe.skipIf(!PY)("a store whose state.json lags behind the journal", () => {
  const payload = (id) => JSON.stringify({ submitted: true, action: "iterate", submission_id: id, decisions: [], comments: ["für später"] });
  const sub = (version, id) => ({ type: "submission", version, payload: payload(id) });
  const idle = '{"submitted": false, "decisions": [], "comments": []}';

  async function boot(name, journal, state) {
    const store = path.join(STORE_ROOT, name);
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, "journal.jsonl"), journal.map((r) => JSON.stringify(r) + "\n").join(""));
    if (state !== undefined) fs.writeFileSync(path.join(store, "state.json"), state);
    const proc = spawn(PY, [SERVER, String(PORT), "--store", store], { stdio: ["ignore", "ignore", "ignore"] });
    try {
      await waitReady();
      const get = async (p) => (await fetch(`http://127.0.0.1:${PORT}${p}`)).json();
      return { pending: await get("/pending"), decisions: await get("/decisions"), marker: fs.existsSync(path.join(store, "UNPROCESSED")) };
    } finally { await stopServer(proc); }
  }

  test("the submission is served, not lost behind a \"duplicate\" answer", async () => {
    const old = JSON.stringify({ version: 1, decisions: idle, processed_at: "t" });
    for (const [name, state] of [["lag", old], ["cut", '{"version": 2, "deci'], ["none", undefined]]) {
      const r = await boot(name, [sub(1, "a"), { type: "processed", version: 1, processed_at: "t" }, sub(2, "b")], state);
      expect(r.pending).toMatchObject({ pending: true, version: 2 });
      expect(r.decisions.comments).toEqual(["für später"]);
      expect(r.marker).toBe(true);
    }
  }, 60000);

  test("a submission the journal knows as processed does not come back", async () => {
    const state = JSON.stringify({ version: 1, decisions: payload("a") });
    const r = await boot("done", [sub(1, "a"), { type: "processed", version: 1, processed_at: "t" }], state);
    expect(r.pending).toMatchObject({ pending: false, version: 1 });
  }, 60000);
});
