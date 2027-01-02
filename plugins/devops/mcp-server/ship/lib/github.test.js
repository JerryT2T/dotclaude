import { describe, test, expect, vi, beforeEach, afterAll } from "vitest";

vi.mock("node:child_process", () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}));

import { execSync, execFileSync } from "node:child_process";
import { createPR, mergePR, findExistingPR, watchPRChecks, isTransientProbeError, DEFAULT_CHECKS_TIMEOUT_SEC, deleteRemoteBranch, markPRReady, readPRForLand, landEligibility, restMode, resetRestMode, workflowRunActive } from "./github.js";

// The GraphQL (`gh pr …`) path is the default; a cloud session (CLAUDE_CODE_REMOTE) or a GraphQL 403 switches to REST (#1202).
const ENV_KEYS = ["CLAUDE_CODE_REMOTE", "DEVOPS_GH_REST"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  vi.resetAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  resetRestMode();
});
afterAll(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  resetRestMode();
});

describe("createPR", () => {
  test("parses PR number from gh stdout URL", () => {
    execFileSync.mockReturnValue("https://github.com/o/r/pull/42\n");
    const result = createPR({ title: "T", body: "B", base: "main", head: "feat/x" });
    expect(result).toEqual({ number: 42, url: "https://github.com/o/r/pull/42" });
  });

  test("an answer without a PR number: the open PR is looked up, none found is an error", () => {
    execFileSync.mockReturnValue("unexpected\n");
    expect(() => createPR({ title: "T", body: "B", base: "main", head: "feat/x" })).toThrow(/did not name the pull request/);
    execFileSync.mockImplementation((_c, a) => (a[1] === "list" ? '[{"number":7,"url":"u","isDraft":true}]' : ""));
    expect(createPR({ title: "T", body: "B", base: "main", head: "feat/x" })).toMatchObject({ number: 7, isDraft: true, existing: true });
  });

  test("passes body to gh via stdin", () => {
    execFileSync.mockReturnValue("https://github.com/o/r/pull/1");
    createPR({ title: "T", body: "BODY-VIA-STDIN", base: "main", head: "feat/x" });
    expect(execFileSync).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["pr", "create", "--body-file", "-"]),
      expect.objectContaining({ input: "BODY-VIA-STDIN" }),
    );
  });
});

// mergePR now runs every child process through execFileSync (no shell, no
// cmd.exe — #398). The call order on the happy path is:
//   1 gh pr merge · 2 gh pr view (state) · 3 git fetch · 4 git rev-parse
// `sleep` is injected as a no-op so the backoff never waits on real timers.
const noSleep = { sleep: () => {} };

/** Route execFileSync by binary + first args so tests read like the call order. */
function routeExec(routes) {
  execFileSync.mockImplementation((bin, args) => {
    const key = `${bin} ${args.slice(0, 2).join(" ")}`;
    const r = routes[key];
    if (r === undefined) throw new Error(`unexpected exec: ${key}`);
    return typeof r === "function" ? r() : r;
  });
}

describe("mergePR — success path", () => {
  test("returns { sha, verified:true } when state goes MERGED on first attempt", () => {
    routeExec({
      "gh pr merge": "",
      "gh pr view": "MERGED",
      "git fetch origin": "",
      "git rev-parse --short": "abc1234\n",
    });
    expect(mergePR(42, "main", undefined, noSleep)).toEqual({ sha: "abc1234", verified: true });
  });

  test("reports the exact merge commit oid from gh (fullSha) when it is a 40-hex sha", () => {
    const oid = "b".repeat(40);
    execFileSync.mockImplementation((bin, args) => {
      const key = `${bin} ${args.slice(0, 2).join(" ")}`;
      if (key === "gh pr view") return args.includes("mergeCommit") ? oid : "MERGED";
      if (key === "git rev-parse --short") return "bbbbbbb\n";
      return "";
    });
    expect(mergePR(42, "main", undefined, noSleep)).toEqual({ sha: "bbbbbbb", verified: true, fullSha: oid });
  });

  test("pins the merge to the tested head", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    mergePR(42, "main", undefined, { ...noSleep, headSha: "c".repeat(40) });
    const args = execFileSync.mock.calls[0][1];
    expect(args[args.indexOf("--match-head-commit") + 1]).toBe("c".repeat(40));
  });

  test("a given commit text goes with a squash, never with a rebase", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    const text = { subject: "feat: x (#42)", body: "Locally-Green=t" };
    mergePR(42, "main", undefined, { ...noSleep, text });
    expect(execFileSync.mock.calls[0][1]).toEqual(expect.arrayContaining(["--subject", text.subject, "--body", text.body]));
    execFileSync.mockClear();
    mergePR(42, "main", undefined, { ...noSleep, text, strategy: "rebase" });
    expect(execFileSync.mock.calls[0][1]).not.toContain("--subject");
  });

  test("includes --delete-branch by default", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    mergePR(42, "main", undefined, noSleep);
    expect(execFileSync).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["pr", "merge", "42", "--squash", "--admin", "--delete-branch"]),
      expect.any(Object),
    );
  });

  test("with the merged head known gh deletes nothing itself; the delete is pinned to that head", () => {
    const sha = "c".repeat(40);
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n", "git ls-remote origin": `${sha}\trefs/heads/feat/x\n`, "git push --no-verify": "", "git update-ref": "" });
    expect(mergePR(42, "main", undefined, { ...noSleep, headSha: sha, headBranch: "feat/x" }).warning).toBeUndefined();
    expect(execFileSync.mock.calls[0][1]).not.toContain("--delete-branch");
    expect(execFileSync).toHaveBeenCalledWith("git", expect.arrayContaining([`--force-with-lease=refs/heads/feat/x:${sha}`, "--delete", "refs/heads/feat/x"]), expect.any(Object));
  });

  test("skips --delete-branch when skipDeleteBranch flag set", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    mergePR(42, "main", undefined, { skipDeleteBranch: true, ...noSleep });
    const mergeCall = execFileSync.mock.calls[0][1];
    expect(mergeCall).not.toContain("--delete-branch");
  });

  test("supports merge strategy override", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    mergePR(42, "main", undefined, { strategy: "merge", ...noSleep });
    expect(execFileSync.mock.calls[0][1]).toContain("--merge");
  });

  test("never spawns a shell — no execSync in the merge path (#398)", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "MERGED", "git fetch origin": "", "git rev-parse --short": "abc\n" });
    mergePR(42, "main", undefined, noSleep);
    expect(execSync).not.toHaveBeenCalled();
  });
});

describe("mergePR — merged, but a follow-up read failed (#398)", () => {
  // The ETIMEDOUT class: the merge landed, then a later child process timed
  // out. The old code threw here and the ship read as failed with no merge
  // state; the contract now is "report, never throw, once the merge landed".
  test("post-merge fetch timing out returns sha:null + warning instead of throwing", () => {
    routeExec({
      "gh pr merge": "",
      "gh pr view": "MERGED",
      "git fetch origin": () => { const e = new Error("spawnSync git ETIMEDOUT"); e.code = "ETIMEDOUT"; throw e; },
    });
    const r = mergePR(42, "main", undefined, noSleep);
    expect(r.sha).toBeNull();
    expect(r.verified).toBe(true);
    expect(r.warning).toMatch(/merged, but origin\/main could not be fetched/);
    expect(r.warning).toMatch(/ETIMEDOUT/);
    // fetch is retried before giving up
    const fetches = execFileSync.mock.calls.filter((c) => c[0] === "git" && c[1][0] === "fetch");
    expect(fetches.length).toBe(3);
  });

  test("merge command exit 0 + every state read throwing → verified:false with sanitized warning, no throw", () => {
    routeExec({
      "gh pr merge": "",
      "gh pr view": () => { const err = new Error("net"); err.stderr = Buffer.from(String.fromCharCode(27) + "[31mconnection refused" + String.fromCharCode(27) + "[0m"); throw err; },
      "git fetch origin": "",
      "git rev-parse --short": "abc1234\n",
    });
    const r = mergePR(42, "main", undefined, noSleep);
    expect(r).toMatchObject({ sha: "abc1234", verified: false });
    expect(r.warning).toMatch(/could not be verified after 3 attempts/);
    expect(r.warning).toContain("connection refused");
    expect(r.warning).not.toContain(String.fromCharCode(27));
  });

  test("merge command throws (client-side timeout) but the PR reads MERGED → treated as merged with warning", () => {
    routeExec({
      "gh pr merge": () => { const e = new Error("spawnSync gh ETIMEDOUT"); throw e; },
      "gh pr view": "MERGED",
      "git fetch origin": "",
      "git rev-parse --short": "abc1234\n",
    });
    const r = mergePR(42, "main", undefined, noSleep);
    expect(r).toMatchObject({ sha: "abc1234", verified: true });
    expect(r.warning).toMatch(/gh pr merge reported an error .* but the PR is in MERGED state/);
  });

  test("caps a state-read error to 500 chars in the warning", () => {
    routeExec({
      "gh pr merge": "",
      "gh pr view": () => { const err = new Error("e"); err.stderr = Buffer.from("x".repeat(2000)); throw err; },
      "git fetch origin": "",
      "git rev-parse --short": "abc\n",
    });
    const r = mergePR(42, "main", undefined, noSleep);
    const m = r.warning.match(/last error: (x+)/);
    expect(m).toBeTruthy();
    expect(m[1].length).toBeLessThanOrEqual(500);
  });
});

describe("mergePR — genuinely not merged still throws", () => {
  test("throws on non-MERGED state without exception (e.g. CLOSED)", () => {
    routeExec({ "gh pr merge": "", "gh pr view": "CLOSED" });
    expect(() => mergePR(42, "main", undefined, noSleep)).toThrow(/CLOSED/);
  });

  test("merge command fails AND state is not MERGED → throws with both errors", () => {
    routeExec({
      "gh pr merge": () => { const e = new Error("merge failed"); e.stderr = Buffer.from("not mergeable"); throw e; },
      "gh pr view": "OPEN",
    });
    expect(() => mergePR(42, "main", undefined, noSleep)).toThrow(/merge failed: not mergeable.*state: "OPEN"/);
  });

  test("merge command fails AND state unreadable → throws (nothing proves a merge)", () => {
    routeExec({
      "gh pr merge": () => { throw new Error("boom"); },
      "gh pr view": () => { throw new Error("net"); },
    });
    expect(() => mergePR(42, "main", undefined, noSleep)).toThrow(/merge failed: boom/);
  });
});

describe("draft PRs", () => {
  test("createPR draft:true adds --draft; default does not", () => {
    execFileSync.mockReturnValue("https://github.com/o/r/pull/5");
    createPR({ title: "T", body: "B", base: "main", head: "f", draft: true });
    expect(execFileSync.mock.calls[0][1]).toContain("--draft");
    createPR({ title: "T", body: "B", base: "main", head: "f" });
    expect(execFileSync.mock.calls[1][1]).not.toContain("--draft");
  });

  test("findExistingPR reports isDraft", () => {
    execFileSync.mockReturnValue(JSON.stringify([{ number: 7, url: "u", mergeable: "UNKNOWN", isDraft: true }]));
    expect(findExistingPR({ base: "main", head: "f" }).isDraft).toBe(true);
  });

  test("markPRReady runs gh pr ready, then edits title/body via stdin", () => {
    execFileSync.mockReturnValue("");
    expect(markPRReady(7, { title: "NEW", body: "BODY" }, { cwd: "/r" })).toEqual({ ok: true });
    expect(execFileSync.mock.calls[0][1]).toEqual(["pr", "ready", "7"]);
    expect(execFileSync.mock.calls[1][1]).toEqual(["pr", "edit", "7", "--title", "NEW", "--body-file", "-"]);
    expect(execFileSync.mock.calls[1][2].input).toBe("BODY");
  });

  test("markPRReady never throws: ready failure and edit failure are reported", () => {
    execFileSync.mockImplementationOnce(() => { throw new Error("no gh"); });
    expect(markPRReady(7, {}, {})).toEqual({ ok: false, error: "no gh" });
    execFileSync.mockReturnValueOnce("").mockImplementationOnce(() => { throw new Error("edit boom"); });
    expect(markPRReady(7, { title: "T" }, {})).toEqual({ ok: true, editError: "edit boom" });
  });
});

describe("findExistingPR", () => {
  test("returns null when no PR matches", () => {
    execFileSync.mockReturnValue("[]");
    expect(findExistingPR({ base: "main", head: "feat/x" })).toBeNull();
  });

  test("returns first PR with mergeable state when found", () => {
    execFileSync.mockReturnValue(JSON.stringify([
      { number: 7, url: "u", mergeable: "MERGEABLE" },
    ]));
    expect(findExistingPR({ base: "main", head: "feat/x" })).toEqual({
      number: 7, url: "u", mergeable: "MERGEABLE", isDraft: false,
    });
  });

  test("defaults mergeable to UNKNOWN when missing", () => {
    execFileSync.mockReturnValue(JSON.stringify([{ number: 7, url: "u" }]));
    expect(findExistingPR({ base: "main", head: "feat/x" }).mergeable).toBe("UNKNOWN");
  });

  test("swallows network errors and returns null", () => {
    execFileSync.mockImplementation(() => { throw new Error("net"); });
    expect(findExistingPR({ base: "main", head: "feat/x" })).toBeNull();
  });
});

describe("watchPRChecks", () => {
  test("an answer that is no JSON is unknown, not \"no checks\"", () => {
    execFileSync.mockReturnValue("<html>");
    expect(watchPRChecks(42, undefined, { noChecksGraceMs: 0, sleep: () => {} }).status).toBe("probe-error");
  });

  test("returns no-checks when gh reports no checks configured", () => {
    execFileSync.mockImplementation(() => {
      const err = new Error("no checks");
      err.stderr = Buffer.from("no checks reported on the 'feat/x' branch");
      throw err;
    });
    // noChecksGraceMs: 0 — skip the #508 grace window so this stays an
    // immediate-verdict test; the grace window itself is covered below.
    const result = watchPRChecks(42, undefined, { noChecksGraceMs: 0 });
    expect(result.status).toBe("no-checks");
    expect(result.checks).toEqual([]);
    expect(result.noChecksReason).toBeUndefined();
  });

  test("returns no-checks when initial probe returns empty array", () => {
    execFileSync.mockReturnValueOnce("[]");
    const result = watchPRChecks(42, undefined, { noChecksGraceMs: 0 });
    expect(result.status).toBe("no-checks");
  });

  // #508 — ship_release pushes its own release commit right before this gate,
  // so external status providers (Vercel etc.) routinely register seconds
  // AFTER the initial probe. A single probe cannot tell that apart from "no
  // CI configured at all"; the grace window rides it out before deciding.
  describe("no-checks grace window (#508)", () => {
    test("first probe reports no checks, a later probe lists checks -> resolved by polling, never no-checks", () => {
      const checksJson = JSON.stringify([{ bucket: "pass", state: "SUCCESS", name: "build", workflow: "CI" }]);
      let plainProbeCalls = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (bin === "gh" && args[0] === "pr" && args[1] === "view") {
          // hadRecentChecks: no readable PR commit history -> assume no signal.
          throw new Error("not found");
        }
        if (bin === "gh" && args[0] === "pr" && args[1] === "checks" && args.includes("--watch")) {
          return ""; // watch exits cleanly
        }
        if (bin === "gh" && args[0] === "pr" && args[1] === "checks") {
          plainProbeCalls++;
          if (plainProbeCalls === 1) {
            const err = new Error("no checks");
            err.stderr = Buffer.from("no checks reported on the 'feat/x' branch");
            throw err;
          }
          return checksJson;
        }
        throw new Error(`unexpected exec: ${bin} ${args.join(" ")}`);
      });

      const result = watchPRChecks(42, undefined, {
        noChecksGraceMs: 50,
        noChecksGraceIntervalMs: 10,
        sleep: () => {},
      });

      expect(result.status).not.toBe("no-checks");
      expect(["passed", "failed"]).toContain(result.status);
      expect(plainProbeCalls).toBeGreaterThanOrEqual(2);
    });

    test("the grace wait runs against the same budget as the check wait (AUD-C045)", () => {
      const pending = JSON.stringify([{ bucket: "pending", state: "IN_PROGRESS", name: "build", workflow: "CI" }]);
      let clock = 0;
      let probes = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (args[1] === "view") throw new Error("not found");
        probes++;
        if (probes <= 3) {
          const err = new Error("no checks");
          err.stderr = Buffer.from("no checks reported");
          throw err;
        }
        return pending;
      });
      const result = watchPRChecks(42, undefined, {
        timeoutSec: 600,
        noChecksGraceMs: 120_000,
        noChecksGraceIntervalMs: 40_000,
        sleep: (ms) => { clock += ms; },
        now: () => clock,
      });
      // three 40 s grace sleeps, then 480 s of polling: 600 s in total, never 720 s
      expect(result.status).toBe("timeout");
      expect(clock).toBe(600_000);
    });

    test("concludes no-checks with a noChecksReason after the grace window elapses with nothing appearing", () => {
      execFileSync.mockImplementation((bin, args) => {
        if (bin === "gh" && args[0] === "pr" && args[1] === "view") {
          throw new Error("not found"); // no history signal
        }
        const err = new Error("no checks");
        err.stderr = Buffer.from("no checks reported on the 'feat/x' branch");
        throw err;
      });
      let elapsed = 0;
      const result = watchPRChecks(42, undefined, {
        noChecksGraceMs: 30,
        noChecksGraceIntervalMs: 10,
        sleep: (ms) => { elapsed += ms; },
        now: () => elapsed,
      });
      expect(result.status).toBe("no-checks");
      expect(result.checks).toEqual([]);
      expect(result.noChecksReason).toMatch(/No CI checks reported within/);
    });

    test("the window ends while GitHub only answers 504: probe-error, never a silent no-checks", () => {
      let probes = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (bin === "gh" && args[0] === "pr" && args[1] === "view") throw new Error("not found"); // no history signal
        probes++;
        const err = new Error(probes === 1 ? "no checks" : "504");
        err.stderr = Buffer.from(probes === 1 ? "no checks reported on the 'feat/x' branch" : "HTTP 504: 504 Gateway Timeout");
        if (probes > 1) err.status = 1;
        throw err;
      });
      let elapsed = 0;
      const result = watchPRChecks(42, undefined, {
        noChecksGraceMs: 30,
        noChecksGraceIntervalMs: 10,
        sleep: (ms) => { elapsed += ms; },
        now: () => elapsed,
      });
      expect(result.status).toBe("probe-error");
      expect(result.error).toMatch(/504/);
      expect(result.error).toMatch(/without a successful probe/);
    });

    test("an outage in the middle of the window is ridden out: the last probe answers, so no-checks holds", () => {
      let probes = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (bin === "gh" && args[0] === "pr" && args[1] === "view") throw new Error("not found");
        probes++;
        const outage = probes === 2;
        const err = new Error(outage ? "504" : "no checks");
        err.stderr = Buffer.from(outage ? "HTTP 504: 504 Gateway Timeout" : "no checks reported on the 'feat/x' branch");
        if (outage) err.status = 1;
        throw err;
      });
      let elapsed = 0;
      const result = watchPRChecks(42, undefined, {
        noChecksGraceMs: 30,
        noChecksGraceIntervalMs: 10,
        sleep: (ms) => { elapsed += ms; },
        now: () => elapsed,
      });
      expect(result.status).toBe("no-checks");
    });

    test("waits up to the full checks timeout when an earlier commit on the PR carried checks", () => {
      const priorChecksCount = 2;
      let plainProbeCalls = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (bin === "gh" && args[0] === "pr" && args[1] === "view") {
          return JSON.stringify({ commits: [{ oid: "aaa" }, { oid: "bbb" }] });
        }
        if (bin === "gh" && args[0] === "api" && args[1].includes("/check-runs")) {
          return String(priorChecksCount);
        }
        if (bin === "gh" && args[0] === "pr" && args[1] === "checks") {
          plainProbeCalls++;
          const err = new Error("no checks");
          err.stderr = Buffer.from("no checks reported on the 'feat/x' branch");
          throw err;
        }
        throw new Error(`unexpected exec: ${bin} ${args.join(" ")}`);
      });
      let elapsed = 0;
      const result = watchPRChecks(42, undefined, {
        timeoutSec: 1, // full-timeout budget still bounded — kept tiny for the test
        noChecksGraceMs: 10,
        noChecksGraceIntervalMs: 10,
        sleep: (ms) => { elapsed += ms; },
        now: () => elapsed,
      });
      expect(result.status).toBe("no-checks");
      expect(result.noChecksReason).toMatch(/earlier commits with CI checks/);
      // Waited close to the full timeoutSec budget (1000ms), not just the 10ms grace window.
      expect(elapsed).toBeGreaterThan(500);
    });
  });

  // The wait polls `gh pr checks --json` itself (no `gh pr checks --watch`): it keeps going
  // while checks are pending and none is red, and rides out transient probe errors.
  describe("polling loop", () => {
    const pass = (name = "build") => ({ bucket: "pass", state: "SUCCESS", name, workflow: "CI" });
    const pend = (name = "build") => ({ bucket: "pending", state: "IN_PROGRESS", name, workflow: "CI" });
    const fail = (name = "build") => ({ bucket: "fail", state: "FAILURE", name, workflow: "CI", link: "https://x/run/1" });
    const ghError = (stderr, status = 1) => () => { const e = new Error(stderr); e.status = status; e.stderr = Buffer.from(stderr); throw e; };
    /** Fake clock + a scripted sequence of probe answers (array = JSON, function = thrown); the last one repeats. */
    function script(answers) {
      let clock = 0;
      let i = 0;
      execFileSync.mockImplementation((bin, args) => {
        if (args.includes("--watch")) throw new Error("gh pr checks --watch must not be used");
        const a = answers[Math.min(i++, answers.length - 1)];
        return typeof a === "function" ? a() : JSON.stringify(a);
      });
      return { opts: (extra = {}) => ({ noChecksGraceMs: 0, sleep: (ms) => { clock += ms; }, now: () => clock, ...extra }), clock: () => clock, probes: () => i };
    }

    test("all green on the first probe -> passed, no wait", () => {
      const s = script([[pass("build"), pass("test")]]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("passed");
      expect(result.checks).toHaveLength(2);
      expect(s.clock()).toBe(0);
    });

    test("pending, then green -> passed after polling; onTick runs on every round", () => {
      const s = script([[pend()], [pend()], [pass()]]);
      const onTick = vi.fn();
      const result = watchPRChecks(42, undefined, s.opts({ intervalSec: 10, onTick }));
      expect(result.status).toBe("passed");
      expect(s.clock()).toBe(20_000);
      expect(onTick).toHaveBeenCalledTimes(2);
    });

    test("a throwing onTick never ends the wait", () => {
      const s = script([[pend()], [pass()]]);
      expect(watchPRChecks(42, undefined, s.opts({ onTick: () => { throw new Error("heartbeat failed"); } })).status).toBe("passed");
    });

    test("a red check ends the wait at once, other checks still pending (fail-fast)", () => {
      const s = script([[pend("build"), pend("test")], [fail("build"), pend("test")]]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("failed");
      expect(result.failed.map((c) => c.name)).toEqual(["build"]);
      expect(result.pending).toHaveLength(1);
      expect(result.error).toMatch(/1 check\(s\) failed/);
      expect(s.clock()).toBe(10_000);
    });

    test("keeps waiting while pending and nothing red, until the budget is spent -> timeout", () => {
      const s = script([[pend()]]);
      const result = watchPRChecks(42, undefined, s.opts({ timeoutSec: 60 }));
      expect(result.status).toBe("timeout");
      expect(result.pending).toHaveLength(1);
      expect(result.error).toMatch(/60s/);
      expect(s.clock()).toBe(60_000);
    });

    test("the default budget is 30 minutes", () => {
      const s = script([[pend()]]);
      expect(watchPRChecks(42, undefined, s.opts()).status).toBe("timeout");
      expect(s.clock()).toBe(DEFAULT_CHECKS_TIMEOUT_SEC * 1000);
      expect(DEFAULT_CHECKS_TIMEOUT_SEC).toBe(1800);
    });

    test("a 504 in the middle of the wait is ridden out, not reported as a timeout", () => {
      const s = script([[pend()], ghError("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"), ghError("HTTP 502: Bad Gateway"), [pass()]]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("passed");
      expect(result.watchWarning).toMatch(/2 probe error\(s\) ridden out/);
    });

    test("504 until the budget is spent -> timeout that names the last probe error (fail closed)", () => {
      const s = script([[pend("build"), pend("test")], ghError("HTTP 504: 504 Gateway Timeout")]);
      const result = watchPRChecks(42, undefined, s.opts({ timeoutSec: 120 }));
      expect(result.status).toBe("timeout");
      expect(result.pending).toHaveLength(2);
      expect(result.error).toMatch(/last probe error: .*504/);
    });

    test("a transient error on the very first probe is retried", () => {
      const s = script([ghError("HTTP 504: 504 Gateway Timeout"), [pass()]]);
      expect(watchPRChecks(42, undefined, s.opts()).status).toBe("passed");
      expect(s.probes()).toBe(2);
    });

    test("a transient error on every first-probe try -> probe-error after four tries", () => {
      const s = script([ghError("HTTP 503: Service Unavailable")]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("probe-error");
      expect(s.probes()).toBe(4);
    });

    test("three non-transient probe errors in a row end the wait as probe-error", () => {
      const s = script([[pend()], ghError("could not refresh token", 4)]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("probe-error");
      expect(result.error).toMatch(/could not refresh token/);
      expect(s.probes()).toBe(4);
    });

    test("an empty answer mid-wait is not 'all green': the last snapshot stands", () => {
      const s = script([[pend()], [], [pass()]]);
      const result = watchPRChecks(42, undefined, s.opts());
      expect(result.status).toBe("passed");
      expect(s.clock()).toBe(20_000);
    });
  });

  test("isTransientProbeError: 5xx, timeouts and dropped connections only", () => {
    for (const m of ["HTTP 504: 504 Gateway Timeout", "HTTP 502: Bad Gateway", "spawnSync gh ETIMEDOUT", "read ECONNRESET", "Post \"https://api.github.com/graphql\": net/http: TLS handshake timeout", "API rate limit exceeded"]) {
      expect(isTransientProbeError(m)).toBe(true);
    }
    for (const m of ["could not refresh token", "HTTP 401: Bad credentials", "HTTP 404: Not Found", "no pull requests found", ""]) {
      expect(isTransientProbeError(m)).toBe(false);
    }
  });

  test("returns probe-error when initial gh call fails for non-pending non-no-checks reason (fail-closed)", () => {
    execFileSync.mockImplementationOnce(() => {
      const e = new Error("auth lost");
      e.status = 4;
      e.stderr = Buffer.from("could not refresh token");
      throw e;
    });
    const result = watchPRChecks(42);
    expect(result.status).toBe("probe-error");
    expect(result.error).toMatch(/could not refresh token/);
  });
});

// #442 — the remote head of a worktree ship is deleted after the merge by a
// REST ref delete (no local checkout involved), falling back to git push.
describe("workflowRunActive", () => {
  test("a waiting or running run of the commit counts, a finished one and no answer do not", () => {
    const runs = (...st) => execFileSync.mockReturnValueOnce(JSON.stringify({ workflow_runs: st.map((status) => ({ status })) }));
    runs("pending");
    expect(workflowRunActive("ci-suite.yml", "abc", {})).toBe(true);
    expect(execFileSync.mock.calls[0][1].join(" ")).toContain("workflows/ci-suite.yml/runs?head_sha=abc");
    runs("completed", "in_progress");
    expect(workflowRunActive("ci-suite.yml", "abc", {})).toBe(true);
    runs("completed");
    expect(workflowRunActive("ci-suite.yml", "abc", {})).toBe(false);
    execFileSync.mockImplementationOnce(() => { throw new Error("HTTP 404"); });
    expect(workflowRunActive("ci-suite.yml", "abc", {})).toBe(false);
    expect(workflowRunActive("ci-suite.yml", "", {})).toBe(false);
  });
});

describe("deleteRemoteBranch (#442)", () => {
  test("a branch GitHub deleted itself counts as deleted, an unreadable origin does not", () => {
    const fail = (text) => () => { throw new Error(text); };
    routeExec({ "gh api -X": fail("HTTP 422: Reference does not exist"), "git push origin": fail("remote ref does not exist"), "git ls-remote origin": "" });
    expect(deleteRemoteBranch("claude/x")).toEqual({ ok: true, method: "already-gone" });
    routeExec({ "gh api -X": fail("HTTP 502"), "git push origin": fail("timeout"), "git ls-remote origin": fail("timeout") });
    expect(deleteRemoteBranch("claude/x").ok).toBe(false);
  });

  test("deletes the ref through gh api first", () => {
    routeExec({ "gh api -X": "" });
    expect(deleteRemoteBranch("claude/x")).toEqual({ ok: true, method: "gh-api" });
    expect(execFileSync).toHaveBeenCalledWith(
      "gh",
      ["api", "-X", "DELETE", "repos/{owner}/{repo}/git/refs/heads/claude/x"],
      expect.any(Object),
    );
    expect(execFileSync).toHaveBeenCalledTimes(1);
  });

  test("falls back to git push --delete when the api call fails", () => {
    routeExec({
      "gh api -X": () => { throw new Error("HTTP 422: Reference does not exist"); },
      "git push origin": "",
    });
    expect(deleteRemoteBranch("claude/x")).toEqual({ ok: true, method: "git-push" });
    expect(execFileSync).toHaveBeenCalledWith("git", ["push", "origin", "--delete", "claude/x"], expect.any(Object));
  });

  test("never throws — both paths failing yield ok:false with both reasons", () => {
    routeExec({
      "gh api -X": () => { throw new Error("HTTP 403"); },
      "git push origin": () => { throw new Error("remote: permission denied"); },
    });
    const r = deleteRemoteBranch("claude/x");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/gh api: .*HTTP 403/);
    expect(r.error).toMatch(/git push --delete: .*permission denied/);
  });
});

describe("deleteRemoteBranch — URL-encodes the ref path", () => {
  test("'#' and spaces in a branch name cannot truncate or corrupt the REST path", () => {
    execFileSync.mockReturnValue("");
    deleteRemoteBranch("claude/issue#42 x", {});
    const args = execFileSync.mock.calls[0][1];
    expect(args[args.length - 1]).toBe("repos/{owner}/{repo}/git/refs/heads/claude/issue%2342%20x");
  });
});

describe("readPRForLand / landEligibility (#955)", () => {
  const green = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", context: "ci", state: "SUCCESS" }];
  const pr = (over = {}) => ({ author: "app/dependabot", isDraft: false, mergeable: "MERGEABLE", state: "OPEN", statusCheckRollup: green, ...over });

  test("reads and normalises the gh JSON", () => {
    execFileSync.mockReturnValue(JSON.stringify({ author: { login: "app/dependabot" }, isDraft: false, mergeable: "MERGEABLE", statusCheckRollup: green, headRefName: "dependabot/npm/x", headRefOid: "abc", baseRefName: "main", state: "OPEN" }));
    const r = readPRForLand(37, { cwd: "/r" });
    expect(r).toMatchObject({ author: "app/dependabot", headRefName: "dependabot/npm/x", headSha: "abc", baseRefName: "main" });
    expect(execFileSync.mock.calls[0][1]).toEqual(expect.arrayContaining(["pr", "view", "37", "--json"]));
  });

  test("green Dependabot PR is eligible (both author spellings)", () => {
    expect(landEligibility(pr())).toEqual({ ok: true });
    expect(landEligibility(pr({ author: "dependabot[bot]" }))).toEqual({ ok: true });
  });

  test.each([
    ["human author", { author: "octocat" }, /not Dependabot/],
    ["draft", { isDraft: true }, /draft/],
    ["conflicting", { mergeable: "CONFLICTING" }, /not mergeable/],
    ["closed", { state: "CLOSED" }, /CLOSED/],
    ["no checks", { statusCheckRollup: [] }, /no checks/],
    ["pending check", { statusCheckRollup: [{ name: "t", status: "IN_PROGRESS", conclusion: "" }] }, /not green: t/],
    ["failed check", { statusCheckRollup: [{ name: "t", status: "COMPLETED", conclusion: "FAILURE" }] }, /not green: t/],
    ["failed status", { statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }] }, /not green: ci/],
  ])("refuses: %s", (_n, over, re) => {
    const v = landEligibility(pr(over));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(re);
  });
});

// #1136: a backlog batch asked for a rebase merge, but the branch carried a
// merge commit of origin/main — GitHub refused, the ship stopped with
// release-failed and had to be re-called with squash by hand.
// #1155: the per-issue commits must survive that refusal — the retry is a merge
// commit, squash only when the repository forbids merge commits.
describe("mergePR — rebase refused falls back to a merge commit, then squash", () => {
  const strategies = () => execFileSync.mock.calls
    .filter(([b, a]) => b === "gh" && a[0] === "pr" && a[1] === "merge")
    .map(([, a]) => a.find((x) => /^--(rebase|squash|merge)$/.test(x)));

  test("a 'can't be rebased' refusal retries once with --merge and reports the fallback", () => {
    let merges = 0;
    execFileSync.mockImplementation((bin, args) => {
      const key = `${bin} ${args.slice(0, 2).join(" ")}`;
      if (key === "gh pr merge") {
        merges++;
        if (args.includes("--rebase")) throw new Error("GraphQL: This branch can't be rebased (mergePullRequest)");
        return "";
      }
      if (key === "gh pr view") return merges >= 2 ? "MERGED" : "OPEN";
      if (key === "git rev-parse --short") return "abc1234\n";
      return "";
    });
    const r = mergePR(42, "main", undefined, { ...noSleep, strategy: "rebase" });
    expect(r.sha).toBe("abc1234");
    expect(r.strategyFallback).toEqual(expect.objectContaining({ from: "rebase", to: "merge" }));
    expect(strategies()).toEqual(["--rebase", "--merge"]);
  });

  test("a repository without merge commits lands the refused rebase as a squash", () => {
    let merges = 0;
    execFileSync.mockImplementation((bin, args) => {
      const key = `${bin} ${args.slice(0, 2).join(" ")}`;
      if (key === "gh pr merge") {
        merges++;
        if (args.includes("--rebase")) throw new Error("GraphQL: This branch can't be rebased (mergePullRequest)");
        if (args.includes("--merge")) throw new Error("GraphQL: Merge commits are not allowed on this repository. (mergePullRequest)");
        return "";
      }
      if (key === "gh pr view") return merges >= 3 ? "MERGED" : "OPEN";
      if (key === "git rev-parse --short") return "abc1234\n";
      return "";
    });
    const r = mergePR(42, "main", undefined, { ...noSleep, strategy: "rebase" });
    expect(r.strategyFallback).toEqual(expect.objectContaining({ from: "rebase", to: "squash" }));
    expect(strategies()).toEqual(["--rebase", "--merge", "--squash"]);
  });

  test("any other rebase failure is not retried", () => {
    execFileSync.mockImplementation((bin, args) => {
      const key = `${bin} ${args.slice(0, 2).join(" ")}`;
      if (key === "gh pr merge") throw new Error("Pull request is not mergeable");
      if (key === "gh pr view") return "OPEN";
      return "";
    });
    expect(() => mergePR(42, "main", undefined, { ...noSleep, strategy: "rebase" })).toThrow(/not mergeable/);
    expect(execFileSync.mock.calls.filter(([b, a]) => b === "gh" && a[1] === "merge")).toHaveLength(1);
  });
});

// #1202: cloud sessions block GraphQL (every `gh pr …`). PR, merge and checks go through `gh api` REST.
describe("REST path when GraphQL is blocked (#1202)", () => {
  const GRAPHQL_403 = Object.assign(new Error("Command failed"), { stderr: "HTTP 403: GitHub GraphQL is not available from Claude Code sessions; use the REST API" });
  /** gh api calls by method + endpoint; everything else by binary + first two args. */
  function routeApi(api, other = {}) {
    const calls = [];
    execFileSync.mockImplementation((bin, args, o) => {
      if (bin === "gh" && args[0] === "api") {
        const method = args[args.indexOf("-X") + 1];
        const endpoint = args[args.indexOf("-X") + 2];
        calls.push({ method, endpoint, body: o && o.input ? JSON.parse(o.input) : undefined });
        for (const [k, v] of Object.entries(api)) {
          const [m, re] = k.split(" ");
          if (m === method && new RegExp(re).test(endpoint)) return typeof v === "function" ? v() : JSON.stringify(v);
        }
        throw new Error(`unexpected api: ${method} ${endpoint}`);
      }
      const key = `${bin} ${args.slice(0, 2).join(" ")}`;
      const r = other[key];
      if (r === undefined) throw new Error(`unexpected exec: ${key}`);
      return typeof r === "function" ? r() : r;
    });
    return calls;
  }

  test("a GraphQL 403 on gh pr create switches to REST for the rest of the process", () => {
    const calls = routeApi({ "POST pulls$": { number: 7, html_url: "https://github.com/o/r/pull/7" } }, { "gh pr create": () => { throw GRAPHQL_403; } });
    expect(restMode()).toBe(false);
    expect(createPR({ title: "T", body: "B", base: "main", head: "feat/x" })).toEqual({ number: 7, url: "https://github.com/o/r/pull/7" });
    expect(calls[0]).toMatchObject({ method: "POST", body: { title: "T", body: "B", base: "main", head: "feat/x", draft: false } });
    expect(restMode()).toBe(true);
  });

  test("cloud session: an already open PR is found over REST, merged with PUT …/merge, merged:true, no GraphQL call", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    let merged = false;
    const calls = routeApi({
      "GET pulls\\?state=open": [{ number: 9, html_url: "https://github.com/o/r/pull/9", draft: false }],
      "PUT pulls/9/merge$": () => { merged = true; return JSON.stringify({ merged: true, sha: "a".repeat(40) }); },
      "GET pulls/9$": () => JSON.stringify(merged ? { state: "closed", merged: true, merge_commit_sha: "b".repeat(40) } : { state: "open", mergeable: true, draft: false }),
      "DELETE git/refs/heads/feat/x$": "",
    }, { "git fetch origin": "", "git rev-parse --short": "abc1234\n" });
    const existing = findExistingPR({ base: "main", head: "feat/x" });
    expect(existing).toEqual({ number: 9, url: "https://github.com/o/r/pull/9", mergeable: "MERGEABLE", isDraft: false });
    expect(calls[0].endpoint).toMatch(/head=\{owner\}:feat%2Fx&base=main/);
    const r = mergePR(9, "main", {}, { strategy: "squash", headBranch: "feat/x", sleep: () => {} });
    expect(r).toMatchObject({ verified: true, sha: "abc1234", fullSha: "b".repeat(40) });
    expect(calls.find((c) => c.method === "PUT").body).toEqual({ merge_method: "squash" });
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(execFileSync.mock.calls.some(([bin, args]) => bin === "gh" && args[0] === "pr")).toBe(false);
  });

  test("a REST merge GitHub refuses throws (not merged)", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    routeApi({
      "PUT pulls/3/merge$": () => { throw Object.assign(new Error("fail"), { stderr: "HTTP 405: Pull Request is not mergeable" }); },
      "GET pulls/3$": { state: "open" },
    });
    expect(() => mergePR(3, "main", {}, { sleep: () => {} })).toThrow(/merge failed: HTTP 405/);
  });

  test("checks over REST: pending → poll → passed; a failed run fails fast; none → no-checks", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    let round = 0;
    routeApi({
      "GET pulls/5$": { head: { sha: "c".repeat(40) } },
      "GET check-runs": () => JSON.stringify({ check_runs: [{ name: "test", status: round++ === 0 ? "in_progress" : "completed", conclusion: "success", app: { name: "GitHub Actions" } }] }),
      "GET /status\\?": { statuses: [] },
    });
    let t = 0;
    const r = watchPRChecks(5, {}, { timeoutSec: 600, intervalSec: 1, noChecksGraceMs: 0, sleep: (ms) => { t += ms; }, now: () => t });
    expect(r.status).toBe("passed");
    expect(r.checks[0]).toMatchObject({ name: "test", bucket: "pass" });

    routeApi({
      "GET pulls/5$": { head: { sha: "c".repeat(40) } },
      "GET check-runs": { check_runs: [{ name: "lint", status: "completed", conclusion: "failure" }, { name: "e2e", status: "queued" }] },
      "GET /status\\?": { statuses: [{ context: "vercel", state: "success" }] },
    });
    const f = watchPRChecks(5, {}, { noChecksGraceMs: 0, sleep: () => {}, now: () => 0 });
    expect(f.status).toBe("failed");
    expect(f.failed.map((c) => c.name)).toEqual(["lint"]);

    routeApi({ "GET pulls/5$": { head: { sha: "c".repeat(40) } }, "GET check-runs": { check_runs: [] }, "GET /status\\?": { statuses: [] } });
    expect(watchPRChecks(5, {}, { noChecksGraceMs: 0, sleep: () => {}, now: () => 0 }).status).toBe("no-checks");
  });

  test("markPRReady over REST: the cloud ready_for_review route for a draft, then PATCH title/body", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    const calls = routeApi({ "GET pulls/4$": { draft: true }, "POST pulls/4/ccr/ready_for_review$": "", "PATCH pulls/4$": {} });
    expect(markPRReady(4, { title: "T", body: "B" })).toEqual({ ok: true });
    expect(calls.map((c) => `${c.method} ${c.endpoint.replace("repos/{owner}/{repo}/", "")}`)).toEqual(["GET pulls/4", "POST pulls/4/ccr/ready_for_review", "PATCH pulls/4"]);
    expect(calls[2].body).toEqual({ title: "T", body: "B" });
  });
});
