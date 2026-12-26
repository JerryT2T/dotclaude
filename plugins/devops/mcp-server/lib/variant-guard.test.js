import { describe, it, expect } from "vitest";
import { correctShipVariant, renderDowngradeNote, DOWNGRADE_NOTE } from "./variant-guard.js";

describe("correctShipVariant", () => {
  it("keeps ship-successful when the merge is proven (pushed + merged)", () => {
    expect(correctShipVariant("ship-successful", { pushed: true, merged: "main" }))
      .toEqual({ variant: "ship-successful", downgraded: false, reason: null });
  });

  it("downgrades ship-successful → ready when state is missing entirely", () => {
    const r = correctShipVariant("ship-successful", undefined);
    expect(r.variant).toBe("ready");
    expect(r.downgraded).toBe(true);
  });

  it("downgrades when pushed but not merged", () => {
    expect(correctShipVariant("ship-successful", { pushed: true }).variant).toBe("ready");
  });

  it("downgrades when merged but not pushed", () => {
    expect(correctShipVariant("ship-successful", { merged: "main" }).variant).toBe("ready");
  });

  it("turns ship-successful into ship-blocked for a foreign git root, even with merge proof (#871)", () => {
    const r = correctShipVariant("ship-successful", { mode: "git-foreign-root", pushed: true, merged: "main" });
    expect(r.variant).toBe("ship-blocked");
    expect(r.downgraded).toBe(true);
    expect(renderDowngradeNote("en", r.reason)).toContain("Nothing was released");
  });

  it("reports the missing-proof flags in reason", () => {
    expect(correctShipVariant("ship-successful", { pushed: false, merged: false }).reason)
      .toBe("pushed=false, merged=false");
  });

  it("leaves non-ship variants untouched (never downgrades)", () => {
    for (const v of ["ready", "analysis", "ship-blocked", "test", "test-minimal", "fallback"]) {
      expect(correctShipVariant(v, undefined)).toEqual({ variant: v, downgraded: false, reason: null });
    }
  });
});

describe("renderDowngradeNote", () => {
  it("returns the localized note for de and en", () => {
    expect(renderDowngradeNote("de")).toBe(DOWNGRADE_NOTE.de);
    expect(renderDowngradeNote("en")).toBe(DOWNGRADE_NOTE.en);
  });

  it("falls back to de for an unknown language", () => {
    expect(renderDowngradeNote("fr")).toBe(DOWNGRADE_NOTE.de);
  });
});

describe("the note names only what is missing", () => {
  const note = (lang, state) => renderDowngradeNote(lang, correctShipVariant("ship-successful", state).reason);
  it("merged without a push", () => {
    expect(note("de", { merged: "main", pushed: false })).toContain("im Aufruf ist `state.pushed` nicht gesetzt");
    expect(note("en", { merged: "main" })).toContain("does not set `state.pushed`");
    expect(note("de", { merged: "main" })).not.toContain('merged:');
  });
  it("pushed without a merge", () => {
    expect(note("de", { pushed: true })).toContain("im Aufruf ist `state.merged` nicht gesetzt");
    expect(note("de", { pushed: true })).not.toContain("pushed: true");
  });
  it("neither", () => {
    expect(note("en", {})).toBe(DOWNGRADE_NOTE.en);
  });
});

describe("released", () => {
  it("passes without a state (promote-only) and with a push", () => {
    for (const s of [undefined, {}, { pushed: true }, { pushed: true, merged: "main" }]) {
      expect(correctShipVariant("released", s)).toEqual({ variant: "released", downgraded: false, reason: null });
    }
  });
  it.each([
    [{ pushed: false }, "ready", "state.pushed: false"],
    [{ pushed: false, merged: "main" }, "ready", "state.pushed: false"],
    [{ mode: "file-only" }, "ready-files", "kein Git-Repo"],
    [{ mode: "git-foreign-root", pushed: true }, "ship-blocked", "Nichts wurde released"],
    [{ mode: "git-no-remote" }, "ready", "kein Remote"],
    [{ mode: "git-no-remote", merged: "main" }, "ship-successful", "kein Kanal bewegt"],
  ])("a state that contradicts it is corrected: %j", (state, variant, note) => {
    const r = correctShipVariant("released", state);
    expect(r).toMatchObject({ variant, downgraded: true });
    expect(renderDowngradeNote("de", r.reason)).toContain(note);
  });
});

describe("file-only projects", () => {
  test("ship-successful in file-only mode routes to ready-files, not ready", () => {
    // pushed+merged are unreachable without a remote, so the generic downgrade
    // told the user to pass proof they could never obtain.
    const r = correctShipVariant("ship-successful", { mode: "file-only" });
    expect(r.variant).toBe("ready-files");
    expect(r.downgraded).toBe(true);
    expect(r.reason).toMatch(/file-only/);
  });

  test("the file-only note does not ask for pushed/merged", () => {
    const note = renderDowngradeNote("de", "file-only: no remote to push to, no PR to merge");
    expect(note).toMatch(/ready-files/);
    expect(note).not.toMatch(/pushed:true/);
  });

  test("the generic note is unchanged when the reason is not file-only", () => {
    const note = renderDowngradeNote("de", "pushed=false, merged=false");
    expect(note).toMatch(/pushed:true/);
  });

  test("a real merge in a normal repo still passes through untouched", () => {
    const r = correctShipVariant("ship-successful", { pushed: true, merged: "main" });
    expect(r.variant).toBe("ship-successful");
    expect(r.downgraded).toBe(false);
  });
});
