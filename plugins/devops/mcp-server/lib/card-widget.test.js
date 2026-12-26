import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import {
  isDesktopSession,
  buttonsFor,
  conclusionPrompt,
  cardWidgetHtml,
  cardWidgetData,
  runContractLineHtml,
  cardWidgetInstruction,
  cardWidgetTemplate,
  writeCardWidgetFile,
  WIDGET_FILE_PREFIX,
  BUTTONS,
  NO_OUTPUT_NUDGE_REPLY,
  OPEN_URL_PREFIX,
  isLoopbackHttpUrl,
  safeSessionId,
  APP_START_BUTTON,
  wrapUpArgs,
  closeButton,
  shipForeignButtons,
} from "./card-widget.js";

const desktop = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
const terminal = { CLAUDE_CODE_ENTRYPOINT: "cli" };

// The widget's text colours (card-widget.js COLOR): host tokens, so the
// light theme has its own counterpart; the dark-tuned literals only survive
// on the bar graphics.
const DIM = "color-mix(in srgb, #7d84a8 75%, var(--text-primary))";
const RED = "color-mix(in srgb, var(--text-danger) 55%, var(--text-secondary))";
const YELLOW = "color-mix(in srgb, var(--text-warning) 40%, var(--text-secondary))";
const LILAC = "color-mix(in srgb, var(--text-tint-violet) 60%, var(--text-secondary))";

const baseModel = (over = {}) => ({
  variant: "ready",
  lang: "de",
  key: "ready",
  resultLines: ["Card zeigt jetzt drei Zeilen statt Blöcke"],
  evidence: [{ glyph: "✓", text: "3/3 Anforderungen", dim: true }],
  budget: { omitted: true, bars: [], contextHealth: "" },
  pipeline: "○ commit → ○ push → ○ PR → ○ merge · feat/x · Build abc123",
  pipelinePr: null,
  heading: "👉 📦 Ready — Shippen?",
  context: "",
  points: ["Noch offen: Doku"],
  buttonsKey: "ready",
  ...over,
});

describe("isDesktopSession", () => {
  test("only the Desktop entrypoint counts", () => {
    expect(isDesktopSession(desktop)).toBe(true);
    expect(isDesktopSession(terminal)).toBe(false);
    expect(isDesktopSession({})).toBe(false);
  });
});

describe("buttonsFor — § 3 table, Buttons column", () => {
  test("nothing for keys with nothing to decide", () => {
    for (const key of [null, "ready-files", "test-minimal", "released-stable", "fallback"]) {
      expect(buttonsFor(key, "de")).toEqual([]);
    }
  });

  test("guideHandoff (#506) appends the web-guide button, even for a null buttonsKey", () => {
    const buttons = buttonsFor(null, "de", { guideHandoff: { service: "Cloudflare" } });
    expect(buttons).toEqual([
      expect.objectContaining({ label: "Web-Guide starten", prompt: "Führ mich per Web-Guide durch Cloudflare" }),
    ]);
  });

  test("guideHandoff rides alongside a card's own buttons, after them", () => {
    const de = buttonsFor("ready", "de", { guideHandoff: { service: "Supabase" } });
    expect(de.map((a) => a.label)).toEqual(["Ship", "Web-Guide starten"]);
    expect(de[1].prompt).toBe("Führ mich per Web-Guide durch Supabase");

    const en = buttonsFor("ready", "en", { guideHandoff: { service: "Supabase" } });
    expect(en.at(-1)).toMatchObject({ label: "Start web guide", prompt: "Guide me through Supabase with the web guide" });
  });

  test("appStart (#680) appends a non-primary Start-app button after the card's own verbs, before the guide", () => {
    const de = buttonsFor("test", "de", { appStart: true, guideHandoff: { service: "Supabase" }, replies: ["Ja, bitte."] });
    expect(de.map((a) => a.label)).toEqual(["Ship", "Nachbessern", "App starten", "Web-Guide starten"]);
    const start = de.find((a) => a.label === "App starten");
    expect(start).toMatchObject({ icon: "player-play", prompt: APP_START_BUTTON.de.prompt });
    expect(start.primary).toBeFalsy();
    expect(start.tooltip).toBeTruthy();
    expect(de.filter((a) => a.primary).map((a) => a.label)).toEqual(["Ship"]);

    const en = buttonsFor("ship-successful", "en", { appStart: true, version: "1.2.3" });
    expect(en.at(-1)).toMatchObject({ label: "Start app", prompt: APP_START_BUTTON.en.prompt });
    expect(en.at(-1).tooltip).toBeTruthy();
    expect(en.filter((a) => a.primary).length).toBe(1);
    expect(en.find((a) => a.primary).label).not.toBe("Start app");
  });

  test("appStart rides on a ship-successful card with nothing to promote (null buttonsKey)", () => {
    expect(buttonsFor(null, "de", { appStart: true }).map((a) => a.label)).toEqual(["App starten"]);
  });

  test("without appStart every button set stays unchanged", () => {
    for (const key of Object.keys(BUTTONS.de)) {
      for (const lang of ["de", "en"]) {
        const opts = { version: "1.2.3" };
        expect(buttonsFor(key, lang, { ...opts, appStart: false })).toEqual(buttonsFor(key, lang, opts));
        expect(buttonsFor(key, lang, opts).some((a) => a.label === APP_START_BUTTON[lang].label)).toBe(false);
      }
    }
  });

  test("the Start-app prompt triggers prompt.flow.appstart's start intent (de + en)", () => {
    const hook = readFileSync(join(import.meta.dirname, "..", "..", "hooks", "user-prompt-submit", "prompt.flow.appstart.js"), "utf8");
    const start = hook.indexOf("const startKeywords = [");
    expect(start).toBeGreaterThan(-1);
    const block = hook.slice(start, hook.indexOf("];", start));
    // One regex literal per line: `/source/,` — rebuilt exactly as the hook has them.
    const regexes = block.split("\n").map((l) => l.trim())
      .filter((l) => l.startsWith("/") && l.endsWith("/,"))
      .map((l) => new RegExp(l.slice(1, -2)));
    expect(regexes.length).toBeGreaterThan(3);
    const sources = regexes.map((re) => re.source);
    // The specific app-start phrasings, not only the broad "start" catch-all.
    const de = String.raw`\bstarte?\s+(?:die\s+)?app\b`;
    const en = String.raw`\brun\s+(?:the\s+)?(?:app|server|dev)\b`;
    expect(sources).toContain(de);
    expect(sources).toContain(en);
    // The hook lowercases and trims the prompt before matching.
    expect(new RegExp(de).test(APP_START_BUTTON.de.prompt.toLowerCase().trim())).toBe(true);
    expect(new RegExp(en).test(APP_START_BUTTON.en.prompt.toLowerCase().trim())).toBe(true);
  });

  test("no guideHandoff, no extra button", () => {
    expect(buttonsFor("ready", "de", { guideHandoff: null }).some((a) => a.label === "Web-Guide starten")).toBe(false);
    expect(buttonsFor("ready", "de", {}).some((a) => a.label === "Web-Guide starten")).toBe(false);
  });

  test("noShip drops every ship button — a repo without a remote cannot ship (#500)", () => {
    expect(buttonsFor("ready", "de", { noShip: true })).toEqual([]);
    const ready = buttonsFor("ready", "de", { noShip: true, replies: ["A."] });
    expect(ready.map((a) => a.label)).toEqual(["Nachbessern"]);
    expect(ready[0].primary).toBe(true); // the row keeps its accented verb
    expect(buttonsFor("test", "en", { noShip: true }).map((a) => a.label)).toEqual([]);
    const reworkOnly = buttonsFor("test", "en", { noShip: true, replies: ["A."] });
    expect(reworkOnly.map((a) => a.label)).toEqual(["Rework"]);
    expect(reworkOnly[0].primary).toBe(true);
    for (const key of Object.keys(BUTTONS.de)) {
      for (const lang of ["de", "en"]) {
        expect(buttonsFor(key, lang, { noShip: true }).some((a) => /^ship\b/i.test(a.prompt))).toBe(false);
      }
    }
  });

  // A content button with only a generic "ask me what" prompt is a dead click
  // (#927): without open points the ready card offers Ship alone.
  test("ready offers Ship (primary, plain 'ship') alone without open points, in both languages", () => {
    const de = buttonsFor("ready", "de");
    expect(de.map((a) => a.label)).toEqual(["Ship"]);
    expect(de[0]).toMatchObject({ prompt: "ship", primary: true });
    const en = buttonsFor("ready", "en");
    expect(en.map((a) => a.label)).toEqual(["Ship"]);
  });

  test("ready with open points: Ändern becomes Nachbessern and carries the prepared answer", () => {
    const one = buttonsFor("ready", "de", { replies: ["Ja, die Änderung bitte auch dort machen."] });
    expect(one.map((a) => a.label)).toEqual(["Ship", "Nachbessern"]);
    expect(one[1]).toMatchObject({ icon: "bug", prompt: "Ja, die Änderung bitte auch dort machen." });
    expect(one[1]).not.toHaveProperty("conclude");
    expect(one[0].prompt).toBe("ship");
    const en = buttonsFor("ready", "en", { replies: ["A.", "B."] });
    expect(en[1].label).toBe("Rework");
    expect(en[1].prompt).toBe("Please tackle all open points:\n\n- A.\n- B.");
    // no replies → no generic "ask me what" button (#927)
    expect(buttonsFor("ready", "de", { replies: [] }).map((a) => a.label)).toEqual(["Ship"]);
    expect(buttonsFor("ready", "de", { replies: ["  "] }).map((a) => a.label)).toEqual(["Ship"]);
  });

  test("test's Nachbessern carries the answer; ship-successful appends Nachbessern after its promote verbs", () => {
    const replies = ["Ja, bitte."];
    const test = buttonsFor("test", "de", { replies });
    expect(test.map((a) => a.label)).toEqual(["Ship", "Nachbessern"]);
    expect(test[1].prompt).toBe("Ja, bitte.");
    const ring = buttonsFor("ship-successful", "de", { replies, version: "0.193.0" });
    expect(ring.map((a) => a.label)).toEqual(["Promote beta", "Promote stable", "Nachbessern"]);
    expect(ring[0].prompt).toBe("promote beta 0.193.0");
    expect(ring[2]).toMatchObject({ prompt: "Ja, bitte.", icon: "bug" });
    expect(ring[2].primary).toBeUndefined();
    // plain merge: nothing to promote, Nachbessern alone
    expect(buttonsFor("ship-successful-plain", "en", { replies }).map((a) => a.label)).toEqual(["Rework"]);
    expect(buttonsFor("ship-successful-plain", "de")).toEqual([]);
    // #784: without replies nothing is open — no Nachbessern / Rework at all
    expect(buttonsFor("test", "de").map((a) => a.label)).toEqual(["Ship"]);
    expect(buttonsFor("test", "en", { replies: [] }).map((a) => a.label)).toEqual(["Ship"]);
    expect(buttonsFor("test", "de", { appStart: true }).map((a) => a.label)).toEqual(["Ship", "App starten"]);
    expect(buttonsFor("test", "de").some((a) => /frag mich, was/.test(a.prompt))).toBe(false);
  });

  test("conclusionPrompt: one answer alone, several as an ordered bullet list, never a leading slash", () => {
    expect(conclusionPrompt([], "de")).toBe("");
    expect(conclusionPrompt(["Nur das."], "de")).toBe("Nur das.");
    expect(conclusionPrompt(["Erstens.", "Zweitens.", "Drittens."], "de"))
      .toBe("Bitte noch alle offenen Punkte angehen:\n\n- Erstens.\n- Zweitens.\n- Drittens.");
    expect(conclusionPrompt(["/compact jetzt"], "de")).toMatch(/^Bitte noch alle offenen Punkte/);
  });

  test("the widget keeps a multi-line conclusion's line breaks as &#10;", () => {
    const html = cardWidgetHtml(baseModel({ replies: ["A.", "B."] }), "");
    expect(html).toContain('data-prompt="Bitte noch alle offenen Punkte angehen:&#10;&#10;- A.&#10;- B."');
  });

  test("ready-red offers Fix and Trotzdem shippen — worded for red findings, not only red tests", () => {
    const de = buttonsFor("ready-red", "de");
    expect(de.map((a) => a.label)).toEqual(["Fix", "Trotzdem shippen"]);
    // An unmet requirement routes to ready-red too; the prompt must not claim
    // there are red tests to repair.
    for (const b of [...de, ...buttonsFor("ready-red", "en")]) {
      expect(b.prompt).not.toMatch(/^(Repariere zuerst die roten Tests|Fix the red tests first)/);
      expect(b.prompt).toMatch(/Befunde|findings/);
    }
  });

  test("a red Fix ends in ship — the intent of the row's other button", () => {
    for (const v of ["ready-red", "ship-blocked"]) {
      for (const lang of ["de", "en"]) {
        const fix = buttonsFor(v, lang).find((b) => b.label === "Fix");
        expect(fix.prompt).toMatch(/\bship\b/);
        expect(fix.prompt).not.toMatch(/Card neu|card again/);
      }
    }
  });

  test("ship-blocked offers Fix and Skip", () => {
    expect(buttonsFor("ship-blocked", "de").map((a) => a.label)).toEqual(["Fix", "Skip"]);
  });

  // Weiter sends the announced follow-up; a generic "what's next?" is gone.
  test("ship-successful-kept: Weiter sends the named follow-up, no button without one", () => {
    const btns = buttonsFor("ship-successful-kept", "de", { nextStep: "Bau Phase 2: Export als CSV." });
    expect(btns).toHaveLength(1);
    expect(btns[0].label).toBe("Weiter");
    expect(btns[0].primary).toBe(true);
    expect(btns[0].prompt).toBe("Bau Phase 2: Export als CSV.");
    expect(buttonsFor("ship-successful-kept", "de")).toEqual([]);
  });

  test("vv-unverified offers Tests laufen lassen and Trotzdem shippen", () => {
    expect(buttonsFor("vv-unverified", "de").map((a) => a.label)).toEqual(["Tests laufen lassen", "Trotzdem shippen"]);
  });

  // A background test run is still going: waiting is the default and needs no
  // button (its notification brings the result) — only shipping early does.
  test("vv-running offers only Jetzt shippen — no test run to start", () => {
    expect(buttonsFor("vv-running", "de").map((a) => a.label)).toEqual(["Jetzt shippen"]);
    expect(buttonsFor("vv-running", "en").map((a) => a.label)).toEqual(["Ship now"]);
  });

  // r6: a read-only assignment cannot implement anything.
  test("readOnly analysis: no Umsetzen / Empfehlung umsetzen button", () => {
    expect(buttonsFor("analysis", "de", { readOnly: true })).toEqual([]);
    expect(buttonsFor("analysis", "de", { readOnly: true, nextStep: "Bau X." })).toEqual([]);
    const withOpen = buttonsFor("analysis", "en", { readOnly: true, nextStep: "Bau X.", replies: ["A."] });
    expect(withOpen).toHaveLength(1);
    expect(withOpen[0].prompt).not.toBe("Bau X.");
    expect(buttonsFor("analysis", "de", { readOnly: false })[0].label).toBe("Umsetzen");
  });

  // A bare "Umsetzen" left the user unable to tell what a click starts: with
  // nextStep the primary button names the recommendation and sends it as is.
  test("analysis with nextStep: primary button sends the recommended step", () => {
    const step = "Bau im Governor eine Summen-Drossel ein.";
    const de = buttonsFor("analysis", "de", { nextStep: step });
    expect(de[0]).toMatchObject({ label: "Empfehlung umsetzen", prompt: step, tooltip: step, primary: true });
    expect(de).toHaveLength(1); // no generic "Frage" button (#927)
    expect(buttonsFor("analysis", "en", { nextStep: step })[0].label).toBe("Do recommended step");
    expect(buttonsFor("analysis", "de", { nextStep: "/do-run x" })[0].prompt).toBe("do-run x");
    expect(buttonsFor("analysis", "de")[0]).toMatchObject({ label: "Umsetzen", prompt: "Setz die Analyse jetzt um." });
    expect(buttonsFor("ready", "de", { nextStep: step })[0].label).toBe("Ship");
  });

  // #1185: a recommended step that names the web guide renders as the guide button.
  test("analysis with a web-guide nextStep: the button is Web-Guide starten (compass), not Empfehlung umsetzen", () => {
    const step = "Führ mich per Web-Guide durch das App-Passwort für mein persönliches Gmail, nur lesend verknüpfen.";
    const de = buttonsFor("analysis", "de", { nextStep: step });
    expect(de[0]).toMatchObject({ label: "Web-Guide starten", icon: "compass", prompt: step, primary: true });
    expect(de).toHaveLength(1);
    expect(buttonsFor("analysis", "en", { nextStep: "Guide me through the Stripe key with the web guide" })[0].label).toBe("Start web guide");
    // a detected hand-off does not add a second guide button beside it
    expect(buttonsFor("analysis", "de", { nextStep: step, guideHandoff: { service: "Google" } }).filter((b) => b.icon === "compass")).toHaveLength(1);
    // an unrelated step stays the generic recommendation
    expect(buttonsFor("analysis", "de", { nextStep: "Bau X ein." })[0].label).toBe("Empfehlung umsetzen");
  });

  // Live 2026-09-23: the Desktop host refuses a prefill that starts with "/"
  // (leading space too); plain text lands. A slash prompt is a dead button.
  test("no button prompt starts with a slash — in any key, in any language", () => {
    for (const lang of ["de", "en"]) {
      for (const key of Object.keys(BUTTONS[lang])) {
        for (const b of buttonsFor(key, lang)) {
          expect(b.prompt, `${lang}/${key}/${b.label}`).not.toMatch(/^\s*\//);
        }
      }
    }
  });

  // Since the skill restructure PR 2 a promotion is a do-ship run too:
  // prompt.ship.detect routes "promote" / "promote stable" to do-ship with the
  // promotion argument — so the promote buttons are promotion requests, not
  // plain ships, and the blocker's Debug button is neither.
  test("plain-text prompts still route: ship buttons ship, promote buttons promote, the others neither", () => {
    const { isDeferredShip, parseShipRequest } = createRequire(import.meta.url)("../../hooks/lib/ship-intent.js");
    for (const lang of ["de", "en"]) {
      for (const key of ["ready", "test"]) {
        expect(parseShipRequest(buttonsFor(key, lang)[0].prompt)).toMatchObject({ ship: true, promote: false });
      }
      const v = { version: "0.193.0" };
      expect(parseShipRequest(buttonsFor("ship-successful", lang, v)[0].prompt)).toMatchObject({ ship: true, promote: true, channel: "beta", version: "0.193.0" });
      expect(parseShipRequest(buttonsFor("ship-successful", lang, v)[1].prompt)).toMatchObject({ ship: true, promote: true, channel: "stable", version: "0.193.0" });
      expect(parseShipRequest(buttonsFor("released-beta", lang, v)[0].prompt)).toMatchObject({ ship: true, promote: true, channel: "stable", version: "0.193.0" });
      // Fix buttons ship only after the fix: a deferred ship, never a ship now.
      for (const v of ["ship-blocked", "ready-red"]) {
        expect(isDeferredShip(buttonsFor(v, lang)[0].prompt), `${lang}/${v}`).toBe(true);
      }
      expect(buttonsFor("ship-successful", lang, v).map((b) => b.prompt)).toEqual(["promote beta 0.193.0", "promote stable 0.193.0"]);
      expect(buttonsFor("released-beta", lang, v)[0].prompt).toBe("promote stable 0.193.0");
      expect(buttonsFor("ship-blocked", lang)[0].prompt).toMatch(/^Debug\b/);
    }
  });

  // Red-team R2(b): a stale click on an old card must never ship edits made
  // after it — the promote button names its version (promotion-only in
  // prompt.ship.detect), and without a known version there is no button.
  test("promote buttons carry the card's version; without one they are dropped", () => {
    for (const lang of ["de", "en"]) {
      expect(buttonsFor("ship-successful", lang, { version: "v0.193.0" })[0].prompt).toBe("promote beta 0.193.0");
      expect(buttonsFor("ship-successful", lang)).toEqual([]);
      expect(buttonsFor("released-beta", lang, { version: "not-a-version" })).toEqual([]);
      // non-promote buttons are untouched by the version
      expect(buttonsFor("ready", lang, { version: "0.193.0" })[0].prompt).toBe("ship");
    }
  });

  // After an alpha ship both promotions are offered — beta as the main verb,
  // stable as the fast track. On beta only the stable step is left.
  test("ship-successful offers Promote beta (primary) and Promote stable; released-beta only Promote stable", () => {
    for (const lang of ["de", "en"]) {
      const shipped = buttonsFor("ship-successful", lang, { version: "0.193.0" });
      expect(shipped.map((b) => b.label)).toEqual(["Promote beta", "Promote stable"]);
      expect(shipped.map((b) => !!b.primary)).toEqual([true, false]);
      const onBeta = buttonsFor("released-beta", lang, { version: "0.193.0" });
      expect(onBeta.map((b) => b.label)).toEqual(["Promote stable"]);
      expect(onBeta[0].primary).toBe(true);
    }
  });

  // The ladder is plain text: no border, no fill — it must never read like
  // a button next to the promote buttons.
  test("the channel ladder renders frameless, highest version accented, lag hinted", () => {
    const ladder = { allEqual: false, groups: [
      { channels: ["alpha"], version: "0.193.0", top: true },
      { channels: ["beta"], version: "0.190.2", top: false, lag: { versions: 3 } },
      { channels: ["stable"], version: "0.188.0", top: false, lag: { versions: 5, days: 7 } },
    ] };
    const html = cardWidgetHtml(baseModel({ ladder }), "");
    const block = html.match(/<div class="card-ladder"[\s\S]*?<\/div>/)[0];
    expect(block).not.toMatch(/border|background|role="button"/);
    expect(block).toMatch(/font-weight:500">v0\.193\.0</);
    expect(block).toContain("−3");
    expect(block).toContain("−5 · 7 d");
    expect(html.indexOf("card-pipeline")).toBeLessThan(html.indexOf("card-ladder"));
    expect(cardWidgetHtml(baseModel({ ladder: null }), "")).not.toContain("card-ladder");
  });

  test("the run-contract line sits under the pipeline line, dim like it, and is absent when null", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓" }), "");
    expect(html).toContain("card-run-contract");
    expect(html).toContain("🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓");
    expect(html.indexOf("card-pipeline")).toBeLessThan(html.indexOf("card-run-contract"));
    expect(cardWidgetHtml(baseModel({ runContract: null }), "")).not.toContain("card-run-contract");
  });

  test("the skill-override line rides in the panel under the run-contract line, absent without one", () => {
    const line = "🧩 Override aktiv: Projekt do-ship (Step 8 ergänzt)";
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog", overrides: line }), "");
    const block = html.match(/<div class="card-overrides"[\s\S]*?<\/div>/)[0];
    expect(block).toContain(line);
    expect(block).toContain(`color:${DIM}`);
    expect(html.indexOf("card-run-contract")).toBeLessThan(html.indexOf("card-overrides"));
    expect(cardWidgetHtml(baseModel({ overrides: null }), "")).not.toContain("card-overrides");
  });

  test("AUD-021: run-contract line is the dim colour when every step is ✓", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · QA ✓" }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toContain(`color:${DIM}`);
    expect(block).not.toContain("var(--text-secondary)");
  });

  test("AUD-021: run-contract line switches to body text colour when it carries an open step (✗)", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · do-ship ✗" }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toContain("var(--text-secondary)");
    expect(block).not.toContain("#7d84a8");
  });

  test("AUD-021: run-contract line switches to body text colour when it carries a caveat (⚠)", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · Polish ⚠ (skipped: no diff)" }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toContain("var(--text-secondary)");
    expect(block).not.toContain("#7d84a8");
  });

  test("RT2-R5: run-contract line switches to body text colour when it carries a doubtful step (` ?`)", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · QA ?" }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toContain("var(--text-secondary)");
    expect(block).not.toContain("#7d84a8");
  });

  test("RT2-R5: a doubtful passes count (`Durchgänge ?`) also switches colour", () => {
    const html = cardWidgetHtml(baseModel({ runContract: "🧾 Run · Backlog · Autonom · Ship auto — Durchgänge ?" }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toContain("var(--text-secondary)");
    expect(block).not.toContain("#7d84a8");
  });

  test("H-D16: runContractLineHtml returns '' for empty/null text", () => {
    expect(runContractLineHtml("")).toBe("");
    expect(runContractLineHtml(null)).toBe("");
    expect(runContractLineHtml(undefined)).toBe("");
  });

  test("H-D16: runContractLineHtml uses the dim colour when every step is ✓", () => {
    const html = runContractLineHtml("🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · QA ✓");
    expect(html).toContain(`color:${DIM}`);
    expect(html).not.toContain("var(--text-secondary)");
  });

  test.each([
    ["✗", "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · do-ship ✗"],
    ["⚠", "🧾 Run · Backlog · Autonom · Ship auto — Polish ⚠ (skipped: no diff)"],
    [" ?", "🧾 Run · Backlog · Autonom · Ship auto — QA ?"],
  ])("H-D16: runContractLineHtml uses body text colour when the text carries %s", (_label, text) => {
    const html = runContractLineHtml(text);
    expect(html).toContain("var(--text-secondary)");
    expect(html).not.toContain("#7d84a8");
  });

  test("polish: the ✗ / ⚠ / ? marks carry their state through host colour tokens, ✓ stays plain", () => {
    const html = runContractLineHtml("🧾 Run · Audit · Autonom · Ship auto — Harden ✓ · Polish ⚠ (keine UI) · QA ? · do-ship ✗");
    expect(html).toContain(`<span style="color:${RED}">✗</span>`);
    expect(html).toContain(`<span style="color:${RED}">⚠</span>`);
    expect(html).toContain(`QA <span style="color:${YELLOW}">?</span>`);
    expect(html).toContain("Harden ✓ · ");
    expect(html).not.toMatch(/<span[^>]*>✓<\/span>/);
    // Only a standalone "?" token is a state mark — never one inside a word.
    expect(runContractLineHtml("🧾 Run · a?b ✓")).not.toContain("text-warning");
  });

  test("H-D16: runContractLineHtml escapes < and &", () => {
    const html = runContractLineHtml("a < b & c");
    expect(html).toContain("a &lt; b &amp; c");
    expect(html).not.toContain("a < b & c");
  });

  test("H-D16: runContractLineHtml never adds role, tabindex, data-prompt or data-tip", () => {
    const html = runContractLineHtml("🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓");
    expect(html).not.toContain("role=");
    expect(html).not.toContain("tabindex");
    expect(html).not.toContain("data-prompt");
    expect(html).not.toContain("data-tip");
  });

  test("H-D16: cardWidgetHtml's run-contract div is byte-identical to runContractLineHtml's output", () => {
    const runContract = "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · do-ship ✗";
    const html = cardWidgetHtml(baseModel({ runContract }), "");
    const block = html.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0];
    expect(block).toBe(runContractLineHtml(runContract, { afterPipeline: true }));
    const alone = cardWidgetHtml(baseModel({ runContract, pipeline: "" }), "");
    expect(alone.match(/<div class="card-run-contract"[\s\S]*?<\/div>/)[0]).toBe(runContractLineHtml(runContract));
  });

  // Polish 2026-09-26: the pipeline line's 4px, the panel gap and the run
  // line's own 4px stacked to 14px between two related dim lines. The run
  // line's padding is inline, so a `<style>` sibling rule cannot reach it —
  // the renderer drops the top padding right under the pipeline line.
  test("the run-contract line drops its top padding right under the pipeline line, keeps it elsewhere", () => {
    const runContract = "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓";
    const under = cardWidgetHtml(baseModel({ runContract }), "");
    expect(under.match(/<div class="card-run-contract" style="([^"]*)"/)[1]).toMatch(/padding:0 0 4px$/);
    const alone = cardWidgetHtml(baseModel({ runContract, pipeline: "" }), "");
    expect(alone.match(/<div class="card-run-contract" style="([^"]*)"/)[1]).toMatch(/padding:4px 0$/);
    expect(runContractLineHtml(runContract)).toMatch(/padding:4px 0">/);
    expect(under).not.toMatch(/\.card-pipeline\s*\+/);
  });

  test("the widget HTML puts the versioned prompt on the promote button", () => {
    const html = cardWidgetHtml({ lang: "de", heading: "x", buttonsKey: "released-beta", promoteVersion: "0.193.0" }, "");
    expect(html).toContain('data-prompt="promote stable 0.193.0"');
  });

  test("every button in every language carries a tooltip and a Tabler icon name", () => {
    for (const lang of ["de", "en"]) {
      for (const key of Object.keys(BUTTONS[lang])) {
        for (const b of buttonsFor(key, lang)) {
          expect(b.tooltip.length, `${lang}/${key}/${b.label}`).toBeGreaterThan(5);
          expect(b.icon).toMatch(/^[a-z0-9-]+$/);
        }
      }
    }
  });

  test("returns copies — callers cannot mutate the table", () => {
    buttonsFor("ready", "de")[0].label = "X";
    expect(buttonsFor("ready", "de")[0].label).toBe("Ship");
  });
});

describe("cardWidgetHtml", () => {
  // Code tab (Claude 2.7032, 2026-09-24): a widget link opens only when it is
  // https (confirmation, then the default browser); an http link — localhost
  // included — is dropped, and the frame may not open popups. So https stays
  // an anchor and a loopback page becomes an open button.
  test("URLs in the context line, points and result lines are clickable", () => {
    const html = cardWidgetHtml(baseModel({
      context: "› http://localhost:8721/docs/concepts/plan.html",
      points: ["Siehe https://github.com/o/r/pull/7."],
      resultLines: ["Seite <b> auf https://example.com/a?x=1&y=2"],
    }), "");
    expect(html).toContain('data-prompt="Im Standardbrowser öffnen: http://localhost:8721/docs/concepts/plan.html"');
    expect(html).not.toContain('<a href="http://localhost');
    expect(html).toContain('<a href="https://github.com/o/r/pull/7" class="card-link"');
    expect(html).toMatch(/pull\/7<\/a>\./);
    expect(html).toContain('href="https://example.com/a?x=1&amp;y=2"');
    expect(html).toContain("Seite &lt;b&gt; auf");
  });

  test("a loopback page is an open button: URL visible, own status line, punctuation outside", () => {
    const html = cardWidgetHtml(baseModel({ context: "› Läuft auf http://127.0.0.1:5173/app." }), "");
    const open = html.match(/<span class="card-open">([\s\S]*?)<\/span><\/span><span class="card-act-state"[^>]*><\/span><\/span>(.)/);
    expect(open, html).not.toBeNull();
    expect(open[1]).toContain('role="button" tabindex="0" class="card-link"');
    expect(open[1]).toContain('data-prompt="Im Standardbrowser öffnen: http://127.0.0.1:5173/app"');
    expect(open[1]).toContain('data-sent="Im Eingabefeld, Enter öffnet die Seite"');
    expect(open[1]).toMatch(/data-tip="Öffnet die Seite im Standardbrowser/);
    expect(html, "app-styled tip, never the native title").not.toMatch(/\stitle="/);
    expect(open[1]).toContain('>http://127.0.0.1:5173/app<span aria-hidden="true"');
    expect(open[2]).toBe(".");
    // The click script shows the button's own status text.
    expect(html).toContain("b.getAttribute('data-sent') || T.sent");
  });

  test("an English card prefills the English open prompt", () => {
    const html = cardWidgetHtml(baseModel({ lang: "en", context: "› http://localhost:3000/" }), "");
    expect(html).toContain('data-prompt="Open in default browser: http://localhost:3000/"');
    expect(html).toContain('data-sent="In the input box, Enter opens the page"');
  });

  test("an http URL that is not on this machine stays an anchor", () => {
    const html = cardWidgetHtml(baseModel({ points: ["LAN: http://192.168.1.5:3000/"] }), "");
    expect(html).toContain('<a href="http://192.168.1.5:3000/" class="card-link"');
    expect(html).not.toContain("card-open");
  });

  // The hook is CJS and keeps its own copy of the prefix and of the loopback
  // rule; these bind the widget to it so a click always reaches the hook.
  test("the open prompt is exactly what prompt.flow.open-url acts on", () => {
    const lib = createRequire(import.meta.url)("../../hooks/lib/open-url.js");
    expect(lib.OPEN_URL_PREFIX).toEqual(OPEN_URL_PREFIX);
    const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    for (const lang of ["de", "en"]) {
      const url = "http://localhost:8721/docs/concepts/plan.html?x=1&y=2";
      const html = cardWidgetHtml(baseModel({ lang, buttonsKey: null, context: `› ${url}` }), "");
      const prompts = [...html.matchAll(/data-prompt="([^"]*)"/g)].map((m) => decode(m[1]));
      expect(prompts).toHaveLength(1);
      expect(lib.parseOpenUrlPrompt(prompts[0])).toEqual({ url, lang });
    }
    for (const u of [
      "http://localhost:1/", "https://app.localhost/x", "http://127.0.0.1:8080", "http://[::1]:3000/",
      "http://127.1/", "https://example.com", "http://192.168.1.5:3000", "http://user:pw@localhost/",
      "http://localhost.evil.com/", "ftp://localhost/", "not a url",
    ]) {
      expect(isLoopbackHttpUrl(u), u).toBe(lib.isLoopbackHttpUrl(u));
    }
  });

  test("draws both blocks: result lines + evidence + pipeline, heading + points + buttons", () => {
    const html = cardWidgetHtml(baseModel(), "");
    expect(html).toContain("Card zeigt jetzt drei Zeilen");
    expect(html).toContain("3/3 Anforderungen");
    expect(html).toContain("Build abc123");
    expect(html).toContain("Shippen?");
    expect(html).toContain("Noch offen: Doku");
    expect(html.match(/<span role="button" tabindex="0"/g)).toHaveLength(1);
    expect(html).not.toContain("<button");
    expect(html).toContain('class="ti ti-rocket"');
    expect(html).toContain("method: 'ui/message'");
    expect(html.trim().endsWith("</script>")).toBe(true);
  });

  test("no buttons when buttonsKey is null (pending/concept/batch overrides)", () => {
    const html = cardWidgetHtml(baseModel({ buttonsKey: null, heading: "⏳ 🤖 Agents — noch nicht fertig — 1 Agent arbeitet", points: [] }), "");
    expect(html).not.toMatch(/<span role="button"/);
  });

  test("budget bars render with a usage marker and a watermark when not omitted", () => {
    const html = cardWidgetHtml(baseModel({
      budget: { omitted: false, warn: false, contextHealth: "", bars: [
        { label: "5h", pct: 62, elapsedPct: 9, level: "yellow", watermark: "3 h 39 m", tooltip: "62% verbraucht" },
      ] },
    }), "");
    expect(html).toContain("card-budget");
    expect(html).toContain("3 h 39 m");
    expect(html).toContain("62% verbraucht");
  });

  test("a truthy non-array evidence/points/budget.bars value renders without throwing", () => {
    expect(() => cardWidgetHtml(baseModel({
      evidence: "not-an-array",
      points: "not-an-array",
      budget: { omitted: false, warn: false, contextHealth: "", bars: "not-an-array" },
    }), "")).not.toThrow();
  });

  test("tooltips are app-styled data-tip, never the native title (ui-defaults.md R0/R1)", () => {
    const html = cardWidgetHtml(baseModel({
      evidence: [{ glyph: "✓", text: "ok", dim: false, tooltip: "npm test · 41s" }],
      budget: { omitted: false, warn: false, contextHealth: "", bars: [
        { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "40% verbraucht" },
      ] },
    }), "");
    expect(html).not.toMatch(/\stitle="/);
    expect(html).toContain('data-tip="npm test · 41s"');
    expect(html, "the bar names its value only in the tip → Label tier")
      .toContain('class="card-budget" tabindex="0" role="img" aria-label="5-Stunden-Limit: 40% verbraucht" data-tip="5-Stunden-Limit: 40% verbraucht" data-tip-tier="label"');
    expect(html).toContain('"tipInfo":1500,"tipLabel":500,"skip":300');
    expect(html, "drawn from the host tokens").toMatch(/\.card-tip\{[^}]*var\(--surface-popover/);
    expect(html, "absolute inside the card, never fixed").not.toMatch(/\.card-tip\{[^}]*position:fixed/);
    expect(html).toMatch(/class="card-surface" style="position:relative;/);
  });

  test("evidence posts carry a tooltip and colour by glyph", () => {
    const html = cardWidgetHtml(baseModel({
      evidence: [{ glyph: "✗", text: "1 Test rot", dim: false, tooltip: "npm test · 41s" }],
    }), "");
    expect(html).toContain("npm test · 41s");
    expect(html).toContain(`class="card-post" style="color:${RED}"`); // red for a failed post
  });

  test("a requirement gap waiting on someone else is amber, the partial label too; unmet stays red (#630)", () => {
    const html = cardWidgetHtml(baseModel({
      resultLines: ["**Nicht erreicht:** B", "**⚠ Nicht voll erfüllt:** A — Handy-Test"],
      evidence: [{ glyph: "⚠", tone: "warn", text: "2/3 Anforderungen · 1 wartet auf dich", dim: false },
        { glyph: "⚠", text: "ungeprüft — kein Test lief", dim: false }],
    }), "");
    expect(html).toContain(`<span class="card-post" style="color:${YELLOW}">⚠ 2/3 Anforderungen`);
    expect(html).toContain(`<span class="card-post" style="color:${RED}">⚠ ungeprüft`);
    expect(html).toContain(`<b style="color:${YELLOW};font-weight:500">⚠ Nicht voll erfüllt:</b>`);
    expect(html).toContain(`<b style="color:${RED};font-weight:500">Nicht erreicht:</b>`);
  });

  // Polish 2026-09-26: the palette was tuned for the dark theme and measured
  // 1.5–2.2:1 (status colours) and 3.3:1 (dim lines) on the light card
  // surface. Every text colour now resolves through a host token; a literal
  // colour is left only on the bar graphics, which sit on their own dark track.
  test("every text colour goes through a host token — literals only inside the budget bar", () => {
    const html = cardWidgetHtml(baseModel({
      resultLines: ["**Nicht erreicht:** Overlay", "Zwei Dateien geändert"],
      evidence: [{ glyph: "✗", text: "1 Test rot" }, { glyph: "◐", text: "2/3" }, { glyph: "✓", text: "3464 grün" }],
      pipeline: "✓ commit → ✓ push → ✓ merge · main",
      runContract: "🧾 Run — Harden ✓ · Polish ⚠ · QA ? · do-ship ✗",
      ladder: { allEqual: false, groups: [
        { channels: ["alpha"], version: "0.2.0", top: true },
        { channels: ["beta"], version: "0.1.0", lag: { versions: 1 } },
        { channels: ["stable"], skipped: true },
      ] },
      budget: { omitted: false, contextHealth: "🧠 1180 Calls", bars: [
        { label: "5h", pct: 60, elapsedPct: 40, level: "red", watermark: "3 h", tooltip: "t" },
      ] },
      context: "› alpha liegt vorn",
    }), "");
    const body = html.slice(0, html.indexOf("<script>"));
    // The bar track and everything inside it are graphics.
    const outsideBar = body.replace(/<span style="position:relative;display:inline-block;width:220px[\s\S]*?<\/span><\/span>/g, "");
    const colors = [...outsideBar.matchAll(/(?<![-\w])color:([^;"]+)/g)].map((m) => m[1].trim());
    expect(colors.length).toBeGreaterThan(10);
    for (const c of colors) expect(c, c).toMatch(/^(inherit|var\(--|color-mix\(in srgb, .*var\(--)/);
    expect(outsideBar).toContain(`color:${DIM}">🧠 1180 Calls`);
    expect(outsideBar).toContain(`<span style="color:${DIM}">alpha</span>`);
    // Inside the bar: the marker keeps its literal; the reset time stands beside it, on a host token.
    expect(body).toMatch(/class="card-left" style="font-size:11px;color:color-mix\([^"]*var\(--text-primary\)\);white-space:nowrap">noch 3 h</);
    expect(body).toContain("background:#e07a7a;z-index:2");
  });

  test("empty model yields no HTML", () => {
    expect(cardWidgetHtml(null, "")).toBe("");
  });

  // Observed 2026-09-21: widget + full markdown = the whole card twice. The
  // widget now carries the title (the markdown under it is the ✨ line only),
  // wraps long result lines instead of cutting them, and sits on a panel that
  // is visible in dark mode too.
  test("carries the title as an h3 (16px/500) at the top, before the result lines", () => {
    const html = cardWidgetHtml(baseModel({ title: "Sanduhr nur Fallback" }), "");
    expect(html).toContain('<h3 class="card-title" style="margin:0 0 4px;font-size:16px;font-weight:500;min-width:0">Sanduhr nur Fallback</h3>');
    expect(html.indexOf("card-title")).toBeLessThan(html.indexOf("card-result"));
    expect(html.indexOf("card-surface")).toBeLessThan(html.indexOf("card-title"));
    expect(cardWidgetHtml(baseModel({ title: "" }), "")).not.toContain("card-title");
  });

  // 2026-10-07: the build time, dim in the top-right corner, says how old the
  // card's state is when the user comes back to it later.
  test("draws the build time top-right only when the model carries one", () => {
    const html = cardWidgetHtml(baseModel({ title: "Zeitstempel", builtAt: "09:05" }), "");
    expect(html).toMatch(/<div class="card-title-row" style="display:flex;justify-content:space-between[^"]*"><h3 class="card-title" style="margin:0 0 4px;font-size:16px;font-weight:500;min-width:0">Zeitstempel<\/h3><span class="card-time" style="[^"]*">09:05<\/span><\/div>/);
    expect(html).not.toMatch(/class="card-time" style="position/);
    expect(cardWidgetHtml(baseModel({ title: "Zeitstempel" }), "")).not.toContain("card-time");
  });

  // 2026-09-21 feedback: both titles too large, detail text one step too large,
  // and two bordered boxes did not read as ONE card. Now: one outer surface
  // (no border) around everything, the decision box a quiet tint at the
  // bottom, the status part with no box of its own.
  test("ONE outer surface wraps status and decision — a faint blue wash, no border, no grey surface token", () => {
    const html = cardWidgetHtml(baseModel({ title: "T" }), "");
    const surface = html.match(/<div class="card-surface" style="([^"]*)"/)[1];
    expect(surface).toContain("background:rgba(55,138,221,0.06)");
    expect(surface).not.toMatch(/border:|border-color/);
    expect(surface).not.toMatch(/--surface-/);
    expect(html.indexOf("card-surface")).toBeLessThan(html.indexOf("card-panel"));
    expect(html.indexOf("card-box")).toBeLessThan(html.lastIndexOf("</div>", html.indexOf("<script>")));
    // The status part has no box of its own — no background, no border.
    const panel = html.match(/<div class="card-panel" style="([^"]*)"/)[1];
    expect(panel).not.toMatch(/background|border/);
  });

  test("the decision box sits on a quiet accent wash at the bottom — no accent border", () => {
    const html = cardWidgetHtml(baseModel(), "");
    const box = html.match(/<div class="card-box" style="([^"]*)"/)[1];
    expect(box).toContain("background:var(--bg-accent-muted, rgba(55,138,221,0.10))");
    expect(box).not.toContain("border:");
    expect(html.indexOf("card-panel")).toBeLessThan(html.indexOf("card-box"));
  });

  test("detail text is one step below body size: result lines and points 14px, context 13px, buttons 13px", () => {
    const html = cardWidgetHtml(baseModel({ context: "› alpha liegt 1 Version vor stable" }), "");
    expect(html.match(/<div class="card-result" style="([^"]*)"/)[1]).toContain("font-size:14px");
    expect(html.match(/<div class="card-point" style="([^"]*)"/)[1]).toContain("font-size:14px");
    expect(html.match(/<div class="card-context" style="([^"]*)"/)[1]).toContain("font-size:13px");
    expect(html.match(/<h3 class="card-heading" style="([^"]*)"/)[1]).toContain("font-size:16px");
    expect(html.match(/<span role="button" tabindex="0" id="card-act-0"[^>]*style="([^"]*)"/)[1]).toContain("font-size:13px");
    expect(html).not.toMatch(/<h2 class="card-/);
  });

  test("result lines are rendered whole — no ellipsis is added by the widget", () => {
    const long = "x".repeat(200);
    const html = cardWidgetHtml(baseModel({ resultLines: [long] }), "");
    expect(html).toContain(long);
    expect(html).not.toContain("…");
  });

  // 2026-09-21 feedback: the › glyph was too faint and the text after it too
  // loud; the CTA points should speak the same › language, and every › line
  // should sit a little inset from the heading edge.
  test("every › line shows a lilac glyph, secondary text, a 6px inset — and the points are › lines, not numbers", () => {
    const html = cardWidgetHtml(baseModel({ context: "› alpha liegt 1 Version vor stable", points: ["Noch offen: Doku", "Nach dem Deploy testen"] }), "");
    expect(html).not.toContain("<ol");
    for (const cls of ["card-result", "card-context", "card-point"]) {
      const m = html.match(new RegExp(`<div class="${cls}" style="([^"]*)"><span style="([^"]*)">›</span>`));
      expect(m, cls).not.toBeNull();
      expect(m[1]).toContain("padding-left:6px");
      expect(m[1]).toContain("gap:4px");
      expect(m[2]).toContain("width:8px");
      expect(m[1]).toContain("color:var(--text-secondary)");
      expect(m[2]).toContain(`color:${LILAC}`);
      expect(m[2]).toContain("font-weight:500");
      // One font-size and one margin per line — no overridden duplicates.
      expect(m[1].match(/font-size:/g), cls).toHaveLength(1);
      expect(m[1].match(/(^|;)margin:/g), cls).toHaveLength(1);
    }
    expect(html.match(/<div class="card-point"/g)).toHaveLength(2);
  });

  // Polish 2026-09-26: the › lines were the file's only 3px and the decision
  // box its only 14px — both now on the 4px spacing scale.
  test("› lines and the decision box sit on the 4px spacing scale", () => {
    const html = cardWidgetHtml(baseModel({ context: "› c" }), "");
    for (const cls of ["card-result", "card-point"]) {
      expect(html.match(new RegExp(`<div class="${cls}" style="([^"]*)"`))[1], cls).toContain("margin:4px 0;");
    }
    const context = html.match(/<div class="card-context" style="([^"]*)"/)[1];
    expect(context).toContain("margin:0 0 4px;");
    expect(context).toContain("font-size:13px;");
    expect(html.match(/<div class="card-box" style="([^"]*)"/)[1]).toContain("padding:10px 12px;");
    expect(html).not.toContain("margin:3px");
    expect(html).not.toContain("padding:10px 14px");
  });

  test("exactly four text sizes — 16 / 14 / 13 / 11 — and none below 11px", () => {
    const html = cardWidgetHtml(baseModel({
      title: "T",
      context: "› c",
      budget: { omitted: false, warn: false, contextHealth: "🧠 12 Calls", bars: [
        { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "t" },
      ] },
    }), "");
    const sizes = [...new Set((html.match(/font-size:(\d+)px/g) || []).map((m) => Number(m.slice(10, -2))))].sort((a, b) => a - b);
    expect(sizes).toEqual([11, 13, 14, 16]);
  });

  test("the budget row and the pipeline line have room above and below", () => {
    const html = cardWidgetHtml(baseModel({
      budget: { omitted: false, warn: false, contextHealth: "", bars: [
        { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "t" },
      ] },
    }), "");
    expect(html.match(/<div class="card-budget-row" style="([^"]*)"/)[1]).toContain("padding:4px 0 2px");
    expect(html.match(/<div class="card-pipeline" style="([^"]*)"/)[1]).toContain("padding:4px 0");
    // Order in block 1: result lines → evidence → pipeline → budget (footer).
    expect(html.indexOf("card-evidence")).toBeLessThan(html.indexOf("card-pipeline"));
    expect(html.indexOf("card-pipeline")).toBeLessThan(html.indexOf("card-budget-row"));
    expect(html.indexOf("card-budget-row")).toBeLessThan(html.indexOf("card-box"));
  });

  test("the clock rolls to the end of the elapsed time and rests there, never over time that has not passed", () => {
    const html = cardWidgetHtml(baseModel({
      budget: { omitted: false, warn: false, contextHealth: "", bars: [
        { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "t" },
      ] },
    }), "");
    const fill = html.match(/<span class="card-time-fill" style="([^"]*)"/)[1];
    expect(fill).toContain("width:40%");
    expect(fill).toContain("background:#2f3558");
    // 40 % of 220 px = 88: the 10 px clock starts at 4 and rests at 74.
    expect(html).toMatch(/class="card-clock"[^>]*left:4px;top:1px;--d:70px;--r:803deg/);
    expect(html).toContain("@media (prefers-reduced-motion:reduce){.card-clock{animation:none}}");
    expect(html).toMatch(/class="card-num"[^>]*color:#ffffff[^>]*>40 %</);
  });

  test("pace signal: a gap glows between marker and time edge, both directions, strong steps faster", () => {
    const html = cardWidgetHtml(baseModel({
      budget: { omitted: false, warn: true, contextHealth: "", bars: [
        { label: "Wk", pct: 20, elapsedPct: 60, level: "green", watermark: "2 d", tooltip: "t" },
        { label: "Fb", pct: 75, elapsedPct: 60, level: "yellow", watermark: "2 d", tooltip: "t" },
        { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "t" },
      ] },
    }), "");
    const gaps = [...html.matchAll(/<span class="card-pace"( data-strong)? style="([^"]*)"/g)];
    expect(gaps).toHaveLength(2); // white draws none
    // Behind (green): from the marker up to the time edge, strongest at the marker, twice as fast.
    expect(gaps[0][1]).toBe(" data-strong");
    expect(gaps[0][2]).toContain("left:20%;top:0;bottom:0;width:40%");
    expect(gaps[0][2]).toContain("linear-gradient(90deg,color-mix(in srgb,#7bc98f 70%,transparent),transparent)");
    // Ahead (yellow): from the time edge to the marker, gradient mirrored.
    expect(gaps[1][1]).toBeUndefined();
    expect(gaps[1][2]).toContain("left:60%;top:0;bottom:0;width:15%");
    expect(gaps[1][2]).toContain("linear-gradient(270deg,color-mix(in srgb,#e6c36a 70%");
    expect(html.match(/class="card-halo"/g)).toHaveLength(2);
    // Only ahead of time: the time colour blends into the signal colour. The number carries the marker's colour.
    expect(html.match(/linear-gradient\(90deg,#2f3558,color-mix\(in srgb,#e6c36a 33%/g)).toHaveLength(1);
    expect(html).toMatch(/color:#7bc98f[^>]*>20 %</);
    expect(html).toContain(">Gesamt</span>");
    expect(html).toContain(">Fable</span>");
    expect(html).toContain("@keyframes card-halo");
    expect(html).toContain("@media (prefers-reduced-motion:reduce){.card-pace,.card-halo{animation:none}}");
  });

  test("no emoji on the buttons — Tabler icons only, per the design contract", () => {
    const html = cardWidgetHtml(baseModel(), "");
    const buttonsBlock = html.slice(html.indexOf('<span role="button"'), html.indexOf("</script>"));
    expect(buttonsBlock).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
  });

  // AUD-030: pins the FULL rendered card byte-identical (every block: title,
  // changes/resultLines, evidence, pipeline+PR, run-contract line, channel
  // ladder, budget bars, decision heading/context/points, buttons) so the
  // upcoming per-block-helper refactor cannot silently change the HTML.
  test("full rich card renders byte-identical (AUD-030 refactor guard)", () => {
    const richModel = baseModel({
      title: "Ship erfolgreich",
      resultLines: ["**Deviation:** nichts", "Zwei Dateien geändert"],
      evidence: [
        { glyph: "✓", text: "3/3 Anforderungen", dim: true },
        { glyph: "◐", text: "1 offen", tooltip: "Tooltip-Text" },
      ],
      pipeline: "✓ commit → ✓ push → #42 PR → ○ merge · feat/x · Build abc123",
      pipelinePr: { number: 42 },
      runContract: "🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓",
      ladder: {
        allEqual: false,
        groups: [
          { channels: ["alpha"], version: "0.200.0", top: true },
          { channels: ["beta"], version: "0.199.0", lag: { versions: 1, days: 2 } },
          { channels: ["stable"], skipped: true },
        ],
      },
      budget: {
        omitted: false,
        contextHealth: "Kontext: gesund",
        bars: [
          { label: "5h", pct: 40, elapsedPct: 40, level: "white", watermark: "3 h", tooltip: "t" },
        ],
      },
      heading: "👉 📦 Ready — Shippen?",
      context: "› Läuft auf http://127.0.0.1:5173/app.",
      points: ["Noch offen: Doku", "Nach dem Deploy testen"],
      buttonsKey: "ready",
    });
    const html = cardWidgetHtml(richModel, "https://github.com/example/repo");
    expect(html).toMatchSnapshot();
  });
});

describe("cardWidgetInstruction", () => {
  test("empty outside the Desktop app", () => {
    expect(cardWidgetInstruction(baseModel(), "", terminal)).toBe("");
    expect(cardWidgetInstruction(baseModel(), "", {})).toBe("");
  });

  test("empty for test-minimal, even on Desktop — the widget is never called", () => {
    expect(cardWidgetInstruction(baseModel({ variant: "test-minimal" }), "", desktop)).toBe("");
  });

  test("empty when there is no model", () => {
    expect(cardWidgetInstruction(null, "", desktop)).toBe("");
  });

  test("names the widget tool, the last-action rule, the visible-title fallback, and carries the template verbatim", () => {
    const model = baseModel({ title: "Fertig" });
    const text = cardWidgetInstruction(model, "", desktop);
    expect(text.startsWith("[CARD WIDGET — DO NOT OUTPUT THIS BLOCK]")).toBe(true);
    expect(text).toContain("mcp__visualize__show_widget");
    // The widget is the whole card: last action, no markdown after it (#443, #470).
    expect(text).toMatch(/as the LAST action of the turn/);
    expect(text).toMatch(/IS the whole card/);
    expect(text).toMatch(/No text after it/);
    // A failed widget call must not leave the turn with nothing visible.
    expect(text).toMatch(/no retry/);
    expect(text).toContain(`### **✨✨✨ ${model.title} ✨✨✨**`);
    expect(text).not.toMatch(/skip silently/);
    const code = cardWidgetTemplate(model, "", desktop);
    expect(text).toContain("----- widget_code -----\n" + code + "\n----- end widget_code -----");
    // The offline renderer keeps the full inline HTML.
    const inline = cardWidgetInstruction(model, "", desktop, { inline: true });
    expect(inline).toContain("----- widget_code -----\n" + cardWidgetHtml(model, "") + "\n----- end widget_code -----");
  });

  // #885: wrap_up's "write your closing message now" put a recap under the card.
  // #1132: wrap_up runs after the render (every gate passed), before the widget, with the card's decision.
  test("names the wrap_up ordering: after the render, before the widget, never after; card replaces the closing message", () => {
    const text = cardWidgetInstruction(baseModel(), "", desktop);
    expect(text).toMatch(/mcp__ccd_turn__wrap_up .*runs ONCE, NOW — after this render, in its own message before the widget, never after it/);
    expect(text).toContain('WRAP_UP_ARGS {"ask":"Shippen?","actions":[{"label":"ship"}]}');
    expect(text).toMatch(/Stop\/check background tasks before the render/);
    expect(text).toMatch(/REPLACES wrap_up's "write your closing message now"/);
    expect(text).toMatch(/side sessions/);
  });

  // Regression 2026-09-24: the app nudges once for visible output after a
  // widget-only turn; "answer with ONE short line" put a stray line under the
  // card every time. The empty reply ends the turn with the card last.
  test("the app's no-output nudge gets an empty reply, never a line under the card", () => {
    const text = cardWidgetInstruction(baseModel(), "", desktop);
    expect(text).toMatch(/reply nothing to the app's one "no visible output" nudge/);
    expect(NO_OUTPUT_NUDGE_REPLY).toMatch(/reply to it with nothing — no text, no tool call/);
    expect(text).not.toMatch(/ONE short line/);
  });

  test("hooks/lib/card-guard.js carries the identical nudge sentence", () => {
    const require = createRequire(import.meta.url);
    const guard = require("../../hooks/lib/card-guard.js");
    expect(guard.NO_OUTPUT_NUDGE_REPLY).toBe(NO_OUTPUT_NUDGE_REPLY);
  });

  test("the fallback line reads as the error path, never a shortcut (#451)", () => {
    const text = cardWidgetInstruction(baseModel(), "", desktop);
    expect(text).toMatch(/Only if the call fails or the tool is missing \(no retry\)/);
  });

  test("forbids a prose recap of the card before the widget, keeps the answer as text before it (#642)", () => {
    const text = cardWidgetInstruction(baseModel(), "", desktop);
    expect(text).toMatch(/no recap of the card/);
    // Prose before the widget was collapsed by the Desktop app and a user saw
    // no answer twice in a row; the answer rides in the card (#757).
    expect(text).toMatch(/answer to the user's question belongs in render_completion_card's `answer` field/);
  });

  test("names the saved widget file when one was written, and only then", () => {
    const withFile = cardWidgetInstruction(baseModel(), "", desktop, { widgetFile: "C:/tmp/dotclaude-devops-card-widget-s1" });
    expect(withFile).toContain("Copy: C:/tmp/dotclaude-devops-card-widget-s1");
    expect(cardWidgetInstruction(baseModel(), "", desktop)).not.toContain("Copy: ");
  });
});

describe("writeCardWidgetFile (#451)", () => {
  const dirs = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "card-widget-")); dirs.push(d); return d; };
  afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

  test("Desktop: writes the widget_code per session and returns a forward-slash path", () => {
    const dir = tmp();
    const model = baseModel();
    const file = writeCardWidgetFile(model, "", "s-42", dir, desktop);
    expect(file).toBe(join(dir, `${WIDGET_FILE_PREFIX}-s-42`).replace(/\\/g, "/"));
    expect(readFileSync(file, "utf8")).toBe(cardWidgetTemplate(model, "", desktop));
    writeCardWidgetFile(model, "", "s-42", dir, desktop, { inline: true });
    expect(readFileSync(file, "utf8")).toBe(cardWidgetHtml(model, ""));
  });

  test("nothing written outside Desktop, for test-minimal, or without a model", () => {
    const dir = tmp();
    expect(writeCardWidgetFile(baseModel(), "", "s", dir, terminal)).toBe("");
    expect(writeCardWidgetFile(baseModel({ variant: "test-minimal" }), "", "s", dir, desktop)).toBe("");
    expect(writeCardWidgetFile(null, "", "s", dir, desktop)).toBe("");
    expect(existsSync(join(dir, `${WIDGET_FILE_PREFIX}-s`))).toBe(false);
  });

  test("a failed write returns '' instead of throwing", () => {
    expect(writeCardWidgetFile(baseModel(), "", "s", join(tmp(), "missing", "dir"), desktop)).toBe("");
  });

  // AUD-010: a session id with a path in it wrote the widget outside the dir.
  test("AUD-010: a traversal session id never leaves the dir — it maps to 'unknown'", () => {
    const dir = tmp();
    mkdirSync(join(dir, "inner"));
    const file = writeCardWidgetFile(baseModel(), "", "x/../../w3-escape", join(dir, "inner"), desktop);
    expect(file).toBe(join(dir, "inner", `${WIDGET_FILE_PREFIX}-unknown`).split(String.fromCharCode(92)).join("/"));
    expect(existsSync(join(dir, "w3-escape"))).toBe(false);
  });
});

describe("safeSessionId (AUD-010)", () => {
  test("real ids pass unchanged: harness UUID, self, Desktop local_<uuid>", () => {
    for (const id of ["3f2a9c1e-0b4d-4a33-8ae3-7bdac9359d4c", "self", "local_3f2a9c1e-0b4d-4a33-8ae3-7bdac9359d4c", "w3-1"]) {
      expect(safeSessionId(id)).toBe(id);
    }
  });

  test("anything else maps to 'unknown'", () => {
    for (const id of ["../x", "a/b", `a${String.fromCharCode(92)}b`, "..", "a.b", "", " ", "x".repeat(129), null, undefined, 42, {}, `a${String.fromCharCode(10)}b`]) {
      expect(safeSessionId(id)).toBe("unknown");
    }
    expect(safeSessionId("x".repeat(128))).toBe("x".repeat(128));
  });
});

describe("AUD-032/033/034/037 widget fixes", () => {
  test("AUD-032: an escaped apostrophe is never taken for a PR number", () => {
    const html = cardWidgetHtml(baseModel({ pipeline: "✓ commit · O'Brien #12 · feat/x", pipelinePr: { number: 12 } }), "https://github.com/o/r");
    expect(html).toContain("O&#39;Brien");
    expect(html).toContain('href="https://github.com/o/r/pull/12"');
  });

  test("AUD-032: '#12' without a PR stays '#12'", () => {
    const html = cardWidgetHtml(baseModel({ pipeline: "✓ commit · fixes #12 · feat/x", pipelinePr: null }), "");
    expect(html).toContain("fixes #12 · feat/x");
    expect(html).not.toContain('class="card-pr-link"');
  });

  test("AUD-033: evidence posts with a tooltip are focusable; without one they are not", () => {
    const html = cardWidgetHtml(baseModel({
      evidence: [{ glyph: "✓", text: "ok", tooltip: "npm test · 41s" }, { glyph: "✓", text: "plain" }],
    }), "");
    expect(html).toContain('tabindex="0" data-tip="npm test · 41s"');
    expect(html.match(/class="card-post"[^>]*>/g).filter((t) => t.includes("tabindex"))).toHaveLength(1);
  });

  test("AUD-034: stale usage data renders the expired note as a dim budget row", () => {
    const note = "⚠ Keine aktuellen Usage-Daten — letzter Stand vor 2 h";
    const html = cardWidgetHtml(baseModel({ budget: { omitted: false, expiredNote: note, bars: [], contextHealth: "🧠 12 Calls" } }), "");
    const row = html.match(/<div class="card-budget-row" style="([^"]*)">(.*?)<\/div>/);
    expect(row).not.toBeNull();
    expect(row[1]).toContain(`color:${DIM}`);
    expect(row[1]).toContain("font-size:13px");
    expect(row[2]).toContain(note);
    expect(row[2]).toContain("🧠 12 Calls");
  });

  test("AUD-037: the open-button tooltip says what Enter does, without jargon", () => {
    const de = cardWidgetHtml(baseModel({ resultLines: ["Seite: http://localhost:5173/"] }), "");
    expect(de).toContain("Enter öffnet sie direkt, ohne Claude — kostet keine Tokens.");
    expect(de).not.toContain("ohne Turn");
    const en = cardWidgetHtml(baseModel({ lang: "en", resultLines: ["Page: http://localhost:5173/"] }), "");
    expect(en).toContain("Enter opens it directly, without Claude — costs no tokens.");
    expect(en).not.toContain("without a turn");
  });
});

// #1132: the Desktop next-step box carries the card's own decision.
describe("wrapUpArgs", () => {
  test("ready card → ask from the heading, Ship as the reply", () => {
    expect(wrapUpArgs(baseModel())).toEqual({ ask: "Shippen?", actions: [{ label: "ship" }] });
  });

  test("ready card with open points → Ship first, then the conclude button", () => {
    const a = wrapUpArgs(baseModel({ replies: ["Doku ergänzen."] }));
    expect(a.actions[0]).toEqual({ label: "ship" });
    expect(a.actions).toHaveLength(2);
    expect(a.actions[1].label.length).toBeLessThanOrEqual(24);
  });

  test("ship-successful with promotion → promote beta first, promote stable second", () => {
    const a = wrapUpArgs(baseModel({ variant: "ship-successful", key: "ship-successful", buttonsKey: "ship-successful", promoteVersion: "0.379.0", heading: "👉 🚀 Released Alpha — v0.379.0 — nach Beta?" }));
    expect(a.actions.map((x) => x.label)).toEqual(["promote beta 0.379.0", "promote stable 0.379.0"]);
    expect(a.ask).toBe("v0.379.0 — nach Beta?");
  });

  test("#1253: a thread card draws its status line in the CTA area, other cards do not", () => {
    const thread = baseModel({ threadStatus: "Thread bleibt offen, weil: offene Punkte bleiben", close: "resolve" });
    const html = cardWidgetHtml(thread, "");
    expect(html).toContain("card-thread-status");
    expect(html).toContain("Thread bleibt offen, weil: offene Punkte bleiben");
    expect(html.indexOf("card-thread-status")).toBeGreaterThan(html.indexOf("card-box"));
    expect(cardWidgetData(thread, "").ts).toBe("Thread bleibt offen, weil: offene Punkte bleiben");
    const desk = cardWidgetHtml(baseModel({ close: "archive" }), "");
    expect(desk).not.toContain("card-thread-status");
    expect(cardWidgetData(baseModel(), "").ts).toBeUndefined();
    const ship = { variant: "ship-successful", key: "ship-successful", buttonsKey: "ship-successful", promoteVersion: "0.411.1" };
    expect(buttonsFor("ship-successful", "de", { version: "0.411.1", close: "resolve" }).at(-1).label).toBe("Als erledigt markieren");
    expect(cardWidgetHtml(baseModel({ ...ship, threadStatus: "Thread wird erledigt", close: "resolve" }), "")).toContain("Als erledigt markieren");
    expect(JSON.stringify(buttonsFor("ship-successful", "de", { version: "0.411.1", close: "resolve" }))).not.toMatch(/Archiv/);
  });

  test("2026-11-27: every promote offer also offers to close the session — archive, or resolve in a project thread", () => {
    const ship = { variant: "ship-successful", key: "ship-successful", buttonsKey: "ship-successful", promoteVersion: "0.411.1", heading: "👉 🚀 Released Alpha — v0.411.1 — nach Beta promoten?" };
    const desk = wrapUpArgs(baseModel({ ...ship, close: "archive" }));
    expect(desk.actions.map((x) => x.label)).toEqual(["promote beta 0.411.1", "Archivieren"]);
    const thread = wrapUpArgs(baseModel({ ...ship, close: "resolve" }));
    expect(thread.actions.map((x) => x.label)).toEqual(["promote beta 0.411.1", "Als erledigt markieren"]);
    // The released-beta card ("nach Stable?") too.
    const beta = wrapUpArgs(baseModel({ ...ship, buttonsKey: "released-beta", heading: "👉 🎊 Beta — v0.411.1 — nach Stable?", close: "archive" }));
    expect(beta.actions.map((x) => x.label)).toEqual(["promote stable 0.411.1", "Archivieren"]);
    // The widget draws all three: promote beta, promote stable, close (never primary).
    const all = buttonsFor("ship-successful", "de", { version: "0.411.1", close: "archive" });
    expect(all.map((b) => b.label)).toEqual(["Promote beta", "Promote stable", "Archivieren"]);
    expect(all[2]).toMatchObject({ prompt: "Archiviere diese Session.", icon: "archive" });
    expect(all[2].primary).toBeUndefined();
    expect(buttonsFor("ship-successful", "en", { version: "0.411.1", close: "resolve" }).at(-1)).toMatchObject({ label: "Mark as done", prompt: "Mark this thread as done." });
    expect(closeButton("de", true).label).toBe("Als erledigt markieren");
    // No promote offered (no version, a plain merge, a ready card): no close button.
    expect(buttonsFor("ship-successful", "de", { close: "archive" }).map((b) => b.label)).toEqual([]);
    expect(buttonsFor("ready", "de", { close: "archive" }).map((b) => b.label)).toEqual(["Ship"]);
  });

  test("a card with nothing to click → recap only (empty args)", () => {
    expect(wrapUpArgs(baseModel({ buttonsKey: null }))).toEqual({});
    expect(wrapUpArgs(baseModel({ buttonsKey: "ship-successful-plain" }))).toEqual({});
    expect(wrapUpArgs(baseModel({ variant: "test-minimal" }))).toEqual({});
    const text = cardWidgetInstruction(baseModel({ buttonsKey: null }), "", desktop);
    expect(text).toMatch(/offers no decision: pass the `recap` alone/);
    expect(text).not.toContain("WRAP_UP_ARGS");
  });

  test("long prompts fall back to the button label; ask stays within 100 chars", () => {
    const a = wrapUpArgs(baseModel({ buttonsKey: "ready-red", heading: "👉 🔴 Ready — " + "x".repeat(150) + "?" }));
    expect(a.actions[0]).toEqual({ label: "Fix" });
    expect(a.ask.length).toBeLessThanOrEqual(100);
    expect(a.ask.endsWith("?")).toBe(true);
  });
});

describe("shipForeignButtons (#1263)", () => {
  test("a long repo name never cuts the PR number: the label names the PR the prompt ships", () => {
    const item = (repo, pr, extra = {}) => ({ repo, pr, ...extra });
    const de = shipForeignButtons([item("JerryT2T/verse-companion-web", 1234), item(`o/${"x".repeat(60)}`, 98765), item("JerryT2T/verse-companion-web", 77, { dependabot: true })], "de");
    expect(de.map((b) => b.label)).toEqual([
      "Shippen verse-companion-web#1234",
      expect.stringMatching(/^Shippen x+…#98765$/),
      "Dependabot shippen verse-companion-w…#77",
    ]);
    de.forEach((b) => expect(b.label.length).toBeLessThanOrEqual(40));
  });

  const pr = (n, over = {}) => ({ repo: "r", pr: String(n), owner: "", dependabot: false, ...over });
  test("1-2 items: one button each, an owned one routes to its session", () => {
    const b = shipForeignButtons([pr(1, { owner: "local_x" }), pr(2)], "de");
    expect(b.map((x) => x.label)).toEqual(["Shippen r#1", "Shippen r#2"]);
    expect(b[0].prompt).toMatch(/local_x.*list_sessions.*send_message/);
    expect(b[1].prompt).toMatch(/Auslieferungs-Queue.*Enter/);
  });
  test("3+ items: one 'Alle shippen' button, Dependabot never inside it", () => {
    const b = shipForeignButtons([pr(1), pr(2), pr(3), pr(4, { dependabot: true })], "de");
    expect(b.map((x) => x.label)).toEqual(["Alle shippen", "Dependabot shippen r#4"]);
    expect(b[0].prompt).not.toMatch(/r#4/);
    expect(b[0].prompt).toMatch(/r#1[\s\S]*r#2[\s\S]*r#3/);
    expect(b[1].prompt).toMatch(/nie unbeaufsichtigt/);
  });
  test("Dependabot items count toward neither the 3-item threshold nor the plain buttons", () => {
    const b = shipForeignButtons([pr(1), pr(2), pr(3, { dependabot: true }), pr(4, { dependabot: true })], "en");
    expect(b.map((x) => x.label)).toEqual(["Ship r#1", "Ship r#2", "Ship Dependabot r#3", "Ship Dependabot r#4"]);
  });
  test("no generated prompt reads as a ship order for this session (parseShipRequest)", async () => {
    const mod = await import("../../hooks/lib/ship-intent.js");
    const parseShipRequest = (mod.default || mod).parseShipRequest;
    for (const lang of ["de", "en"]) {
      for (const repo of ["r", "some-long-repo-name"]) {
        const p = (n, over = {}) => ({ repo, pr: String(n), owner: "", dependabot: false, ...over });
        const sets = [
          [p(1, { owner: "local_x" })], [p(1)], [p(1, { dependabot: true })],
          [p(1), p(2), p(3, { owner: "local_y" }), p(4, { dependabot: true })],
        ];
        for (const items of sets) {
          for (const b of shipForeignButtons(items, lang)) {
            expect(parseShipRequest(b.prompt).ship, `${lang} ${b.label}`).toBe(false);
          }
        }
      }
    }
  });
  test("buttonsFor appends them; nothing without items", () => {
    expect(buttonsFor("ready", "de", { shipForeign: [pr(1)] }).some((x) => x.label === "Shippen r#1")).toBe(true);
    expect(buttonsFor("ready", "de", {}).some((x) => /shippen r#/i.test(x.label))).toBe(false);
  });
});
