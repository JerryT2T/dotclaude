import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { ARCHIVE_FLAG_PREFIX, archiveDecision, archiveInstruction, resolveDecision, resolveInstruction, threadStatus, writeArchiveFlag } from "./session-archive.js";
import { hasPending, hasConcept } from "./pending.js";

// #632: only a merged ship card in the Desktop app archives its session.
const deps = (over = {}) => ({
  desktop: true,
  hasPending,
  hasConcept,
  batchActive: () => false,
  holdReason: () => "",
  enabled: () => true,
  treeClean: () => true,
  ...over,
});
const shipped = (over = {}) => ({
  variant: "ship-successful",
  cwd: "/repo",
  state: { pushed: true, merged: "main", ...(over.state || {}) },
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "state")),
});

describe("session-archive — which cards archive the session", () => {
  test("a merged ship-successful card and a merged released card archive", () => {
    expect(archiveDecision(shipped(), deps())).toEqual({ archive: true, reason: "" });
    expect(archiveDecision(shipped({ variant: "released" }), deps()).archive).toBe(true);
  });

  test("a local merge in a repo without a remote counts, nothing to push", () => {
    const p = shipped({ state: { pushed: false, mode: "git-no-remote" } });
    expect(archiveDecision(p, deps()).archive).toBe(true);
  });

  test.each(["analysis", "fallback", "paused", "ship-blocked", "ready", "test", "test-minimal", "aborted"])(
    "variant %s never archives",
    (variant) => {
      expect(archiveDecision(shipped({ variant }), deps())).toEqual({ archive: false, reason: "variant" });
    },
  );

  test("no real merge, or merged but not pushed with a remote → no archive", () => {
    expect(archiveDecision(shipped({ state: { merged: null } }), deps()).reason).toBe("not-merged");
    expect(archiveDecision({ variant: "released", cwd: "/repo" }, deps()).reason).toBe("not-merged");
    expect(archiveDecision(shipped({ state: { pushed: false } }), deps()).reason).toBe("not-pushed");
  });

  test("an explicit keep blocks it", () => {
    expect(archiveDecision(shipped({ state: { kept: true } }), deps()).reason).toBe("kept");
  });

  test("pending agents / tasks / workflows block it", () => {
    const p = shipped({ pending: ["devops:qax"] });
    expect(archiveDecision(p, deps()).reason).toBe("pending");
  });

  test("a concept on the card or an active batch blocks it", () => {
    expect(archiveDecision(shipped({ concept: { phase: "waiting" } }), deps()).reason).toBe("concept");
    expect(archiveDecision(shipped(), deps({ batchActive: () => true })).reason).toBe("batch");
  });

  test.each(["autonomous-lockout", "ship-queue", "autonomous-run", "disabled"])(
    "an orchestrator hold (%s) blocks it",
    (hold) => {
      expect(archiveDecision(shipped(), deps({ holdReason: () => hold })).reason).toBe(`hold:${hold}`);
    },
  );

  test("the devops switch off blocks it; outside the Desktop app it never fires", () => {
    expect(archiveDecision(shipped(), deps({ enabled: () => false })).reason).toBe("switched-off");
    expect(archiveDecision(shipped(), deps({ desktop: false })).reason).toBe("not-desktop");
  });

  test("open points or user tests on the card keep the session (R7)", () => {
    expect(archiveDecision(shipped({ open: ["Decide X"] }), deps()).reason).toBe("open");
    expect(archiveDecision(shipped({ userTest: [{ step: "click" }] }), deps()).reason).toBe("user-test");
    expect(archiveDecision(shipped({ open: [], userTest: [] }), deps()).archive).toBe(true);
  });

  test("a deploy the user still owes keeps the session (audit)", () => {
    expect(archiveDecision(shipped({ state: { deployPending: true } }), deps()).reason).toBe("deploy");
    expect(archiveDecision(shipped({ deployGate: [{ action: "Run the migration" }] }), deps()).reason).toBe("deploy");
    expect(archiveDecision(shipped({ deployGate: [] }), deps()).archive).toBe(true);
  });

  test("a requirement waiting on the user keeps the session; met or deploy-waiting does not", () => {
    const v = (status, waitsOn) => shipped({ validation: [{ text: "R", status, waitsOn, evidence: "e" }] });
    expect(archiveDecision(v("unmet", "user"), deps()).reason).toBe("user-validation");
    expect(archiveDecision(v("partial", "user"), deps()).reason).toBe("user-validation");
    expect(archiveDecision(v("met", "user"), deps()).archive).toBe(true);
    expect(archiveDecision(v("unmet", "deploy"), deps()).reason).not.toBe("user-validation");
  });

  test("a concept that only waits for its close-out keeps the session", () => {
    expect(archiveDecision(shipped(), deps({ closeoutOnly: () => true })).reason).toBe("concept-closeout");
    expect(archiveDecision(shipped(), deps({ closeoutOnly: () => false })).archive).toBe(true);
  });

  test("userFinalTest alone does not block (ship parks harden findings there)", () => {
    expect(archiveDecision(shipped({ userFinalTest: [{ step: "smoke" }] }), deps()).archive).toBe(true);
  });

  test("a missing cwd fails closed (R6)", () => {
    expect(archiveDecision(shipped({ cwd: "" }), deps()).reason).toBe("no-cwd");
    expect(archiveDecision({ ...shipped(), cwd: undefined }, deps()).reason).toBe("no-cwd");
  });

  test("a dirty work tree fails closed (R1)", () => {
    expect(archiveDecision(shipped(), deps({ treeClean: () => false })).reason).toBe("dirty-tree");
  });

  test("the instruction names the one call and keeps the card last", () => {
    const text = archiveInstruction();
    expect(text).toMatch(/^\[SESSION ARCHIVE — DO NOT OUTPUT THIS BLOCK\]/);
    expect(text).toContain('mcp__ccd_session_mgmt__archive_session {session_id:"self"}');
    expect(text).toMatch(/AFTER the card/);
    expect(text).toContain("ship.archiveAfterShip");
  });
});

describe("session-archive — a finished close-out without remote (#1216)", () => {
  const localDone = (p) => p.variant === "ready" && p.state && p.state.delivered === "local-commit-only" && !p.userTest && !p.open;
  const ready = (over = {}) => ({ variant: "ready", cwd: "/repo", state: { mode: "git-no-remote", pushed: false, delivered: "local-commit-only" }, ...over });
  test("archives when the card is the terminal local close-out; the flag is stamped local", () => {
    expect(archiveDecision(ready(), deps({ localDone }))).toEqual({ archive: true, reason: "", local: true });
  });
  test("every other guard still blocks it", () => {
    expect(archiveDecision(ready({ pending: [{ kind: "agent", name: "a" }] }), deps({ localDone })).archive).toBe(false);
    expect(archiveDecision(ready({ cwd: "" }), deps({ localDone })).reason).toBe("no-cwd");
    expect(archiveDecision(ready(), deps({ localDone, treeClean: () => false })).reason).toBe("dirty-tree");
    expect(archiveDecision(ready(), deps({ localDone, desktop: false })).reason).toBe("not-desktop");
    expect(archiveDecision(ready({ state: { mode: "git-no-remote", kept: true, delivered: "local-commit-only" } }), deps({ localDone })).reason).toBe("kept");
    expect(archiveDecision(ready({ open: ["x"] }), deps({ localDone: () => true })).reason).toBe("open");
  });
  test("without the localDone verdict a ready card never archives", () => {
    expect(archiveDecision(ready(), deps()).reason).toBe("variant");
  });
  test("the local stamp rides in the flag", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch-local-"));
    try {
      const file = writeArchiveFlag(true, "s-local", dir, { cwd: "/repo", local: true });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).local).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("session-archive — the flag the PostToolUse hook reads", () => {
  test("written for an archiving card, removed by a re-render that no longer qualifies", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-archive-"));
    const file = path.join(dir, `${ARCHIVE_FLAG_PREFIX}-s1`);
    expect(writeArchiveFlag(true, "s1", dir, { cwd: "/repo" })).toBe(file);
    const stamp = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(stamp.cwd).toBe("/repo");
    expect(stamp.nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(writeArchiveFlag(true, "s2", dir)).toBe("");
    expect(fs.existsSync(path.join(dir, `${ARCHIVE_FLAG_PREFIX}-s2`))).toBe(false);
    expect(writeArchiveFlag(false, "s1", dir)).toBe("");
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the hook gate reads what the MCP writes: stamp, work tree, clean tree", () => {
    const gate = createRequire(import.meta.url)("../../hooks/lib/session-archive-gate.js");
    expect(gate.FLAG).toBe(ARCHIVE_FLAG_PREFIX);
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "session-archive-repo-"));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "session-archive-other-"));
    const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
    for (const d of [repo, other]) { git(d, "init", "-q"); git(d, "commit", "-q", "--allow-empty", "-m", "init"); }
    writeArchiveFlag(true, "s3", repo, { cwd: repo });
    const flag = path.join(repo, `${ARCHIVE_FLAG_PREFIX}-s3`);
    fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), `\n${ARCHIVE_FLAG_PREFIX}-*\n`);
    expect(gate.flagBelongsTo(flag, path.join(repo))).toBe(true);
    expect(gate.flagBelongsTo(flag, other)).toBe(false);
    // Ignored files are accepted; untracked and tracked changes are not.
    expect(gate.treeClean(repo)).toBe(true);
    fs.writeFileSync(path.join(repo, "new.txt"), "x");
    expect(gate.treeClean(repo)).toBe(false);
    expect(gate.treeClean(path.join(repo, "missing"))).toBe(false);
    expect(gate.treeClean("")).toBe(false);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });
});

describe("session-archive — the devops switch", () => {
  test("ship.archiveAfterShip exists and defaults to on", () => {
    const cfg = createRequire(import.meta.url)("../../hooks/lib/devops-config.js");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-archive-home-"));
    expect(cfg.load(home, { home }).values.ship.archiveAfterShip).toBe(true);
    expect(cfg.parseValue("ship.archiveAfterShip", "false")).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

// Claude Projects: a thread is resolved, never archived — same conditions, other tool.
describe("session-archive — the thread counterpart", () => {
  test("a finished ship resolves the thread, also where there is no Desktop app (cloud thread)", () => {
    const d = resolveDecision(shipped(), deps({ desktop: false }));
    expect(d).toEqual({ resolve: true, reason: "" });
    const text = resolveInstruction(d);
    expect(text).toContain("mcp__hearthbot__set_thread_resolved {resolved:true}");
    expect(text).not.toContain("mcp__ccd_session_mgmt");
  });

  test.each([
    [{ open: ["x"] }, "open"],
    [{ pending: ["devops:qax"] }, "pending"],
    [{ userTest: ["click it"] }, "user-test"],
    [{ state: { pushed: true, merged: "main", kept: true } }, "kept"],
  ])("%j leaves the thread open", (over, reason) => {
    const d = resolveDecision(shipped(over), deps());
    expect(d).toEqual({ resolve: false, reason });
    expect(resolveInstruction(d)).toMatch(/Leave the thread open/);
  });

  test("a thread whose rest runs in another one stays open (#1479)", () => {
    const d = resolveDecision({ variant: "paused", pause: { reason: "thread" } }, {});
    expect(d).toEqual({ resolve: false, reason: "other-thread" });
    expect(resolveInstruction(d)).toContain("Leave the thread open");
  });

  test("any other card leaves the call to the model, only for ended work", () => {
    const text = resolveInstruction(resolveDecision(shipped({ variant: "analysis" }), deps()));
    expect(text).toContain("only when the work has ended");
    expect(text).toContain("never call archive_session");
  });
});

// #1253: a thread card names the thread's fate where the Desktop card offers archiving.
describe("session-archive — threadStatus", () => {
  test("nothing owed: the thread is resolved, de and en", () => {
    const d = resolveDecision(shipped(), deps({ desktop: false }));
    expect(threadStatus(d, "de")).toBe("Thread wird erledigt");
    expect(threadStatus(d, "en")).toBe("Thread will be marked done");
  });

  test.each([
    [{ open: ["x"] }, "Thread bleibt offen, weil: offene Punkte bleiben", "Thread stays open because: open points remain"],
    [{ userTest: ["click it"] }, "Thread bleibt offen, weil: ein Test von dir aussteht", "Thread stays open because: a test of yours is still owed"],
    [{ state: { pushed: true, merged: false } }, "Thread bleibt offen, weil: der Branch noch nicht gemergt ist", "Thread stays open because: the branch is not merged yet"],
  ])("%j: an open point is named", (over, de, en) => {
    const d = resolveDecision(shipped(over), deps());
    expect(threadStatus(d, "de")).toBe(de);
    expect(threadStatus(d, "en")).toBe(en);
  });

  test("a hold names itself, an unknown reason is passed through, a non-ship card and no decision say nothing", () => {
    expect(threadStatus({ resolve: false, reason: "hold:ship-run" }, "en")).toBe("Thread stays open because: a hold is active (ship-run)");
    expect(threadStatus({ resolve: false, reason: "odd" }, "de")).toBe("Thread bleibt offen, weil: odd");
    expect(threadStatus(resolveDecision(shipped({ variant: "analysis" }), deps()), "de")).toBe("");
    expect(threadStatus(null)).toBe("");
  });

  test("the resolve instruction never offers archiving and points to the card's status line", () => {
    expect(resolveInstruction({ resolve: false, reason: "open" })).toContain("status line says why");
    expect(resolveInstruction({ resolve: true, reason: "" })).toContain("Thread wird erledigt");
  });
});
