/**
 * prompt.burn.resume — after a usage limit stopped a burn:
 *   - a prompt the user typed → ask (Burn fortsetzen recommended), never burn on silently;
 *   - BURN_RESUME: / BURN_TICK: / AUTONOMOUS_RESUME: → no question, apply the run's policy;
 *   - BURN_RESUME: / BURN_TICK: into a burn that was not stopped → one gate call;
 *   - BURN_AUTOSTART: → silent, the start belongs to burn mode;
 *   - a week that reset since the start → off, whatever the policy;
 *   - silent everywhere else.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import hook from "./prompt.burn.resume.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "prompt.burn.resume.js");
const NOW = Date.parse("2026-09-25T10:00:00.000Z");

const state = (o = {}) => ({
  version: 2, status: "running", sessionId: "S1",
  queue: [{ id: "i1" }], inFlight: [{ id: "p0" }], done: [{ id: "x" }],
  resume: { auto: "continue", autoArmed: true },
  weekResetAt: "2026-09-27T10:00:00.000Z",
  heartbeatAt: new Date(NOW - 5 * 60000).toISOString(),
  ...o,
});
const limited = { limited: true, kind: "session", at: "2026-09-25T09:55:00.000Z" };
const decide = (o) => hook.decide({ prompt: "weiter", state: state(), evidence: { limited: false }, sessionId: "S1", root: "/repo", nowMs: NOW, askedThisSession: false, ...o });

describe("manual nudge after a limit stop", () => {
  test("asks one question — Burn fortsetzen first and recommended — before anything continues", () => {
    const out = decide({ evidence: limited });
    expect(out).toMatch(/\[burn-resume\]/);
    expect(out).toMatch(/NICHT einfach fort/);
    expect(out).toMatch(/AskUserQuestion/);
    const opts = [...out.matchAll(/^\s+\d\. "([^"]+)"/gm)].map((m) => m[1]);
    expect(opts).toEqual(["Burn fortsetzen (Recommended)", "Burn abschalten", "Run beenden"]);
    expect(out).toMatch(/resumed --trigger=manual --choice=<off\|continue\|end> --session=S1/);
    expect(out).toMatch(/5-Stunden-Limit gestoppt/);
    expect(out).toMatch(/1 gelandet · 1 offen · 1 unklar/);
  });

  test("a paused run counts as stopped too", () => {
    expect(decide({ state: state({ status: "paused", pause: { since: "2026-09-25T09:50:00.000Z" } }) })).toMatch(/pausiert/);
  });

  test("already resumed after that stop → silent", () => {
    expect(decide({ evidence: limited, state: state({ lastResume: { at: "2026-09-25T09:58:00.000Z" } }) })).toBeNull();
  });

  test("no stop, no question: a running burn is left alone", () => {
    expect(decide({})).toBeNull();
  });

  test("machine turns are never asked", () => {
    expect(decide({ evidence: limited, prompt: "<task-notification>\n<status>completed</status>" })).toBeNull();
    expect(decide({ evidence: limited, prompt: "AUTONOMOUS_AUTOSTART: 3-minute confirmation timeout" })).toBeNull();
    expect(decide({ evidence: limited, prompt: "RUN_BACKLOG_AUTOSTART: phase=gate" })).toBeNull();
    // the start of a burn is burn mode's own step — an older open run is its init's business
    expect(decide({ evidence: limited, prompt: "BURN_AUTOSTART: no answer — start the burn with the defaults" })).toBeNull();
  });

  test("finished or empty runs are silent", () => {
    expect(decide({ evidence: limited, state: state({ status: "finished" }) })).toBeNull();
    expect(decide({ evidence: limited, state: state({ queue: [], inFlight: [] }) })).toBeNull();
    expect(decide({ evidence: limited, state: null })).toBeNull();
  });
});

describe("automatic resume — the user is away", () => {
  test("BURN_RESUME with the default policy: no question, continue", () => {
    const out = decide({ prompt: "BURN_RESUME: window reset", state: state({ status: "paused", pause: { since: "2026-09-25T09:50:00.000Z" } }) });
    expect(out).not.toMatch(/AskUserQuestion/);
    expect(out).toMatch(/keine Frage/);
    expect(out).toMatch(/--trigger=auto --choice=continue/);
    expect(out).toMatch(/Richtlinie des Runs: Burn fortsetzen/);
  });

  test("a hold's retry tick into a stopped burn resumes it the same way", () => {
    const out = decide({ prompt: "BURN_TICK: hold", evidence: limited });
    expect(out).toMatch(/\[burn-resume\] Auto-Resume/);
    expect(out).toMatch(/--trigger=auto --choice=continue/);
  });

  test("a run started with the policy off is switched off", () => {
    const out = decide({ prompt: "BURN_RESUME: x", evidence: limited, state: state({ resume: { auto: "off", autoArmed: true } }) });
    expect(out).toMatch(/--choice=off/);
  });

  test("a burn that was switched off is never switched on again by a cron", () => {
    const out = decide({ prompt: "BURN_RESUME: x", evidence: limited, state: state({ burn: { active: false, offReason: "user" } }) });
    expect(out).toMatch(/--trigger=auto --choice=off/);
    expect(out).toMatch(/nur der Nutzer schaltet ihn wieder ein/);
    // the user's own nudge may still switch it on: that question is unchanged
    expect(decide({ evidence: limited, state: state({ burn: { active: false } }) })).toMatch(/"Burn fortsetzen \(Recommended\)"/);
  });

  test("a run that is winding down (the user ended it) is not brought back by a cron", () => {
    const out = decide({ prompt: "BURN_RESUME: x", evidence: limited, state: state({ status: "draining", drained: true, drainReason: "user-ended" }) });
    expect(out).toMatch(/--trigger=auto --choice=end/);
    expect(out).toMatch(/läuft nur noch aus/);
  });

  test("a burn cron that fires into a finished run (or no run) is told so — it resumes nothing", () => {
    for (const prompt of ["BURN_RESUME: window reset", "BURN_TICK: hold"]) {
      for (const st of [state({ status: "finished" }), null]) {
        const out = decide({ prompt, evidence: limited, state: st });
        expect(out, prompt).toMatch(/^\[burn-closed\]/);
        expect(out, prompt).toMatch(/kein `resumed`, kein `init`/);
        expect(out, prompt).toMatch(/CronDelete/);
        // a new burn's autostart, armed a minute ago in this session, is not a leftover
        expect(out, prompt).toMatch(/mit `BURN_RESUME:` oder `BURN_TICK:` beginnt/);
        expect(out, prompt).toMatch(/ein `BURN_AUTOSTART:` gehört einem neuen Burn und bleibt/);
      }
    }
    // other prompts into a closed run stay silent
    expect(decide({ prompt: "AUTONOMOUS_RESUME: x", state: state({ status: "finished" }) })).toBeNull();
    expect(decide({ prompt: "weiter", state: state({ status: "finished" }) })).toBeNull();
    // drained but never closed (the turn ended before the report): one gate call, it says finish
    const drained = state({ status: "draining", drained: true, queue: [], inFlight: [] });
    expect(decide({ prompt: "BURN_TICK: hold", state: drained })).toMatch(/^\[burn-tick\]/);
  });

  test("the week reset since the start: off, whatever the policy", () => {
    const out = decide({ prompt: "AUTONOMOUS_RESUME: token-window reset reached", evidence: limited, state: state({ weekResetAt: "2026-09-25T08:00:00.000Z" }) });
    expect(out).toMatch(/--choice=off/);
    expect(out).toMatch(/Woche wurde seit dem Burn-Start zurückgesetzt/);
    expect(out).toMatch(/Step 0\.2 für die ÜBRIGEN Worktrees/);
  });

  test("a tick into a burn that was not stopped: one gate call, no question, no restart", () => {
    for (const prompt of ["BURN_RESUME: x", "BURN_TICK: hold"]) {
      const out = decide({ prompt });
      expect(out, prompt).toMatch(/^\[burn-tick\]/);
      expect(out, prompt).toMatch(/burn-plan\.js" gate --session=S1 --state=/);
      expect(out, prompt).not.toMatch(/AskUserQuestion|resumed --trigger/);
    }
    expect(decide({ prompt: "AUTONOMOUS_RESUME: x" })).toBeNull();
  });
});

describe("another session opens the worktree of a quiet open run", () => {
  const stale = () => state({ heartbeatAt: new Date(NOW - 45 * 60000).toISOString() });

  test("asks once per session", () => {
    expect(decide({ state: stale(), sessionId: "S2" })).toMatch(/seit über 20 Minuten still/);
    expect(decide({ state: stale(), sessionId: "S2", askedThisSession: true })).toBeNull();
  });

  test("a fresh heartbeat or the owning session: silent", () => {
    expect(decide({ sessionId: "S2" })).toBeNull();
    expect(decide({ state: stale(), sessionId: "S1" })).toBeNull();
  });
});

describe("a burn whose session went away without a limit (#1439)", () => {
  const DAY = 24 * 3600_000;
  const gone = (o = {}) => state({ heartbeatAt: new Date(NOW - 5 * DAY).toISOString(), ...o });
  const lastWeek = { weekResetAt: new Date(NOW - 2 * DAY).toISOString() };

  test("back in the same session, the week has reset: no question, a line for the user, nothing burned", () => {
    const out = decide({ state: gone(lastWeek) });
    expect(out).toMatch(/Reset am 23\.09\./);
    expect(out).toMatch(/Zeig dem Nutzer zuerst diese Zeile, wörtlich: devops: Die Woche dieses Burns wurde am 23\.09\..* Der Burn ist vorbei/);
    expect(out).not.toMatch(/AskUserQuestion/);
    expect(out).toMatch(/resumed --trigger=manual --choice=off --session=S1/);
    expect(out).toMatch(/resume-check --apply/);
    // from another session and after a limit stop it is the same news
    expect(decide({ state: gone(lastWeek), sessionId: "S2" })).toMatch(/Der Burn ist vorbei/);
    expect(decide({ state: gone(lastWeek), evidence: limited })).toMatch(/Der Burn ist vorbei/);
    // the user's own end stands
    expect(decide({ state: gone({ ...lastWeek, status: "draining", drained: true, drainReason: "user-ended" }) })).toMatch(/--choice=end/);
  });

  test("the week still runs: the manual question, once per standstill", () => {
    const out = decide({ state: gone() });
    expect(out).toMatch(/AskUserQuestion/);
    expect(out).toMatch(/ohne Limit-Stopp/);
    expect(decide({ state: gone(), askedThisSession: true })).toBeNull();
  });

  test("a working burn, one that only finishes and a normal run are left alone", () => {
    expect(decide({ state: state({ heartbeatAt: new Date(NOW - 90 * 60000).toISOString() }) })).toBeNull();
    expect(decide({ state: gone({ drained: true, drainReason: "week-target", status: "draining" }) })).toBeNull();
    expect(decide({ state: gone({ burn: { active: false }, ...lastWeek }) })).toBeNull();
  });

  test("a new session relaunched into it applies the policy: the old lanes are gone", () => {
    const out = decide({ prompt: "BURN_RESUME: x", state: gone(), sessionId: "S2" });
    expect(out).toMatch(/seine Session ist weg/);
    expect(out).toMatch(/resumed --trigger=auto --choice=continue --session=S2/);
    expect(decide({ prompt: "BURN_RESUME: x", state: gone(lastWeek), sessionId: "S2" })).toMatch(/--choice=off/);
    // the burn's own cron in its own session stays a tick
    expect(decide({ prompt: "BURN_RESUME: x", state: gone() })).toMatch(/^\[burn-tick\]/);
  });
});

describe("the session's process never ended (#1439)", () => {
  const quiet = { heartbeatAt: new Date(NOW - 150 * 60_000).toISOString() };
  const beat = NOW - 150 * 60_000;

  test("a lane may still work: nothing is taken from it; a week that is over goes through the gate", () => {
    expect(decide({ state: state(quiet), processStartedAt: beat - 1000 })).toBeNull();
    const over = state({ ...quiet, weekResetAt: new Date(NOW - 60_000).toISOString() });
    expect(decide({ state: over, processStartedAt: beat - 1000 })).toMatch(/^\[burn-tick\]/);
  });

  test("started again since, or no lane busy: the resume as before", () => {
    expect(decide({ state: state(quiet), processStartedAt: beat + 1000 })).toMatch(/^\[burn-resume\]/);
    expect(decide({ state: state({ ...quiet, inFlight: [] }), processStartedAt: beat - 1000 })).toMatch(/^\[burn-resume\]/);
  });
});

describe("end to end — the hook process", () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "burn-hook-")); });
  afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ } });

  const runHook = (payload, env = {}) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", cwd: tmp, env: { ...process.env, ...env } });

  test("reads BURN-STATE.json and the transcript's rate-limit line", () => {
    fs.writeFileSync(path.join(tmp, "BURN-STATE.json"), JSON.stringify(state()));
    const transcript = path.join(tmp, "t.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } }),
      JSON.stringify({ type: "assistant", error: "rate_limit", isApiErrorMessage: true, timestamp: "2026-09-25T09:55:00.000Z", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your session limit · resets 10:50pm" }] } }),
    ].join("\n"));
    const r = runHook({ prompt: "weiter", cwd: tmp, session_id: `S1-${Date.now()}`, transcript_path: transcript }, { DEVOPS_BURN_NOW: new Date(NOW).toISOString() });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Burn fortsetzen \(Recommended\)/);
    expect(r.stdout).toContain(path.join(tmp, "BURN-STATE.json"));
  });

  test("no state, garbage stdin: exit 0, no output", () => {
    expect(runHook({ prompt: "weiter", cwd: tmp }).stdout).toBe("");
    const r = spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8", cwd: tmp });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});
