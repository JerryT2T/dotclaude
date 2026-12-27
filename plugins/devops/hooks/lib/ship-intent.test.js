import { describe, test, expect } from "vitest";
import { isShipIntent, isDeferredShip, parseShipRequest, SHIP_KEYWORDS, SHIP_SLASH, KEYWORD_MAX_CHARS } from "./ship-intent.js";

// One classifier for both hooks: prompt.ship.detect turns the intent into a
// Skill('do-ship') instruction, prompt.flow.title-work marks the sidebar with
// 🚀 Shipping instead of the bare hourglass. Observed 2026-09-21: a "/do-ship"
// prompt after a change left "⏳" on the title for the whole pipeline because
// the title hook only knew the hourglass and the skill's own rename is a
// courtesy step the model sometimes skips.
describe("ship-intent", () => {
  test("slash invocations of the ship skill count, with or without arguments", () => {
    expect(isShipIntent("/do-ship")).toBe(true);
    expect(isShipIntent("/devops:do-ship")).toBe(true);
    expect(isShipIntent("  /do-ship --keep")).toBe(true);
    // the pre-PR-2 name still counts
    expect(isShipIntent("/ship")).toBe(true);
    expect(isShipIntent("/devops:ship --keep")).toBe(true);
    expect(isShipIntent("/Ship it")).toBe(true);
    expect(SHIP_SLASH.test("/shipping-list")).toBe(false);
  });

  test("direct keywords in German and English", () => {
    for (const p of ["ship it", "Shippen bitte", "ab damit", "mach nen PR", "merge it", "push and merge",
      "das kann rein", "fertig", "ausliefern", "raushauen", "release", "PR erstellen"]) {
      expect(isShipIntent(p), p).toBe(true);
    }
  });

  test("a question is a status request, not a ship order", () => {
    for (const p of ["fertig?", "Fertig ?", "ship it?", "können wir das releasen?"]) {
      expect(isShipIntent(p), p).toBe(false);
    }
    expect(isShipIntent("/do-ship?")).toBe(true);
  });

  test("ordinary prompts are not a ship", () => {
    for (const p of ["fix the login bug", "warum ist die Card halb?", "erkläre mir das", "", "   ", undefined, null]) {
      expect(isShipIntent(p), String(p)).toBe(false);
    }
  });

  // Observed 2026-09-21: two long prompts that merely MENTIONED a ship ("the
  // project ship extension …", "… und NICHT erneut geshipped … ein ship war")
  // were marked 🚀 Shipping. A keyword is an order only in a short prompt.
  test("a keyword in long prose is a mention, not an order — the slash form has no limit", () => {
    const prose = "außerdem wenn einmal etwas shipped wurde steht der chat titel auf shipped, auch wenn nach dem " +
      "initialen ship weitergearbeitet wurde und NICHT erneut geshipped. Das sollte sich ändern, ich würde " +
      "erst sanduhr und dann ready erwarten und ship immer nur wenn das letzte was gemacht wurde ein ship war";
    expect(prose.length).toBeGreaterThan(KEYWORD_MAX_CHARS);
    expect(isShipIntent(prose)).toBe(false);
    expect(isShipIntent("In `.claude/skills/do-ship/SKILL.md` (project ship extension of the dotclaude repo, Step 8) the hook path " +
      "is resolved with `ls | head -1`, which picks the oldest cache dir. Fix: prefer the marketplace clone.")).toBe(false);
    expect(isShipIntent("Ship trotzdem — mit skipChecks, die roten Befunde landen als Issue.")).toBe(true);
    expect(isShipIntent("/do-ship " + "x".repeat(400))).toBe(true);
    expect(isShipIntent("x".repeat(KEYWORD_MAX_CHARS - 9) + ", ship it")).toBe(true);
    expect(isShipIntent("x".repeat(KEYWORD_MAX_CHARS) + " ship it")).toBe(false);
  });

  test("the keyword list is frozen — one source for both hooks", () => {
    expect(Object.isFrozen(SHIP_KEYWORDS)).toBe(true);
    expect(SHIP_KEYWORDS.length).toBeGreaterThan(5);
  });
});

// Skill restructure PR 2 — promote folded into do-ship: "ship" goes to alpha;
// naming beta or stable means "ship if anything is unshipped, then promote".
// The channel must be the OBJECT of a ship/promote/release/heben verb, never a
// noun in passing.
describe("parseShipRequest — target channel", () => {
  const cases = [
    // en
    ["promote stable", true, "stable"],
    ["promote to stable bitte", true, "stable"],
    ["Promote to beta", true, "beta"],
    ["release beta", true, "beta"],
    ["release stable", true, "stable"],
    ["ship stable", true, "stable"],
    ["ship it to stable", true, "stable"],
    ["Promote v0.171.0 to stable", true, "stable"],
    // de
    ["auf stable heben", true, "stable"],
    ["jetzt auf beta heben!", true, "beta"],
    ["stable promoten", true, "stable"],
    ["ship, dann direkt nach stable", true, "stable"],
    ["ship und dann auf stable", true, "stable"],
    ["ship alles nach stable", true, "stable"],
    ["erst beta, dann auf stable heben", true, "stable"],
    // slash forms
    ["/do-ship stable", true, "stable"],
    ["/do-ship promote beta", true, "beta"],
    ["/ship beta --keep", true, "beta"],
    ["/promote stable", true, "stable"],
    ["jetzt /promote stable", true, "stable"],
  ];
  test.each(cases)("%s → promote=%s channel=%s", (prompt, promote, channel) => {
    const r = parseShipRequest(prompt);
    expect(r.ship).toBe(true);
    expect(r.promote).toBe(promote);
    expect(r.channel).toBe(channel);
  });

  test("a bare promotion names no channel — do-ship asks which one", () => {
    for (const p of ["promote", "promote it", "jetzt promoten", "/promote", "/do-ship promote", "Promote!"]) {
      expect(parseShipRequest(p), p).toMatchObject({ ship: true, promote: true, channel: null });
    }
  });

  test("a plain ship is alpha — no promotion", () => {
    for (const p of ["ship", "ship it", "release", "/do-ship", "/do-ship --keep", "ab damit"]) {
      expect(parseShipRequest(p), p).toMatchObject({ ship: true, promote: false, channel: null });
    }
    expect(parseShipRequest("ship to alpha")).toMatchObject({ ship: true, promote: false, channel: "alpha" });
  });

  test("a named version travels with the promotion", () => {
    expect(parseShipRequest("Promote v0.171.0 to stable").version).toBe("0.171.0");
    expect(parseShipRequest("/do-ship stable 0.170.2").version).toBe("0.170.2");
    expect(parseShipRequest("promote stable").version).toBe(null);
    expect(parseShipRequest("ship it").version).toBe(null);
  });

  test("negatives — a channel word or 'promote' in passing is no order", () => {
    for (const p of [
      "promote the idea to the team",
      "promote this function to a class",
      "the stable API is broken",
      "fix the promote to stable flow",
      "bring the stable version back",
      "the `/promote` skill is gone",
      "promote to stable?",
      "sollen wir auf stable heben?",
      "der beta tester meldet einen crash",
    ]) {
      expect(parseShipRequest(p), p).toMatchObject({ ship: false, promote: false });
    }
    // a ship order that merely mentions a channel noun stays a plain ship
    expect(parseShipRequest("stable release notes need fixing, ship it")).toMatchObject({ ship: true, promote: false, channel: null });
    expect(parseShipRequest("release to beta testers")).toMatchObject({ promote: false, channel: null });
  });

  test("a mid-prompt /promote in long prose is a mention, not an order", () => {
    const prose = "Der /promote Button in der Card hat früher direkt promotet, das soll jetzt anders laufen — " +
      "bitte die Card-Texte prüfen und die Tooltips anpassen, damit klar ist, dass do-ship das übernimmt und erst shippt.";
    expect(prose.length).toBeGreaterThan(KEYWORD_MAX_CHARS);
    expect(parseShipRequest(prose).ship).toBe(false);
  });

  // Red-team R1: stable tags are irreversible, and a negated channel used to
  // resolve to stable — prompt.ship.detect mandated args "stable" and do-ship
  // promoted without asking. A negation near the channel or the promote verb
  // means no channel: a plain ship to alpha (or no ship at all).
  test.each([
    "ship, aber nicht auf stable",
    "ship it but don't promote to stable",
    "ship it but do not promote to stable",
    "ship it, not to stable",
    "ship, kein stable",
    "ship, keine Promotion auf stable",
    "ship ohne promote",
    "ship ohne promote auf stable",
    "ship, no promotion",
    "ship it, no promotion to stable",
    "ship, bloß nicht nach stable",
    "ship und nie auf stable",
    "ship it, never to stable",
    "ship without promoting to stable",
    "/do-ship not stable",
    "/do-ship nicht stable",
  ])("negated channel → plain ship to alpha: %s", (p) => {
    expect(parseShipRequest(p)).toMatchObject({ ship: true, promote: false, channel: null });
  });

  test("negated channel without a ship keyword → no order at all", () => {
    for (const p of ["nicht auf stable heben", "auf stable heben, lieber nicht", "don't promote to stable", "kein stable", "ship to stable, not yet", "ship to stable — lieber nicht"]) {
      expect(parseShipRequest(p), p).toMatchObject({ promote: false, channel: null });
    }
    // a negated slash channel falls back to a bare promotion — do-ship asks
    expect(parseShipRequest("/promote nicht stable")).toMatchObject({ promote: true, channel: null });
  });

  test("positives survive the negation guard", () => {
    expect(parseShipRequest("promote stable, nicht beta")).toMatchObject({ promote: true, channel: "stable" });
    expect(parseShipRequest("don't wait, ship to stable")).toMatchObject({ promote: true, channel: "stable" });
    expect(parseShipRequest("promote to stable and don't forget the changelog")).toMatchObject({ promote: true, channel: "stable" });
    expect(parseShipRequest("ship und dann auf stable")).toMatchObject({ promote: true, channel: "stable" });
  });

  // Red-team R2(c): only a semver ADJACENT to the promotion phrase is the
  // target — a version elsewhere is context ("fixes the 0.170.2 regression").
  test.each([
    ["promote stable 0.170.2", "0.170.2"],
    ["promote stable v0.170.2", "0.170.2"],
    ["promote 0.170.2 auf stable", "0.170.2"],
    ["ship 0.170.2 to stable", "0.170.2"],
    ["Promote v0.171.0 to stable", "0.171.0"],
    ["/do-ship stable 0.170.2", "0.170.2"],
    ["/promote 0.170.2", "0.170.2"],
    ["promote 0.193.0", "0.193.0"],
    ["promote stable, fixes 0.170.2 regression", null],
    ["promote stable — the 0.170.2 bug is fixed", null],
    ["auf stable heben, 0.170.2 war kaputt", null],
  ])("version adjacency: %s → %s", (p, v) => {
    expect(parseShipRequest(p).version).toBe(v);
  });

  test("isShipIntent counts a promotion — the title hook marks it like a ship", () => {
    expect(isShipIntent("promote stable")).toBe(true);
    expect(isShipIntent("auf beta heben")).toBe(true);
    expect(isShipIntent("promote the idea to the team")).toBe(false);
  });
});

// A red card's Fix button and the user's own style: the work first, the ship
// last (2026-10-25).
describe("isDeferredShip", () => {
  test.each([
    "Behebe zuerst die roten Befunde der letzten Card (rote Tests bzw. unerfüllte Anforderungen), dann ship.",
    "Debug the blocker from the last card, fix it, then ship again.",
    "fix den error und dann ship",
    "lint und fix, dann ship",
  ])("%j is a ship after work", (p) => {
    expect(isShipIntent(p)).toBe(true);
    expect(isDeferredShip(p)).toBe(true);
  });
  test.each(["ship", "ship it", "und dann ship!", "dann ship", "promote stable", "fix den error"])("%j is not deferred", (p) => {
    expect(isDeferredShip(p)).toBe(false);
  });
});

// Observed by replaying ~380 dictated prompts through the dispatcher: a
// keyword anywhere in a short prompt mandated /do-ship, "nicht shippen" included.
describe("a short prompt that talks about a ship is no order", () => {
  test.each([
    // refusals
    "nicht shippen", "noch nicht shippen", "bitte noch nicht shippen", "erstmal nicht shippen, ich will erst testen",
    "mach das aber ship es noch nicht", "shippe das noch nicht", "das kann rein, aber noch nicht shippen",
    "ohne zu shippen", "mach die änderung ohne ship", "shippen erst morgen, jetzt nicht", "warte noch mit shippen",
    "kein ship", "kein release bitte", "noch kein pr erstellen",
    "don't ship yet", "do not ship this", "dont ship it", "never ship on fridays",
    // "fertig" in a sentence
    "bin gleich fertig", "noch nicht fertig", "mach das menü fertig", "sag bescheid wenn du fertig bist",
    "der agent ist fertig", "wann wird das fertig",
    // the noun, and reports about it
    "warum hat der ship so lange gedauert", "der letzte ship ist kaputt", "seit dem letzten ship geht der login nicht",
    "der ship hook spinnt", "das shippen dauert zu lange", "was fehlt noch zum shippen", "shippen ging gestern schief",
    "schreib die release notes", "der letzte release war kaputt", "fix the release script", "the ship model is too dark",
    "das ship im hangar hat falsche werte", "add a new ship to the fleet list", "der button pr erstellen ist grau",
    "der server soll die bilder ausliefern",
    // a question inside, code, quotes, pasted lines, file names
    "soll ich shippen? sag bescheid", "der befehl `ship it` macht nichts", "er schreibt \"shippen\" in den titel",
    "aus dem chat:\n> ship it\nwas meint er", "Error: Cannot find module ./ship.js\nwas ist da los",
  ])("%j", (p) => {
    expect(isShipIntent(p)).toBe(false);
  });

  test.each([
    "bitte shippen", "ok dann ship", "ja mach das und ship", "du kannst das shippen", "ship das jetzt mal", "ship den fix",
    "nicht lange fackeln, shippen", "kein problem, dann shippen", "sieht nicht schlecht aus, ship it",
    "ship it, no need to wait for the review", "ship ohne tests", "ohne tests shippen", "vergiss nicht zu shippen",
    "noch nicht shippen, erst den bug fixen, dann ship", "wie besprochen shippen", "nach dem test shippen",
    "fertig!", "ok, bin fertig", "fix das und release", "mach ein release", "wenn alles grün ist ship", "mach do-ship",
  ])("still an order: %j", (p) => {
    expect(isShipIntent(p)).toBe(true);
  });

  test("a mere \"ok\" before the ship names no work to do first", () => {
    for (const p of ["ok dann ship", "kein Problem, dann shippen"]) expect(isDeferredShip(p), p).toBe(false);
    expect(isDeferredShip("noch nicht shippen, erst den bug fixen, dann ship")).toBe(true);
  });
});

describe("an order in dictated words is a ship", () => {
  test.each([
    "warum nicht gleich shippen? mach das", "why not ship it now? do it", "ship das nicht erst morgen, sondern jetzt",
    "ship it today not tomorrow", "don't ask again just ship it", "when the tests are green ship it", "wie gestern shippen",
    "keine fragen mehr einfach shippen", "nicht nochmal testen einfach shippen", "nein einfach shippen",
    "bitte nicht vergessen zu shippen", "ohne zu fragen shippen", "bitte einen pr erstellen", "mach bitte einen pr", "mach /do-ship",
    "ship und mach morgen weiter", "können wir das jetzt shippen", "I want you to ship it", "ship punkt 1, punkt 2 nicht",
    "das kann rein, danke", "merge it into main please", "ab damit nach main", "wir shippen das jetzt",
    "hör auf zu fragen und ship das", "wenn du fertig bist, shippen", "das kannst du raushauen",
  ])("%j", (p) => expect(parseShipRequest(p)).toMatchObject({ ship: true, promote: false }));
});

// Each of these merged unasked: dictation drops the "?" and the comma.
describe("asked, put off, taken back or told: no ship", () => {
  test.each([
    "sollen wir das shippen", "should we ship this now", "kann ich das shippen", "is it safe to ship it", "bist du bereit zu shippen",
    "ship das, aber erst morgen", "shippen wir das nicht erst morgen", "ship it next week", "shippen, lieber doch nicht", "ship das nein warte",
    "ship das erst wenn ich ja sage", "ship it once i say so", "wenn ich ok sage dann ship", "ship das nicht jetzt sondern heute abend",
    "bevor wir das shippen, teste die app", "falls wir shippen sag bescheid", "tell me when you ship it", "prüf ob wir shippen können",
    "ohne jetzt zu shippen", "fix it without having to ship", "ich wollte gerade shippen", "der andere thread soll das shippen",
    "nichts shippen", "ship abbrechen", "stopp den ship", "ship oder nicht", "warum nicht shippen? mach das nicht",
    "bitte nicht den anderen branch einfach shippen", "shippen bitte nicht in dem zustand",
    "das kann rein technisch nicht funktionieren", "ab damit in den müll", "merge it into one component", "den alten code raushauen",
    "bilder als webp ausliefern", "wir shippen zu viel javascript", "ship a smaller bundle", "hat der do-ship das gemacht",
    "in /do-ship fehlt ein check", "add ship images",
  ])("%j", (p) => expect(parseShipRequest(p).ship).toBe(false));

  test.each(["sollen wir auf stable heben", "wann auf stable heben", "bevor wir auf stable heben teste nochmal",
    "auf stable heben, aber erst morgen", "der agent soll auf stable heben", "erst wenn ich ok sage auf stable heben",
    "ready to promote to stable"])("no promotion: %j", (p) => expect(parseShipRequest(p).promote).toBe(false));
});

// Words the parser does not know next to an order: the model decides, nothing is mandated.
describe("not clearly an order: a hint, never a mandate", () => {
  test.each(["bitte nicht /promote stable ausführen", "wieso hast du /promote stable gemacht", "auf stable heben finde ich zu früh",
    "promote stable please don't", "auf stable heben, aber erst naechste woche", "ship uebermorgen", "ship spaeter", "muessen wir das shippen",
    "ship heute nicht", "vergiss das shippen", "ship it when legal approves", "mach mal nen pr template",
    "die reihenfolge ist testen dann shippen", "schreib in die readme ship it", "the app ships and we ship it with node",
    "ship kinetiq", "noch eine woche beta dann auf stable heben", "der /promote stable knopf ist grau"])("%j", (p) => {
    expect(parseShipRequest(p)).toMatchObject({ ship: false, promote: false, channel: null });
  });
  test("an unclear order carries the hint, a refusal does not", () => {
    expect(parseShipRequest("ship it when legal approves").hint).toBe(true);
    expect(parseShipRequest("auf stable heben finde ich zu früh").hint).toBe(true);
    expect(parseShipRequest("fix the header, ship at the end").hint).toBe(true);
    expect(parseShipRequest("bau das und ship am ende").hint).toBe(true);
    expect(parseShipRequest("ship am montag").hint).toBeUndefined();
    expect(parseShipRequest("nicht auf stable heben").hint).toBeUndefined();
  });
  test.each(["ship komplett durch", "ship los gehts", "nicht so lange testen einfach shippen", "ship den login fix",
    "Ship trotzdem — mit skipChecks, die roten Befunde landen als Issue."])("order: %j", (p) => {
    expect(parseShipRequest(p)).toMatchObject({ ship: true, promote: false });
  });
  test.each(["jetzt /promote stable", "bitte /promote stable ausführen", "naechster schritt: auf stable heben"])("promotion: %j", (p) => {
    expect(parseShipRequest(p)).toMatchObject({ promote: true, channel: "stable" });
  });
});

// A card button sends its prompt as the user's message: it must stay a mandate.
describe("card buttons that ship", () => {
  test("every Ship / Promote button prompt is an order", async () => {
    const { BUTTONS } = await import("../../mcp-server/lib/card-widget.js");
    const prompts = Object.values(BUTTONS).flatMap((l) => Object.values(l).flat()).map((b) => b.prompt || "")
      .filter((p) => /^(?:ship|promote)\b|(?:dann|then)[^.]* ship\.$/i.test(p));
    expect(prompts.length).toBeGreaterThan(8);
    for (const p of prompts) expect(isShipIntent(p), p).toBe(true);
  });
});
