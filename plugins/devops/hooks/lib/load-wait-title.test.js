import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import S from "./title-scheme.js";
import L from "./load-wait-title.js";
import ST from "./stale-titles.js";
import T from "./session-title.js";

describe("title-scheme — 🧘 load wait (3.1)", () => {
  test("a ⏳ head swaps its status for 🧘, activity kept", () => {
    expect(S.loadWaitTitle("⏳ ➜ 🧪 Tests")).toBe("🧘 ➜ 🧪 Tests");
    expect(S.loadWaitTitle("⏳ ➜ 🚀 Ship")).toBe("🧘 ➜ 🚀 Ship");
    expect(S.loadWaitTitle("⏳ ➜ 🤖🤖🤖 Team")).toBe("🧘 ➜ 🤖🤖🤖 Team");
    expect(S.loadWaitTitle("⏳ ➜ 🤖 Solo")).toBe("🧘 ➜ 🤖 Solo");
  });

  test("bare, legacy and approval heads count as Solo; the sub marker stays", () => {
    expect(S.loadWaitTitle("⏳ Working – X")).toBe("🧘 ➜ 🤖 X");
    expect(S.loadWaitTitle("👉 ➜ 🤖 X")).toBe("🧘 ➜ 🤖 X");
    expect(S.loadWaitTitle("🔗 ⏳ ➜ 🧪 Sub")).toBe("🔗 🧘 ➜ 🧪 Sub");
  });

  test("outcomes, questions, batches, plain and 🧘 titles take no 🧘", () => {
    for (const t of ["👉 ➜ 📦 Ready", "👉 ➜ ❓ Q", "👉 ➜ 📚 Batch", "🟩 ➜ 🚀 Done", "Plain", "🧘 ➜ 🧪 X", "", null]) {
      expect(S.loadWaitTitle(t)).toBeNull();
    }
  });

  test("classify reads every 🧘 head as load-wait and strips it", () => {
    expect(S.classify("🧘 ➜ 🧪 X")).toBe("load-wait");
    expect(S.classify("🔗 🧘 ➜ 🤖🤖🤖 X")).toBe("load-wait");
    expect(S.stripPrefixes("🧘 ➜ 🚀 X")).toBe("X");
  });

  test("restore puts the ⏳ head back; a non-🧘 title is left", () => {
    expect(S.loadWaitRestoredTitle("🧘 ➜ 🧪 X")).toBe("⏳ ➜ 🧪 X");
    expect(S.loadWaitRestoredTitle("🔗 🧘 ➜ 🚀 X")).toBe("🔗 ⏳ ➜ 🚀 X");
    expect(S.loadWaitRestoredTitle("⏳ ➜ 🧪 X")).toBeNull();
  });

  test("🧘 adds no worded or legacy forms", () => {
    expect(S.KNOWN_PREFIXES.filter((p) => p.startsWith("🧘")).every((p) => p.includes("➜") && !p.includes("┃"))).toBe(true);
  });

  test("a card-less turn with no live work turns 🧘 into Interrupted", () => {
    expect(T.staleWorkTitle("🧘 ➜ 🧪 X")).toBe("👉 ➜ ⚡ X");
  });
});

describe("load-wait-title — gate and clear instructions", () => {
  let dir;
  let home;
  const transcript = (title) => {
    const f = path.join(dir, "t.jsonl");
    fs.writeFileSync(f, JSON.stringify({ type: "custom-title", customTitle: title, sessionId: "s1" }) + "\n");
    return f;
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "load-wait-"));
    home = path.join(dir, "gov");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("waitText names the exact 🧘 title and sets the flag", () => {
    const text = L.waitText({ session_id: "s1", transcript_path: transcript("⏳ ➜ 🧪 Tests") }, { home });
    expect(text).toContain(L.MARKER);
    expect(text).toContain('"🧘 ➜ 🧪 Tests"');
    expect(fs.existsSync(path.join(home, "load-wait", "s1"))).toBe(true);
  });

  test("waitText stays silent in a subagent and for an outcome title", () => {
    expect(L.waitText({ session_id: "s1", agent_id: "a", transcript_path: transcript("⏳ ➜ 🧪 X") }, { home })).toBe("");
    expect(L.waitText({ session_id: "s1", transcript_path: transcript("👉 ➜ 📦 X") }, { home })).toBe("");
  });

  test("restoreText waits for the last deferral, then puts ⏳ back once", () => {
    const hook = { session_id: "s1", transcript_path: transcript("🧘 ➜ 🧪 Tests") };
    L.waitText({ session_id: "s1", transcript_path: transcript("⏳ ➜ 🧪 Tests") }, { home });
    hook.transcript_path = transcript("🧘 ➜ 🧪 Tests");
    expect(L.restoreText(hook, { home, open: () => true })).toBe("");
    const text = L.restoreText(hook, { home, open: () => false });
    expect(text).toContain('"⏳ ➜ 🧪 Tests"');
    expect(L.restoreText(hook, { home, open: () => false })).toBe("");
  });

  test("without the flag no transcript is read", () => {
    expect(L.restoreText({ session_id: "s1", transcript_path: transcript("🧘 ➜ 🧪 X") }, { home, open: () => false })).toBe("");
  });

  test("hasOpenDeferral sees only this session's unexpired entries", () => {
    const q = path.join(dir, "queue");
    fs.mkdirSync(q);
    const now = Date.now();
    fs.writeFileSync(path.join(q, "a.json"), JSON.stringify({ id: "a", sessionId: "s1", created_at: now }));
    fs.writeFileSync(path.join(q, "b.json"), JSON.stringify({ id: "b", sessionId: "s2", created_at: now - 48 * 3600000 }));
    const cfg = { queueExpiryMs: 24 * 3600000 };
    expect(L.hasOpenDeferral("s1", { queueDir: q, now, cfg })).toBe(true);
    expect(L.hasOpenDeferral("s2", { queueDir: q, now, cfg })).toBe(false);
    expect(L.hasOpenDeferral("s3", { queueDir: q, now, cfg })).toBe(false);
  });
});

describe("stale-titles — 🧘 of an ended session", () => {
  test("kept while the governor still holds a deferral, Interrupted after", () => {
    expect(ST.loadWaitFor("🧘 ➜ 🧪 X", () => true)).toBeNull();
    expect(ST.loadWaitFor("🧘 ➜ 🧪 X", () => false)).toBe("👉 ➜ ⚡ X");
    expect(ST.loadWaitFor("🔗 🧘 ➜ 🧪 X", () => false)).toBe("🔗 👉 ➜ ⚡ X");
    expect(ST.loadWaitFor("⏳ ➜ 🧪 X", () => false)).toBeNull();
  });
});
