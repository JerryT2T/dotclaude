import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  quoteWinArg,
  shimSafePrompt,
  buildRegisterPsCommand,
  buildRecoveryScript,
  buildReapQueryPs,
  classifyWatchdogTasks,
  scriptPathFromArgs,
  reapDue,
  pickSentinel,
  removeRegistrationsFor,
  isValidWatchdogScriptPath,
} from "./autonomous-watchdog.js";

// A fire time with day-of-month > 12 so an accidental MM/DD vs DD/MM swap is
// detectable, built via the local-time constructor so the assertions are
// independent of the CI machine's timezone (getters read back the same
// components that were passed in).
const FIRE_AT = new Date(2026, 5, 13, 20, 5, 0); // 2026-06-13 20:05 local
const REG_OPTS = {
  taskName: "ClaudeAutonomousWatchdog-1700000000000",
  scriptPath: "C:\\Users\\dev\\AppData\\Local\\Temp\\claude-autonomous-watchdog-1700000000000.ps1",
  fireAt: FIRE_AT,
};

describe("buildRegisterPsCommand — culture-agnostic scheduling (de-DE regression)", () => {
  const cmd = buildRegisterPsCommand(REG_OPTS);

  test("passes the fire time as integer Get-Date components, not a date string", () => {
    expect(cmd).toContain("-Year 2026");
    expect(cmd).toContain("-Month 6");   // 0-based getMonth() + 1, no zero-pad
    expect(cmd).toContain("-Day 13");
    expect(cmd).toContain("-Hour 20");
    expect(cmd).toContain("-Minute 5");
    expect(cmd).toContain("New-ScheduledTaskTrigger -Once -At $at");
  });

  test("emits NO locale-dependent date string — the schtasks /SD trap", () => {
    // The old bug hard-coded en-US MM/DD/YYYY into schtasks /SD, which a de-DE
    // schtasks rejects with "FEHLER: Ungültiges Startdatum".
    expect(cmd).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{2,4}/); // any slash-separated date
    expect(cmd).not.toContain("06/13/2026"); // the exact prior-bug string
    expect(cmd).not.toContain("/SD");
    expect(cmd).not.toContain("/ST");
    expect(cmd).not.toContain("schtasks");
  });

  test("registers via the culture-agnostic ScheduledTasks cmdlets", () => {
    expect(cmd).toContain("Register-ScheduledTask");
    expect(cmd).toContain("New-ScheduledTaskAction -Execute 'powershell.exe'");
    expect(cmd).toContain(`-TaskName '${REG_OPTS.taskName}'`);
    // The recovery .ps1 is wired in as the task action.
    expect(cmd).toContain(`-File "${REG_OPTS.scriptPath}"`);
  });

  test("fires even on battery (deadman must survive a laptop running AFK)", () => {
    expect(cmd).toContain("-AllowStartIfOnBatteries");
    expect(cmd).toContain("-DontStopIfGoingOnBatteries");
  });

  test("propagates a registration failure as a non-zero exit", () => {
    // Without Stop + exit 1, a failed Register-ScheduledTask would still exit 0
    // and the caller would falsely report the deadman as armed.
    expect(cmd).toContain("$ErrorActionPreference = 'Stop'");
    expect(cmd).toContain("exit 1");
  });

  test("single-quotes in task name / script path are PowerShell-escaped", () => {
    const tricky = buildRegisterPsCommand({
      ...REG_OPTS,
      taskName: "ClaudeAutonomousWatchdog-1",
      scriptPath: "C:\\Temp\\o'brien\\claude-autonomous-watchdog-1.ps1",
    });
    expect(tricky).toContain("o''brien"); // ' doubled, not left raw
    expect(tricky).not.toContain("o'brien");
  });

  test("uses local wall-clock getters (matches prior /ST semantics)", () => {
    // A fire time in a month/day that differs between UTC and most local zones
    // still serializes from the local getters, not UTC.
    const local = new Date(2026, 0, 1, 1, 30, 0); // Jan 1 2026 01:30 local
    const c = buildRegisterPsCommand({ ...REG_OPTS, fireAt: local });
    expect(c).toContain("-Year 2026");
    expect(c).toContain("-Month 1");
    expect(c).toContain("-Day 1");
    expect(c).toContain("-Hour 1");
    expect(c).toContain("-Minute 30");
  });
});

describe("buildRecoveryScript — mode-specific recovery", () => {
  const base = {
    hours: 8,
    flagPath: "C:\\proj\\AUTONOMOUS-DONE.flag",
    stalledPath: "C:\\proj\\AUTONOMOUS-STALLED.txt",
  };

  test("shutdown mode forces a power-off when the flag is missing", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown" });
    expect(s).toContain("shutdown.exe");
    // the last minute is visible and can be cancelled (#1487)
    expect(s).toContain("/s /t 60");
    expect(s).toContain("Abbrechen: shutdown /a");
    expect(s).not.toContain("/t 0");
    expect(s).not.toContain("AUTONOMOUS-STALLED");
  });

  test("shutdown mode runs the busy guard before the forced power-off", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown" });
    const guard = s.indexOf("autonomous-busy-check.js");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(s.indexOf("shutdown.exe"));
    expect(s).toContain("$busyExit -eq 3");
    expect(s).toContain("PC bleibt an");
  });

  test("shutdown mode hands the power-off to the bedtime watcher while another session works", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown" });
    const guard = s.indexOf("sessions-active.js");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(s.indexOf("shutdown.exe"));
    expect(s).toContain("check --all");
    expect(s).toContain("$sessExit -eq 3");
    // the hand-over sits in its own branch, before the forced power-off
    // without a known session id nobody can be left out
    expect(s).not.toContain("--self");
    const handover = s.indexOf("bedtime-shutdown.js' start");
    expect(handover).toBeGreaterThan(s.indexOf("$sessExit -eq 3"));
    expect(handover).toBeLessThan(s.indexOf("shutdown.exe"));
  });

  test("shutdown mode never powers off under the hands of somebody who came back", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown", sessionId: "s-1" });
    const asked = s.indexOf("bedtime-shutdown.js' person");
    const branch = s.indexOf("elseif ($hereExit -eq 3)");
    expect(asked).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(asked);
    expect(s.indexOf("bedtime-shutdown.js' start --handover --exclude 's-1'", branch)).toBeGreaterThan(branch);
    expect(s.indexOf("bedtime-shutdown.js' start --handover --exclude 's-1'", branch)).toBeLessThan(s.indexOf("shutdown.exe"));
  });

  test("the watched run itself never holds the forced power-off back", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown", sessionId: "5ff58f19-4714-42d6-978d-ac429127f093" });
    expect(s).toContain("sessions-active.js' check --self '5ff58f19-4714-42d6-978d-ac429127f093'");
    expect(s).not.toContain("check --all");
    expect(s).toContain("bedtime-shutdown.js' start --handover --exclude '5ff58f19-4714-42d6-978d-ac429127f093'");
    // an id that is not a plain token never reaches the script
    const bad = buildRecoveryScript({ ...base, action: "shutdown", sessionId: "x'; Remove-Item C:/ -Recurse #" });
    expect(bad).toContain("check --all");
    expect(bad).not.toContain("Remove-Item C:");
  });

  test("a run that still makes progress gets more time, up to a hard end, in every mode (#1487)", () => {
    for (const action of ["shutdown", "notify", "resume"]) {
      const s = buildRecoveryScript({ ...base, action, workingDir: "C:\\o'brien", resumePrompt: "x", taskName: "ClaudeAutonomousWatchdog-1" });
      const loop = s.indexOf("autonomous-progress.js' check --dir 'C:\\o''brien'");
      expect(loop).toBeGreaterThan(-1);
      expect(s).toContain("if ($progExit -ne 3) { break }");
      expect(s).toContain("$hardEnd = (Get-Date).AddHours(8)");
      // nothing acts before the loop has ended
      const acts = s.indexOf("flag MISSING");
      expect(acts).toBeGreaterThan(loop);
      if (action === "shutdown") expect(s.indexOf("shutdown.exe")).toBeGreaterThan(loop);
      // a new registration for the folder removes this script: the old task must not measure the new run
      expect(s.indexOf("$stoodDown = $true")).toBeLessThan(acts);
    }
  });

  test("notify mode writes a visible stalled marker and never powers off", () => {
    const s = buildRecoveryScript({ ...base, action: "notify" });
    expect(s).toContain("Set-Content -LiteralPath 'C:\\proj\\AUTONOMOUS-STALLED.txt'");
    expect(s).not.toContain("shutdown.exe");
  });

  test("escapes single-quotes in the flag path", () => {
    const s = buildRecoveryScript({
      ...base,
      action: "shutdown",
      flagPath: "C:\\users\\o'brien\\AUTONOMOUS-DONE.flag",
    });
    expect(s).toContain("o''brien");
  });

  const resumeOpts = {
    ...base,
    action: "resume",
    recoveryFlagPath: "C:\\proj\\AUTONOMOUS-RECOVERY.flag",
    workingDir: "C:\\proj",
    resumePrompt: "RUN_BACKLOG_AUTOSTART: resume",
  };

  test("resume mode notifies AND arms a guarded one-shot claude relaunch", () => {
    const s = buildRecoveryScript(resumeOpts);
    // Still surfaces the visible stalled marker (a hang is never invisible).
    expect(s).toContain("Set-Content -LiteralPath 'C:\\proj\\AUTONOMOUS-STALLED.txt'");
    // Never powers the machine off.
    expect(s).not.toContain("shutdown.exe");
    // Relaunch is gated by a one-per-run recovery flag — no fork-bomb on
    // repeated fires of the same task.
    expect(s).toContain("$recoveryFlag = 'C:\\proj\\AUTONOMOUS-RECOVERY.flag'");
    expect(s).toContain("if (Test-Path -LiteralPath $recoveryFlag)");
    // Relaunches claude with the resume prompt in the project working dir.
    expect(s).toContain("Get-Command claude");
    expect(s).toContain("Start-Process -FilePath $claude.Source");
    expect(s).toContain("-ArgumentList '-p \"RUN_BACKLOG_AUTOSTART: resume\"'");
    expect(s).toContain("-WorkingDirectory 'C:\\proj'");
  });

  test("resume mode degrades to notify-only when claude is not on PATH", () => {
    const s = buildRecoveryScript(resumeOpts);
    expect(s).toContain("claude not found on PATH — notify-only");
  });

  test("escapes single-quotes in the resume prompt", () => {
    const s = buildRecoveryScript({ ...resumeOpts, resumePrompt: "it's a resume" });
    expect(s).toContain("it''s a resume");
    expect(s).not.toContain("'-p','it's a resume'");
  });
});

describe("pickSentinel — parallel-session resolution (2026-07-05 incident)", () => {
  // Platform-neutral fake project roots.
  const ROOT = path.resolve("/", "proj");
  const mk = (name, dir) => ({
    file: path.join("/tmp", `claude-autonomous-watchdog-${name}.json`),
    data: {
      taskName: `ClaudeAutonomousWatchdog-${name}`,
      flagPath: path.join(dir, "AUTONOMOUS-DONE.flag"),
    },
  });
  const tijedeaWt = path.join(ROOT, "TIjedea", ".claude", "worktrees", "peaceful-visvesvaraya");
  const hllOverlay = path.join(ROOT, "hll-overlay");
  const A = mk("1", tijedeaWt);   // session A (TIjedea worktree)
  const B = mk("2", hllOverlay);  // session B (hll-overlay)

  test("no sentinels → no match, no candidates", () => {
    expect(pickSentinel([], tijedeaWt)).toEqual({ match: null, candidates: [] });
  });

  test("single sentinel → picked regardless of cwd (cwd-drift safe path)", () => {
    const r = pickSentinel([A], path.join(ROOT, "somewhere-else"));
    expect(r.match).toBe(A);
  });

  test("INCIDENT: two parallel sessions — each cwd resolves ONLY its own sentinel", () => {
    // Session A flags from its worktree root → must get A, never B.
    expect(pickSentinel([A, B], tijedeaWt).match).toBe(A);
    expect(pickSentinel([B, A], tijedeaWt).match).toBe(A); // order-independent
    // Session B flags from its project root → must get B.
    expect(pickSentinel([A, B], hllOverlay).match).toBe(B);
  });

  test("single sentinel of ANOTHER session in an unrelated cwd → no match", () => {
    const foreign = { ...B, data: { ...B.data, sessionId: "sess-b" } };
    expect(pickSentinel([foreign], tijedeaWt, "sess-a").match).toBeNull();
    // own session (cwd drifted), the project dir itself, or an id unknown on either side still resolve
    expect(pickSentinel([foreign], tijedeaWt, "sess-b").match).toBe(foreign);
    expect(pickSentinel([foreign], hllOverlay, "sess-a").match).toBe(foreign);
    expect(pickSentinel([foreign], tijedeaWt, "").match).toBe(foreign);
    expect(pickSentinel([B], tijedeaWt, "sess-a").match).toBe(B);
  });

  test("cwd in a SUBDIRECTORY of the project still resolves that project", () => {
    const r = pickSentinel([A, B], path.join(hllOverlay, "src", "deep"));
    expect(r.match).toBe(B);
  });

  test("nested roots: deepest matching flag directory wins", () => {
    const outer = mk("3", path.join(ROOT, "TIjedea"));
    const r = pickSentinel([outer, A, B], tijedeaWt);
    expect(r.match).toBe(A); // worktree sentinel, not the main-repo one
  });

  test("multiple sentinels + unrelated cwd → hard no-match (never guesses)", () => {
    const r = pickSentinel([A, B], path.join(ROOT, "unrelated"));
    expect(r.match).toBeNull();
    expect(r.candidates).toHaveLength(2);
  });

  test("prefix trap: sibling dir sharing a name prefix does NOT match", () => {
    // cwd /proj/hll-overlay-2 must not match flag dir /proj/hll-overlay
    const r = pickSentinel([A, B], path.join(ROOT, "hll-overlay-2"));
    expect(r.match).toBeNull();
  });

  test("tie with IDENTICAL flagPath → harmless duplicate, first wins", () => {
    const dup = { ...A, file: A.file.replace("-1.json", "-dup.json") };
    const r = pickSentinel([A, dup], tijedeaWt);
    expect(r.match).toBe(A);
  });

  test("tie with DIFFERENT flagPaths in same dir → ambiguous, no match", () => {
    const other = mk("4", tijedeaWt);
    other.data.flagPath = path.join(tijedeaWt, "OTHER.flag");
    const r = pickSentinel([A, other], tijedeaWt);
    expect(r.match).toBeNull();
  });

  test("sentinels without flagPath are ignored as candidates for matching", () => {
    const broken = { file: "/tmp/claude-autonomous-watchdog-x.json", data: { taskName: "ClaudeAutonomousWatchdog-9" } };
    const r = pickSentinel([broken, B], hllOverlay);
    expect(r.match).toBe(B);
  });
});

describe("removeRegistrationsFor — a written flag removes its own task", () => {
  const created = [];
  afterEach(() => { for (const f of created.splice(0)) fs.rmSync(f, { force: true }); });

  function sentinel(taskName, flagPath) {
    const ts = `${Date.now()}${created.length}`;
    const scriptPath = path.join(os.tmpdir(), `claude-autonomous-watchdog-${ts}9.ps1`);
    const file = path.join(os.tmpdir(), `wd-test-sentinel-${ts}.json`);
    fs.writeFileSync(scriptPath, "x");
    fs.writeFileSync(file, "{}");
    created.push(scriptPath, file);
    return { file, data: { taskName, flagPath, scriptPath } };
  }

  test("deletes task, script and sentinel of the same flag path only", () => {
    const mine = sentinel("ClaudeAutonomousWatchdog-111", "C:\\proj\\AUTONOMOUS-DONE.flag");
    const other = sentinel("ClaudeAutonomousWatchdog-222", "C:\\other\\AUTONOMOUS-DONE.flag");
    const calls = [];
    const spawn = (exe, args) => { calls.push(args); return { status: 0, stdout: "", stderr: "" }; };

    const removed = removeRegistrationsFor("c:\\PROJ\\autonomous-done.flag", { spawn, sentinels: [mine, other] });

    expect(removed).toEqual(["ClaudeAutonomousWatchdog-111"]);
    expect(calls).toEqual([["/Delete", "/TN", "ClaudeAutonomousWatchdog-111", "/F"]]);
    expect(fs.existsSync(mine.file)).toBe(false);
    expect(fs.existsSync(mine.data.scriptPath)).toBe(false);
    expect(fs.existsSync(other.file)).toBe(true);
    expect(fs.existsSync(other.data.scriptPath)).toBe(true);
  });

  test("a task German schtasks can no longer find counts as removed", () => {
    const mine = sentinel("ClaudeAutonomousWatchdog-333", "C:\\proj\\AUTONOMOUS-DONE.flag");
    const spawn = () => ({ status: 1, stdout: "", stderr: "FEHLER: Das System kann die angegebene Datei nicht finden." });
    expect(removeRegistrationsFor("C:\\proj\\AUTONOMOUS-DONE.flag", { spawn, sentinels: [mine] })).toEqual(["ClaudeAutonomousWatchdog-333"]);
  });

  test("a tampered task name is never handed to schtasks", () => {
    const bad = sentinel("\\Microsoft\\Windows\\Defrag", "C:\\proj\\AUTONOMOUS-DONE.flag");
    const calls = [];
    const spawn = (exe, args) => { calls.push(args); return { status: 0 }; };
    expect(removeRegistrationsFor("C:\\proj\\AUTONOMOUS-DONE.flag", { spawn, sentinels: [bad] })).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a failed delete is not reported as removed", () => {
    const mine = sentinel("ClaudeAutonomousWatchdog-333", "C:\\proj\\AUTONOMOUS-DONE.flag");
    const spawn = () => ({ status: 1, stdout: "", stderr: "FEHLER: Zugriff verweigert" });
    expect(removeRegistrationsFor("C:\\proj\\AUTONOMOUS-DONE.flag", { spawn, sentinels: [mine] })).toEqual([]);
  });

  test("a sentinel whose scriptPath fails validation leaves that file alone — only a valid one is ever unlinked", () => {
    const tempRoot = os.tmpdir();
    const outsideTemp = path.join(tempRoot, "..", "wd-outside-temp.ps1");
    const inSubfolder = path.join(tempRoot, "sub", "claude-autonomous-watchdog-1.ps1");
    const traversal = path.join(tempRoot, "..", "claude-autonomous-watchdog-2.ps1");
    const wrongPrefixSuffix = path.join(tempRoot, "not-a-watchdog-script.txt");
    fs.mkdirSync(path.dirname(inSubfolder), { recursive: true });
    for (const p of [outsideTemp, inSubfolder, traversal, wrongPrefixSuffix]) {
      fs.writeFileSync(p, "x");
      created.push(p);
    }
    // isValidWatchdogScriptPath itself rejects every one of these
    expect(isValidWatchdogScriptPath(outsideTemp)).toBe(false);
    expect(isValidWatchdogScriptPath(inSubfolder)).toBe(false);
    expect(isValidWatchdogScriptPath(traversal)).toBe(false);
    expect(isValidWatchdogScriptPath(wrongPrefixSuffix)).toBe(false);

    const flagPath = "C:\\proj\\AUTONOMOUS-DONE.flag";
    const spawn = () => ({ status: 0, stdout: "", stderr: "" });
    for (const scriptPath of [outsideTemp, inSubfolder, traversal, wrongPrefixSuffix]) {
      const file = path.join(os.tmpdir(), `wd-test-sentinel-bad-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(file, "{}");
      created.push(file);
      removeRegistrationsFor(flagPath, { spawn, sentinels: [{ file, data: { taskName: null, flagPath, scriptPath } }] });
      expect(fs.existsSync(scriptPath)).toBe(true);
      // the sentinel itself is still always cleaned up
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  test("a spawn that throws still cleans up script and sentinel; nothing is reported removed", () => {
    const mine = sentinel("ClaudeAutonomousWatchdog-444", "C:\\proj\\AUTONOMOUS-DONE.flag");
    const spawn = () => { throw new Error("spawnSync EPERM"); };
    const removed = removeRegistrationsFor("C:\\proj\\AUTONOMOUS-DONE.flag", { spawn, sentinels: [mine] });
    expect(removed).toEqual([]);
    expect(fs.existsSync(mine.file)).toBe(false);
    expect(fs.existsSync(mine.data.scriptPath)).toBe(false);
  });
});

// #544: Task Scheduler never removes a one-shot task after it fired — every
// run left a dead ClaudeAutonomousWatchdog-* entry (11 on one machine).
describe("the watchdog task removes itself", () => {
  const base = {
    hours: 8,
    flagPath: "C:\\proj\\AUTONOMOUS-DONE.flag",
    stalledPath: "C:\\proj\\AUTONOMOUS-STALLED.txt",
    taskName: "ClaudeAutonomousWatchdog-1700000000000",
    recoveryFlagPath: "C:\\proj\\AUTONOMOUS-RECOVERY.flag",
    workingDir: "C:\\proj",
    resumePrompt: "RUN_BACKLOG_AUTOSTART: resume",
  };

  for (const action of ["shutdown", "notify", "resume"]) {
    test(`${action}: the script deletes its own task on every exit path`, () => {
      const s = buildRecoveryScript({ ...base, action });
      expect(s).toContain("$taskName = 'ClaudeAutonomousWatchdog-1700000000000'");
      expect(s).toContain('schtasks.exe" /Delete /TN $taskName /F');
      // After the flag branch too — a flag-satisfied run was the common leak.
      const tail = s.slice(s.indexOf("# Remove this run's task"));
      expect(tail).toContain("Remove-WatchdogTask");
    });
  }

  test("shutdown mode removes the task BEFORE powering off", () => {
    const s = buildRecoveryScript({ ...base, action: "shutdown" });
    const branch = s.slice(s.indexOf("forcing shutdown\""));
    expect(branch.indexOf("Remove-WatchdogTask")).toBeGreaterThan(-1);
    expect(branch.indexOf("Remove-WatchdogTask")).toBeLessThan(branch.indexOf("shutdown.exe"));
  });
});

describe("reap — the sweep of expired watchdog tasks (#544)", () => {
  const NOW = Date.parse("2026-09-26T14:00:00Z");
  const task = (o) => ({ path: "\\", state: "Ready", next: null, args: "", ...o });

  test("removes our expired tasks, keeps running, armed and foreign ones", () => {
    const { remove, keep } = classifyWatchdogTasks([
      task({ name: "ClaudeAutonomousWatchdog-1" }),
      task({ name: "ClaudeAutonomousWatchdog-2", next: "2026-09-26T13:00:00Z" }),
      task({ name: "ClaudeAutonomousWatchdog-3", state: "Running" }),
      task({ name: "ClaudeAutonomousWatchdog-4", next: "2026-09-26T21:00:00Z" }),
      task({ name: "ClaudeAutonomousWatchdog-5", path: "\\Other\\" }),
      task({ name: "ClaudeAutonomousWatchdog-6", state: "Disabled" }),
      task({ name: "ClaudeAutonomousWatchdog-x7" }),
      task({ name: "SomeoneElsesTask" }),
    ], NOW);
    expect(remove.map((r) => r.name)).toEqual(["ClaudeAutonomousWatchdog-1", "ClaudeAutonomousWatchdog-2", "ClaudeAutonomousWatchdog-6"]);
    expect(keep).toEqual([
      { name: "ClaudeAutonomousWatchdog-3", reason: "running" },
      { name: "ClaudeAutonomousWatchdog-4", reason: "armed for a future run" },
      { name: "ClaudeAutonomousWatchdog-5", reason: "not in the root folder" },
    ]);
  });

  test("reads the helper script from the task's action", () => {
    const args = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\\Temp\\claude-autonomous-watchdog-1.ps1"';
    expect(scriptPathFromArgs(args)).toBe("C:\\Temp\\claude-autonomous-watchdog-1.ps1");
    expect(scriptPathFromArgs("")).toBeNull();
    const { remove } = classifyWatchdogTasks([task({ name: "ClaudeAutonomousWatchdog-1", args })], NOW);
    expect(remove[0].script).toBe("C:\\Temp\\claude-autonomous-watchdog-1.ps1");
  });

  test("the query lists only our root-folder tasks, dates culture-free", () => {
    const ps = buildReapQueryPs();
    expect(ps).toContain("-TaskPath '\\'");
    expect(ps).toContain("-like 'ClaudeAutonomousWatchdog-*'");
    expect(ps).toContain("ToUniversalTime().ToString('o')");
    expect(ps).toContain("ConvertTo-Json -InputObject $out");
  });

  test("the session-start sweep runs at most once per cooldown window", () => {
    expect(reapDue(null, NOW, 24)).toBe(true);
    expect(reapDue({ at: "garbage" }, NOW, 24)).toBe(true);
    expect(reapDue({ at: "2026-09-26T02:00:00Z" }, NOW, 24)).toBe(false);
    expect(reapDue({ at: "2026-09-25T13:59:00Z" }, NOW, 24)).toBe(true);
  });
});

describe("resume prompt reaches claude as ONE argv entry (audit 2026-10-20)", () => {
  test("quoteWinArg follows CommandLineToArgvW rules", () => {
    expect(quoteWinArg("RUN_BACKLOG_AUTOSTART: a b")).toBe('"RUN_BACKLOG_AUTOSTART: a b"');
    expect(quoteWinArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWinArg("dir\\")).toBe('"dir\\\\"');
    expect(quoteWinArg('a\\"b')).toBe('"a\\\\\\"b"');
  });

  test("the generated script passes a single pre-quoted -ArgumentList string", () => {
    const s = buildRecoveryScript({
      action: "resume", recoveryFlagPath: "C:\\proj\\R.flag", workingDir: "C:\\proj",
      flagPath: "C:\\proj\\A.flag", logPath: "C:\\proj\\w.log", taskName: "t", scriptPath: "C:\\proj\\s.ps1",
      resumePrompt: "RUN_BACKLOG_AUTOSTART: confirmation timeout. phase=gate",
    });
    expect(s).toContain(`-ArgumentList '-p "RUN_BACKLOG_AUTOSTART: confirmation timeout. phase=gate"'`);
    expect(s).not.toContain("@('-p'");
  });

  test("cmd.exe metacharacters never reach a claude.cmd shim", () => {
    expect(shimSafePrompt('a\\"&calc|x>y<z^w %PATH%\r\nb')).toBe("a\\  calc x y z w  PATH   b");
    const s = buildRecoveryScript({
      action: "resume", recoveryFlagPath: "C:\\proj\\R.flag", workingDir: "C:\\proj",
      flagPath: "C:\\proj\\A.flag", taskName: "t",
      resumePrompt: 'resume \\" & calc.exe',
    });
    const line = s.split("\n").find((l) => l.includes("-ArgumentList"));
    expect(line).toContain(`'-p "resume \\    calc.exe"'`);
    expect(line).not.toMatch(/&/);
  });
});
