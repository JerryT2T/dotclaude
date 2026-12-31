import { describe, test, expect, beforeAll, afterAll, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import TITLE_SCHEME_MOD from "../hooks/lib/title-scheme.js";

// The CLI fallback exists for the session where the MCP server never connected
// (CONNECT_TIMEOUT under load, mid-session cache rebuild, crashed spawn). It is
// therefore exercised the way it is actually used: as a real child process, on a
// bare node. That also pins the property that makes it a fallback at all — the
// repo checkout has no node_modules under mcp-server/, so if the entry file ever
// pulls the MCP SDK or zod in before the CLI branch, this test fails to spawn.
//
// Async execFile, never execFileSync: a sync spawn blocks the vitest worker's
// event loop for the child's whole lifetime, which starves the worker's RPC and
// fails the RUN with `[vitest-worker]: Timeout calling "onTaskUpdate"` even
// though every test passed.
const run = promisify(execFile);

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "index.js");

// Never spawn the headless usage scraper (Edge) from a unit test. Pin the
// terminal entrypoint: a run started from a Desktop session inherits
// `claude-desktop`, where stdout stays empty (the widget is the card, § 4) — the
// Desktop cases override it explicitly.
// These cards carry gaps on purpose, so the card pre-check is off — the
// pre-check cases switch it back on (DEVOPS_CARD_PREGATE: "1").
// The button row is what these Desktop cases check; the question that replaces it without a mod band: index.card.question.test.js.
const CHILD_ENV = { ...process.env, DEVOPS_COMPLETION_NO_USAGE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", DEVOPS_CARD_PREGATE: "0", DOTCLAUDE_CARD_QUESTION: "0" };
const PREGATE_ON = { DEVOPS_CARD_PREGATE: "1" };

// Session ids carry a per-run tag: every dotclaude worktree runs this suite
// against the same OS tmpdir, and a concurrent run (another session) would
// otherwise overwrite or sweep this run's card-widget / flag files mid-test.
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const S = (name) => `cli-test-${RUN}-${name}`;

let workDir;

async function renderCardFull(payload, envOverride = {}) {
  const file = join(workDir, `payload-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(payload));
  return run(process.execPath, [ENTRY, "--render-card", file], {
    encoding: "utf8",
    env: { ...CHILD_ENV, ...envOverride },
  });
}

async function renderCard(payload) {
  return (await renderCardFull(payload)).stdout;
}

function flagFile(sessionId) {
  return join(tmpdir(), `dotclaude-devops-card-rendered-${sessionId}`);
}

function attestedFile(sessionId) {
  return join(tmpdir(), `dotclaude-devops-validation-attested-${sessionId}`);
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "devops-card-cli-"));
});

afterAll(() => {
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  // Every Desktop render saves its widget HTML to the real tmpdir (#451).
  try {
    for (const f of readdirSync(tmpdir())) {
      if (f.startsWith(`dotclaude-devops-card-widget-cli-test-${RUN}-`)) rmSync(join(tmpdir(), f), { force: true });
    }
  } catch { /* best effort */ }
});

describe("--render-card CLI fallback", () => {
  test("renders the same card markdown the MCP tool returns — new anatomy (§ 2)", async () => {
    const out = await renderCard({
      variant: "analysis",
      summary: "Karte ohne MCP-Server",
      lang: "de",
      session_id: S("basic"),
      changes: [{ area: "Completion card", description: "Rendert auch ohne MCP" }],
    });

    expect(out).toMatch(/^### \*\*✨✨✨ Karte ohne MCP-Server ✨✨✨\*\*/m);
    expect(out).toContain("› Rendert auch ohne MCP");
    expect(out).toMatch(/^## 🟩 📊 Analysis — gelesen/m);
  });

  test("the override loader's record shows as ONE card line and is marked rendered", async () => {
    const sid = S("overrides");
    const rec = join(tmpdir(), `dotclaude-devops-skill-overrides-${sid}`);
    writeFileSync(rec, JSON.stringify({ skills: [{ skill: "do-ship", mode: null, entries: [
      { scope: "project", path: "/p/.claude/skills/do-ship/reference.md", legacy: false, mode: null, directives: [{ kind: "extend", step: "8" }], rules: true },
    ] }] }));
    try {
      const out = await renderCard({ variant: "ready", summary: "Mit Override", lang: "de", session_id: sid, buildId: "abc1234", changes: [{ area: "x", description: "y" }] });
      const lines = out.split("\n").filter((l) => l.includes("🧩"));
      expect(lines).toEqual(["🧩 Override aktiv: Projekt do-ship (Step 8 ergänzt) · devops"]);
      expect(JSON.parse(readFileSync(rec, "utf8")).renderedAt).toBeGreaterThan(0);
      const plain = await renderCard({ variant: "ready", summary: "Ohne Override", lang: "de", session_id: S("no-overrides"), buildId: "abc1234", changes: [{ area: "x", description: "y" }] });
      expect(plain).not.toContain("🧩");
    } finally {
      try { unlinkSync(rec); } catch { /* gone */ }
    }
  });

  test("stdout carries the card only — no relay-instruction preamble to strip", async () => {
    const out = await renderCard({ variant: "analysis", summary: "Nur die Karte", session_id: S("clean") });
    expect(out).not.toContain("DO NOT OUTPUT THIS BLOCK");
  });

  // 2026-09-26: the escape hatch sat behind the warm-file fast path, so a
  // usage-live.json that a running terminal session's statusLine writer had just
  // refreshed put a budget line into one of two "byte-identical" cards
  // (index.card.test.js) — and wrote the developer's real delta baseline.
  test("DEVOPS_COMPLETION_NO_USAGE=1 ignores even a fresh usage-live.json — no budget line, no baseline write", async () => {
    const home = mkdtempSync(join(tmpdir(), "devops-card-cli-home-"));
    try {
      mkdirSync(join(home, ".claude"));
      writeFileSync(join(home, ".claude", "usage-live.json"), JSON.stringify({
        timestamp: new Date().toISOString(), plan: "Max 20x",
        session: { pct: 90, resetInMinutes: 30 }, weekly: { pct: 95, resetInMinutes: 1500 },
      }));
      // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
      const { stdout } = await renderCardFull(
        { variant: "ready", summary: "Ohne Usage", lang: "de", session_id: S("no-usage"), buildId: "abc1234" },
        { HOME: home, USERPROFILE: home },
      );
      expect(stdout).toMatch(/✨✨✨ Ohne Usage ✨✨✨/);
      expect(stdout).not.toMatch(/(5h|Wk) [▰▱│]/);
      expect(existsSync(join(home, ".claude", "usage-baseline.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a stringified verification parses like the other JSON fields; nextStep is no unknown key", async () => {
    const { stdout, stderr } = await renderCardFull({
      variant: "analysis", summary: "Analyse", session_id: S("verif"),
      verification: JSON.stringify({ skipped: true, reason: "docs only" }),
      nextStep: "Fix umsetzen",
    });
    expect(stdout).toContain("Analyse");
    expect(stderr).not.toContain("nextStep");
    expect(stderr).not.toMatch(/verification/);
  });

  test("the session-title instruction rides on stderr, never in the card", async () => {
    const { stdout, stderr } = await renderCardFull({ variant: "ready", summary: "Titel-Test", session_id: S("title"), changes: [{ area: "x", description: "y" }] });
    expect(stdout).not.toContain("SESSION TITLE");
    expect(stderr).toContain("[SESSION TITLE — DO NOT OUTPUT THIS BLOCK]");
    expect(stderr).toContain('"' + "👉 ➜ 📦 " + '" + <stripped title>');
  });

  test("a title readable from the transcript yields the exact set call — no get_session", async () => {
    const home = mkdtempSync(join(tmpdir(), "cli-title-home-"));
    try {
      const sid = S("title-known");
      const dir = join(home, ".claude", "projects", "some-project");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sid}.jsonl`), JSON.stringify({ type: "custom-title", customTitle: "⏳ CLI task" }) + "\n");
      const { stdout, stderr } = await renderCardFull(
        { variant: "ready", summary: "Titel-Test", session_id: sid, changes: [{ area: "x", description: "y" }] },
        { HOME: home, USERPROFILE: home },
      );
      expect(stdout).not.toContain("SESSION TITLE");
      expect(stderr).toContain('mcp__ccd_session_mgmt__set_session_title {session_id:"self", title:' + JSON.stringify("👉 ➜ 📦 CLI task") + "}");
      expect(stderr).not.toContain("mcp__ccd_session_mgmt__get_session");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the card-widget instruction rides on stderr on the Desktop app only (§ 4)", async () => {
    const payload = { variant: "ready", summary: "CTA-Test", session_id: S("cta"), changes: [{ area: "x", description: "y" }] };
    const desktop = await renderCardFull(payload, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(desktop.stdout).not.toContain("CARD WIDGET");
    expect(desktop.stderr).toContain("[CARD WIDGET — DO NOT OUTPUT THIS BLOCK]");
    expect(desktop.stderr).toContain("mcp__visualize__show_widget");
    expect(desktop.stderr).toContain('data-prompt="ship"');
    const terminal = await renderCardFull(payload, { CLAUDE_CODE_ENTRYPOINT: "cli" });
    expect(terminal.stderr).not.toContain("CARD WIDGET");
    // The terminal gets the whole markdown body; on Desktop the widget draws
    // the whole card and nothing is relayed under it (§ 4). 2026-09-21: widget
    // + full markdown showed the card twice; widget + visible title line read
    // as a second, empty card header; every hidden marker (HTML comment #443,
    // `[//]: #` definition #470) showed as a literal stray line.
    expect(terminal.stdout).toMatch(/^› y$/m);
    expect(terminal.stdout).toMatch(/^## 👉 📦 Ready — Shippen\?$/m);
    expect(terminal.stdout).toMatch(/^### \*\*✨✨✨ CTA-Test ✨✨✨\*\*/m);
    expect(desktop.stdout.trim()).toBe("");
    expect(desktop.stderr).toContain("IS the whole card");
    // 2026-09-24: "answer with ONE short line" put a stray line under the card
    // on every widget turn — the app's nudge now gets an empty reply.
    expect(desktop.stderr).toMatch(/reply nothing to the app/);
    expect(desktop.stderr).not.toMatch(/ONE short line/);
    // The failed-call fallback line names the title.
    expect(desktop.stderr).toContain("`### **✨✨✨ CTA-Test ✨✨✨**`");
    // The widget carries the title and the body instead.
    expect(desktop.stderr).toContain('<h3 class="card-title" style="margin:0 0 4px;font-size:16px;font-weight:500;min-width:0">CTA-Test</h3>');
    expect(desktop.stderr).toContain("Shippen?");
  });

  test("a Desktop render saves the widget HTML for the Stop gate and names the file (#451)", async () => {
    const session = S("widget-file");
    const file = join(tmpdir(), `dotclaude-devops-card-widget-${session}`);
    try { unlinkSync(file); } catch { /* best effort */ }
    const payload = { variant: "ready", summary: "Widget-Datei", session_id: session, changes: [{ area: "x", description: "y" }] };
    try {
      const terminal = await renderCardFull(payload, { CLAUDE_CODE_ENTRYPOINT: "cli" });
      expect(terminal.stderr).not.toContain("CARD WIDGET");
      expect(existsSync(file)).toBe(false);

      const desktop = await renderCardFull(payload, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
      expect(existsSync(file)).toBe(true);
      const html = readFileSync(file, "utf8");
      // The file carries exactly the inline widget_code.
      expect(desktop.stderr).toContain("----- widget_code -----\n" + html + "\n----- end widget_code -----");
      expect(desktop.stderr).toContain(file.replace(/\\/g, "/"));
      expect(desktop.stderr).toMatch(/Only if the call fails/);
    } finally {
      try { unlinkSync(file); } catch { /* best effort */ }
    }
  });

  // Red-team R2(b): the promote button names the card's version, so a stale
  // click on an old card is promotion-only and never ships later edits.
  test("the Desktop promote button carries the shipped / promoted version", async () => {
    const shipped = await renderCardFull({
      variant: "ship-successful", summary: "Ship", session_id: S("promote-version"),
      state: { pushed: true, merged: "main" },
      delivery: { ship: { version: "0.193.0" }, promote: { channels: { alpha: "0.193.0" }, current: "alpha" } },
    }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(shipped.stderr).toContain('data-prompt="promote beta 0.193.0"');
    expect(shipped.stderr).toContain('data-prompt="promote stable 0.193.0"');
    const released = await renderCardFull({
      variant: "released", summary: "Beta", session_id: S("promote-version-beta"),
      delivery: { promote: { channels: { alpha: "0.193.0", beta: "0.193.0" }, current: "beta" } },
    }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(released.stderr).toContain('data-prompt="promote stable 0.193.0"');
    expect(released.stderr).not.toContain('data-prompt="promote beta');
  });

  // A ship card whose ladder already sits on beta (e.g. "ship beta") must not
  // offer a beta promotion any more — only the stable step is left.
  test("a waiting concept on a close-out page yields to the ship outcome on the CLI path too", async () => {
    const cwd = mkdtempSync(join(workDir, "closeout-"));
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    mkdirSync(join(cwd, "docs", "concepts"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "concept-active.json"), JSON.stringify({ port: 4321, html_path: "docs/concepts/x.html", started_at: new Date().toISOString() }));
    writeFileSync(join(cwd, "docs", "concepts", "x.html"), '<html><body><section data-iteration="2"></section><section id="iter-3" data-iteration="3" data-final-report data-active></section></body></html>');
    const base = { summary: "x", lang: "de", cwd, concept: { phase: "waiting" } };
    const shipped = await renderCard({ ...base, variant: "ship-successful", session_id: S("closeout-ship"), state: { mode: "git", pushed: true, merged: "main", kept: true, branch: "feat/x" }, delivery: { ship: { version: "0.1.0" }, promote: { channels: { alpha: "0.1.0" }, current: "alpha" } } });
    expect(shipped).not.toMatch(/Concept — wartet/);
    const released = await renderCard({ ...base, variant: "released", session_id: S("closeout-rel"), delivery: { promote: { channels: { alpha: "0.1.0", beta: "0.1.0" }, current: "beta" } } });
    expect(released).not.toMatch(/Concept — wartet/);
  });

  test("a ship-successful card already on beta offers only Promote stable", async () => {
    const onBeta = await renderCardFull({
      variant: "ship-successful", summary: "Ship", session_id: S("promote-on-beta"),
      state: { pushed: true, merged: "main" },
      delivery: { ship: { version: "0.193.0" }, promote: { channels: { alpha: "0.193.0", beta: "0.193.0" }, current: "beta" } },
    }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(onBeta.stderr).toContain('data-prompt="promote stable 0.193.0"');
    expect(onBeta.stderr).not.toContain('data-prompt="promote beta');
    const onStable = await renderCardFull({
      variant: "ship-successful", summary: "Ship", session_id: S("promote-on-stable"),
      state: { pushed: true, merged: "main" },
      delivery: { ship: { version: "0.193.0" }, promote: { channels: { alpha: "0.193.0", stable: "0.193.0" }, current: "stable" } },
    }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(onStable.stderr).not.toContain('data-prompt="promote');
  });

  // The ready card's second button answers the open points instead of asking
  // "what do you want to change?" — every point, in card order, also those
  // past the 3-point cap; the user's own final tests stay out.
  test("ready with open points: the conclude button carries the prepared answers (Desktop)", async () => {
    const payload = {
      variant: "ready", summary: "Vorbehalte", lang: "de", session_id: S("conclude"),
      open: [
        { text: "Soll die Änderung auch im Terminal-Renderer rein?", reply: "Ja, die Änderung bitte auch im Terminal-Renderer machen." },
        "Doku zur Card nachziehen?",
        "Alten Branch feat/x aufräumen",
        { text: "Vierter Punkt", reply: "Vierten Punkt bitte auch erledigen." },
      ],
      userFinalTest: ["Im Desktop klicken"],
    };
    const { stderr } = await renderCardFull(payload, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    expect(stderr).toContain("Nachbessern<span aria-hidden=\"true\"> ↗</span>");
    expect(stderr).not.toContain("Ändern<span aria-hidden=\"true\"> ↗</span>");
    expect(stderr).toContain(
      'data-prompt="Bitte noch alle offenen Punkte angehen:&#10;&#10;' +
      "- Ja, die Änderung bitte auch im Terminal-Renderer machen.&#10;" +
      "- Doku zur Card nachziehen? Ja, bitte.&#10;" +
      "- Alten Branch feat/x aufräumen — bitte angehen.&#10;" +
      '- Vierten Punkt bitte auch erledigen."',
    );
    expect(stderr).not.toMatch(/data-prompt="[^"]*Im Desktop klicken/);
    // #714: no Ship offer while points are open.
    expect(stderr).not.toContain('data-prompt="ship"');
    // The terminal asks the top point as the heading and lists the rest.
    const term = await renderCard(payload);
    expect(term).toMatch(/^## 👉 ❓ Question — Soll die Änderung auch im Terminal-Renderer rein \+1 weitere\?$/m);
    expect(term).toMatch(/^1\. ❓ Doku zur Card nachziehen\?$/m);
  });

  test("#750: a test card shows every userTest step, open points never fold them", async () => {
    const card = {
      variant: "test", summary: "Testen", lang: "de", session_id: S("750-steps"),
      userTest: ["Schritt A", "Schritt B", "Schritt C", "Schritt D"],
      open: ["Doku nachziehen?", "Config prüfen?"],
    };
    const term = await renderCard(card);
    expect(term).toMatch(/^## 👉 🧪 Test/m);
    expect(term).not.toMatch(/weitere/);
    for (const [i, s] of ["Schritt A", "Schritt B", "Schritt C", "Schritt D"].entries()) {
      expect(term).toMatch(new RegExp(`^${i + 1}\\. 🧪 ${s}$`, "m"));
    }
    expect(term).toMatch(/^5\. ❓ Doku nachziehen\?$/m);
    expect(term).toMatch(/^6\. ❓ Config prüfen\?$/m);
    const widget = (await renderCardFull({ ...card, session_id: S("750-steps-w") }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" })).stderr;
    for (const s of ["Schritt A", "Schritt D", "Config prüfen?"]) expect(widget).toContain(s);
    expect(widget).not.toMatch(/\+\d+ weitere/);
  });

  test("test and ship-successful cards answer their open points too (Desktop)", async () => {
    const desktop = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
    const open = [{ text: "Auch im Terminal?", reply: "Ja, bitte auch im Terminal." }, "Doku nachziehen?"];
    const answer = 'data-prompt="Bitte noch alle offenen Punkte angehen:&#10;&#10;- Ja, bitte auch im Terminal.&#10;- Doku nachziehen? Ja, bitte."';

    const test = { variant: "test", summary: "Testen", lang: "de", session_id: S("conclude-test"), open, userTest: ["Seite öffnen"] };
    const testWidget = (await renderCardFull(test, desktop)).stderr;
    // the test card's own Nachbessern carries the answer — no second button
    expect(testWidget.match(/Nachbessern<span aria-hidden="true"> ↗<\/span>/g)).toHaveLength(1);
    expect(testWidget).toContain(answer);
    expect(testWidget).not.toContain("frag mich, was");
    // the steps to test lead under the Test heading, the open points follow (#750)
    const testTerm = await renderCard(test);
    expect(testTerm).not.toMatch(/^## 👉 ❓ Question/m);
    expect(testTerm).toMatch(/^## 👉 🧪 Test/m);
    expect(testTerm).toMatch(/^1\. 🧪 Seite öffnen$/m);
    expect(testTerm).toMatch(/^2\. ❓ Auch im Terminal\?$/m);
    expect(testTerm).toMatch(/^3\. ❓ Doku nachziehen\?$/m);

    const ring = (await renderCardFull({
      variant: "ship-successful", summary: "Ship", lang: "de", session_id: S("conclude-ring"), open,
      state: { pushed: true, merged: "main" },
      delivery: { ship: { version: "0.193.0" }, promote: { channels: { alpha: "0.193.0" }, current: "alpha" } },
    }, desktop)).stderr;
    expect(ring).toContain('data-prompt="promote beta 0.193.0"');
    expect(ring).toContain("Nachbessern<span aria-hidden=\"true\"> ↗</span>");
    expect(ring).toContain(answer);

    const plain = { variant: "ship-successful", summary: "Merge", lang: "de", session_id: S("conclude-plain"), state: { pushed: true, merged: "main" }, delivery: { ship: { version: "0.193.0" } } };
    const plainOpen = (await renderCardFull({ ...plain, open }, desktop)).stderr;
    expect(plainOpen).toContain("Nachbessern<span aria-hidden=\"true\"> ↗</span>");
    expect(plainOpen).not.toContain('data-prompt="promote');
    const plainNone = (await renderCardFull({ ...plain, session_id: S("conclude-plain-none") }, desktop)).stderr;
    expect(plainNone).not.toContain('<span role="button"');
  });

  test("ready without open points drops the generic Ändern button (#927)", async () => {
    const { stderr } = await renderCardFull(
      { variant: "ready", summary: "Ohne", lang: "de", session_id: S("conclude-none"), userFinalTest: ["Im Desktop klicken"] },
      { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" },
    );
    expect(stderr).not.toContain("Ändern<span aria-hidden=\"true\"> ↗</span>");
    expect(stderr).toContain("Ship<span aria-hidden=\"true\"> ↗</span>");
    expect(stderr).not.toContain("Nachbessern");
  });

  test("test-minimal keeps its whole markdown on Desktop — no widget draws it", async () => {
    const desktop = await renderCardFull(
      { variant: "test-minimal", summary: "Dev-Server", session_id: S("minimal-md"), cta: { description: "läuft auf Port 3000" } },
      { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" },
    );
    expect(desktop.stdout).toMatch(/^› läuft auf Port 3000 · devops$/m);
    expect(desktop.stdout).toMatch(/^## 🟩 ✨ Started — viel Spaß$/m);
  });

  test("test-minimal never rides the card-widget instruction, even on Desktop", async () => {
    const desktop = await renderCardFull(
      { variant: "test-minimal", summary: "Dev-Server", session_id: S("minimal-widget") },
      { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" },
    );
    expect(desktop.stderr).not.toContain("CARD WIDGET");
  });

  test("satisfies the Stop gate by writing the card-rendered flag", async () => {
    const sessionId = S("flag");
    try { unlinkSync(flagFile(sessionId)); } catch { /* not there yet */ }

    await renderCard({ variant: "analysis", summary: "Flag-Test", session_id: sessionId });

    expect(existsSync(flagFile(sessionId))).toBe(true);
    unlinkSync(flagFile(sessionId));
  });

  test("attests validation only when the field is populated", async () => {
    const withItems = S("attested");
    const without = S("unattested");
    for (const s of [withItems, without]) {
      try { unlinkSync(attestedFile(s)); } catch { /* not there yet */ }
    }

    await renderCard({
      variant: "ready",
      summary: "Mit Validierung",
      session_id: withItems,
      validation: [{ requirement: "Karte ohne MCP", status: "met", evidence: "CLI-Test" }],
    });
    await renderCard({ variant: "ready", summary: "Ohne Validierung", session_id: without });

    expect(existsSync(attestedFile(withItems))).toBe(true);
    expect(existsSync(attestedFile(without))).toBe(false);

    unlinkSync(attestedFile(withItems));
    try { unlinkSync(flagFile(withItems)); } catch { /* best effort */ }
    try { unlinkSync(flagFile(without)); } catch { /* best effort */ }
  });

  test("applies the schema's coercions: JSON strings, lang default, soft clamps", async () => {
    const out = await renderCard({
      variant: "ready",
      summary: "x".repeat(120),
      session_id: S("coercions"),
      // The MCP schema accepts these as JSON strings; the CLI must too.
      changes: JSON.stringify([
        { area: "A", description: "first" },
        { area: "B", description: "second" },
        { area: "C", description: "third" },
        { area: "D", description: "dropped by the clamp" },
      ]),
    });

    expect(out).toContain("x".repeat(60));
    expect(out).not.toContain("x".repeat(61));
    expect(out).toContain("third");
    expect(out).toContain("+1 weitere");
  });

  test("coerces a JSON-string `pending` and overrides the heading with it", async () => {
    const out = await renderCard({
      variant: "ready",
      summary: "Agent läuft noch",
      lang: "de",
      session_id: S("pending"),
      pending: JSON.stringify([{ name: "devops:builder", doing: "Farbstil" }]),
    });
    expect(out).toMatch(/^## ⏳ 🤖 Team — noch nicht fertig/m);
    expect(out).toContain("devops:builder");
    expect(out).not.toMatch(/^## 👉 📦 Ready — Shippen/m);
  });

  test("writes the pending-attested flag so the Stop gate is satisfied", async () => {
    const session = S("pending-flag");
    const attested = join(tmpdir(), `dotclaude-devops-pending-attested-${session}`);
    try { unlinkSync(attested); } catch { /* best effort */ }

    await renderCard({
      variant: "ready", summary: "Agent läuft", session_id: session,
      pending: [{ name: "devops:qax" }],
    });
    expect(existsSync(attested)).toBe(true);
    try { unlinkSync(attested); } catch { /* best effort */ }

    // An empty array attests nothing — the flag must stay absent.
    await renderCard({ variant: "ready", summary: "Nichts offen", session_id: session, pending: [] });
    expect(existsSync(attested)).toBe(false);
  });

  // #406 — with the MCP server down, a ship card was rendered offline with
  // `variant: "ship"`; the CLI silently rendered a generic `DONE — Noch was
  // ANDERES?` card without Delivery, bump or SHIPPED CTA, and the user had to
  // ask where the ship card was. An unknown variant is now a hard error that
  // names the valid ones — the MCP path already rejects it via the zod enum.
  test("REGRESSION (#406): an unknown variant exits 2 with the valid variants on stderr and writes no flag", async () => {
    const err = await renderCardFull({ variant: "ship", summary: "Falsche Variante", session_id: S("406-variant") })
      .then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe(2);
    expect(err.stderr).toMatch(/variant: "ship" is not a card variant/);
    expect(err.stderr).toMatch(/ship-successful\|ready\|released\|ship-blocked\|test\|test-minimal\|analysis\|aborted\|fallback\|ready-files/);
    expect(err.stdout).toBe("");
    expect(existsSync(flagFile(S("406-variant")))).toBe(false);
  });

  test("#406: ship-successful without the merge proof exits 2 naming state.pushed + state.merged", async () => {
    const err = await renderCardFull({
      variant: "ship-successful", summary: "Ohne Beweis", session_id: S("406-proof"),
      state: { branch: "main", commit: "abc1234" },
    }).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe(2);
    expect(err.stderr).toMatch(/state: ship-successful requires the merge proof state\.pushed: true and state\.merged/);
    expect(existsSync(flagFile(S("406-proof")))).toBe(false);
  });

  test("#406: a real ship-successful payload still renders the SHIPPED card", async () => {
    const out = await renderCard({
      variant: "ship-successful", summary: "Echter Ship", session_id: S("406-real"), lang: "de",
      state: { branch: "main", commit: "abc1234", pushed: true, merged: "main", pr: { number: 7, title: "fix: x" } },
      cta: { vOld: "1.0.0", vNew: "1.0.1", bump: "patch" },
      delivery: { pr: { number: 7, title: "fix: x" }, ship: { version: "1.0.1", base: "main" } },
    });
    expect(out).toMatch(/✨✨✨ Echter Ship ✨✨✨/);
    expect(out).not.toMatch(/^## 🔧 Erledigt/m);
  });

  test("#406: unknown top-level keys are reported on stderr (parity with the zod strip) but never reject", async () => {
    const res = await renderCardFull({
      variant: "ready", summary: "Fremde Keys", session_id: S("406-keys"),
      links: "https://example.invalid/pr/1", validationNotes: "plain string",
    });
    expect(res.stderr).toMatch(/ignored unknown top-level key\(s\): links, validationNotes/);
    expect(res.stdout).toMatch(/✨✨✨ Fremde Keys ✨✨✨/);
  });

  // The offline path skipped the card pre-check: a status word in the title
  // rendered card + widget, stop.flow.guard refused it after the turn, and the
  // card was drawn a second time. Now it refuses before anything renders.
  test("REGRESSION: the pre-check refuses a status-word title with exit 3 before rendering, then renders on the retry", async () => {
    const sid = S("pregate-title");
    const payload = { variant: "ready", summary: "Suite läuft noch", lang: "de", session_id: sid, changes: [{ area: "x", description: "y" }] };
    try {
      const err = await renderCardFull(payload, PREGATE_ON).then(() => null, (e) => e);
      expect(err).not.toBeNull();
      expect(err.code).toBe(3);
      expect(err.stderr).toMatch(/^\[card-pregate\] Not rendered/);
      expect(err.stderr).toMatch(/Title carries a status word/);
      expect(err.stdout).toBe("");
      expect(existsSync(flagFile(sid))).toBe(false);
      // Same findings twice: never a lock-out.
      expect((await renderCardFull(payload, PREGATE_ON)).stdout).toMatch(/✨✨✨ Suite läuft noch ✨✨✨/);
    } finally {
      try { unlinkSync(flagFile(sid)); } catch { /* gone */ }
    }
  });

  test("REGRESSION: a cwd that lost its backslashes is refused, naming the path", async () => {
    const err = await renderCardFull({
      variant: "ready", summary: "Concept-Link fehlt", session_id: S("pregate-cwd"),
      cwd: "C:UsersJeremIdeaProjectsdotclaude", changes: [{ area: "x", description: "y" }],
    }, PREGATE_ON).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe(3);
    expect(err.stderr).toMatch(/`cwd` is not a usable path: "C:UsersJeremIdeaProjectsdotclaude"/);
  });

  test("exits 2 with a diagnostic when the payload is unreadable", async () => {
    const missing = join(workDir, "does-not-exist.json");
    const err = await run(process.execPath, [ENTRY, "--render-card", missing], { encoding: "utf8", env: CHILD_ENV })
      .then(() => null, (e) => e);

    expect(err).not.toBeNull();
    expect(err.code).toBe(2);
    expect(err.stderr).toMatch(/cannot read payload/);
  });
});

// #396 — the CLI is reached when the tool schema is NOT in context; the payload
// is a guess. It must either read the text or refuse — never a broken result line.
describe("--render-card CLI — malformed payloads (#396)", () => {
  test("REGRESSION: a string-array `changes` renders as result lines — never a raw arrow bullet", async () => {
    const out = await renderCard({
      variant: "ready",
      summary: "Card aus dem Offline-Pfad",
      session_id: S("396-strings"),
      changes: [
        "Completion card → Changes-Bullets werden gelesen",
        "Ship: merged ohne Tag",
        "eine Zeile ganz ohne Trenner",
      ],
      state: { branch: "feat/x", pushed: true },
    });
    // coerceChange splits "area → description" / "area: description" on the
    // first separator; the result line carries the DESCRIPTION half (§ 2.2 —
    // never "area → description" as one line; area is discarded, not lost as
    // an empty bullet).
    expect(out).toContain("› Changes-Bullets werden gelesen");
    expect(out).toContain("› merged ohne Tag");
    expect(out).toContain("› eine Zeile ganz ohne Trenner");
    expect(out).not.toMatch(/›\s*→/);
  });

  test("a payload off the schema exits 2 with the offending path on stderr", async () => {
    const err = await renderCardFull({
      variant: "ready",
      summary: "Kaputt",
      session_id: S("396-invalid"),
      changes: [{ area: "A" }, 42],
      pending: [{ kind: "agent" }],
    }).then(() => null, (e) => e);

    expect(err).not.toBeNull();
    expect(err.code).toBe(2);
    expect(err.stderr).toMatch(/payload does not match the card schema/);
    expect(err.stderr).toMatch(/changes\[0\]: description must be a string/);
    expect(err.stderr).toMatch(/changes\[1\]: must be \{ area, description \}/);
    expect(err.stderr).toMatch(/pending\[0\]: name must be a string/);
    expect(err.stdout).toBe("");                       // nothing half-rendered on stdout
    expect(existsSync(flagFile(S("396-invalid")))).toBe(false); // the Stop gate is NOT satisfied
  });

  test("string entries in `tests` and `validation` are coerced and folded into the evidence row", async () => {
    const out = await renderCard({
      variant: "ready",
      summary: "Coercion",
      session_id: S("396-tests"),
      tests: ["npm test → 12 grün", "eslint"],
      validation: ["Anforderung erfüllt — Test grün"],
      state: { branch: "feat/x", pushed: true },
    });
    // "npm test → 12 grün" coerces to { method: "npm test", result: "12 grün" } —
    // the evidence post is number + noun + state, not the method name (§ 2.3).
    expect(out).toContain("✓ 12 Tests grün");
  });
});

// A test run the harness put in the background verifies nothing until its
// result arrives (hooks/lib/light-bgrun.js). Meanwhile the owed check is not
// "unverified — no test ran": it is running, and the card says so.
describe("--render-card CLI — V&V while a background test run is in flight", () => {
  const written = [];
  const flag = (name, sid, content) => {
    const file = join(tmpdir(), `dotclaude-devops-${name}-${sid}`);
    writeFileSync(file, content);
    written.push(file);
  };
  afterAll(() => {
    for (const f of written) { try { unlinkSync(f); } catch { /* already gone */ } }
  });

  test("owed check + running background run → ◐ running post and the wait heading", async () => {
    const sid = S("vv-running");
    flag("light-pending", sid, "a.js");
    flag("light-bgrun", sid, `b68oycrr6 ${Date.now()}`);
    const out = await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: sid });
    expect(out).toMatch(/^## ⏳ 🧪 Testing — Test läuft noch — Ergebnis abwarten\?$/m);
    expect(out).toContain("◐ Test läuft noch im Hintergrund");
    expect(out).not.toContain("kein Test lief");
  });

  test("the Desktop widget offers Jetzt shippen, and no Tests-laufen-lassen button", async () => {
    const sid = S("vv-running-desktop");
    flag("light-pending", sid, "a.js");
    flag("light-bgrun", sid, `b68oycrr6 ${Date.now()}`);
    const { stderr } = await renderCardFull(
      { variant: "ready", summary: "x", lang: "de", session_id: sid },
      { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" },
    );
    expect(stderr).toContain("Jetzt shippen");
    expect(stderr).not.toContain("Tests laufen lassen");
  });

  test("a `pending` field still owns the heading; the evidence names the running test", async () => {
    const sid = S("vv-running-pending");
    flag("light-pending", sid, "a.js");
    flag("light-bgrun", sid, `b68oycrr6 ${Date.now()}`);
    const out = await renderCard({
      variant: "ready", summary: "x", lang: "de", session_id: sid,
      pending: [{ name: "npx vitest run", kind: "task", doing: "Suite" }],
    });
    expect(out).toMatch(/^## ⏳ noch nicht fertig — .+$/m);
    expect(out).not.toMatch(/^## .*(🤖|Team)/m);
    expect(out).toContain("◐ Test läuft noch im Hintergrund");
    expect(out).not.toContain("kein Test lief");
  });

  test("without a background run — or with one past 30 minutes — it stays ⚠ ungeprüft", async () => {
    const plain = S("vv-plain");
    flag("light-pending", plain, "a.js");
    const out = await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: plain });
    expect(out).toMatch(/^## 👉 ⚠️ Unverified — Ungeprüft shippen\?$/m);
    expect(out).toContain("⚠ ungeprüft — kein Test lief");

    const stale = S("vv-stale");
    flag("light-pending", stale, "a.js");
    flag("light-bgrun", stale, `b68oycrr6 ${Date.now() - 31 * 60 * 1000}`);
    expect(await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: stale }))
      .toMatch(/^## 👉 ⚠️ Unverified — Ungeprüft shippen\?$/m);
  });

  test("a verified run shows neither", async () => {
    const sid = S("vv-verified");
    flag("light-pending", sid, "a.js");
    flag("light-verified", sid, "background run");
    flag("light-bgrun", sid, `b68oycrr6 ${Date.now()}`);
    const out = await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: sid });
    expect(out).toMatch(/^## 👉 📦 Ready — Shippen\?$/m);
    expect(out).not.toContain("Test läuft noch");
    expect(out).not.toContain("ungeprüft");
  });
});

describe("AUD-010 — CLI path sanitises the session id before any file write", () => {
  test("a traversal session id writes no flag outside tmpdir", async () => {
    const escaped = `w3-cli-escape-${RUN}`;
    await renderCard({
      variant: "analysis",
      summary: "Traversal-Probe",
      lang: "en",
      session_id: `w3-3/../../${escaped}`,
      changes: [{ area: "Card", description: "session id sanitised" }],
    });
    // The unsanitised join resolved one level ABOVE tmpdir.
    expect(existsSync(join(tmpdir(), "..", escaped))).toBe(false);
    expect(existsSync(join(tmpdir(), escaped))).toBe(false);
  });
});

// #612 — a deliberate skip rides on the card: ⚠ line with its reason, a
// decision point, and the light-skipped flag the Stop gate accepts.
describe("--render-card CLI — a deliberate verification skip (#612)", () => {
  const written = [];
  const flag = (name, sid, content) => {
    const file = join(tmpdir(), `dotclaude-devops-${name}-${sid}`);
    writeFileSync(file, content);
    written.push(file);
  };
  afterAll(() => {
    for (const f of written) { try { unlinkSync(f); } catch { /* already gone */ } }
  });
  const skip = { skipped: true, reason: "Plugin-Hook ohne startbare Oberfläche" };

  test("owed check + skip → ⚠ line with the reason, a decision point, the flag", async () => {
    const sid = S("vv-skip");
    flag("light-pending", sid, "a.js");
    const out = await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: sid, verification: skip });
    written.push(join(tmpdir(), `dotclaude-devops-light-skipped-${sid}`));
    expect(out).toMatch(/^## 👉 ⚠️ Unverified — Ungeprüft shippen\?$/m);
    expect(out).toContain("⚠ ungeprüft — übersprungen: Plugin-Hook ohne startbare Oberfläche");
    expect(out).toContain("Verifikation übersprungen: Plugin-Hook ohne startbare Oberfläche");
    expect(out).not.toContain("kein Test lief");
    expect(out).not.toContain("npm test lief nicht");
    expect(readFileSync(join(tmpdir(), `dotclaude-devops-light-skipped-${sid}`), "utf8")).toBe(skip.reason);
  });

  test("english copy", async () => {
    const sid = S("vv-skip-en");
    flag("light-pending", sid, "a.js");
    const out = await renderCard({ variant: "ready", summary: "x", lang: "en", session_id: sid, verification: { skipped: true, reason: "no surface" } });
    written.push(join(tmpdir(), `dotclaude-devops-light-skipped-${sid}`));
    expect(out).toContain("⚠ unverified — skipped: no surface");
    expect(out).toContain("Verification skipped: no surface");
  });

  test("nothing owed → the skip is ignored and no flag is written", async () => {
    const sid = S("vv-skip-verified");
    flag("light-pending", sid, "a.js");
    flag("light-verified", sid, "npm test");
    const out = await renderCard({ variant: "ready", summary: "x", lang: "de", session_id: sid, verification: skip });
    expect(out).not.toContain("übersprungen");
    expect(existsSync(join(tmpdir(), `dotclaude-devops-light-skipped-${sid}`))).toBe(false);
  });
});

// #632: the renderer's archive decision end to end — variant guard first, then
// lib/session-archive.js, then the flag the PostToolUse hook adopts.
describe("--render-card: the [SESSION ARCHIVE] block and flag", () => {
  const archiveFlag = (sid) => join(tmpdir(), `dotclaude-devops-card-archive-${sid}`);
  let repo;
  let home;
  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), "devops-card-archive-repo-"));
    home = mkdtempSync(join(tmpdir(), "devops-card-archive-home-"));
    const git = (...args) => run("git", ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
    await git("init", "-q");
    await git("commit", "-q", "--allow-empty", "-m", "init");
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const desktop = () => ({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop", HOME: home, USERPROFILE: home });
  const card = (sid, over = {}) => ({
    variant: "ship-successful", summary: "Shipped", session_id: sid, cwd: repo,
    state: { pushed: true, merged: "main", branch: "feat/x" },
    changes: [{ area: "a", description: "b" }],
    validation: [{ requirement: "r", status: "met", evidence: "e" }],
    ...over,
  });

  test("a merged ship card in the Desktop app carries the block and writes a stamped flag", async () => {
    const sid = S("arch-ok");
    const { stderr } = await renderCardFull(card(sid), desktop());
    expect(stderr).toContain("[SESSION ARCHIVE — DO NOT OUTPUT THIS BLOCK]");
    const stamp = JSON.parse(readFileSync(archiveFlag(sid), "utf8"));
    expect(stamp.cwd).toBe(repo);
    unlinkSync(archiveFlag(sid));
  });

  test("a finished close-out without remote (#1216): ready card archives, a mandatory user step does not", async () => {
    const ready = (sid, over = {}) => ({
      variant: "ready", summary: "Fertig", session_id: sid, cwd: repo,
      state: { mode: "git-no-remote", commit: "abc1234", branch: "main", pushed: false, delivered: "local-commit-only" },
      ...over,
    });
    const ok = S("arch-local-ok");
    const { stderr } = await renderCardFull(ready(ok, { userFinalTest: [{ action: "abends prüfen", optional: true }] }), desktop());
    expect(stderr).toContain("[SESSION ARCHIVE — DO NOT OUTPUT THIS BLOCK]");
    expect(JSON.parse(readFileSync(archiveFlag(ok), "utf8")).local).toBe(true);
    unlinkSync(archiveFlag(ok));
    const mandatory = S("arch-local-mandatory");
    const res = await renderCardFull(ready(mandatory, { userFinalTest: ["abends prüfen"] }), desktop());
    expect(res.stderr).not.toContain("[SESSION ARCHIVE");
    expect(existsSync(archiveFlag(mandatory))).toBe(false);
  });

  test("a downgraded ship card (no merge) and a released card without a merge write no flag", async () => {
    for (const [name, over] of [
      ["arch-downgrade", { state: { pushed: true, branch: "feat/x" } }],
      ["arch-released", { variant: "released", state: { pushed: true } }],
    ]) {
      const sid = S(name);
      // A card the validator refuses (exit 2) must not archive either.
      const { stderr } = await renderCardFull(card(sid, over), desktop()).catch((e) => e);
      expect(stderr).not.toContain("[SESSION ARCHIVE");
      expect(existsSync(archiveFlag(sid))).toBe(false);
    }
  });

  test("a re-render that no longer qualifies (keep) removes the earlier flag", async () => {
    const sid = S("arch-rerender");
    await renderCardFull(card(sid), desktop());
    expect(existsSync(archiveFlag(sid))).toBe(true);
    const { stderr } = await renderCardFull(card(sid, { state: { pushed: true, merged: "main", branch: "feat/x", kept: true } }), desktop());
    expect(stderr).not.toContain("[SESSION ARCHIVE");
    expect(existsSync(archiveFlag(sid))).toBe(false);
  });

  test("the terminal never archives; neither does a dirty tree", async () => {
    const sid = S("arch-cli");
    const { stderr } = await renderCardFull(card(sid), { HOME: home, USERPROFILE: home });
    expect(stderr).not.toContain("[SESSION ARCHIVE");
    expect(existsSync(archiveFlag(sid))).toBe(false);
    writeFileSync(join(repo, "dirty.txt"), "x");
    const dirty = S("arch-dirty");
    const res = await renderCardFull(card(dirty), desktop());
    expect(res.stderr).not.toContain("[SESSION ARCHIVE");
    expect(existsSync(archiveFlag(dirty))).toBe(false);
    unlinkSync(join(repo, "dirty.txt"));
  });
});
