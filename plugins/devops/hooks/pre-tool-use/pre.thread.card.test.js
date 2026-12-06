// #1294: a thread that relays another session's finished result posts the
// completion card, not a prose retelling.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RELAY = [
  '<cross-session-message from="session_rc_01">',
  "✨✨✨ Wochenleiste zeigt wieder Werte ✨✨✨",
  "🟩 Fertig",
  "1. Die Wochenleiste liest den Live-Wert bis zum Reset.",
  "2. PR #1311",
  "</cross-session-message>",
].join("\n");
const PROSE = "Die Remote-Session ist fertig: die Wochenleiste zeigt wieder Werte, PR #1311 ist offen.";

let tmp;
let saved;
let main;
let relaysCard;
let sessionId;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pre-thread-card-"));
  saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  sessionId = "pre-thread-card-" + Math.random().toString(36).slice(2);
  ({ main, relaysCard } = await import("./pre.thread.card.js"));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const userLine = (text) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const transcriptOf = (prompt) => [userLine("<wake><project>x</project></wake> start"), userLine(prompt)].join("\n");
const hook = (text, extra = {}) => ({
  session_id: sessionId, cwd: tmp, tool_name: "mcp__hearthbot__post_message", tool_input: { text }, ...extra,
});
const seams = (prompt = RELAY, threadMode = "on") => ({ transcript: transcriptOf(prompt), threadMode });

describe("pre.thread.card (#1294)", () => {
  test("a prose retelling of a relayed card is held once, with the card instruction", () => {
    const first = main(hook(PROSE), seams());
    expect(first.block).toContain("render_completion_card");
    expect(first.block).toContain("verbatim");
    expect(main(hook(PROSE), seams())).toBeNull();
  });

  test("a post that carries the card passes", () => {
    expect(main(hook("✨✨✨ Wochenleiste zeigt wieder Werte ✨✨✨\n🟩 Fertig"), seams())).toBeNull();
    const widget = { ...hook("✨✨✨ Fertig ✨✨✨"), tool_name: "mcp__hearthbot__post_widget" };
    expect(main(widget, seams())).toBeNull();
  });

  test("a new relay in a later prompt is held again", () => {
    expect(main(hook(PROSE), seams()).block).toBeTruthy();
    const second = RELAY.replace("PR #1311", "PR #1312");
    expect(main(hook(PROSE), seams(second)).block).toBeTruthy();
  });

  test("no relayed card, the person's own words, a subagent, an edit or thread mode off pass", () => {
    expect(main(hook(PROSE), seams('<cross-session-message from="x">läuft noch</cross-session-message>'))).toBeNull();
    expect(main(hook(PROSE), seams("Schau mal: ✨✨✨ Titel ✨✨✨ — was heißt das?"))).toBeNull();
    expect(main(hook(PROSE, { agent_id: "a1" }), seams())).toBeNull();
    expect(main({ ...hook(PROSE), tool_name: "mcp__hearthbot__edit_message" }, seams())).toBeNull();
    expect(main(hook(PROSE), seams(RELAY, "quiet"))).toBeNull();
    expect(main(hook(PROSE), seams(RELAY, "off"))).toBeNull();
  });

  test("relaysCard needs a tag-opened prompt with a card heading", () => {
    expect(relaysCard(RELAY)).toBe(true);
    expect(relaysCard('@"file.md" ' + RELAY)).toBe(true);
    expect(relaysCard("✨✨✨ a ✨✨✨")).toBe(false);
    expect(relaysCard("<x>✨✨✨</x>")).toBe(false);
    expect(relaysCard(undefined)).toBe(false);
  });

  test("the hook runs as a process and fails open on an empty payload", async () => {
    const { spawnSync } = await import("node:child_process");
    const file = fileURLToPath(new URL("./pre.thread.card.js", import.meta.url));
    const r = spawnSync(process.execPath, [file], { input: "{}", encoding: "utf8", timeout: 10000 });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("deny");
  });
});
