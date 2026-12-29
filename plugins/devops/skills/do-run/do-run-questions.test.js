/**
 * Pins the do-run question contract (spec § "do-run questions",
 * docs/superpowers/specs/2026-09-24-skill-restructure-design.md):
 *
 * - ONE base AskUserQuestion call with the four spec questions, fixed option
 *   order, the agnostic recommendation first (the only single-select option
 *   labelled "(Recommended)"), parallel short labels, never "Ja"/"Nein".
 * - "Budget verbrennen" is last in Q4, conditional on burn-plan.js offer
 *   (budget that would expire unused at the user's pace) and never recommended.
 * - An empty Q4 answer means the recommended set, so click-through is a run.
 * - The follow-up obeys the same label rules, and the questions the folded
 *   skills used to ask are gone from their mode files.
 *
 * The router renders its questions from fenced blocks — the base call in
 * SKILL.md, the follow-up in deep-knowledge/questions.md; this test parses
 * those blocks the same way a reader of the skill would.
 */
import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(here, ...p), "utf8").replace(/\r\n/g, "\n");
const skill = read("SKILL.md");
// Question and execution detail extracted from SKILL.md (content-conventions.md).
const questions = read("deep-knowledge", "questions.md");
const execution = read("deep-knowledge", "execution.md");
const mode = (name) => read("modes", `${name}.md`);

const REC = " (Recommended)";

function section(text, startHeading, endHeading) {
  const start = text.indexOf(startHeading);
  expect(start, `heading not found: ${startHeading}`).toBeGreaterThan(-1);
  const end = endHeading ? text.indexOf(endHeading, start + 1) : -1;
  return text.slice(start, end === -1 ? text.length : end);
}

/** Parse the first fenced block of a section into questions with options. */
function parseQuestions(sectionText) {
  const fence = sectionText.match(/```\n([\s\S]*?)```/);
  expect(fence, "fenced question block").toBeTruthy();
  const questions = [];
  for (const line of fence[1].split("\n")) {
    const q = line.match(/^([QF]\d)\s+header: "([^"]+)"\s+multiSelect: (true|false)/);
    if (q) {
      questions.push({ id: q[1], header: q[2], multi: q[3] === "true", options: [], dataDriven: false });
      continue;
    }
    const cur = questions[questions.length - 1];
    if (!cur) continue;
    if (/^\s+options = /.test(line)) cur.dataDriven = true;
    const o = line.match(/^\s+(\d+)\. "([^"]+)"\s+—\s+(.*)$/);
    if (o) {
      const raw = o[2];
      cur.options.push({
        n: Number(o[1]),
        raw,
        label: raw.endsWith(REC) ? raw.slice(0, -REC.length) : raw,
        recommended: raw.endsWith(REC),
        note: o[3],
      });
    }
  }
  return questions;
}

const base = parseQuestions(section(skill, "## Step 3 — Base call", "## Step 4"));
const followUp = parseQuestions(section(questions, "## Follow-up questions"));
const byId = (list, id) => list.find((q) => q.id === id);

describe("base call: the four spec questions in one AskUserQuestion", () => {
  test("exactly four questions (the tool maximum), Q1–Q4 in order", () => {
    expect(base.map((q) => q.id)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
  });

  test("headers match the spec table", () => {
    expect(base.map((q) => q.header)).toEqual(["Was?", "Ablauf?", "Umfang?", "Durchgänge?"]);
  });

  test("Q4 is single-select, multi-select only when two passes apply", () => {
    expect(base.map((q) => q.multi)).toEqual([false, false, false, false]);
    expect(skill).toMatch(/Two or more apply → multiSelect: true/);
  });

  test("the skill says ONE call and at most one follow-up", () => {
    expect(skill).toMatch(/Base call: up to four questions, one `AskUserQuestion`/);
    expect(skill).toMatch(/Follow-up: at most one more call/);
  });
});

describe("base call: fixed option order", () => {
  const EXPECTED = {
    Q1: ["Prompt umsetzen", "Audit", "Backlog"],
    Q2: ["Interaktiv · Ship manuell", "Interaktiv · Ship automatisch", "Autonom · Ship manuell", "Autonom · Ship automatisch"],
    Q3: ["Flexibel", "Strikt"],
    Q4: ["Normal umsetzen", "Rethink vorher", "Budget verbrennen", "Nichts davon"],
  };

  test.each(Object.entries(EXPECTED))("%s options in spec order", (id, labels) => {
    const q = byId(base, id);
    expect(q.options.map((o) => o.label)).toEqual(labels);
    expect(q.options.map((o) => o.n)).toEqual(labels.map((_, i) => i + 1));
  });

  test("the skill forbids reordering and names click-through as a valid run", () => {
    expect(questions).toMatch(/nothing ever moves one/);
    expect(questions).toMatch(/Click-through is a valid run/);
  });
});

describe("base call: recommendation", () => {
  test.each(["Q1", "Q2", "Q3"])("%s: first option is the only one marked (Recommended)", (id) => {
    const q = byId(base, id);
    expect(q.options[0].recommended).toBe(true);
    expect(q.options.slice(1).some((o) => o.recommended)).toBe(false);
  });

  test("Q4: no Harden / Polish option; Rethink only conditionally; Budget never", () => {
    const [normal, rethink, budget] = byId(base, "Q4").options;
    expect(byId(base, "Q4").options.map((o) => o.label).join(" ")).not.toMatch(/Harden|Polish/);
    expect(normal.recommended).toBe(true);
    expect(normal.note).toMatch(/single-select only; always first and the only marker/);
    expect(rethink.recommended).toBe(false);
    expect(rethink.note).toMatch(/single-select appends " · empfohlen"/);
    expect(rethink.note).toMatch(/multi-select adds " \(Recommended\)"/);
    expect(budget.recommended).toBe(false);
    expect(budget.note).toMatch(/never recommended/);
  });

  test("Q2's recommended option keeps ship manual (the user's 'ship nein default')", () => {
    expect(byId(base, "Q2").options[0].label).toBe("Interaktiv · Ship manuell");
  });
});

describe("base call: conditional options", () => {
  test("Backlog is Q1's last option and only shown when open issues exist", () => {
    const q1 = byId(base, "Q1");
    expect(q1.options.at(-1).label).toBe("Backlog");
    expect(q1.options.at(-1).note).toMatch(/only when open issues exist/);
    expect(questions).toMatch(/gh issue list --state open --limit 1/);
    expect(questions).toMatch(/omit it silently/);
  });

  test("Budget verbrennen is the last extra (before Nichts davon), gated on burn-plan.js offer (not on > 80 % used)", () => {
    const q4 = byId(base, "Q4");
    const budget = q4.options.at(-2);
    expect(budget.label).toBe("Budget verbrennen");
    // #635: "Nichts davon" closes Q4 whenever it is asked.
    expect(q4.options.at(-1).label).toBe("Nichts davon");
    expect(q4.options.at(-1).note).toMatch(/multi-select only, always last/);
    expect(budget.note).toMatch(/only when burn-plan\.js offer says so/);
    expect(questions).toMatch(/get_usage/);
    expect(questions).toContain('scripts/burn-plan.js" offer');
    expect(questions).toMatch(/"offer": true/);
  });

  test("Q1 is skipped when started from do-batch", () => {
    expect(skill).toMatch(/`--from=do-batch` \| Q1 dropped/);
  });
});

describe("base call: Q3 default = last choice, without reordering", () => {
  test("the last choice is a description suffix, never a marker or position change", () => {
    expect(questions).toMatch(/" · zuletzt gewählt"/);
    expect(questions).toMatch(/Label, marker and order stay unchanged/);
  });

  test("Strikt arms the existing strict machinery, not a reimplementation", () => {
    expect(section(skill, "## Step 5 — Umfang", "## Step 6")).toContain("`deep-knowledge/execution.md` § Strikt");
    const umfang = section(execution, "## Strikt", "## Run contract");
    expect(umfang).toMatch(/hooks\/lib\/strict-state\.js/);
    // One CLI call that arms AND prints the contract only on success — no
    // `node -e` with process.env.CLAUDE_PLUGIN_ROOT (red-team R6).
    expect(umfang).toContain('node "{PLUGIN_ROOT}/hooks/lib/strict-state.js" inline');
    expect(umfang).not.toMatch(/node -e/);
    expect(umfang).toMatch(/non-zero exit means strict is NOT on/);
    expect(umfang).toContain("deep-knowledge/strict.md");
    expect(umfang).not.toContain("skills/claude-strict");
  });
});

describe("base call: empty multi-select answer", () => {
  test("nothing ticked in Q4 = the recommended option only; a pass skip goes through the contract", () => {
    const reading = section(questions, "**Reading Q4", "## Resume question");
    expect(reading).toMatch(/Nothing ticked\*\* → every option whose label carries/);
    expect(reading).toMatch(/run-contract\.js" skip harden\|polish --reason/);
  });

  test("Harden always, Polish on UI changes — Q4 dropped when neither extra applies", () => {
    expect(skill).toMatch(/multi-select only: "Was kommt dazu\? \(Leer lassen = nichts\)"/);
    expect(byId(base, "Q4").note ?? "").not.toMatch(/Leer lassen/);
    expect(skill).toMatch(/only when option 1 or 2 applies, else dropped/);
    expect(skill).toMatch(/\*\*Harden, always\*\*/);
    expect(skill).toMatch(/\*\*Polish, on UI changes\*\*/);
    expect(questions).toMatch(/no pre-selection: an option can be marked, never\s+pre-ticked/);
  });
});

describe("label rules (base call and follow-up)", () => {
  const all = [...base, ...followUp].flatMap((q) => q.options.map((o) => [q.id, o.label]));

  test("fixtures parsed", () => {
    expect(all.length).toBeGreaterThan(15);
    expect(followUp.map((q) => q.id)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6"]);
  });

  test.each(all)("%s %j is never a Ja/Nein answer", (_id, label) => {
    expect(label).not.toMatch(/^(ja|nein|yes|no)\b/i);
  });

  test.each(all)("%s %j is short (≤ 4 words, ≤ 30 chars)", (_id, label) => {
    // Status symbols (🟢 ➕ …) are not words: F6 pairs them with its labels.
    const words = label.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
    expect(words.length).toBeLessThanOrEqual(4);
    // 30, not shorter: "Interaktiv · Ship automatisch" — the user chose
    // words that explain themselves over a terser label.
    expect(label.length).toBeLessThanOrEqual(30);
  });

  test("headers fit the tool's 12-character chip", () => {
    for (const q of [...base, ...followUp]) expect(q.header.length, q.header).toBeLessThanOrEqual(12);
  });

  test("Q2 labels share one shape: <presence> · Ship <how>", () => {
    for (const o of byId(base, "Q2").options) {
      expect(o.label).toMatch(/^(Interaktiv|Autonom) · Ship (manuell|automatisch)$/);
    }
  });

  test("Q4 labels share one shape: <noun> <when/verb>", () => {
    for (const o of byId(base, "Q4").options) {
      expect(o.label).toMatch(/^(Normal umsetzen|\S+ (danach|vorher|verbrennen|davon))$/);
    }
  });

  test("F2 and F6 labels share one shape each", () => {
    for (const o of byId(followUp, "F2").options) expect(o.label).toMatch(/ prüfen$/);
    for (const o of byId(followUp, "F6").options) expect(o.label).toMatch(/^(🟢 PC anlassen · [➕➖] Resume|🔴 PC ausmachen)$/u);
  });

  // 2026-12-06: a burn is the last prompt before the user leaves. The router
  // asks nothing about it — no resume policy (F7), no task sources (F8), no
  // F5/F6; burn mode asks its one question itself, in the first minute.
  test("a burn gets no follow-up from the router: F7 and F8 are gone, the PC question is burn mode's own", () => {
    const followUpQuestions = section(questions, "## Follow-up questions");
    expect(followUpQuestions).not.toMatch(/^F[78] {2}header/m);
    expect(followUpQuestions).not.toMatch(/Burn-Resume|Zusatz-Tasks/);
    expect(followUpQuestions).toMatch(/\*\*Under Budget verbrennen none of these is the router's\.\*\*/);
    expect(followUpQuestions).toMatch(/`modes\/burn\.md` Step 1 asks the PC question itself, once per burn activity\s+on this PC, in text with a one-minute autostart/);
    expect(followUpQuestions).toMatch(/F6 is not asked —\s+also with Backlog, that run is burn mode's too/);
    expect(followUpQuestions).toMatch(/are decided by the burn[\s\S]*never asked/);
    const step4 = section(skill, "## Step 4 — Follow-up", "## Step 5");
    expect(step4).toContain("| Budget verbrennen (not Backlog) | nothing from the router");
    expect(step4).toContain("| Budget verbrennen with Backlog | F3 / F4 only");
    expect(step4).toMatch(/No F6: the run is burn mode's, with its own PC question/);
    expect(step4).not.toMatch(/F7|F8/);
    expect(skill).not.toMatch(/\bF[78]\b/);
    expect(skill).toContain("The follow-up questions F1–F6");
  });

  test("the literal burn drops the whole base call and wins over a backlog phrase", () => {
    const presets = section(skill, "## Step 1", "## Step 2");
    expect(presets).toMatch(/\| literal `burn` \(`\/do-run burn`, `\/run-burn`\) \| The whole base call and the follow-up are dropped/);
    expect(presets).toMatch(/Prompt umsetzen · Autonom · Flexibel \(Strikt when armed\) · Budget verbrennen; Ship automatisch only with a ship wish/);
    expect(presets).toMatch(/This row wins over the `backlog` row/);
    expect(presets).toMatch(/An open burn in this worktree is continued with the burn, without the Step 2 question/);
    expect(presets).toContain("| `BURN_AUTOSTART:` | `modes/burn.md` Step 0.3 |");
    expect(presets).toContain("| `BURN_TICK:` | `modes/burn.md` Step 0.7");
  });

  test("F6 never pairs shutdown with resume (autonomous HARD GATE by construction)", () => {
    const labels = byId(followUp, "F6").options.map((o) => o.label);
    expect(labels.filter((l) => l.startsWith("🔴"))).toEqual(["🔴 PC ausmachen"]);
  });

  test("F6 is asked only when a resume is foreseeable, so ➕ Resume leads", () => {
    const f6 = byId(followUp, "F6");
    expect(f6.options.map((o) => o.label)).toEqual(["🟢 PC anlassen · ➕ Resume", "🟢 PC anlassen · ➖ Resume", "🔴 PC ausmachen"]);
    expect(f6.options[0].recommended).toBe(true);
    const followUpQuestions = section(questions, "## Follow-up questions");
    expect(followUpQuestions).toMatch(/\*\*Resume gate \(F6\)\.\*\* Ask only when hitting the 5h limit is foreseeable,\s+with buffer/);
    expect(followUpQuestions).toMatch(/Gated out → `🟢 PC anlassen · ➖ Resume`/);
  });

  test("without a 5h window F6 drops the resume split (#1096)", () => {
    const followUpQuestions = section(questions, "## Follow-up questions");
    const block = followUpQuestions.match(/```\n([\s\S]*?)```/)[1];
    expect(block).toMatch(/\[no 5h window: options 1 and 2 become one, "🟢 PC anlassen \(Recommended\)"/u);
    const gate = section(followUpQuestions, "- **No 5h window (F6).**", "- **Bedtime");
    expect(gate).toMatch(/`week N%` segment and no `window` segment/);
    expect(gate).toMatch(/`🟢 PC anlassen \(Recommended\)`[\s\S]*`🔴 PC ausmachen`/u);
    expect(gate).toMatch(/`\$AUTO_RESUME=no`; no resume cron is armed/);
    expect(gate).toMatch(/unverified Ultra account included — or unknown usage → the three\s+options/);
    expect(followUpQuestions).toMatch(/Gated out → `🟢 PC anlassen · ➖ Resume`\s+\(no 5h window: `🟢 PC anlassen`\)/u);
    expect(mode("backlog")).toMatch(/every `🟢 PC anlassen` option → `no`/u);
    expect(mode("autonomous")).toMatch(/without a 5h\s+window F6's plain `🟢 PC anlassen` maps the same/u);
    expect(read("..", "..", "deep-knowledge", "plans.md")).toMatch(/only `week N%`[\s\S]*§ No 5h window/);
  });

  test("in a Claude Project thread Q4 never lists Budget verbrennen, and a literal burn asks nothing (#1261)", () => {
    const followUpQuestions = section(questions, "## Follow-up questions");
    const gate = section(followUpQuestions, "- **In a Claude Project thread (Q4).**", "- **No 5h window (F6).**");
    expect(gate).toMatch(/Q4 never lists "Budget verbrennen" there/);
    expect(gate).toMatch(/burn mode asks no PC question there/);
    // 2026-12-06: a thread burn runs like every burn — a resume policy "off" there
    // meant one 5-hour window per night, the complaint this rework answers.
    expect(mode("burn")).toMatch(/`thread: true` \(a Claude Project thread\) → no question at all, and no\s+flag for it/);
    expect(mode("burn")).toMatch(/after a limit\s+it goes on by itself like every burn/);
    expect(mode("burn")).not.toMatch(/--resume-auto=off`\)|\(`--pc=on`\)/);
    expect(gate).toMatch(/Only the person's own literal `\/do-run burn` starts a burn in a thread/);
    expect(gate).toMatch(/after a limit stop\s+it goes on by itself/);
    expect(gate).not.toMatch(/--resume-auto=off/);
    expect(gate).toMatch(/enforced by `burn-plan\.js offer`/);
    // the option's own rule sends the thread through the script, which answers no
    expect(questions).toMatch(/In a Claude\s+Project thread add `--thread`: the script then prints `"offer": false`\s+\(`reason: "project-thread"`\)/);
  });

  test("the [budget] line drops the window segment exactly when no 5h limit applies", async () => {
    const { budgetLine } = await import("../../hooks/lib/budget.js");
    const base = { plan: "Ultra", weeklyPct: 30, cls: "free" };
    expect(budgetLine({ ...base, fiveApplies: false, fivePct: null })).toMatch(/· week 30% → free/);
    expect(budgetLine({ ...base, fiveApplies: false, fivePct: null })).not.toMatch(/window/);
    expect(budgetLine({ ...base, fiveApplies: true, fivePct: 56, resetInMinutes: 51 })).toMatch(/window 56% \(reset 51 min\) · week 30%/);
  });

  test("F5 is asked only when a desktop takeover adds real value", () => {
    const followUpQuestions = section(questions, "## Follow-up questions");
    expect(followUpQuestions).toMatch(/\*\*Desktop gate \(F5\)\.\*\* Ask only when a mouse\/keyboard takeover adds real\s+value/);
    expect(followUpQuestions).toMatch(/Gated out → `Desktop frei lassen`/);
    const step4 = section(skill, "## Step 4 — Follow-up", "## Step 5");
    expect(step4).toMatch(/F5 Desktop \*\*only when a desktop takeover adds real value\*\*/);
    expect(step4).toMatch(/F6 PC danach \*\*only when a resume is foreseeable\*\*/);
  });

  test("shutdown stays reachable without asking: a phrase preset answers F6", () => {
    expect(section(questions, "## Follow-up questions")).toMatch(/"PC danach aus"[\s\S]*F6 = `🔴 PC ausmachen`/);
    expect(section(skill, "## Step 1", "## Step 2")).toMatch(/a shutdown, resume or desktop-takeover wish/);
  });

  test("follow-up single-selects: first option is the recommendation", () => {
    for (const q of followUp.filter((x) => !x.multi && !x.dataDriven)) {
      expect(q.options[0].recommended, q.id).toBe(true);
      // F2 may move the marker to option 2 only when option 1 is hidden.
      const extra = q.options.slice(1).filter((o) => o.recommended);
      expect(extra, q.id).toEqual([]);
    }
  });
});

describe("folded questions are answered by the router, not asked by the modes", () => {
  test("backlog: no ship-mandate or budget-mode question left", () => {
    const b = mode("backlog");
    expect(b).not.toMatch(/header: "Ship-Mandat"/);
    expect(b).not.toMatch(/"Ja, mit Ship-Mandat"/);
    expect(b).not.toMatch(/"Ja, Budget-Modus/);
    expect(b).toMatch(/answered by the do-run router/);
  });

  test("burn: no confirm, no source and no plan question left", () => {
    const b = mode("burn");
    expect(b).not.toMatch(/"Ja, burn starten"/);
    expect(b).not.toMatch(/Soll ich zusaetzlich zu deinem Prompt/);
    expect(b).not.toMatch(/Wait for user confirmation/);
    expect(b).toMatch(/\*\*Being here is the confirmation\*\*/);
    expect(b).toMatch(/Nothing about the burn itself is\s+asked: not how hard, not which sources, not the plan/);
    expect(b).toMatch(/No task\s+source is asked and none is collected up front/);
  });

  test("a stopped burn is resumed without burning on silently", () => {
    expect(section(skill, "## Step 2 — Resume before anything else", "## Step 3")).toContain("`deep-knowledge/questions.md` § Resume question");
    const resume = section(questions, "## Resume question", "## Follow-up questions");
    // 2026-12-06: the question stays (never silently), the recommendation is
    // what the burn was started for.
    expect(resume).toContain('"Mit Burn fortsetzen (Recommended)"');
    expect(resume).toContain('"Ohne Burn fortsetzen"');
    expect(resume.indexOf("Mit Burn fortsetzen")).toBeLessThan(resume.indexOf("Ohne Burn fortsetzen"));
    expect(skill).toContain("| `BURN_RESUME:` | `modes/burn.md` Step 0.6");
  });

  test("autonomous: no analyse-vs-implement question left, HARD GATE kept", () => {
    const a = mode("autonomous");
    expect(a).not.toMatch(/Nur analysieren oder auch implementieren/);
    expect(a).toMatch(/HARD GATE/);
    expect(a).toMatch(/Answered by the do-run router — do not ask/);
    expect(a).toMatch(/## Step 6\.5 — Passes and ship \(do-run router\)/);
  });

  test("resume is asked by the router before the base call, not by the modes", () => {
    expect(skill).toMatch(/## Step 2 — Resume before anything else/);
    expect(mode("autonomous")).not.toMatch(/"Ja, fortsetzen/);
    expect(mode("burn")).not.toMatch(/Options: `\["Fortsetzen", "Neu starten"\]`/);
  });

  test("implementation goes through auto-agents", () => {
    expect(skill).toMatch(/Skill\("devops:auto-agents"\)/);
    expect(skill).toMatch(/--from=do-run --mode=<interactive\|background> --ship=<auto\|manual>/);
  });
});

describe("Step 7 ship lockout (red-team R5)", () => {
  const step7 = () => section(execution, "## Autonom ship lockout", "## Mode files");

  test("Step 7 points at the lockout procedure", () => {
    expect(section(skill, "## Step 7", "## Rules")).toContain("`deep-knowledge/execution.md` § Autonom ship lockout");
  });

  test("arms the do-run lockout and clears it on every exit path", () => {
    const s = step7();
    expect(s).toContain('autonomous-lockout.js" arm do-run');
    expect(s).toMatch(/clear runs on every\s+exit/);
    for (const exit of ["ship succeeded", "ship blocked", "ship aborted"]) expect(s, exit).toContain(exit);
  });

  test("names the TTL fallback for a lockout a crash leaves behind", () => {
    expect(step7()).toMatch(/stale after 6 h/);
  });
});

// AUD-036: the audit mode's standalone intake (run without router presets)
// asks the router's F1/F2 verbatim — same headers, labels, order and
// recommended marker — so the run contract reads either answer the same way.
describe("audit.md standalone intake mirrors follow-up F1/F2", () => {
  const block = (src, key) => {
    const at = src.indexOf(key + "  header:");
    expect(at, key).toBeGreaterThan(-1);
    const rest = src.slice(at);
    const stop = rest.search(/\n\s*\n|\n```/);
    return rest.slice(0, stop);
  };
  const shape = (b) => ({
    header: /header: "([^"]+)"/.exec(b)[1],
    labels: [...b.matchAll(/^\s+\d\. "([^"]+)"/gm)].map((m) => m[1]),
  });

  test.each(["F1", "F2"])("%s: header and option labels in the same order", (key) => {
    const want = shape(block(questions, key));
    expect(want.labels.length).toBeGreaterThan(1);
    expect(shape(block(mode("audit"), key))).toEqual(want);
  });

  test("none of the old diverging labels or headers survive", () => {
    const audit = mode("audit");
    for (const old of ["Nur Chat-Kontext", "Funktionale Anforderungen (48h)", "Alles inkl. letzte 48h",
      "Audit + Umsetzung", "Audit als DevOps-Concept", 'header: "Scope"', '"Output"']) {
      expect(audit, old).not.toContain(old);
    }
  });
});
