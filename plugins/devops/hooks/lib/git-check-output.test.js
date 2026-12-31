import { describe, test, expect } from "vitest";
import { compose } from "./git-check-output.js";

const CWD = "/repo";

function issue(type, count, label) {
  return { type, count, label };
}

function currentRepo(...issues) {
  return { label: "current repo", dir: CWD, issues };
}

function otherRepo(label, ...issues) {
  return { label, dir: `/other/${label}`, issues };
}

const onMain = { type: "on-main-no-worktree", branch: "main", severity: "high" };
const detached = { type: "detached-no-worktree", branch: "detached HEAD", severity: "high" };
const featureNoWorktree = { type: "no-worktree", branch: "feat/x", severity: "low" };

const text = (lines) => lines.join("\n");

// ---------------------------------------------------------------------------
// Silence invariant — the hook must stay quiet on a clean workspace
// ---------------------------------------------------------------------------

describe("silence", () => {
  test("returns [] when there is nothing to report", () => {
    expect(compose({ dirty: [], workspace: null, staleNote: null, cwd: CWD })).toEqual([]);
    expect(compose({ cwd: CWD })).toEqual([]);
    expect(compose()).toEqual([]);
  });

  test("returns [] when dirty entries carry only unrenderable issue types", () => {
    const out = compose({
      dirty: [currentRepo(issue("something-else", 1, "1 whatever"))],
      cwd: CWD,
    });
    expect(out).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #268 regression — findings must never be coupled to the ask
// ---------------------------------------------------------------------------

describe("#268 — findings survive a session that never asks", () => {
  test("current-repo unpushed/stash findings are rendered even though a workspace issue is present", () => {
    const out = text(compose({
      dirty: [currentRepo(
        issue("unpushed", 13, "13 unpushed commit(s)"),
        issue("stash", 7, "7 stash entries"),
      )],
      workspace: onMain,
      cwd: CWD,
    }));

    // The exact findings from the issue report must be present as their own lines,
    // not merely summarised inside the ask block.
    expect(out).toContain("- 13 unpushed commit(s) → run `/do-ship` to commit, push & create PR");
    expect(out).toContain("- 7 stash entries → review with `git stash list`");
    expect(out).toContain("**current repo**");
  });

  test("uncommitted findings are not suppressed by a workspace issue either", () => {
    const out = text(compose({
      dirty: [currentRepo(issue("uncommitted", 4, "4 uncommitted file(s)"))],
      workspace: onMain,
      cwd: CWD,
    }));
    expect(out).toContain("- 4 uncommitted file(s) → run `/do-ship` to commit, push & create PR");
  });

  test("the directive demands the findings be restated in the final message", () => {
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 2, "2 unpushed commit(s)"))],
      workspace: onMain,
      cwd: CWD,
    });
    expect(out[0]).toContain("restate the findings below verbatim in your final message");
    // Names the landing zone: prose before the card is allowed, after it is not.
    expect(out[0]).toContain("before any completion card");
    expect(out[0]).toContain("scheduled, cron or headless run");
  });

  test("the report directive is present without a workspace issue too", () => {
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 2, "2 unpushed commit(s)"))],
      workspace: null,
      cwd: CWD,
    });
    expect(out[0]).toContain("Stale changes found at session start");
    expect(out[0]).toContain("restate these findings verbatim in your final message");
    expect(out[0]).toContain("before any completion card");
  });

  test("findings the turn resolved (a ship landed them) are dropped, not restated", () => {
    for (const workspace of [onMain, null]) {
      const out = compose({
        dirty: [currentRepo(issue("uncommitted", 4, "4 uncommitted file(s)"))],
        workspace,
        cwd: CWD,
      });
      expect(out[0]).toContain("Restate only findings that still hold");
      expect(out[0]).toContain("/do-ship landed the changes");
      expect(out[0]).toContain('no "outdated" note');
    }
  });

  test("no input combination drops a current-repo finding — full rendered line, in the repo block", () => {
    const cases = [
      [issue("uncommitted", 1, "1 uncommitted file(s)"), "- 1 uncommitted file(s) → run `/do-ship` to commit, push & create PR"],
      [issue("unpushed", 1, "1 unpushed commit(s)"), "- 1 unpushed commit(s) → run `/do-ship` to commit, push & create PR"],
      [issue("stash", 1, "1 stash entry"), "- 1 stash entry → review with `git stash list`, then `git stash pop` or `git stash drop`"],
    ];
    for (const workspace of [null, onMain, detached, featureNoWorktree]) {
      for (const [i, rendered] of cases) {
        const out = compose({ dirty: [currentRepo(i)], workspace, cwd: CWD });
        const label = `type=${i.type} workspace=${workspace ? workspace.type : "none"}`;
        // The line must exist as its OWN line — an aggregate summary elsewhere
        // (the old `- Pending: …` line) must not be able to satisfy this.
        expect(out, label).toContain(rendered);
        // …and it must sit inside the current-repo findings block, immediately
        // after its header, not folded into the ask block.
        const blockIdx = out.findIndex((l) => /^\*\*(devops: )?current repo\*\*$/.test(l));
        expect(blockIdx, label).toBeGreaterThan(-1);
        expect(out[blockIdx + 1], label).toBe(rendered);
      }
    }
  });

  test("findings block precedes the ask block", () => {
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 3, "3 unpushed commit(s)"))],
      workspace: onMain,
      cwd: CWD,
    });
    const findingsIdx = out.indexOf("**current repo**");
    const askIdx = out.findIndex(l => l.startsWith("Call AskUserQuestion"));
    expect(findingsIdx).toBeGreaterThan(-1);
    expect(askIdx).toBeGreaterThan(findingsIdx);
  });
});

// ---------------------------------------------------------------------------
// Interactive behaviour is preserved
// ---------------------------------------------------------------------------

describe("ask block", () => {
  const pending = () => [currentRepo(issue("uncommitted", 2, "2 uncommitted file(s)"))];

  test("keeps the FIRST-action AskUserQuestion mandate verbatim", () => {
    const out = text(compose({ dirty: pending(), workspace: onMain, cwd: CWD }));
    expect(out).toContain("Call AskUserQuestion as the FIRST action of this turn.");
  });

  test("the ask mandate is stated in the very first line, ahead of the report obligation", () => {
    // Regression guard: demoting the mandate below the findings lets an
    // assistant that reads only the opening sentence treat "report it" as a
    // sufficient substitute for asking.
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))],
      workspace: onMain,
      cwd: CWD,
    });
    expect(out[0]).toContain("call AskUserQuestion as the FIRST action of this turn");
    expect(out[0].indexOf("AskUserQuestion"))
      .toBeLessThan(out[0].indexOf("final message"));
  });

  test("every workspace type asks when the checkout holds pending work", () => {
    for (const workspace of [onMain, detached, featureNoWorktree]) {
      const out = text(compose({ dirty: pending(), workspace, cwd: CWD }));
      expect(out, workspace.type).toContain("Call AskUserQuestion as the FIRST action of this turn.");
      expect(out, workspace.type).toContain("Resolution per option:");
    }
  });

  test("unpushed commits count as pending work too", () => {
    const out = text(compose({ dirty: [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))], workspace: onMain, cwd: CWD }));
    expect(out).toContain("Call AskUserQuestion as the FIRST action of this turn.");
  });

  test("on main with pending changes: own worktree first, changes left alone, no stash take-along", () => {
    const out = text(compose({ dirty: pending(), workspace: onMain, cwd: CWD }));
    expect(out).toContain("Neue Arbeit im eigenen Worktree, Changes hier unangetastet lassen (recommended)");
    expect(out).toContain("Erst aktuelle Changes shippen (commit + push), dann Worktree anlegen");
    expect(out).toContain("Hier bleiben (bypass: DEVOPS_ALLOW_MAIN=1");
    expect(out).toContain("Own worktree: Call the EnterWorktree tool");
    expect(out).toContain("they may be another session's");
    expect(out).toContain("Ship-first: invoke /do-ship");
    expect(out).toContain("Stay: the user adds env `DEVOPS_ALLOW_MAIN=1` to the project's `.claude/settings.local.json`");
    expect(out).toContain("never set it yourself");
    expect(out).not.toContain("git stash");
    expect(out).not.toContain("git worktree add ../");
    expect(out).not.toContain("cd there");
  });

  test("feature branch in the root with pending changes: continuing it is the default", () => {
    const out = text(compose({ dirty: pending(), workspace: featureNoWorktree, cwd: CWD }));
    expect(out).toContain("Am Branch `feat/x` hier weiterarbeiten (recommended)");
    expect(out).toContain("Neue Arbeit im eigenen Worktree, Changes hier unangetastet lassen");
    expect(out).toContain("Continue here:");
    expect(out).not.toContain("DEVOPS_ALLOW_MAIN");
  });

  test("detached HEAD with pending changes keeps the informative stay option", () => {
    const out = text(compose({ dirty: pending(), workspace: detached, cwd: CWD }));
    expect(out).toContain("Hier bleiben (Warning bleibt informativ");
    expect(out).not.toContain("Stay: the user adds env");
  });

  test("no ask block at all when there is no workspace issue", () => {
    const out = text(compose({
      dirty: [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))],
      workspace: null,
      cwd: CWD,
    }));
    expect(out).not.toContain("AskUserQuestion");
  });
});

// ---------------------------------------------------------------------------
// Workspace rendering
// ---------------------------------------------------------------------------

describe("clean checkout — the standing rule, no question", () => {
  test("clean main checkout: EnterWorktree before the first edit, no AskUserQuestion", () => {
    const out = compose({ dirty: [], workspace: onMain, cwd: CWD });
    const t = text(out);
    expect(t).not.toContain("AskUserQuestion");
    expect(out[0]).toContain("The Rule block below is an instruction for you, not a message for the user");
    expect(out[0]).toContain("Findings listed below, if any, are for the user: show them");
    expect(t).toContain("Before the FIRST edit or commit of this session");
    expect(t).toContain("Call the EnterWorktree tool");
    expect(t).toContain("counts as the instruction to work in a worktree");
    expect(t).toContain("Read-only work (questions, reviews, analysis) needs no worktree");
    expect(t).toContain("Never switch this checkout's branch");
  });

  test("detached HEAD in the root gets the same rule", () => {
    const t = text(compose({ dirty: [], workspace: detached, cwd: CWD }));
    expect(t).not.toContain("AskUserQuestion");
    expect(t).toContain("Before the FIRST edit or commit of this session");
  });

  test("feature branch in the root: continuing allowed, new work moves (R6)", () => {
    const t = text(compose({ dirty: [], workspace: featureNoWorktree, cwd: CWD }));
    expect(t).not.toContain("AskUserQuestion");
    expect(t).toContain("Continuing that branch's work here is fine; NEW work moves into its own worktree first");
    expect(t).not.toContain("Before the FIRST edit");
  });

  test("a stash-only repo does not count as pending changes, and its finding is still owed", () => {
    const out = compose({
      dirty: [currentRepo(issue("stash", 3, "3 stash entries"))],
      workspace: onMain,
      cwd: CWD,
    });
    const t = text(out);
    expect(t).toContain("- 3 stash entries → review with `git stash list`");
    expect(t).not.toContain("AskUserQuestion");
    // #268: a finding next to the rule is still owed in the final message.
    expect(out[0]).toContain("restate them verbatim in your final message, before any completion card");
    expect(out[0]).toContain("scheduled, cron or headless run");
  });
});

describe("workspace section", () => {
  test("on-main renders the guard warning", () => {
    const out = text(compose({ dirty: [], workspace: onMain, cwd: CWD }));
    expect(out).toContain("**Workspace setup**");
    expect(out).toContain("⚠ On `main` in repo root (not in a worktree)");
    expect(out).toContain("pre.main.guard / pre.edit.branch");
  });

  test("detached HEAD renders its own warning", () => {
    const out = text(compose({ dirty: [], workspace: detached, cwd: CWD }));
    expect(out).toContain("⚠ Detached HEAD in repo root");
  });

  test("feature branch without worktree renders the mild note", () => {
    const out = text(compose({ dirty: [], workspace: featureNoWorktree, cwd: CWD }));
    expect(out).toContain("- On `feat/x` in repo root (not in a worktree)");
    expect(out).not.toContain("⚠");
  });
});

// ---------------------------------------------------------------------------
// Multi-repo + stale note
// ---------------------------------------------------------------------------

describe("other repos and stale note", () => {
  test("other repos keep their own labelled block alongside the current repo", () => {
    const out = text(compose({
      dirty: [
        currentRepo(issue("unpushed", 2, "2 unpushed commit(s)")),
        otherRepo("sidecar", issue("uncommitted", 5, "5 uncommitted file(s)")),
      ],
      workspace: onMain,
      cwd: CWD,
    }));
    expect(out).toContain("**current repo**");
    expect(out).toContain("- 2 unpushed commit(s)");
    expect(out).toContain("**sidecar**");
    expect(out).toContain("- 5 uncommitted file(s)");
  });

  test("stale note alone is emitted without any header", () => {
    const out = compose({ dirty: [], workspace: null, staleNote: "📝 README stale", cwd: CWD });
    expect(out).toEqual(["📝 README stale"]);
  });

  test("stale note is appended after findings", () => {
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))],
      workspace: null,
      staleNote: "📝 README stale",
      cwd: CWD,
    });
    expect(out[out.length - 1]).toBe("📝 README stale");
    expect(text(out)).toContain("- 1 unpushed commit(s)");
  });

  test("stale note comes last, after the ask block", () => {
    const out = compose({
      dirty: [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))],
      workspace: onMain,
      staleNote: "📝 README stale",
      cwd: CWD,
    });
    expect(out[out.length - 1]).toBe("📝 README stale");
    const askIdx = out.findIndex(l => l.startsWith("Call AskUserQuestion"));
    expect(askIdx).toBeGreaterThan(-1);
    expect(askIdx).toBeLessThan(out.length - 1);
  });
});

// ---------------------------------------------------------------------------
// Silence contract with the caller
// ---------------------------------------------------------------------------

describe("silence contract vs ss.git.check.js", () => {
  // The hook exits early on `dirty.length === 0 && !workspace && !staleNote`,
  // then again on `out.length === 0`. Both gates must agree with compose():
  // never emit where the hook used to be silent, never go silent where the
  // hook would have proceeded with real content.
  const matrix = [];
  for (const dirty of [[], [currentRepo()], [currentRepo(issue("unpushed", 1, "1 unpushed commit(s)"))]]) {
    for (const workspace of [null, onMain]) {
      for (const staleNote of [null, "📝 note"]) {
        matrix.push({ dirty, workspace, staleNote, cwd: CWD });
      }
    }
  }

  test("compose() is empty whenever the hook's own early-exit condition holds", () => {
    for (const input of matrix) {
      const callerExitsEarly = input.dirty.length === 0 && !input.workspace && !input.staleNote;
      if (callerExitsEarly) {
        expect(compose(input), JSON.stringify(input)).toEqual([]);
      }
    }
  });

  test("compose() is never non-empty without a real reason", () => {
    for (const input of matrix) {
      const out = compose(input);
      if (out.length === 0) continue;
      const hasRenderable = input.dirty.some(r => (r.issues || []).some(i =>
        ["uncommitted", "unpushed", "stash"].includes(i.type)));
      expect(hasRenderable || !!input.workspace || !!input.staleNote, JSON.stringify(input)).toBe(true);
    }
  });

  test("a repo entry with no renderable issues stays silent", () => {
    expect(compose({ dirty: [currentRepo()], cwd: CWD })).toEqual([]);
    expect(compose({ dirty: [{ label: "x", dir: "/x" }], cwd: CWD })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Malformed input — the hook must never crash a session start
// ---------------------------------------------------------------------------

describe("robustness", () => {
  test("tolerates dirty entries that are not arrays / objects", () => {
    expect(() => compose({ dirty: null, cwd: CWD })).not.toThrow();
    expect(() => compose({ dirty: "nope", cwd: CWD })).not.toThrow();
    expect(() => compose({ dirty: [null, undefined], cwd: CWD })).not.toThrow();
    expect(compose({ dirty: [null, undefined], cwd: CWD })).toEqual([]);
  });

  test("tolerates a repo whose issues field is missing or malformed", () => {
    expect(compose({ dirty: [{ label: "x", dir: "/x", issues: null }], cwd: CWD })).toEqual([]);
    expect(compose({ dirty: [{ label: "x", dir: "/x", issues: "bad" }], cwd: CWD })).toEqual([]);
    expect(compose({ dirty: [{ label: "x", dir: "/x", issues: [null] }], cwd: CWD })).toEqual([]);
  });

  test("a malformed issue does not suppress its healthy siblings", () => {
    const out = text(compose({
      dirty: [{ label: "current repo", dir: CWD, issues: [null, issue("stash", 1, "1 stash entry")] }],
      cwd: CWD,
    }));
    expect(out).toContain("- 1 stash entry → review with `git stash list`");
  });

  test("an unknown workspace type still renders a branch line and the rule (an ask with pending work)", () => {
    const ws = { type: "brand-new", branch: "x" };
    const clean = text(compose({ dirty: [], workspace: ws, cwd: CWD }));
    expect(clean).toContain("- On `x` in repo root (not in a worktree)");
    expect(clean).toContain("Call the EnterWorktree tool");
    const dirty = text(compose({ dirty: [currentRepo(issue("uncommitted", 1, "1 uncommitted file(s)"))], workspace: ws, cwd: CWD }));
    expect(dirty).toContain("Call AskUserQuestion as the FIRST action of this turn.");
  });

  test("a workspace without a branch does not render `undefined`", () => {
    const out = text(compose({ dirty: [], workspace: { type: "no-worktree" }, cwd: CWD }));
    expect(out).not.toContain("undefined");
    expect(out).toContain("unknown branch");
  });
});

// ---------------------------------------------------------------------------
// No remote (#500) — /do-ship cannot run, so no CTA may point at it
// ---------------------------------------------------------------------------

describe("repo without a remote", () => {
  const localOnly = { ...issue("uncommitted", 2, "2 uncommitted file(s)"), noRemote: true };

  test("uncommitted files ask for a local commit, not /do-ship", () => {
    const out = text(compose({ dirty: [currentRepo(localOnly)], cwd: CWD }));
    expect(out).toContain("- 2 uncommitted file(s) → run `/do-ship` to commit and merge locally (no remote, nothing to push)");
    expect(out).not.toContain("push & create PR");
  });

  test("the ask recommends a local ship — never a push", () => {
    const out = text(compose({ dirty: [currentRepo(localOnly)], workspace: onMain, cwd: CWD }));
    expect(out).toContain("Erst aktuelle Changes lokal shippen (commit + lokaler Merge), dann Worktree anlegen");
    expect(out).toContain("Neue Arbeit im eigenen Worktree, Changes hier unangetastet lassen (recommended)");
    expect(out).toContain("Ship-first: invoke /do-ship (no remote: commits and merges locally)");
    expect(out).not.toContain("shippen (commit + push)");
  });

  test("a repo with a remote keeps the /do-ship CTA", () => {
    const out = text(compose({ dirty: [currentRepo(issue("uncommitted", 2, "2 uncommitted file(s)"))], workspace: onMain, cwd: CWD }));
    expect(out).toContain("run `/do-ship` to commit, push & create PR");
    expect(out).toContain("Ship-first: invoke /do-ship");
  });
});

// ---------------------------------------------------------------------------
// Handling decided once per project — devops-config workspace.ownWorktree
// ---------------------------------------------------------------------------

describe("handling decided once per project (workspace.ownWorktree)", () => {
  const pending = () => [currentRepo(issue("uncommitted", 1, "1 uncommitted file(s)"), issue("unpushed", 30, "30 unpushed commit(s)"))];

  test("a decided project never gets the question, even with pending changes", () => {
    for (const workspace of [onMain, detached, featureNoWorktree]) {
      const out = text(compose({ dirty: pending(), workspace, cwd: CWD, ownWorktree: true }));
      expect(out, workspace.type).not.toContain("AskUserQuestion");
      expect(out, workspace.type).toContain("EnterWorktree");
      expect(out, workspace.type).toContain("do NOT ask where the work runs");
    }
  });

  test("the findings are still reported for the user", () => {
    const out = text(compose({ dirty: pending(), workspace: onMain, cwd: CWD, ownWorktree: true }));
    expect(out).toContain("- 1 uncommitted file(s)");
    expect(out).toContain("- 30 unpushed commit(s)");
    expect(out).toContain("restate them verbatim in your final message");
  });

  test("an undecided project still asks", () => {
    const out = text(compose({ dirty: pending(), workspace: onMain, cwd: CWD }));
    expect(out).toContain("Call AskUserQuestion as the FIRST action of this turn.");
  });

  test("a clean decided checkout gets the plain rule without the pending note", () => {
    const out = text(compose({ dirty: [], workspace: onMain, cwd: CWD, ownWorktree: true }));
    expect(out).toContain("EnterWorktree");
    expect(out).not.toContain("do NOT ask where the work runs");
  });
});
