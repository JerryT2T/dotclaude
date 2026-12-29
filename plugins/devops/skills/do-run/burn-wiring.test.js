/**
 * Audit finding K1 (2026-09-25): the burn's rules lived only as prose in a
 * prompt handed through four skill layers; auto-agents — the single
 * execution path — never mentioned burn, lanes, the conveyor or
 * BURN-STATE.json. These assertions keep every layer wired to the one
 * implementation (scripts/burn-plan.js), so a later edit cannot silently
 * cut the chain again.
 */
import { describe, test, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSkill as readAgentsSkill } from "../auto-agents/skill-source.js";

const here = dirname(fileURLToPath(import.meta.url));
const plugin = join(here, "..", "..");
const read = (...p) => readFileSync(join(plugin, ...p), "utf8").replace(/\r\n/g, "\n");

const router = read("skills", "do-run", "SKILL.md");
const routerQuestions = read("skills", "do-run", "deep-knowledge", "questions.md");
const burn = read("skills", "do-run", "modes", "burn.md");
const scheduler = read("skills", "do-run", "modes", "burn", "deep-knowledge", "burn-scheduler.md");
const composite = read("skills", "do-run", "modes", "burn", "deep-knowledge", "composite-prompt.md");
const autonomous = read("skills", "do-run", "modes", "autonomous.md");
const backlog = read("skills", "do-run", "modes", "backlog.md");
const agents = readAgentsSkill();
const conveyor = read("skills", "auto-agents", "deep-knowledge", "burn-conveyor.md");
const refillDoc = read("skills", "auto-agents", "deep-knowledge", "burn-refill.md");
// the per-hook roster (hooks.json registers one dispatcher per event)
const hooks = JSON.parse(read("hooks", "dispatch", "manifest.json"));

describe("the chain router → burn → autonomous → auto-agents carries the burn", () => {
  test("the implementation exists", () => {
    for (const f of ["scripts/burn-plan.js", "scripts/burn-sim.js", "scripts/burn-activity.js", "hooks/lib/burn-state.js", "hooks/user-prompt-submit/prompt.burn.resume.js"]) {
      expect(existsSync(join(plugin, f)), f).toBe(true);
    }
  });

  test("burn mode derives, writes and gates through burn-plan.js — no hand arithmetic", () => {
    expect(burn).toMatch(/burn-plan\.js plan --queue=@/);
    expect(burn).toMatch(/burn-plan\.js init --queue=@/);
    expect(burn).toMatch(/--burn=<project root>\/BURN-STATE\.json/);
    expect(burn).not.toMatch(/lanes = ceil\(/);
    expect(burn).not.toMatch(/requiredPerHour\*\* = /);
  });

  test("autonomous mode hands --burn to auto-agents", () => {
    expect(autonomous).toMatch(/add `--burn=<project root>\/BURN-STATE\.json`/);
  });

  test("auto-agents knows --burn and runs the conveyor from the gate", () => {
    expect(agents).toMatch(/\| `--burn=<path>` \|/);
    expect(agents).toMatch(/### Burn conveyor \(`--burn`\)/);
    for (const op of ["B gate", "B state agent", "B state land", "B prune-check", "B state finish", "state resume-cron"]) {
      expect(agents, op).toContain(op);
    }
    expect(agents).toMatch(/\*\*With `--burn` there is nothing to classify\*\*/);
    expect(agents).toMatch(/^burn: <landed N/m);
  });

  test("the composite prompt points at the conveyor, not at a hand-derived plan", () => {
    expect(composite).toMatch(/auto-agents mit --burn=/);
    expect(composite).toMatch(/nicht neu herleiten/);
  });

  // 2026-12-06 (PO review): the option promises "nach deinem Prompt arbeitet der
  // Run in dieselbe Richtung weiter" — a backlog burn that stopped at the last
  // issue, with --refill=off and the router's own PC question, broke it.
  test("a backlog with Budget verbrennen is burn mode's run: the selection is the start queue, the burn goes on after it", () => {
    expect(backlog).not.toMatch(/aggressive agent parallelization/);
    expect(backlog).not.toMatch(/--burn=|--refill=off|burn-plan\.js" init/);
    expect(backlog).toMatch(/\*\*"Budget verbrennen" is not run here\.\*\*/);
    expect(backlog).toMatch(/`\$BURN_MODE` in this\s+mode is therefore always `no`/);
    expect(router).toContain("| Budget verbrennen with Backlog | F3 / F4 only");
    expect(router).toMatch(/\| Backlog \+ Budget verbrennen \| either \| `modes\/burn\.md` from Step 1 with the F3\/F4 selection as the start queue/);
    expect(router).toMatch(/The burn goes on after the last issue/);
    expect(burn).toMatch(/The router's Backlog answer with "Budget verbrennen" arrives here\s+the same way, with its F3 \/ F4 selection as the start queue/);
    expect(burn).toMatch(/The burn does not end with the last issue/);
  });
});

describe("limit stops: asked on a manual nudge, policy on an automatic resume", () => {
  test("prompt.burn.resume is registered for UserPromptSubmit", () => {
    const cmds = hooks.hooks.UserPromptSubmit.flatMap((e) => e.hooks.map((h) => h.command));
    expect(cmds.some((c) => /prompt.burn.resume.js"?$/.test(c))).toBe(true);
  });

  test("the router routes every burn machine prompt and asks no resume policy", () => {
    expect(router).toContain("| `BURN_RESUME:` | `modes/burn.md` Step 0.6");
    expect(router).toContain("| `BURN_AUTOSTART:` | `modes/burn.md` Step 0.3 |");
    expect(router).toContain("| `BURN_TICK:` | `modes/burn.md` Step 0.7");
    expect(routerQuestions).not.toMatch(/header: "Burn-Resume"/);
    expect(router).toMatch(/an automatic resume\s+follows the run's policy \(continue, unless it was started with it off\)/);
  });

  test("autonomous Step 0.2 sends BURN_RESUME to burn worktrees and never messages itself", () => {
    expect(autonomous).toMatch(/`BURN_RESUME: token-window reset reached` when it holds an open\s+burn/);
    expect(autonomous).toMatch(/This\s+session's own worktree is not messaged/);
  });

  test("burn Step 0.6 documents both paths and the salvage", () => {
    expect(burn).toMatch(/## Step 0\.6 — Resume after a limit stop/);
    expect(burn).toMatch(/`"Burn fortsetzen \(Recommended\)"` ·\s+`"Burn abschalten"` · `"Run beenden"`/);
    expect(burn).toMatch(/resume-check --apply/);
    expect(burn).toMatch(/continue-agent/);
  });
});

describe("the scheduler doc matches the implementation", () => {
  test("no PO review, no second QA in the profiles (M2)", () => {
    const profiles = scheduler.slice(scheduler.indexOf("## Depth profiles"), scheduler.indexOf("## When the option is offered"));
    expect(profiles).not.toMatch(/\| .*po review/i);
    expect(profiles).not.toMatch(/second QA \|/);
    expect(profiles).toMatch(/redteam on the task diff/);
  });

  test("names the 5-hour window, blind mode, the targets and prune-check", () => {
    expect(scheduler).toMatch(/5-hour window/);
    expect(scheduler).toMatch(/blind mode/);
    // The numbers the doc states are the script's own.
    // eslint-disable-next-line no-undef
    const src = readFileSync(join(plugin, "scripts", "burn-plan.js"), "utf8");
    const num = (name) => Number(src.match(new RegExp(`const ${name} = (\\d+)`))[1]);
    expect(scheduler).toContain(`at or below ${num("WINDOW_TARGET_PCT")} %`);
    expect(scheduler).toContain(`below ${num("WINDOW_SMALL_PCT")} % a small task still starts`);
    expect(scheduler).toContain(`from ${num("WINDOW_STOP_PCT")} % the window counts as full`);
    expect(scheduler).toContain(`at least ${num("MIN_KEEP_PCT")} %`);
    expect(scheduler).toContain(`never run more than ${num("MACHINE_LANE_CAP")} lanes`);
    expect(scheduler).toMatch(/\*\*The week's keep\*\* \(`keepPct`\)/);
    expect(scheduler).not.toMatch(/no-uplift|Uplift gate/);
    expect(scheduler).toMatch(/burn-plan\.js prune-check/);
    expect(scheduler).not.toMatch(/git merge-base --is-ancestor <sub-branch> burn\/<slug> \|\| echo/);
  });

  test("the refill ladder in the doc is the script's", () => {
    // eslint-disable-next-line no-undef
    const bp = require("../../scripts/burn-plan.js");
    expect(scheduler).toContain("`" + bp.REFILL_LADDER.join(" · ") + "`");
    for (const g of new Set(bp.REFILL_LADDER)) expect(refillDoc, g).toContain("| `" + g + "` |");
  });

  // #1441: a burn that ended with tasks of the user's order still open left them unnamed.
  test("the finish bullet says what happens to the tasks that are left over", () => {
    const finish = conveyor.slice(conveyor.indexOf("- `finish`"), conveyor.indexOf("- `stop`"));
    expect(finish).toMatch(/`leftover` present/);
    expect(finish).toMatch(/`order` are tasks from the\s+user's prompt/);
    expect(finish).toMatch(/step 6/);
    expect(conveyor).toMatch(/^6\. \*\*`leftover\.order` is built after the burn is closed\*\*/m);
  });

  test("the conveyor executes every decision the gate can return", () => {
    for (const d of ["spawn", "refill", "wait", "hold", "pause", "finish", "stop", "retryCron"]) expect(conveyor, d).toContain("- `" + d + "`");
    for (const k of ["rearmResumeCron", "adjusted", "retarget", "qaFirst", "windowOverrun", "foreign-priority", "BURN_TICK: <reason>", "B state enqueue", "B state qa", "lastCall: true", "bedtime-shutdown.js\" cancel", "deleteCrons", "[burn-closed]"]) {
      expect(conveyor, k).toContain(k);
    }
    // a paused run is a wait, never the end of the run (redteam 1)
    expect(conveyor).toMatch(/`reason: "paused"` → the run waits for its window/);
    expect(conveyor).toMatch(/\*\*never `state finish`\*\*, the script refuses it/);
    expect(conveyor).toMatch(/\*\*The run ends only on `finish`\*\*/);
    // a report names the round it answers: a late one never closes the round asked after it (redteam 3, third review)
    for (const doc of [conveyor, refillDoc]) expect(doc).toContain("B state enqueue --round=<round> --queue=@");
    expect(composite).toContain("state enqueue --round=<round aus dem Gate>");
    // the PC named in so many words is the user's explicit word; a phrase that only implies it stops no watcher
    expect(burn).toMatch(/the PC named in so many words: .*`burn-activity\.js pc --set=<off\\\|on> --source=answer --quote="<their words, verbatim>"`/);
    // a budget wish is no PC answer (2026-12-12: "mach die 100 % voll" stopped the bedtime watcher)
    expect(burn).toMatch(/A wish about the budget .* is no PC answer at all/);
    expect(burn).toMatch(/a phrase that only implies it: .*--source=preset` — never replaces an explicit word, never stops a watcher/);
    // the steps that must survive a compaction are in the composite prompt too (redteam 14)
    for (const k of ["stop", "retryCron", "rearmResumeCron", "retarget", "lastCall: true", "NIE state finish", "bedtime-shutdown.js cancel", "CronDelete"]) {
      expect(composite, k).toContain(k);
    }
    // the value floor lets the user's own direction through, and the burn asks once more before it ends
    expect(refillDoc).toMatch(/\*\*Better in the prompt's direction counts — for `intent`\.\*\*/);
    expect(refillDoc).toMatch(/what\s+gets better and how one can tell/);
    expect(refillDoc).toMatch(/^## Last call$/m);
    expect(refillDoc).toMatch(/no evidence of anything/);
    expect(conveyor).toMatch(/An empty queue\s+is not an end/);
    expect(conveyor).toMatch(/burn-refill\.md/);
    expect(refillDoc).toMatch(/"proposal": true/);
    expect(refillDoc).toMatch(/It is not make-work/);
  });

  test("lists every simulated scenario", () => {
    // eslint-disable-next-line no-undef
    const sim = require("../../scripts/burn-sim.js");
    for (const name of Object.keys(sim.SCENARIOS)) expect(scheduler, name).toContain(name);
  });
});

// #1429: without a 5-hour window the PC question showed a bare clock time
// that read like a limit of the burn.
describe("burn Step 1 names why option 1 ends at a clock time (#1429)", () => {
  const step1 = burn.slice(burn.indexOf("## Step 1 —"), burn.indexOf("## Step 2 —"));
  const after = step1.slice(step1.indexOf("Without a 5-hour window"));
  const option1 = (after.match(/^\s*1 · 🔴 PC ausmachen.*$/m) || [""])[0].trim();
  const target = (after.match(/^\s*Bei „PC ausmachen“.*$/m) || [""])[0].trim();
  const values = {
    "{ifPcOff.horizonLocal}": "04:47",
    "{ifPcOff.horizonHours}": "8",
    "{100 − ifPcOff.keepPct}": "90",
    "{100 − ifPcOn.keepPct}": "92",
    "{Ziel}": "90",
  };
  const render = (s) => Object.entries(values).reduce((out, [k, v]) => out.split(k).join(v), s);

  test("hasWindow false with a weekly target: reason, PC-off only, may stop before the target", () => {
    const shown = render(`${option1} ${target}`);
    expect(shown).toContain("bis 04:47: feste 8 Stunden ab Start, weil der Plan kein 5h-Fenster hat");
    expect(shown).toContain("nur bei „PC ausmachen“");
    expect(shown).toContain("bevor dein Wochenziel von 90 % erreicht ist");
    expect(shown).toContain("„PC anlassen“ hat keine Uhrzeit");
    expect(shown).not.toMatch(/[{}]/);
  });

  test("the reason follows horizonWhy, not a guess", () => {
    expect(after).toContain('`ifPcOff.horizonWhy: "night"`');
    expect(after).toContain('`ifPcOff.horizonWhy: "week-reset"`');
    expect(after).toContain('`ifPcOff.horizonWhy: "usage-unknown"`');
    expect(after).toContain('`ifPcOff.horizonWhy: "asked"`');
  });

  test("a weekly target and the other flags reach both the question and the run", () => {
    const row = step1.split("\n").find((l) => l.includes("\"Woche auf 90 %\"")) || "";
    expect(row).toContain("\"bis 90 %\"");
    expect(row).toContain("`--week-target=90`");
    expect(step1).toContain("burn-plan.js brief [--horizon=<reset|N>] [--reserve=N] [--week-target=N]");
    const step2 = burn.slice(burn.indexOf("## Step 2 —"), burn.indexOf("## Step 3 —"));
    expect(step2).toContain("[--horizon=<reset|N>] [--reserve=N] [--week-target=N]");
  });

  test("the question states no percentage or end the gate will not keep", () => {
    expect(step1).toContain("`keepToLimitPct` is below its `keepPct`");
    expect(step1).toContain("oder zurückgesetzt wird");
    expect(step1).toContain("Both `burnablePct` are 0");
  });
});
