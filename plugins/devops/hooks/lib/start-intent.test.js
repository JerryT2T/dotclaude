import { describe, test, expect } from "vitest";
import { isStartIntent } from "./start-intent.js";

describe("isStartIntent", () => {
  test.each([
    "starte die app", "app starten", "starte", "starte mal die app bitte", "start the app", "start the preview server again",
    "npm run dev", "führ npm run dev aus", "server neu starten", "starte den dev server neu", "zeig mir eine preview", "preview",
    "ich will die app starten", "kannst du die app starten?", "fix den bug und starte die app", "wenn du fertig bist starte die app",
  ])("orders a start: %j", (p) => {
    expect(isStartIntent(p)).toBe(true);
  });

  // Each of these set the start flag and demanded a completion card.
  test.each([
    "app nicht starten", "starte die app nicht", "bitte nicht den server starten", "don't start the server",
    "der server start dauert ewig", "app start schlägt fehl seit gestern", "beim app starten kommt ein fehler",
    "npm run dev wirft einen fehler", "der fehler kommt nach npm start", "when i run the app it crashes",
    "wie startet man den server", "die preview ist kaputt", "link preview bilder sind zu groß", "add a preview to the image upload",
    "vercel preview url ist falsch", "[INFO] npm start\n[WARN] slow\nnormal?", "> npm run dev\n> vite\nError port belegt",
    "```\nnpm run dev\nError: EADDRINUSE\n```\nwas ist das", "in der readme steht \"npm run dev\", stimmt das noch",
    "ja, die session starten", "",
  ])("is no order: %j", (p) => {
    expect(isStartIntent(p)).toBe(false);
  });
});

describe("isStartIntent on dictated orders", () => {
  test.each(["öffne die preview", "when you are done start the app", "starte die app nicht im browser sondern lokal", "ohne zu fragen die app starten",
    "die app bitte nochmal starten", "starte erst die app", "ok preview"])("%j", (p) => expect(isStartIntent(p)).toBe(true));
  test.each(["when you start the app it crashes", "starte die app nicht im moment"])("no order: %j", (p) => expect(isStartIntent(p)).toBe(false));
});

test("umlauts typed as ae/oe/ue", () => {
  expect(isStartIntent("oeffne die preview")).toBe(true);
});
