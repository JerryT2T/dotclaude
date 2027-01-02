import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./prompt.issue.detect.js", import.meta.url));

/**
 * 2026-09-26: a task-chip prompt quoted "[issue-status] Tracked issues this
 * session: #530, #409, #431, #469" as an example; the hook tracked all four,
 * asked for In Progress, and every card of the session asked for Done/Todo
 * plus a comment on each. Only a request to work on an issue is tracked now.
 */

let cwd;
let tmp;

function run(prompt, session, locale = "de") {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd, session_id: session, prompt }),
    cwd,
    env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, HOME: tmp, USERPROFILE: tmp, DOTCLAUDE_OS_LOCALE: locale },
    encoding: "utf8",
  });
  return { code: res.status, stdout: res.stdout || "" };
}

function stateList(prefix, session) {
  try { return JSON.parse(fs.readFileSync(path.join(tmp, `${prefix}-${session}`), "utf8")); }
  catch { return null; }
}
const tracked = (session) => stateList("dotclaude-devops-tracked-issues", session);
const asked = (session) => stateList("dotclaude-devops-asked-issues", session);

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "issue-detect-e2e-"));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "issue-detect-tmp-"));
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }),
  );
  execFileSync("git", ["init", "-q"], { cwd });
});

afterEach(() => {
  for (const d of [cwd, tmp]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});

describe("prompt.issue.detect — quoted or example numbers are no reference", () => {
  test("numbers quoted as an example are neither tracked nor asked about", () => {
    const prompt =
      "A prompt that described a bug and quoted issue numbers as an EXAMPLE " +
      "(\"… got '[issue-status] Tracked issues this session: #530, #409, #431, #469'\") " +
      "was treated as work on those issues. Reports are excluded already (#473).";
    const r = run(prompt, "detect-quoted");
    expect(r.code).toBe(0);
    expect(tracked("detect-quoted")).toBeNull();
    expect(asked("detect-quoted")).toBeNull();
    expect(r.stdout).not.toMatch(/#\d/);
    expect(r.stdout).not.toContain("asked to work on");
  });

  test("a pasted hook line is no reference either", () => {
    const r = run("UserPromptSubmit hook success: User explicitly referenced issue #530.\nWoher kommt das?", "detect-log");
    expect(tracked("detect-log")).toBeNull();
    expect(r.stdout).not.toMatch(/#\d/);
  });

  // 2026-09-26: this kind of prompt put issues #7 and #8 In Progress, and the
  // session's cards then asked for Done/Todo plus a comment on both.
  test("hex colours in a prompt are neither tracked nor asked about", () => {
    const prompt =
      "#7d84a8 is the dim watermark: the pipeline line keeps it when every step is ✓.\n" +
      "The palette (green #8fae8f, red #e0a0a0, yellow #d9c58a) has no light counterpart; " +
      "color:#123456 and #000080 are colours too.";
    const r = run(prompt, "detect-hex");
    expect(r.code).toBe(0);
    expect(tracked("detect-hex")).toBeNull();
    expect(asked("detect-hex")).toBeNull();
    expect(r.stdout).not.toMatch(/#\d/);
  });
});

describe("prompt.issue.detect — a request to work on an issue is tracked", () => {
  test('a plain "fix #12" is still tracked and set In Progress', () => {
    const r = run("fix #12", "detect-fix");
    expect(r.code).toBe(0);
    expect(tracked("detect-fix")).toEqual(["12"]);
    expect(r.stdout).toContain("User asked to work on issue #12");
    expect(r.stdout).toContain('"In Progress"');
  });

  test("a tracked issue is not announced twice", () => {
    run("mach #12", "detect-twice");
    const again = run("arbeite an #12 weiter", "detect-twice");
    expect(again.stdout).toBe("");
    expect(tracked("detect-twice")).toEqual(["12"]);
  });
});

describe("prompt.issue.detect — a number only mentioned is asked about", () => {
  test("asks once, tracks nothing", () => {
    const first = run("Der Bug aus #12 ist zurück", "detect-mention");
    expect(first.stdout).toContain('"Arbeitest du an Issue #12?"');
    expect(first.stdout).not.toContain("asked to work on");
    expect(tracked("detect-mention")).toBeNull();
    expect(asked("detect-mention")).toEqual(["12"]);

    const again = run("Der Bug aus #12 ist immer noch da", "detect-mention");
    expect(again.stdout).toBe("");
  });

  test("a later request tracks the issue that was only asked about", () => {
    run("Der Bug aus #12 ist zurück", "detect-mention-then-fix");
    const r = run("ok, fix #12", "detect-mention-then-fix");
    expect(r.stdout).toContain("User asked to work on issue #12");
    expect(tracked("detect-mention-then-fix")).toEqual(["12"]);
  });
});

// The list drives GitHub writes in the completion flow, which reads it back
// exact (#539) — so the writer keys it by the harness session id as well:
// another session's list neither swallows this session's request nor changes.
describe("prompt.issue.detect — the list is keyed by the harness session id", () => {
  test("another session's list is neither read nor changed", () => {
    fs.writeFileSync(path.join(tmp, "dotclaude-devops-tracked-issues-detect-other"), JSON.stringify(["12", "7"]));
    const r = run("fix #12", "detect-mine");
    expect(r.stdout).toContain("User asked to work on issue #12");
    expect(tracked("detect-mine")).toEqual(["12"]);
    expect(tracked("detect-other")).toEqual(["12", "7"]);
  });

  // #540: every id-less session would share the one `…-unknown` file, and the
  // list drives GitHub writes in the completion flow.
  test("without a session id nothing is tracked and the shared list stays untouched", () => {
    fs.writeFileSync(path.join(tmp, "dotclaude-devops-tracked-issues-unknown"), JSON.stringify(["530"]));
    const r = run("fix #12", undefined);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("User asked to work on issue");
    expect(tracked("unknown")).toEqual(["530"]);
  });
});

// B010 (AUD-011): branch names were matched against the RAW prompt — a date
// path asked "Current branch references issue #2026", a branch inside a code
// fence was asked about too.
describe("prompt.issue.detect — a branch named in the prompt", () => {
  test("a date path is no branch", () => {
    const r = run("Lies bitte docs/2026-09-26-plan.md", "w1-date-path");
    expect(r.stdout).not.toContain("#2026");
    expect(asked("w1-date-path")).toBeNull();
  });

  test("a branch inside a code fence is not asked about", () => {
    const r = run("Log:\n```\ngit checkout feat/42-card\n```\nwas ist da los?", "w1-fenced-branch");
    expect(r.stdout).not.toContain("#42");
    expect(asked("w1-fenced-branch")).toBeNull();
  });

  test("a branch in the prose is asked about, worded as named by the prompt", () => {
    const r = run("schau dir mal feat/42-card an.", "w1-prose-branch");
    expect(r.stdout).toContain("The prompt names branch feat/42-card, which references issue #42.");
    expect(r.stdout).not.toContain("Current branch");
    expect(asked("w1-prose-branch")).toEqual(["42"]);
  });

  test("a digit-only colour beside a colour word is not tracked", () => {
    const r = run("fix the #333 text colour", "w1-colour");
    expect(r.stdout).not.toContain("#333");
    expect(tracked("w1-colour")).toBeNull();
  });

  test("a list led by a work verb is tracked in full", () => {
    const r = run("fix #12, #13 and #14", "w1-list");
    expect(r.stdout).toContain("User asked to work on issue #12, #13, #14");
    expect(tracked("w1-list")).toEqual(["12", "13", "14"]);
  });
});

describe("prompt.issue.detect — first-prompt matching runs in the hook (issue-match cache)", () => {
  const { createRequire } = require("node:module");
  const IM = createRequire(import.meta.url)("../lib/issue-match.js");
  const REMOTE = "https://github.com/acme/widgets.git";
  const ISSUES = [
    { number: 7, title: "[FEATURE] Dark mode toggle for settings page", labels: ["type:feature"] },
    { number: 9, title: "[BUG] Crash when exporting CSV", labels: ["type:bug"] },
  ];

  function withRemote() { execFileSync("git", ["remote", "add", "origin", REMOTE], { cwd }); }

  test("a match ≥ 0.6 asks about that issue — no match_issues call", () => {
    withRemote();
    IM.writeCache(REMOTE, ISSUES, { dir: IM.defaultCacheDir(tmp) });
    const r = run("dark mode toggle settings", "m-hit");
    expect(r.stdout).toContain("open issue #7");
    expect(r.stdout).toContain('Arbeitest du an Issue #7');
    expect(r.stdout).not.toContain("match_issues");
  });

  test("no match ≥ 0.6 → no output at all", () => {
    withRemote();
    IM.writeCache(REMOTE, ISSUES, { dir: IM.defaultCacheDir(tmp) });
    const r = run("please refactor the build pipeline and update the readme wording", "m-miss");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("no git remote → nothing at all, no match_issues instruction (#996)", () => {
    const r = run("dark mode toggle settings", "m-noremote");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("no cache for this repo → the old match_issues instruction", () => {
    withRemote();
    const r = run("dark mode toggle settings", "m-nocache");
    expect(r.stdout).toContain("call the match_issues");
  });

  test("a stale cache counts as none", () => {
    withRemote();
    IM.writeCache(REMOTE, ISSUES, { dir: IM.defaultCacheDir(tmp), now: Date.now() - IM.CACHE_MAX_AGE_MS - 1000 });
    expect(run("dark mode toggle settings", "m-stale").stdout).toContain("call the match_issues");
  });

  test("the heuristic still runs once per session", () => {
    withRemote();
    IM.writeCache(REMOTE, ISSUES, { dir: IM.defaultCacheDir(tmp) });
    expect(run("dark mode toggle settings", "m-once").stdout).toContain("#7");
    expect(run("dark mode toggle settings again", "m-once").stdout).toBe("");
  });
});

describe("prompt.issue.detect — consumer projects", () => {
  const remote = (url) => execFileSync("git", ["remote", "add", "origin", url], { cwd });

  test("the question is asked in the language of the session", () => {
    expect(run("The bug from #12 is back", "l-os", "en").stdout).toContain('"Are you working on issue #12?"');
    expect(run("The bug from #12 is still back again", "l-prompt", "none").stdout).toContain('"Are you working on issue #12?"');
    expect(run("Der Fehler aus #12 ist wieder da", "l-de", "none").stdout).toContain('"Arbeitest du an Issue #12?"');
  });

  test.each(["https://gitlab.com/a/b.git", "git@bitbucket.org:a/b.git", "https://dev.azure.com/o/p/_git/r", "/srv/git/b.git", "C:/git/b.git", "file:///srv/b.git", "../b.git"])(
    "no GitHub issue search for the remote %s", (url) => {
      remote(url);
      expect(run("dark mode toggle settings", "r-other").stdout).toBe("");
    });

  test.each(["https://github.com/a/b.git", "git@github.com:a/b.git", "github-work:a/b.git", "https://github.acme.example/a/b.git"])(
    "still searches for %s", (url) => {
      remote(url);
      expect(run("dark mode toggle settings", "r-gh").stdout).toContain("match_issues");
    });
});
