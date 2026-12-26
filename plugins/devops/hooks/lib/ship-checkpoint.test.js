import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import cp from "./ship-checkpoint.js";
import resume from "./ship-resume.js";

// A ship that dies half-way (usage limit, crash) must resume at the first step
// that did not finish — never repeat a bump, PR or tag, never re-ask a
// decision. The ship server records every step itself (recordShipStep).
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ship-cp-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const preflight = (branch = "feat/x") => cp.recordShipStep("ship_preflight", { cwd: root }, { ready: true, branch, base: "main" });

describe("ship-checkpoint — the ship server records every step", () => {
  test("ship_release's auto-rebase re-bump moves the recorded bump, so ship_run does not bump twice", () => {
    preflight();
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: true, bump: "minor", vOld: "1.0.0", vNew: "1.1.0" });
    cp.recordShipStep("ship_release", { cwd: root }, { success: false, rebaseRequired: true, autoRebased: { ok: true, from: "1.1.0", to: "1.2.0", bump: "minor" } });
    expect(cp.openCheckpoint(root).steps.bump).toEqual({ bump: "minor", vOld: "1.0.0", vNew: "1.2.0" });
    cp.recordShipStep("ship_release", { cwd: root }, { success: false, rebaseRequired: true, autoRebased: { ok: true, from: "1.2.0", to: "1.2.0", bump: "none" } });
    expect(cp.openCheckpoint(root).steps.bump.vNew).toBe("1.2.0");
  });

  test("a write cut off half-way keeps the last whole checkpoint", () => {
    preflight();
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: true, bump: "minor", vOld: "1.0.0", vNew: "1.1.0" });
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((f, d, o) => { write(f, String(d).slice(0, 20), o); throw new Error("crash"); });
    cp.recordShipStep("ship_release", { cwd: root }, { success: true, merged: "main" });
    spy.mockRestore();
    expect(cp.openCheckpoint(root).steps.bump.vNew).toBe("1.1.0");
  });

  test("preflight opens it, build/bump/release fill it, cleanup removes it", () => {
    preflight();
    expect(cp.nextStep(cp.openCheckpoint(root))).toBe("build");
    cp.recordShipStep("ship_build", { cwd: root }, { success: true, buildId: "abc123" });
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: true, bump: "minor", vOld: "1.0.0", vNew: "1.1.0" });
    const mid = cp.openCheckpoint(root);
    expect(mid.steps.bump).toEqual({ bump: "minor", vOld: "1.0.0", vNew: "1.1.0" });
    expect(cp.nextStep(mid)).toBe("release");
    expect(cp.describeCheckpoint(mid)).toBe("preflight ✓ · build ✓ · bump 1.0.0 → 1.1.0 ✓ · release ← next");
    cp.recordShipStep("ship_release", { cwd: root }, { success: true, commit: "25fbcf0", pr: { number: 42, url: "u" }, merged: "main", tag: "alpha/v1.1.0" });
    const done = cp.openCheckpoint(root);
    expect(done.steps.release).toMatchObject({ pr: 42, merged: "main", tag: "alpha/v1.1.0" });
    expect(cp.nextStep(done)).toBe("cleanup");
    cp.recordShipStep("ship_cleanup", { cwd: root }, { success: true });
    expect(cp.readCheckpoint(root)).toBeNull();
  });

  test("#806: a merged release never reports an earlier step as next, even with no tagVerified field", () => {
    const legacy = { steps: { preflight: { branch: "feat/x" }, release: { merged: "main" } } };
    expect(cp.nextStep(legacy)).toBe("cleanup");
    expect(cp.nextStep({ steps: { release: { merged: "main", tagVerified: false } } })).toBe("release");
  });

  test("I4: a successful promote stores its target channel (params.to) and tag, not null", () => {
    preflight();
    cp.recordShipStep("ship_promote", { cwd: root, version: "1.1.0", from: "alpha", to: "stable" }, { success: true, tag: "stable/v1.1.0" });
    expect(cp.openCheckpoint(root).steps.promote).toEqual({ channel: "stable", tag: "stable/v1.1.0" });
  });

  test("a release that failed after the PR keeps the PR, is not done, and names the error", () => {
    preflight();
    cp.recordShipStep("ship_release", { cwd: root }, { success: false, commit: "abc", pr: { number: 7 }, error: "checks timed out" });
    const c = cp.openCheckpoint(root);
    expect(c.steps.release).toEqual({ commit: "abc", pr: 7 });
    expect(cp.nextStep(c)).toBe("build");
    expect(c.lastError).toMatchObject({ tool: "ship_release", error: "checks timed out" });
  });

  test("a failed build or an untouched bump records nothing; buildIdOnly is no build", () => {
    preflight();
    cp.recordShipStep("ship_build", { cwd: root }, { success: false });
    cp.recordShipStep("ship_build", { cwd: root, buildIdOnly: true }, { success: true, buildId: "x" });
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: false, vNew: "2.0.0", filesUpdated: [] });
    expect(cp.openCheckpoint(root).steps).toEqual({ preflight: true });
  });

  test("a bump that rewrote files but failed verification counts as landed — never bumped twice", () => {
    // Observed in the e2e sandbox (2026-09-27): package.json at 1.2.0, the
    // CHANGELOG still at 1.1.0 → success:false. Bumping again would ship 1.3.0.
    preflight();
    cp.recordShipStep("ship_version_bump", { cwd: root }, {
      success: false, bump: "minor", vOld: "1.1.0", vNew: "1.2.0", verified: false,
      filesUpdated: [{ file: "package.json", updated: true }],
      mismatches: [{ file: "CHANGELOG.md", expected: "1.2.0", found: "1.1.0" }],
    });
    const c = cp.openCheckpoint(root);
    expect(c.steps.bump).toMatchObject({ vNew: "1.2.0", verified: false, mismatches: [{ file: "CHANGELOG.md" }] });
    expect(cp.nextStep(c)).toBe("build");
    expect(cp.describeCheckpoint(c)).toContain("bump 1.1.0 → 1.2.0 ✓");
  });

  test("a resumed preflight keeps the landed steps — it never resets the ship", () => {
    preflight();
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: true, bump: "patch", vOld: "1.0.0", vNew: "1.0.1" });
    preflight();
    expect(cp.openCheckpoint(root).steps.bump.vNew).toBe("1.0.1");
  });

  test("another branch starts a fresh checkpoint", () => {
    preflight("feat/a");
    cp.recordShipStep("ship_version_bump", { cwd: root }, { success: true, vOld: "1", vNew: "2" });
    preflight("feat/b");
    const c = cp.openCheckpoint(root);
    expect(c.branch).toBe("feat/b");
    expect(c.steps).toEqual({ preflight: true });
  });

  test("steps without a preflight in this ship are not tracked; a failed cleanup keeps it", () => {
    cp.recordShipStep("ship_build", { cwd: root }, { success: true });
    expect(cp.readCheckpoint(root)).toBeNull();
    preflight();
    cp.recordShipStep("ship_cleanup", { cwd: root }, { success: false });
    expect(cp.openCheckpoint(root)).not.toBeNull();
  });

  test("a copy in another work tree (Desktop seeds .claude/) or an old one is not open", () => {
    preflight();
    const data = cp.readCheckpoint(root);
    cp.writeCheckpoint(root, { ...data, root: path.join(root, "..", "elsewhere") });
    expect(cp.openCheckpoint(root)).toBeNull();
    cp.writeCheckpoint(root, { ...data });
    expect(cp.openCheckpoint(root, { now: Date.now() + cp.MAX_AGE_MS + 1000 })).toBeNull();
    expect(cp.openCheckpoint(root, { branch: "other" })).toBeNull();
    expect(cp.openCheckpoint(root, { branch: "feat/x" })).not.toBeNull();
  });

  test("brief and decisions persist for the resumed run; the first brief wins", () => {
    preflight();
    expect(cp.setBrief(root, "Intent: X")).toBe(true);
    cp.setBrief(root, "Intent: Y");
    expect(cp.addDecision(root, "Bump?", "minor")).toBe(true);
    const c = cp.openCheckpoint(root);
    expect(c.brief).toBe("Intent: X");
    expect(c.delegated).toBe(true);
    expect(c.decisions).toEqual([{ question: "Bump?", answer: "minor" }]);
    cp.setBrief(root, "Intent: Z", { replace: true });
    expect(cp.openCheckpoint(root).brief).toBe("Intent: Z");
  });

  test("never throws — not even on garbage input", () => {
    expect(() => cp.recordShipStep("ship_build", null, null)).not.toThrow();
    expect(() => cp.recordShipStep("ship_build", { cwd: root }, "x")).not.toThrow();
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(cp.checkpointPath(root), "{not json");
    expect(cp.openCheckpoint(root)).toBeNull();
  });
});

describe("ship-resume — which prompt picks the ship up", () => {
  test("continuations, affirmations and ship prompts resume an open ship", () => {
    preflight();
    for (const p of ["weiter", "mach weiter", "Weitermachen bitte", "continue", "Continue from where you left off.", "resume", "ja", "ship", "/do-ship", "fortsetzen"]) {
      expect(resume.shipResumeFor(p, root), p).not.toBeNull();
    }
    expect(resume.shipResumeFor("weiter", root).next).toBe("build");
  });

  test("new work does not resume it, and nothing resumes without a checkpoint", () => {
    preflight();
    for (const p of ["erklär mir den Fehler in der Karte", "weiter so, aber jetzt bau mir ein neues Feature mit vielen Details und Tests für die Suche", ""]) {
      expect(resume.shipResumeFor(p, root), p).toBeNull();
    }
    cp.clearCheckpoint(root);
    expect(resume.shipResumeFor("weiter", root)).toBeNull();
  });

  test("#806: merged release + verified tag is done; earlier steps never read as pending", () => {
    cp.recordShipStep("ship_preflight", { cwd: root }, { ready: true, branch: "feat/x", base: "main" });
    cp.recordShipStep("ship_release", { cwd: root }, { success: true, pr: 7, merged: "main", tag: "v1.1.0", tagVerified: true });
    const open = cp.openCheckpoint(root);
    expect(cp.isShipDone(open)).toBe(true);
    expect(cp.describeCheckpoint(open)).not.toContain("← next");
    expect(cp.describeCheckpoint(open)).toContain("build ✓");
    expect(resume.shipResumeFor("weiter", root)).toBeNull();
    expect(resume.cleanupLeftoverFor(root)).not.toBeNull();
  });

  test("#806: merged without a verified tag is still an open ship", () => {
    cp.recordShipStep("ship_preflight", { cwd: root }, { ready: true, branch: "feat/x", base: "main" });
    cp.recordShipStep("ship_release", { cwd: root }, { success: true, pr: 7, merged: "main", tagVerified: false });
    expect(cp.isShipDone(cp.openCheckpoint(root))).toBe(false);
    expect(resume.cleanupLeftoverFor(root)).toBeNull();
  });

  test("#806: merged + tag unverified -> earlier steps done, never 'build <- next'", () => {
    cp.recordShipStep("ship_preflight", { cwd: root }, { ready: true, branch: "feat/x", base: "main" });
    cp.recordShipStep("ship_release", { cwd: root }, { success: true, pr: 7, merged: "main", tagVerified: false });
    const d = cp.describeCheckpoint(cp.openCheckpoint(root));
    expect(d).not.toContain("build \u2190 next");
    expect(d).toContain("build \u2713");
    expect(d).toContain("bump \u2713");
  });

  test("#806: branchOf falls back to the current branch, empty when none", () => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: root });
    execFileSync("git", ["checkout", "-q", "-b", "feat/now"], { cwd: root });
    const text = resume.cleanupLeftoverInstruction({
      checkpoint: { branch: null, steps: { release: { merged: "main", tagVerified: true } } }, summary: "s", cwd: root,
    });
    expect(text).toContain('branch: "feat/now"');
    expect(resume.cleanupLeftoverInstruction({
      checkpoint: { branch: null, steps: { release: {} } }, summary: "s", cwd: path.join(root, "nope"),
    })).not.toContain("branch:");
    expect(cp.branchOf({ branch: null }, root)).toBe("feat/now");
    expect(cp.branchOf({ branch: "feat/cp" }, root)).toBe("feat/cp");
    expect(cp.branchOf({ branch: null }, path.join(root, "nope"))).toBe("");
  });
});

describe("ship-resume with a ship open on disk", () => {
  const transcript = (text) => {
    const f = path.join(root, "t.jsonl");
    fs.writeFileSync(f, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n");
    return f;
  };
  test("words that name other work resume nothing", () => {
    preflight();
    for (const p of ["continue with the login page", "continue without shipping", "resume the login work", "go on with the next issue", "continue, but don't ship", "mach weiter mit dem menü"]) {
      expect(resume.shipResumeFor(p, root), p).toBeNull();
    }
    for (const p of ["ok weiter", "bitte weiter", "mach weiter wo du aufgehört hast", "limit ist wieder da, weiter", "continue with the ship", "yes please continue"]) {
      expect(resume.shipResumeFor(p, root), p).not.toBeNull();
    }
  });
  test("a bare yes answers the question before it", () => {
    preflight();
    expect(resume.shipResumeFor("ja", root, transcript("Soll ich die Login-Seite umbauen?"))).toBeNull();
    expect(resume.shipResumeFor("ja", root, transcript("Der Ship ist offen. Fortsetzen?"))).not.toBeNull();
    expect(resume.shipResumeFor("ja", root, transcript("You've hit your session limit"))).not.toBeNull();
  });
});
