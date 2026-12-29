import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import mod from "./setup-offer.js";
import checkpoint from "./ship-checkpoint.js";

const { noteOffer, readOffer, offerRefusal, OFFER_REL, OFFER_MAX_AGE_MS } = mod;
const OFFER = { text: "Tag-Workflow einrichten — einmalig", reply: "Tag-Workflow einrichten" };
const RELEASE = { success: true, merged: "main", tag: "alpha/v1.3.0", tagHandoff: { setupOffer: OFFER } };
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "offer-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const card = (extra = {}) => ({ variant: "ship-successful", cwd: dir, ...extra });

describe("setup offer on the ship card (#1437)", () => {
  test("a ship card that leaves the offer out is refused, one that names it renders", () => {
    checkpoint.recordShipStep("ship_release", { cwd: dir }, RELEASE); // no checkpoint: kept all the same
    const text = offerRefusal(card({ open: [{ text: "alpha/v1.3.0 fehlt", reply: "git fetch" }] }));
    expect(text).toContain("alpha/v1.3.0");
    expect(text).toContain(JSON.stringify(OFFER));
    expect(offerRefusal(card())).not.toBe("");
    expect(offerRefusal(card({ open: [OFFER] }))).toBe("");
  });

  test("other cards, an old offer, no cwd and a broken file never refuse", () => {
    noteOffer(dir, RELEASE, 1000);
    expect(offerRefusal(card({ variant: "ready" }), 2000)).toBe("");
    expect(offerRefusal({ variant: "ship-successful" }, 2000)).toBe("");
    expect(offerRefusal(card(), 1000 + OFFER_MAX_AGE_MS)).toBe("");
    writeFileSync(join(dir, OFFER_REL), "{");
    expect(offerRefusal(card(), 2000)).toBe("");
  });

  test("a failed release changes nothing, the next one without an offer clears it", () => {
    noteOffer(dir, RELEASE);
    noteOffer(dir, { success: false });
    expect(readOffer(dir)).toMatchObject(OFFER);
    noteOffer(dir, { success: true, merged: "main", tagVerified: true });
    expect(existsSync(join(dir, OFFER_REL))).toBe(false);
  });

  test("the renderer itself refuses (CLI, exit 3)", () => {
    noteOffer(dir, RELEASE);
    const file = join(dir, "payload.json");
    writeFileSync(file, JSON.stringify({ ...card(), summary: "Fertig", state: { branch: "feat/x", merged: "main", pushed: true }, lang: "de", session_id: "offer-test" }));
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../../mcp-server/index.js", import.meta.url)), "--render-card", file],
      { encoding: "utf8", windowsHide: true, env: { ...process.env, DEVOPS_COMPLETION_NO_USAGE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", DEVOPS_CARD_PREGATE: "0" } });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("Tag-Workflow einrichten");
    expect(r.stdout).toBe("");
  });
});
