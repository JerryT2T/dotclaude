import { describe, expect, test } from "vitest";
import { classifyResult } from "./test-verdict.js";

const v = (text) => {
  const { verdict, passed, failed } = classifyResult(text);
  return [verdict, passed, failed];
};

describe("classifyResult", () => {
  test.each([
    // shown green although red or never finished
    ["3400 grün, 2 Tests sind rot", "fail", 3400, 2],
    ["340 passed, failures: 2", "fail", 340, 2],
    ["timed out after 600 s", "not-run", null, null],
    ["not run (timeout) — 120 tests", "not-run", null, null],
    ["exit code 1", "fail", null, null],
    ["3 of 5 passed", "fail", 3, 2],
    ["nicht gelaufen", "not-run", null, null],
    ["crashed with SIGSEGV", "fail", null, null],
    ["0 tests", "not-run", null, null],
    // shown red although green
    ["Passed! - Failed: 0, Passed: 42, Skipped: 0, Total: 42", "pass", 42, 0],
    ["Failures: 0, Errors: 0", "pass", null, 0],
    ["Fehler: 0, Tests: 12", "pass", 12, 0],
    ["Passed: 340, Failed: 2", "fail", 340, 2],
  ])("reproduced: %s", (text, verdict, passed, failed) => {
    expect(v(text)).toEqual([verdict, passed, failed]);
  });

  test.each([
    ["Test Files  1 failed | 5 passed (6)\n     Tests  2 failed | 340 passed (342)", "fail", 340, 2],
    ["Test Files  6 passed (6)\n     Tests  342 passed | 3 skipped (345)\n  Duration  12.34s", "pass", 342, 0],
    ["Test Files 1 failed | 5 passed (6) · Tests 340 passed (340)", "fail", 340, 1],
    ["Test Suites: 1 failed, 5 passed, 6 total\nTests:       2 failed, 340 passed, 342 total", "fail", 340, 2],
    ["Tests: 3 skipped, 340 passed, 343 total", "pass", 340, 0],
    ["===== 120 passed, 2 warnings in 3.21s =====", "partial", 120, 0],
    ["120 passed, 0 failed, 2 errors", "fail", 120, 2],
    ["2 failed, 3 errors", "fail", null, 5],
    ["Failed!  - Failed:     2, Passed:    40, Skipped:     0, Total:    42, Duration: 1 s", "fail", 40, 2],
    ["Bestanden! – Fehler: 0, erfolgreich: 42, übersprungen: 0, gesamt: 42", "pass", 42, 0],
    ["Tests run: 12, Failures: 0, Errors: 0, Skipped: 1", "pass", 11, 0],
    ["Tests run: 12, Failures: 1, Errors: 1, Skipped: 0", "fail", 10, 2],
    ["ok  \tgithub.com/x/y\t0.123s", "pass", null, null],
    ["--- FAIL: TestFoo (0.00s)\nFAIL\nexit status 1", "fail", null, null],
    ["  1 failed\n    [chromium] › a.spec.ts:3:1 › login\n  5 passed (12.3s)", "fail", 5, 1],
    ["1 flaky, 5 passed (12.3s)", "pass", 5, 0],
    ["ℹ tests 12 ℹ pass 12 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0", "pass", 12, 0],
    ["# pass 10 # fail 2", "fail", 10, 2],
    ["not ok 3 - renders", "fail", null, null],
    ["test result: ok. 12 passed; 0 failed; 1 ignored", "pass", 12, 0],
  ])("runner output: %s", (text, verdict, passed, failed) => {
    expect(v(text)).toEqual([verdict, passed, failed]);
  });

  test.each([
    ["grün"], ["green"], ["ok"], ["OK"], ["passed"], ["bestanden"], ["PASS"], ["COMPLETED"], ["clean"], ["sauber"],
    ["keine Fehler"], ["no failures"], ["0 rot"], ["0 Lint-Fehler"], ["0 TS errors"], ["exit code 0"], ["alles grün"],
    ["ohne Fehler durchgelaufen"], ["nicht mehr rot"], ["kein Test ist rot"],
  ])("a plain positive word stays pass: %s", (text) => {
    expect(classifyResult(text).verdict).toBe("pass");
    expect(classifyResult(text).passed).toBe(null);
  });

  test.each([
    ["3464 grün · 3 skipped", 3464],
    ["3464 Tests grün", 3464],
    ["7.286/7.286", 7286],
    ["1,234 passed", 1234],
    ["248 Dateien · 7286 Tests grün", 7286],
    ["248 Dateien, 7286 Tests, alles grün", 7286],
    ["Test Files 248 passed · Tests 7286 passed", 7286],
    ["21/21 passed", 21],
    ["5 von 5 Tests bestanden", 5],
    ["0 of 5 failed", 5],
    ["8680/8683 (3 skipped)", 8680],
    ["340 passed without errors", 340],
    ["340 tests, no failures", 340],
    ["12 Tests grün, davon Timeout-Handling neu", 12],
    ["Shard 1/3: 340 passed", 340],
    ["12 grün, Hook liefert exit 2", 12],
    ["340 passed, fixed 2 failures", 340],
    ["340 grün, 2 rote Tests behoben", 340],
  ])("pass with its count: %s", (text, passed) => {
    expect(classifyResult(text)).toMatchObject({ verdict: "pass", passed });
  });

  test.each([
    ["2 rot", 2], ["10 grün · 2 rot", 2], ["2 Tests rot", 2], ["2 Lint-Fehler", 2], ["2 von 5 Tests rot", 2],
    ["2/5 failed", 2], ["4560/4561 — timing test failed under load, passed on rerun", 1], ["8680/8683 (1 skipped)", 2],
    ["3 Tests noch nicht grün", 3], ["1.024 Tests fehlgeschlagen", 1024], ["1 Fehlschlag, 5 grün", 1],
    ["Fehlgeschlagen: 2", 2], ["340 passed, exit code 1", null], ["nicht bestanden", null], ["not all green", null],
    ["FAIL", null], ["rot", null], ["Build failed", null], ["340 passed, then segfault", null], ["98 % passed", null],
    ["2 Konflikte — fehlgeschlagen", null], ["❌ login", null], ["process exited with code 134", null], ["340 passed; exit 1", null],
    ["340 ✓ 2 ✗", 2], ["✓ 340 ✗ 2", 2], ["2 Tests schlagen fehl", 2], ["0 passed, 2 failed", 2],
  ])("fail: %s", (text, failed) => {
    expect(classifyResult(text)).toMatchObject({ verdict: "fail", failed });
  });

  test.each([
    ["not executed"], ["did not run"], ["didn't run"], ["lief nicht"], ["konnte nicht gestartet werden"], ["no tests found"],
    ["No test files found, exiting with code 0"], ["keine Tests gefunden"], ["0 passed"], ["skipped"], ["3 skipped"], ["übersprungen"],
    ["Zeitüberschreitung"], ["timeout"], ["abgebrochen"], ["exit code 124"], ["0/0"], ["läuft noch"], ["ungetestet"], ["120 tests (timeout)"],
    ["killed"], ["n/a"], ["Test hängt"],
  ])("not run: %s", (text) => {
    expect(classifyResult(text).verdict).toBe("not-run");
  });

  test.each([
    ["340 grün, E2E nicht gelaufen"], ["340 passed, then timed out"], ["12 grün, nicht live geprüft"], ["teilweise"],
    ["3 Warnungen"], ["120 von 8000 Tests gelaufen, alle grün"], ["Tests: 342, Passed: 340"], ["alle Tests grün außer login"], ["340 ✓, 2 warnings"],
  ])("partial: %s", (text) => {
    expect(classifyResult(text).verdict).toBe("partial");
  });

  test.each([[""], ["unknown"], ["ergebnis"], ["12 tests"], ["Overlay sichtbar"], ["42"], [undefined], [null]])("unknown, never a green count: %s", (text) => {
    expect(classifyResult(text).verdict).toBe("unknown");
    expect(classifyResult(text).passed).toBe(null);
  });

  // The documented treatment: a counted green wins over a failure that is only
  // named as also red on main; a COUNTED failure stays one.
  test.each([
    ["7663 grün · 1 Datums-Zeitzünder (auch auf main rot) behoben · 3 skipped", "pass"],
    ["340 passed, login.spec also red on main", "pass"],
    ["340 passed, 1 pre-existing failure", "pass"],
    ["340 passed, 2 bekannte Fehler (auch auf main rot)", "pass"],
    ["340 passed, 2 failed (pre-existing)", "fail"],
  ])("pre-existing failure: %s", (text, verdict) => {
    expect(classifyResult(text).verdict).toBe(verdict);
  });

  // A counter-check without the fix is meant to be red; anything less explicit stays red.
  test.each([
    ["2 von 2 schlagen fehl, wie erwartet", "pass"],
    ["ohne den Fix: 2 Tests rot (wie erwartet)", "pass"],
    ["3 failed as expected", "pass"],
    ["340 passed, 2 failed as expected", "pass"],
    ["2 von 2 schlagen fehl, nicht wie erwartet", "fail"],
    ["2 failed, not as expected", "fail"],
    ["2 failed as expected, 1 failed", "fail"],
    ["2 failed as expected 340 passed", "fail"],
    ["2 failed", "fail"],
  ])("expected red: %s", (text, verdict) => {
    expect(classifyResult(text).verdict).toBe(verdict);
  });

  test("a long result stays fast", () => {
    const t0 = Date.now();
    classifyResult("1 test ".repeat(20000));
    classifyResult("not all the ".repeat(20000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
