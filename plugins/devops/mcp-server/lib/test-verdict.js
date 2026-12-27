/**
 * The one reading of a freeform gate result ("3400 grün, 2 Tests sind rot",
 * "Failures: 0, Errors: 0", "timed out after 600 s"): what the completion card
 * derives its glyphs, its heading, its decision key and its buttons from.
 *
 *   classifyResult(text) → { verdict, passed, failed }
 *
 *   pass     a green count, a zero red count, or a plain positive word
 *   fail     a red count, a gap in "x of y", a non-zero exit code, a crash
 *   partial  green, but part of it did not run, or with warnings
 *   not-run  no result: never started, timed out, aborted, zero tests
 *   unknown  none of the above. Never to be shown as green.
 *
 * `passed` / `failed` are numbers the text NAMES (or that follow from its
 * total), else null. A counted verdict wins over failure words elsewhere in
 * the prose ("7663 grün · 1 Flake (auch auf main rot) behoben" is green).
 */

/** Longer results are logs; their summary sits at the end. */
const MAX_LEN = 4000;

const FAIL = "rot(?:e[nrsm]?)?|red|fail(?:ed|ing|s|ures?)?|fehlgeschlagen(?:e[nrs]?)?|fehlschl(?:ag|äge|ägen)|fehler|(?:schlagen|schlägt|schlugen|schlug) fehl|gescheitert|durchgefallen|broken|kaputt";
const ERROR = "errors?|errored";
const PASS = "grün(?:e[nrsm]?)?|gruen|green|pass(?:ed|ing|es)?|bestanden(?:e[nrs]?)?|erfolgreich(?:e[nrs]?)?|success(?:ful|fully)?|succeeded|ok(?:ay)?";
const SKIP = "skip(?:ped|s)?|übersprungen|todo|pending|ignored|ignoriert|disabled|deselected|xfailed|cancell?ed";
const STATUS = `${FAIL}|${ERROR}|${PASS}|${SKIP}`;
const FILES = "test files|test suites?|testdateien|dateien|files|suites?";
const NEGATION = "no|not|zero|without|none|nothing|never|ohne|kein(?:e[nrsm]?)?|nichts?|nie|weder";
const FIXED = "behoben|gefixt|fixed|resolved|repaired|repariert";
const BEFORE = "(?<![\\p{L}\\d])";
const AFTER = "(?![\\p{L}\\d]|-\\p{L})";

const re = (src, flags = "u") => new RegExp(src, flags);
const word = (src) => re(BEFORE + `(?:${src})` + AFTER);

// One left-to-right scan, so a number is read once: "Failed: 0, Passed: 42" by
// its labels, "3 of 5 passed" as a ratio, "2 Tests sind rot" by its word.
const SCAN = re([
  // "Failures: 2", "Passed tests = 40", node's "ℹ fail 0". Not the 2 of "Tests: 2 failed".
  `${BEFORE}(?<label>${STATUS}|tests?(?: run)?|total|gesamt|insgesamt)(?:\\s+tests?)?\\s*(?:[:=]|(?<=[#ℹ]\\s*\\p{L}+))\\s*(?<labelN>\\d+)(?![\\d%/]|\\s*(?:/|of |von |out of )|\\s+(?:${STATUS})${AFTER}(?!\\s*[:=]))`,
  // "3/5", "3 of 5 tests passed", "2 von 5 Tests rot"
  `(?<![\\p{L}\\d.#/])(?<x>\\d+)(?:\\s*/\\s*|\\s+(?:of|von|out of)\\s+(?:the\\s+|den\\s+)?)(?<y>\\d+)(?![\\d/%])(?<ratioMid>(?:\\s+(?!(?:${STATUS})${AFTER})\\p{L}[\\p{L}-]*){0,3})(?:\\s+(?<ratioStatus>${STATUS})${AFTER})?`,
  // "2 failed", "2 Tests sind rot", "2 Lint-Fehler", "342 total", "12 tests"
  `(?<![\\p{L}\\d.#])(?<n>\\d+)(?![\\d%])(?<mid>(?:\\s+(?!(?:${STATUS}|total|gesamt)${AFTER})\\p{L}[\\p{L}-]*(?<!-(?:${STATUS}))){0,3}?)\\s+(?:\\p{L}+-)?(?<status>${STATUS}|total|gesamt|(?:tests?|testfälle|specs?)(?!(?:\\s+\\p{L}[\\p{L}-]*){0,2}\\s+(?:${STATUS})${AFTER}))${AFTER}`,
  `(?<files>${BEFORE}(?:${FILES})${AFTER})`,
  `(?<reset>[\\n;·•]|${BEFORE}tests?${AFTER})`,
].join("|"), "gu");

const FAIL_RE = re(`^(?:${FAIL})$`);
const ERROR_RE = re(`^(?:${ERROR})$`);
const PASS_RE = re(`^(?:${PASS})$`);
const SKIP_RE = re(`^(?:${SKIP})$`);
const NEGATED = word(NEGATION);
/** Between a number and its "red": the failure is an old one, not this run's. */
const PRE_EXISTING = word("known|bekannte[nrs]?|vorbestehende[nrs]?|pre-?existing|main|master|flakes?|flaky");
const FILES_RE = word(FILES);
const RAN_RE = word("run|ran|executed|selected|gelaufen|ausgeführt|ausgewählt");
const NOT_TESTS = word("shard|part|teil|attempt|versuch|retry|try|page|phase|stufe|step|schritt|round|runde|lauf");

const MID3 = "(?:\\s+\\p{L}[\\p{L}-]*){0,2}";
const BAD = `${FAIL}|${ERROR}|crash\\p{L}*|absturz|timeouts?|konflikt\\p{L}*|conflict\\p{L}*|blockiert|blocked|warnung(?:en)?|warnings?`;
/** "keine Fehler", "nicht mehr rot", "2 rote Tests behoben": named, but not there. */
const ABSENT = re(`${BEFORE}(?:(?:${NEGATION}|0)(?:\\s+\\p{L}[\\p{L}-]*){0,2}\\s+(?:\\p{L}+-)?(?:${BAD}|aborted|killed|interrupted)${AFTER}` +
  `|(?:\\d+\\s+)?(?:${BAD})(?!\\s+(?:not|nicht)\\s)${MID3}\\s+(?:${FIXED})${AFTER}` +
  `|(?:${FIXED})\\s+(?:\\d+\\s+)?(?:\\p{L}+\\s+)?(?:${BAD})${AFTER}|fehlerfrei|fehlerlos)`, "gu");
/** "2 von 2 schlagen fehl, wie erwartet": the counter-check without the fix. Says so itself, right after the red. */
const EXPECTED_RED = re(`(?:${BEFORE}\\d+(?:\\s*(?:/|of|von|out of)\\s*\\d+)?${MID3}\\s+)?${BEFORE}(?:${FAIL}|${ERROR})${AFTER}[\\s,(:–-]*(?:genau |exactly |just )?` +
  "(?:wie (?:erwartet|gewollt|vorgesehen)|erwartungsgemäß|as (?:expected|intended))(?=\\s*(?:$|[),.;:·•\\n]))", "gu");
const NEGATED_PASS = word(`(?:not|nicht|n't)\\s+(?:(?:all|alles?|every(?:thing)?|yet|ganz|komplett|vollständig|noch|tests?|fully)\\s+){0,3}(?:${PASS})`);

const EXIT = /(?<!\p{L})(?:(?:process\s+)?(?:exit(?:ed|s|ing)?|beendet)(?:\s+(?:with|mit))?[\s-]*(code|status)|(exitcode|return\s?code|rc|errorlevel)|exit(?:ed)?)\s*[:=]?\s*(-?\d+)(?![\d.])/gu;
const CRASH = word("crashed|crasht|abgestürzt|stürzte? ab|segfault\\p{L}*|segmentation fault|sig(?:segv|abrt|bus|ill|fpe)|core dumped|panicked|out of memory|heap limit|fatal error");
const FAIL_WORD = word(`${FAIL}|${ERROR}|crash|absturz|panic|fatal|(?:ging|geht|funktioniert) nicht|traceback|konflikt\\p{L}*|conflict\\p{L}*|blockiert|blocked`);
const FAIL_MARK = /[✗✘❌✖]/u;
const PASS_WORD = word(`${PASS}|sauber|clean|completed|passt|done|fine|durchgelaufen|fehlerfrei|fehlerlos`);
const PASS_MARK = /[✓✔✅]/u;
const PARTIAL = /nicht live|not live|teilweise|partial|warnung|warning|unvollständig|incomplete|(?<!\p{L})(?:außer|except|bis auf|fast all|almost all|nearly all|größtenteils|mostly)(?!\p{L}*dem)/u;
const RUN = "run|ran|start(?:ed)?|execut(?:ed?)|test(?:ed)?|verified|checked|finish(?:ed)?|complete[d]?|collected";
const NOT_RUN = word([
  `(?:not|never|cannot|can't|\\p{L}+n't)\\s+(?:(?:yet|been|be|actually)\\s+){0,2}(?:${RUN})`,
  "nicht\\s+(?:\\p{L}+\\s+)?(?:gelaufen|ausgeführt|gestartet|getestet|geprüft|durchgelaufen|fertig|beendet|abgeschlossen|verifiziert|möglich|lauffähig)",
  "(?:lief|liefen|läuft|laufen|startete?n?)\\s+(?:\\p{L}+\\s+)?nicht",
  `(?:no|keine?)\\s+tests?(?:\\s+files?)?(?!(?:\\s+\\p{L}+){0,2}\\s+(?:${STATUS})${AFTER})`,
  "untested|ungetestet|ungeprüft|unverified",
  "timed out|timing out|zeitüberschreitung|zeitlimit|timeout (?:after|nach)|ran into (?:a |the )?timeout",
  "aborted|abgebrochen|interrupted|unterbrochen|cancell?ed|killed|hung|hangs|hängt|hängen geblieben|sig(?:kill|term|int)",
  "still running|läuft noch|laufen noch|in progress|ausstehend|n/a",
].join("|"));
/** "0 aborted", node's "cancelled 0". */
const ZERO_STOPPED = re("(?:aborted|cancell?ed|killed|interrupted|abgebrochen)\\s*[:=]?\\s*0(?!\\d)|(?<!\\d)0\\s+(?:\\p{L}+\\s+)?(?:aborted|cancell?ed|killed|interrupted|abgebrochen)", "gu");
/** Alone these mean "no result"; next to a green count they are the subject or a detail. */
const NOT_RUN_WEAK = word(`timeouts?|time-out|oom|${SKIP}`);

function normalize(text) {
  return String(text ?? "").slice(-MAX_LEN).toLowerCase()
    .replace(/[’‘]/g, "'")
    // "7.286" / "1,234": thousands. Durations are no counts.
    .replace(/(?<![\d.,])[1-9]\d{0,2}(?:[.,\u00a0\u202f]\d{3})+(?![\d.,]*\d)(?!\s*m?s(?!\p{L}))/gu, (m) => m.replace(/\D/g, ""))
    .replace(/(?<![\d.\p{L}])\d+(?:[.,]\d+)?\s*(?:ms|s|secs?|seconds?|sek|sekunden?|min|mins|minutes?|minuten?|h)(?![\p{L}\d])/gu, " ");
}

/** The counts of `t`, tests and test files apart, plus the text left after them. */
function countsOf(t) {
  const none = () => ({ pass: null, fail: null, error: null, skip: null, total: null, sumTotal: null, gap: null });
  const units = { tests: none(), files: none() };
  let ctx = "tests";
  let subset = false;
  let rest = "";
  let at = 0;
  const max = (u, k, n) => { units[u][k] = Math.max(units[u][k] ?? 0, n); };
  const add = (u, status, n) => {
    if (PASS_RE.test(status)) max(u, "pass", n);
    else if (SKIP_RE.test(status)) max(u, "skip", n);
    else if (ERROR_RE.test(status)) max(u, "error", n);
    else if (FAIL_RE.test(status)) max(u, "fail", n);
    else max(u, "total", n);
  };
  const unitOf = (mid) => (FILES_RE.test(mid) ? "files" : /(?<!\p{L})(?:tests?|specs?)(?!\p{L})/u.test(mid) ? "tests" : ctx);
  for (const m of t.matchAll(SCAN)) {
    const g = m.groups;
    rest += t.slice(at, m.index) + " ";
    at = m.index + m[0].length;
    if (g.files) { ctx = "files"; continue; }
    if (g.reset) { ctx = "tests"; if (g.reset.startsWith("test")) rest += g.reset; else rest += ", "; continue; }
    if (g.label) {
      const n = Number(g.labelN);
      if (/^(?:tests?|total|gesamt|insgesamt)/.test(g.label)) max(ctx, "sumTotal", n);
      else add(ctx, g.label, n);
      continue;
    }
    if (g.x) {
      const x = Number(g.x), y = Number(g.y);
      const mid = g.ratioMid || "";
      const lead = t.slice(Math.max(0, m.index - 12), m.index).trimEnd();
      if (x > y || re(`${NOT_TESTS.source}$`).test(lead)) { rest += mid + " " + (g.ratioStatus || ""); continue; }
      const u = unitOf(mid);
      if (y === 0) { max(u, "sumTotal", 0); continue; }
      const st = g.ratioStatus || "";
      const negated = NEGATED.test(mid);
      if (!st && RAN_RE.test(mid)) { if (x < y) subset = true; continue; }
      if (SKIP_RE.test(st)) { max(u, "skip", x); continue; }
      const bad = FAIL_RE.test(st) || ERROR_RE.test(st) ? !negated : PASS_RE.test(st) && negated;
      if (bad) { max(u, "fail", x); max(u, "pass", y - x); } else { max(u, "pass", x); max(u, "gap", y - x); }
      continue;
    }
    const n = Number(g.n);
    const mid = g.mid || "";
    const u = unitOf(`${mid} ${g.status}`);
    if (g.status === "total" || g.status === "gesamt") { max(u, "sumTotal", n); continue; }
    const isBad = FAIL_RE.test(g.status) || ERROR_RE.test(g.status);
    if (isBad && (NEGATED.test(mid) || PRE_EXISTING.test(mid))) continue;
    if (PASS_RE.test(g.status) && NEGATED.test(mid)) { max(u, "fail", n); continue; }
    add(u, g.status, n);
  }
  rest += t.slice(at);
  const sum = (c) => (c.fail === null && c.error === null ? null : (c.fail ?? 0) + (c.error ?? 0));
  const T = units.tests, F = units.files;
  // An unexplained rest of "x of y" is red, unless the text itself counts 0 red.
  let failed = sum(T);
  const gap = Math.max(0, (T.gap ?? 0) - (T.skip ?? 0));
  if (gap > 0) { if (failed === 0) subset = true; else failed = Math.max(failed ?? 0, gap); }
  const fileFailed = Math.max(sum(F) ?? 0, F.gap ?? 0);
  if (!failed && fileFailed > 0) failed = fileFailed;
  else if (failed === null && sum(F) !== null) failed = 0;
  let passed = T.pass;
  if (T.sumTotal !== null) {
    const known = (failed ?? 0) + (T.skip ?? 0);
    if (passed === null && failed !== null) passed = Math.max(0, T.sumTotal - known);
    else if (passed !== null && T.sumTotal > passed + known) subset = true;
  }
  return { passed, failed, total: T.sumTotal ?? T.total, skipped: T.skip, filesPassed: F.pass, subset, rest };
}

/**
 * @param {unknown} text a gate result as the caller wrote it
 * @returns {{ verdict: "pass"|"fail"|"partial"|"not-run"|"unknown", passed: number|null, failed: number|null }}
 */
export function classifyResult(text) {
  let t = normalize(text);
  if (!t.trim()) return { verdict: "unknown", passed: null, failed: null };

  const exits = [];
  // "340 passed; exit 1" reports the run; "340 passed, the hook answers exit 2" describes a case.
  t = t.replace(EXIT, (_, code, rc, n, at, all) => {
    exits.push({ n: Number(n), explicit: !!(code || rc) || !/[^\s;,.:(|·—–-]\s*$/u.test(all.slice(0, at)) });
    return " ";
  });
  // "340 ✓ 2 ✗" / "✓ 340 ✗ 2": a mark is the word it stands for.
  t = /^\s*[✓✔✅✗✘❌✖]/u.test(t)
    ? t.replace(/([✓✔✅])\s*(\d+)(?!\d|\s*\p{L})/gu, " $2 passed ").replace(/([✗✘❌✖])\s*(\d+)(?!\d|\s*\p{L})/gu, " $2 failed ")
    : t.replace(/(?<![\d.])(\d+)\s*[✓✔✅]/gu, "$1 passed ").replace(/(?<![\d.])(\d+)\s*[✗✘❌✖]/gu, "$1 failed ");
  let percent = null;
  t = t.replace(re(`(\\d+(?:[.,]\\d+)?)\\s*%(?=(?:\\s+tests?)?\\s+(?:grün|green|passed|bestanden)${AFTER})`, "gu"), (_, n) => {
    percent = Number(n.replace(",", "."));
    return " ";
  });
  const absent = [];
  const cleaned = t.replace(EXPECTED_RED, (m) => { absent.push(m); return " , "; }).replace(ABSENT, (m) => { absent.push(m); return " , "; });

  const c = countsOf(cleaned);
  const green = (c.passed ?? 0) > 0;
  const done = (verdict, passed = green ? c.passed : null, failed = null) => ({ verdict, passed, failed });

  if ((c.failed ?? 0) > 0) return done("fail", undefined, c.failed);
  const badExit = exits.find((e) => e.n !== 0 && (e.explicit || !green));
  if (CRASH.test(cleaned) || NEGATED_PASS.test(t) || (percent !== null && percent < 100)) return done("fail");
  if (badExit && badExit.n !== 124) return done("fail");

  const passWord = PASS_WORD.test(c.rest) || PASS_MARK.test(c.rest) || percent === 100;
  if (NOT_RUN.test(t.replace(ZERO_STOPPED, " ")) || badExit) return done(green ? "partial" : "not-run", undefined, green ? 0 : null);
  if (c.total === 0 || c.passed === 0) return done("not-run");
  if (!green) {
    if (FAIL_WORD.test(c.rest) || FAIL_MARK.test(c.rest)) return done("fail");
    if (NOT_RUN_WEAK.test(c.rest) || (c.skipped ?? 0) > 0) return done(passWord ? "partial" : "not-run");
  }
  if (c.subset || PARTIAL.test(cleaned)) return done("partial", undefined, green ? 0 : null);
  if (green) return done("pass", c.passed, 0);
  const zeroRed = c.failed === 0 || absent.length > 0;
  if (passWord || zeroRed || c.filesPassed || exits.length) {
    // "7286 Tests, alles grün": the pass word covers the total it stands next to.
    const passed = c.total > 0 && (passWord || zeroRed) ? c.total : null;
    return done("pass", passed, passed !== null || c.failed === 0 ? 0 : null);
  }
  return done("unknown");
}
