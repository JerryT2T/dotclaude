import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { findStaleTitles, interruptedFor, limitFor, offlineFor } from "../lib/stale-titles.js";
import { buildContext, nextSeen, finalize } from "./ss.title.sweep.js";
import { keepPending, readPending, readAllPending, markPrompted, dropPending, TTL_MS } from "../lib/title-pending.js";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const NOW = Date.parse("2026-10-23T12:00:00Z");
const MIN = 60_000;

let tmp, root, gov;

/** A session `id` under `slug` with `title`, its transcript last written `ageMin` ago. */
function session(slug, id, title, ageMin, { sidecarAgeMin = ageMin } = {}) {
  const dir = path.join(root, slug, id);
  fs.mkdirSync(dir, { recursive: true });
  const sidecar = path.join(dir, "custom-title.json");
  fs.writeFileSync(sidecar, JSON.stringify({ customTitle: title }));
  const jsonl = path.join(root, slug, `${id}.jsonl`);
  fs.writeFileSync(jsonl, "{}\n");
  const at = (m) => new Date(NOW - m * MIN);
  fs.utimesSync(sidecar, at(sidecarAgeMin), at(sidecarAgeMin));
  fs.utimesSync(jsonl, at(ageMin), at(ageMin));
}

const find = (o = {}) => findStaleTitles({ root, governorDir: gov, now: NOW, ...(o.bridge ? {} : { bootMs: 0 }), ...o });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "title-sweep-"));
  root = path.join(tmp, "projects");
  gov = path.join(tmp, "governor");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(gov, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("interruptedFor", () => {
  test("every ⏳ form becomes Interrupted on the bare title", () => {
    expect(interruptedFor("⏳ ➜ 🤖 Fix login")).toBe("👉 ➜ ⚡ Fix login");
    expect(interruptedFor("⏳ ➜ 🤖🤖🤖 Phase 1")).toBe("👉 ➜ ⚡ Phase 1");
    expect(interruptedFor("⏳ ➜ 🚀 Ship it")).toBe("👉 ➜ ⚡ Ship it");
    expect(interruptedFor("⏳ ┃ 🧭 Concept ➜ 🤖 Phase 3")).toBe("👉 ➜ ⚡ Phase 3");
    expect(interruptedFor("⏳ Übungen")).toBe("👉 ➜ ⚡ Übungen");
  });

  test("non-⏳ and empty titles stay", () => {
    expect(interruptedFor("👉 ➜ 🧭 Page")).toBeNull();
    expect(interruptedFor("🔴 ➜ 🧭 Page")).toBeNull();
    expect(interruptedFor("🟩 ➜ 📊 X")).toBeNull();
    expect(interruptedFor("Plain title")).toBeNull();
    expect(interruptedFor("⏳ ")).toBeNull();
    expect(interruptedFor(null)).toBeNull();
  });
});

describe("offlineFor", () => {
  test("concept heads get the red status, everything else stays", () => {
    expect(offlineFor("👉 ➜ 🧭 Page")).toBe("🔴 ➜ 🧭 Page");
    expect(offlineFor("⏳ ➜ 🧭 Page")).toBe("🔴 ➜ 🧭 Page");
    expect(offlineFor("🔴 ➜ 🧭 Page")).toBeNull();
    expect(offlineFor("⏳ ➜ 🤖 Page")).toBeNull();
    expect(offlineFor("👉 ➜ 🧭 ")).toBeNull();
  });
});

describe("findStaleTitles", () => {
  test("finds an idle ⏳ session, skips idle-too-briefly, non-⏳ and self", () => {
    session("C--r-app", "aaa", "⏳ ➜ 🤖 Crashed work", 30);
    session("C--r-app", "bbb", "⏳ ➜ 🤖 Just now", 1);
    session("C--r-app", "ccc", "🟩 ➜ 📦 Done", 30);
    session("C--r-app", "self", "⏳ ➜ 🤖 Me", 30);
    expect(find({ selfId: "self" }).map((s) => [s.sessionId, s.next]))
      .toEqual([["aaa", "👉 ➜ ⚡ Crashed work"]]);
  });

  test("#1472: a session whose transcript ends before the last boot reads Reboot, not Interrupted", () => {
    session("C--r-app", "cut", "⏳ ➜ 🤖🤖🤖 Testkette", 22 * 60);
    session("C--r-app", "sub", "🔗 🧘 ➜ 🤖 Wartet", 22 * 60);
    session("C--r-app", "crash", "⏳ ➜ 🤖 Nach dem Start", 10);
    session("C--r-app", "done", "🟩 ➜ 📦 Fertig", 22 * 60);
    expect(Object.fromEntries(find({ bootMs: NOW - 60 * MIN }).map((s) => [s.sessionId, s.next]))).toEqual({
      cut: "👉 ➜ 💻 Testkette",
      sub: "🔗 👉 ➜ 💻 Wartet",
      crash: "👉 ➜ ⚡ Nach dem Start",
    });
  });

  test("a live governor pid keeps the session (process still there)", () => {
    session("C--r-app", "live", "⏳ ➜ 🤖🤖🤖 Agents running", 30);
    fs.writeFileSync(path.join(gov, "live.json"), JSON.stringify({ claudePid: process.pid }));
    session("C--r-app", "dead", "⏳ ➜ 🤖 Gone", 30);
    fs.writeFileSync(path.join(gov, "dead.json"), JSON.stringify({ claudePid: 2 ** 22 + 12345 }));
    expect(find().map((s) => s.sessionId)).toEqual(["dead"]);
  });

  test("a turn the usage limit cut reads Limit, not Interrupted — also while its process still lives", () => {
    const limitLine = JSON.stringify({ type: "assistant", error: "rate_limit", isApiErrorMessage: true, timestamp: "2026-10-23T11:30:00Z", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your weekly limit · resets 10:50pm (Europe/Berlin)" }] } });
    const write = (id, lines) => {
      const jsonl = path.join(root, "C--r-app", id + ".jsonl");
      fs.writeFileSync(jsonl, lines.join("\n") + "\n");
      const at = new Date(NOW - 30 * MIN);
      fs.utimesSync(jsonl, at, at);
    };
    session("C--r-app", "cut", "⏳ ➜ 🤖🤖🤖 Home Browser-Wahl", 30);
    write("cut", ['{"type":"user"}', limitLine]);
    session("C--r-app", "cutlive", "🔗 ⏳ ➜ 🤖 Titel ohne Vortext", 30);
    fs.writeFileSync(path.join(gov, "cutlive.json"), JSON.stringify({ claudePid: process.pid }));
    write("cutlive", [limitLine]);
    // Answered normally since the stop: the limit is history, the crash rule applies.
    session("C--r-app", "past", "⏳ ➜ 🤖 Weiter", 30);
    write("past", [limitLine, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } })]);
    // A finished title is never touched, whatever the transcript ends on.
    session("C--r-app", "done", "🟩 ➜ 📦 Fertig", 30);
    write("done", [limitLine]);
    expect(Object.fromEntries(find().map((s) => [s.sessionId, s.next]))).toEqual({
      cut: "👉 ➜ 🔋 Home Browser-Wahl",
      cutlive: "🔗 👉 ➜ 🔋 Titel ohne Vortext",
      past: "👉 ➜ ⚡ Weiter",
    });
    expect(limitFor("🟩 ➜ 📦 Fertig")).toBeNull();
    // A title an older version left on the worded head loses the word with the rename.
    expect(limitFor("⏳ ➜ 🤖 Team ┃ Home Browser-Wahl")).toBe("👉 ➜ 🔋 Home Browser-Wahl");
  });

  test("#964: a live session idle for an hour with only a dev server open is handed on; real open work keeps it", () => {
    const launch = (id, cmd) => [
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd, run_in_background: true } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "Command running in background with ID: " + id + ". Output is being written to: C:\t\\" + id + ".output. You will be notified when it completes." }] }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n";
    for (const [id, cmd] of [["srv", "ng serve"], ["tst", "npm test"]]) {
      session("C--r-app", id, "⏳ ➜ 🤖🤖🤖 Work", 90);
      fs.writeFileSync(path.join(gov, id + ".json"), JSON.stringify({ claudePid: process.pid }));
      const jsonl = path.join(root, "C--r-app", id + ".jsonl");
      fs.writeFileSync(jsonl, launch("bg" + id, cmd));
      const at = new Date(NOW - 90 * MIN);
      fs.utimesSync(jsonl, at, at);
    }
    expect(find().map((s) => s.sessionId)).toEqual(["srv"]);
  });

  // #1473: waiting for its own test run or build is work, not Interrupted.
  describe("own background work still running", () => {
    const bash = (id) => [
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test", run_in_background: true } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `Command running in background with ID: ${id}. Output is being written to: C:\\t\\${id}.output. You will be notified when it completes.` }] }] } },
    ];
    const agent = (id) => [
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Agent", input: { description: "x", run_in_background: true } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `Async agent launched successfully.\nagentId: ${id}` }] }] } },
    ];
    const at = (min) => new Date(NOW - min * MIN);
    const open = (id, ageMin, lines) => {
      session("C--r-app", id, "⏳ ➜ 🤖 Testlauf", ageMin);
      const jsonl = path.join(root, "C--r-app", `${id}.jsonl`);
      fs.writeFileSync(jsonl, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      fs.utimesSync(jsonl, at(ageMin), at(ageMin));
    };
    const claudeRecord = (id, pid, startedAt = NOW) => {
      fs.mkdirSync(path.join(tmp, "sessions"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, startedAt }));
    };

    test("a shell task holds the hourglass, also after hours and without a governor record", () => {
      open("gov", 5 * 60, bash("b1"));
      fs.writeFileSync(path.join(gov, "gov.json"), JSON.stringify({ claudePid: process.pid }));
      open("own", 5 * 60, bash("b2"));
      claudeRecord("own", process.pid);
      expect(find()).toEqual([]);
    });

    test("a dead process or a record from before the boot holds nothing", () => {
      open("gone", 30, bash("b3"));
      claudeRecord("gone", 2 ** 22 + 12345);
      open("old", 30, bash("b4"));
      claudeRecord("old", process.pid, NOW - 120 * MIN);
      expect(find({ bootMs: NOW - 60 * MIN }).map((s) => s.sessionId).sort()).toEqual(["gone", "old"]);
      claudeRecord("old", process.pid, null);
      expect(find({ bootMs: NOW - 60 * MIN }).map((s) => s.sessionId).sort()).toEqual(["gone", "old"]);
    });

    test("an agent holds it only while its own transcript moves", () => {
      for (const [id, min] of [["busy", 5], ["lost", 5 * 60]]) {
        open(id, 5 * 60, agent(`a${id}`));
        fs.writeFileSync(path.join(gov, `${id}.json`), JSON.stringify({ claudePid: process.pid }));
        const dir = path.join(root, "C--r-app", id, "subagents");
        fs.mkdirSync(dir);
        const own = path.join(dir, "agent-1.jsonl");
        fs.writeFileSync(own, "{}\n");
        fs.utimesSync(own, at(min), at(min));
      }
      expect(find().map((s) => s.sessionId)).toEqual(["lost"]);
    });
  });

  test("a session under several slugs: newest sidecar wins, newest transcript decides idleness", () => {
    session("C--r-app", "moved", "⏳ ➜ 🤖 Old name", 600);
    session("C--r-app--claude-worktrees-x", "moved", "⏳ ➜ 🤖 New name", 20);
    expect(find().map((s) => s.title)).toEqual(["⏳ ➜ 🤖 New name"]);
    session("C--r-app--claude-worktrees-y", "moved", "⏳ ➜ 🤖 Old", 1, { sidecarAgeMin: 900 });
    expect(find()).toEqual([]);
  });

  test("sidecars older than 7 days and already-seen transcripts are skipped", () => {
    session("C--r-app", "old", "⏳ ➜ 🤖 Ancient", 8 * 24 * 60);
    session("C--r-app", "seen", "⏳ ➜ 🤖 Reported", 30);
    const seenMtime = NOW - 30 * MIN;
    expect(find({ seen: { seen: seenMtime } })).toEqual([]);
    expect(find({ seen: { seen: seenMtime - 1 } }).map((s) => s.sessionId)).toEqual(["seen"]);
  });

  describe("concept offline (🔴)", () => {
    const WT = "P:\\Projects\\app\\.claude\\worktrees\\x";
    let reg;
    const withCwd = (id, cwd) => {
      const jsonl = path.join(root, "C--r-app", `${id}.jsonl`);
      const st = fs.statSync(jsonl);
      fs.writeFileSync(jsonl, JSON.stringify({ type: "user", cwd }) + "\n");
      fs.utimesSync(jsonl, st.atime, st.mtime);
    };
    const bridgeEntry = (port, o) => fs.writeFileSync(path.join(reg, `${port}.json`),
      JSON.stringify({ port, pid: 4242, worktree: WT, html_path: "docs/concepts/a.html", started_at: new Date(NOW - 10 * MIN).toISOString(), ...o }));
    const findB = (o = {}) => find({ bridge: { registryDir: reg, bootMs: NOW - 60 * MIN, tmpDir: tmp, isAlive: (pid) => pid === 4242, ...o } });

    beforeEach(() => { reg = path.join(tmp, "bridges"); fs.mkdirSync(reg, { recursive: true }); });

    test("a waiting concept without a bridge turns red", () => {
      session("C--r-app", "cw", "👉 ➜ 🧭 Review page", 30);
      withCwd("cw", WT);
      expect(findB().map((s) => [s.sessionId, s.next])).toEqual([["cw", "🔴 ➜ 🧭 Review page"]]);
    });

    test("a working concept without a bridge turns red, not Interrupted", () => {
      session("C--r-app", "cx", "⏳ ➜ 🧭 Round 3", 30);
      withCwd("cx", WT);
      expect(findB().map((s) => s.next)).toEqual(["🔴 ➜ 🧭 Round 3"]);
    });

    test("a live bridge for the worktree keeps the title", () => {
      session("C--r-app", "cl", "👉 ➜ 🧭 Live", 30);
      withCwd("cl", WT);
      bridgeEntry(8800);
      expect(findB()).toEqual([]);
    });

    test("a registry entry from before the last boot is dead even if its pid is reused", () => {
      session("C--r-app", "cb", "👉 ➜ 🧭 Rebooted", 30);
      withCwd("cb", WT);
      bridgeEntry(8801, { started_at: new Date(NOW - 120 * MIN).toISOString() });
      expect(findB().map((s) => s.sessionId)).toEqual(["cb"]);
    });

    test("an entry for another worktree or a dead pid does not count", () => {
      session("C--r-app", "co", "👉 ➜ 🧭 Other", 30);
      withCwd("co", WT);
      bridgeEntry(8802, { worktree: "P:\\Projects\\other" });
      bridgeEntry(8803, { pid: 1 });
      expect(findB().map((s) => s.sessionId)).toEqual(["co"]);
    });

    test("the concept checkout from the watcher pointer counts too (#1090)", () => {
      session("C--r-app", "cp", "👉 ➜ 🧭 Elsewhere", 30);
      withCwd("cp", "P:\\Projects\\launcher");
      fs.writeFileSync(path.join(tmp, "dotclaude-devops-concept-state-cp"), path.join(WT, ".claude", "concept-active.json")); // the OS writes its own separator
      bridgeEntry(8804);
      expect(findB()).toEqual([]);
    });

    test("another page's living bridge in the same directory does not count", () => {
      session("C--r-app", "c2", "👉 ➜ 🧭 Older", 30);
      const dir = path.join(tmp, "two");
      fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
      withCwd("c2", dir);
      const state = path.join(dir, ".claude", "concept-active.a.json");
      fs.writeFileSync(state, JSON.stringify({ port: 8805, html_path: "docs/concepts/a.html" }));
      fs.writeFileSync(path.join(tmp, "dotclaude-devops-concept-state-c2"), state);
      const entry = (port) => fs.writeFileSync(path.join(reg, `${port}.json`), JSON.stringify({ port, pid: 4242, worktree: dir, started_at: new Date(NOW - 20 * MIN).toISOString() }));
      entry(8806);
      expect(findB()).toHaveLength(1);
      entry(8805);
      expect(findB()).toEqual([]);
    });

    test("no known cwd keeps a waiting concept as it is", () => {
      session("C--r-app", "cn", "👉 ➜ 🧭 Unknown", 30);
      expect(findB()).toEqual([]);
    });
  });

  describe("#1299 the deferred list is re-checked when it is delivered", () => {
    const WT = "P:\\Projects\\app\\.claude\\worktrees\\x";
    let reg;
    const bridge = () => ({ registryDir: reg, bootMs: NOW - 60 * MIN, tmpDir: tmp, isAlive: (pid) => pid === 4242 });
    const withCwd = (id, cwd, ageMin) => {
      const jsonl = path.join(root, "C--r-app", `${id}.jsonl`);
      fs.writeFileSync(jsonl, JSON.stringify({ type: "user", cwd }) + "\n");
      const at = new Date(NOW - ageMin * MIN);
      fs.utimesSync(jsonl, at, at);
    };
    beforeEach(() => { reg = path.join(tmp, "bridges"); fs.mkdirSync(reg, { recursive: true }); });

    test("a concept whose bridge came back and whose session ran since the scan gets no row; an unchanged dead one keeps its row", () => {
      session("C--r-app", "live", "👉 ➜ 🧭 Beta-Web Polish", 30);
      withCwd("live", WT, 30);
      session("C--r-app", "dead", "👉 ➜ 🧭 Still Dead", 30);
      withCwd("dead", "P:\\Projects\\other", 30);
      const scanned = find({ bridge: bridge() });
      expect(scanned.map((s) => s.next).sort()).toEqual(["🔴 ➜ 🧭 Beta-Web Polish", "🔴 ➜ 🧭 Still Dead"]);
      // After the scan: the session relaunched its bridge and ran a turn (back on the same title).
      fs.writeFileSync(path.join(reg, "8759.json"), JSON.stringify({ port: 8759, pid: 4242, worktree: WT, started_at: new Date(NOW - 5 * MIN).toISOString() }));
      const later = new Date(NOW + 5 * MIN);
      fs.utimesSync(path.join(root, "C--r-app", "live.jsonl"), later, later);
      const ctx = finalize({ revalidate: true, stale: JSON.parse(JSON.stringify(scanned)) }, { bridge: bridge() });
      expect(ctx).not.toContain("Beta-Web Polish");
      expect(ctx).toContain('"👉 ➜ 🧭 Still Dead" → "🔴 ➜ 🧭 Still Dead"');
    });

    test("each check alone drops the entry: a live bridge, a newer transcript, a vanished transcript", () => {
      session("C--r-app", "b", "👉 ➜ 🧭 Bridge Back", 30);
      withCwd("b", WT, 30);
      session("C--r-app", "t", "⏳ ➜ 🤖 Ran Again", 30);
      session("C--r-app", "g", "⏳ ➜ 🤖 Gone", 30);
      const scanned = find({ bridge: bridge() });
      expect(scanned).toHaveLength(3);
      fs.writeFileSync(path.join(reg, "8760.json"), JSON.stringify({ port: 8760, pid: 4242, worktree: WT, started_at: new Date(NOW - 5 * MIN).toISOString() }));
      const later = new Date(NOW + MIN);
      fs.utimesSync(path.join(root, "C--r-app", "t.jsonl"), later, later);
      fs.rmSync(path.join(root, "C--r-app", "g.jsonl"));
      expect(finalize({ revalidate: true, stale: scanned }, { bridge: bridge() })).toBeNull();
      expect(finalize({ revalidate: true }, { bridge: bridge() })).toBeNull();
    });
  });

  test("missing root → empty", () => {
    expect(findStaleTitles({ root: path.join(tmp, "nope"), now: NOW })).toEqual([]);
  });
});

describe("ss.title.sweep context", () => {
  test("silent without candidates", () => {
    expect(buildContext([])).toBeNull();
  });

  test("lists exact old → new titles and the isRunning:false guard", () => {
    const ctx = buildContext([{ sessionId: "a", title: "⏳ ➜ 🤖 X", next: "👉 ➜ ⚡ X", mtimeMs: 1 }]);
    expect(ctx).toContain("isRunning:false");
    expect(ctx).toContain("list_sessions");
    expect(ctx).toContain('"⏳ ➜ 🤖 X" → "👉 ➜ ⚡ X"');
  });

  test("seen map records new entries and drops ones past the TTL", () => {
    const out = nextSeen({ keep: NOW - MIN, drop: NOW - 15 * 24 * 60 * MIN, bad: "x" }, [{ sessionId: "n", mtimeMs: 5 }], NOW);
    expect(out).toEqual({ keep: NOW - MIN, n: 5 });
  });
});

describe("#1375 a title a headless resume could not set", () => {
  const TEAM = "⏳ ➜ 🤖🤖🤖 X";
  const SHIPPED = "🟩 ➜ 🚀 X";
  let dir;
  beforeEach(() => { dir = path.join(tmp, "pending"); });
  const sweep = (o = {}) => find({ pending: readAllPending({ dir }), dropPending: (id) => dropPending(id, { dir }), ...o });

  test("the rename list carries the demanded title, not Interrupted; after the rename the entry is gone", () => {
    session("C--r-app", "gov", TEAM, 30);
    keepPending("gov", { from: TEAM, title: SHIPPED }, { dir });
    const stale = sweep();
    expect(stale.map((s) => [s.title, s.next])).toEqual([[TEAM, SHIPPED]]);
    expect(buildContext(stale)).toContain(`${JSON.stringify(TEAM)} → ${JSON.stringify(SHIPPED)}`);
    expect(readPending("gov", { dir })).not.toBeNull();
    session("C--r-app", "gov", SHIPPED, 1);
    expect(sweep()).toEqual([]);
    expect(readPending("gov", { dir })).toBeNull();
  });

  test("a rename by the user or a newer state wins and drops the entry", () => {
    session("C--r-app", "gov", "👉 ➜ 📦 X", 30);
    keepPending("gov", { from: TEAM, title: SHIPPED }, { dir });
    expect(sweep()).toEqual([]);
    expect(readPending("gov", { dir })).toBeNull();
  });

  test("another prompt since then that crashed reads Interrupted again", () => {
    session("C--r-app", "gov", TEAM, 30);
    keepPending("gov", { from: TEAM, title: SHIPPED }, { dir });
    markPrompted("gov", { dir });
    expect(sweep().map((s) => s.next)).toEqual(["👉 ➜ ⚡ X"]);
  });

  test("a kept concept title whose page is gone reads offline", () => {
    session("C--r-app", "con", "⏳ ➜ 🧭 Page", 30);
    const roots = path.join(root, "C--r-app", "con.jsonl");
    fs.writeFileSync(roots, JSON.stringify({ cwd: tmp }) + "\n");
    fs.utimesSync(roots, new Date(NOW - 30 * MIN), new Date(NOW - 30 * MIN));
    keepPending("con", { from: "⏳ ➜ 🧭 Page", title: "👉 ➜ 🧭 Page" }, { dir });
    const none = { registryDir: path.join(tmp, "none"), tmpDir: tmp };
    expect(sweep({ bridge: none }).map((s) => s.next)).toEqual(["🔴 ➜ 🧭 Page"]);
    keepPending("con", { from: "⏳ ➜ 🧭 Page", title: "🟩 ➜ 🚀 Page" }, { dir });
    expect(sweep({ bridge: none }).map((s) => s.next)).toEqual(["🟩 ➜ 🚀 Page"]);
  });

  test("already reported, running a moment ago: not listed again", () => {
    session("C--r-app", "gov", TEAM, 30);
    keepPending("gov", { from: TEAM, title: SHIPPED }, { dir });
    expect(sweep({ seen: { gov: NOW - 30 * MIN } })).toEqual([]);
    session("C--r-app", "gov", TEAM, 1);
    expect(sweep()).toEqual([]);
    expect(readPending("gov", { dir })).not.toBeNull();
  });

  test("expired, broken and unsafe entries are never read", () => {
    keepPending("old", { from: TEAM, title: SHIPPED }, { dir, now: Date.now() - TTL_MS - 1 });
    fs.writeFileSync(path.join(dir, "bad.json"), "{");
    expect(keepPending("../x", { from: TEAM, title: SHIPPED }, { dir })).toBe(false);
    expect(readAllPending({ dir })).toEqual({});
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("the scan runs detached", () => {
  const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "ss.title.sweep.js");
  const runPhase = (phase, extra = {}) => {
    const sess = path.join(tmp, ".claude", "projects", "slug");
    const id = "11111111-1111-1111-1111-111111111111";
    fs.mkdirSync(path.join(sess, id), { recursive: true });
    fs.writeFileSync(path.join(sess, id, "custom-title.json"), JSON.stringify({ customTitle: "⏳ ➜ 🤖 Stale" }));
    fs.writeFileSync(path.join(sess, id + ".jsonl"), "{}\n");
    const old = new Date(Date.now() - 60 * MIN);
    fs.utimesSync(path.join(sess, id + ".jsonl"), old, old);
    const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, TEMP: tmp, TMP: tmp, TMPDIR: tmp, DEVOPS_TITLE_SWEEP_SEEN: path.join(tmp, "seen.json"), ...extra };
    delete env.DEVOPS_DEFERRED_PHASE;
    if (phase) env.DEVOPS_DEFERRED_PHASE = phase;
    return spawnSync(process.execPath, [HOOK], { encoding: "utf8", input: JSON.stringify({ session_id: "other" }), env, cwd: tmp }).stdout;
  };

  test("the worker stores the list as data for the re-check on delivery (#1299); inline prints the rename list", () => {
    // The hook reads the real boot time: on a PC started less than an hour ago the session counts as ended by it.
    const head = os.uptime() * 1000 < 60 * MIN ? "👉 ➜ 💻" : "👉 ➜ ⚡";
    const data = JSON.parse(runPhase("bg"));
    expect(data.revalidate).toBe(true);
    expect(data.stale.map((s) => s.next)).toEqual([`${head} Stale`]);
    expect(typeof data.stale[0].jsonl).toBe("string");
    expect(finalize(data)).toMatch(new RegExp(`^\\[ss\\.title\\.sweep\\][\\s\\S]*"⏳ ➜ 🤖 Stale" → "${head} Stale"`, "u"));
    fs.rmSync(path.join(tmp, "seen.json"), { force: true });
    expect(runPhase("inline")).toMatch(/^\[ss\.title\.sweep\]/);
    // #1375: a headless resume cannot rename, so it must not use the list up.
    fs.rmSync(path.join(tmp, "seen.json"), { force: true });
    expect(runPhase("inline", { DOTCLAUDE_HEADLESS_RESUME: "1" })).toBe("");
    expect(fs.existsSync(path.join(tmp, "seen.json"))).toBe(false);
  }, 30_000);
});
