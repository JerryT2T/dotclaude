import { describe, test, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBugs, checkQuiet, checkMcp, checkSuite, checkLatency, evaluateStableGate, formatGate, countStaleHits, defaultDeps,
} from "./stable-gate.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const H = 3_600_000;
const iso = (hAgo) => new Date(NOW - hAgo * H).toISOString();

describe("bugs", () => {
  test("pass without open bugs", () => expect(checkBugs({ issues: () => [] }).ok).toBe(true));
  test("fail lists numbers, deduped over both labels", () => {
    const r = checkBugs({ issues: () => [{ number: 1250 }, { number: 1246 }] });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("2 offene Bugs");
    expect(r.detail).toContain("#1250");
  });
  test("reader error fails closed", () => expect(checkBugs({ issues: () => { throw new Error("gh down"); } }).ok).toBe(false));
});

describe("quiet", () => {
  const dep = (list) => ({ now: NOW, issues: () => list });
  test("pass: only unrelated new bug", () => expect(checkQuiet(dep([{ number: 5, title: "button color", createdAt: iso(1) }])).ok).toBe(true));
  test("fail: new hook bug", () => {
    const r = checkQuiet(dep([{ number: 7, title: "pre-tool hooks stall", createdAt: iso(10) }]));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("#7");
  });
  test("fail via label, ignores bugs older than 72 h", () => {
    expect(checkQuiet(dep([{ number: 8, title: "x", labels: [{ name: "area:ship" }], createdAt: iso(5) }])).ok).toBe(false);
    expect(checkQuiet(dep([{ number: 9, title: "ship broke", createdAt: iso(100) }])).ok).toBe(true);
  });
  test("completion card title matches", () => expect(checkQuiet(dep([{ number: 3, title: "Completion card empty", createdAt: iso(2) }])).ok).toBe(false));
});

describe("mcp", () => {
  const base = { now: NOW, candidateTimeMs: NOW - 10 * H, issues: () => [], staleHits: () => 0 };
  test("pass", () => expect(checkMcp(base).ok).toBe(true));
  test("fail: open stale issue", () => expect(checkMcp({ ...base, issues: () => [{ number: 1, title: "MCP server stale after update" }] }).ok).toBe(false));
  test("fail: transcript hits since candidate; window starts at the later of 72h/candidate", () => {
    let since;
    const r = checkMcp({ ...base, staleHits: (s) => { since = s; return 2; } });
    expect(r.ok).toBe(false);
    expect(since).toBe(NOW - 10 * H);
    checkMcp({ ...base, candidateTimeMs: NOW - 200 * H, staleHits: (s) => { since = s; return 0; } });
    expect(since).toBe(NOW - 72 * H);
  });
});

describe("countStaleHits", () => {
  const SINCE = Date.parse("2026-11-20T00:00:00Z");
  const BLOCK = "PreToolUse:mcp__plugin_devops_dotclaude__ship_run hook error: [command hook 2]: \n⚠️  MCP SERVER STALE — dotclaude\n────";
  const result = (content, o = {}) => JSON.stringify({
    type: o.type || "user", timestamp: o.ts || "2026-11-27T00:00:00Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: o.err ?? true, content }] },
  });
  const count = (...lines) => {
    const root = mkdtempSync(join(tmpdir(), "sg-"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, "p", "a.jsonl"), lines.join("\n"));
    return countStaleHits(root, SINCE);
  };
  test("counts blocked tool calls at/after since, string and block content", () => {
    expect(count(
      result(BLOCK),
      result([{ type: "text", text: BLOCK.replace("\n", "") }]),
      result(BLOCK, { ts: "2026-11-01T00:00:00Z" }),
      result("fine"),
    )).toBe(2);
    expect(countStaleHits(join(tmpdir(), "sg-does-not-exist"), 0)).toBe(0);
  });
  test("reading the gate docs, its code or its refusal is no hit", () => {
    expect(count(
      result("| `mcp` | no `MCP SERVER STALE` in local transcripts |", { err: false }),
      result("console.error(`⚠️  MCP SERVER STALE — ${serverName}`);\nexit 1"),
      result('FAIL mcp: 4x "MCP SERVER STALE" in lokalen Transcripts'),
      result(`grep output:\n${BLOCK}`, { err: false }),
      JSON.stringify({ type: "assistant", timestamp: "2026-11-27T00:00:00Z", message: { content: [{ type: "tool_use", input: { command: "grep 'MCP SERVER STALE'" } }] } }),
      result(BLOCK, { type: "api-request-blob" }),
      "MCP SERVER STALE not json",
    )).toBe(0);
  });
});

describe("suite", () => {
  const SHA = "a".repeat(40);
  const HEAD = "c".repeat(40);
  const run = (name, conclusion = "success", status = "completed") => ({ name, status, conclusion });
  const pr = (o = {}) => () => ({ number: 12, sha: HEAD, tree: "t1", candidateTree: "t1", ...o });
  const on = (map) => (s) => map[s] || [];
  test("pass: suite recorded on the commit itself, PR not asked", () => {
    const prHead = () => { throw new Error("must not be called"); };
    expect(checkSuite({ sha: SHA, prHead, checkRuns: on({ [SHA]: [run("suite")] }) }).ok).toBe(true);
  });
  test("pass: merge commit without checks uses the PR head with the same tree", () => {
    const r = checkSuite({ sha: SHA, prHead: pr(), checkRuns: on({ [HEAD]: [run("suite"), run("shard", "skipped")] }) });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("PR #12");
  });
  test("a release run alone on the commit is no suite", () => {
    const direct = { [SHA]: [run("release")] };
    expect(checkSuite({ sha: SHA, prHead: () => null, checkRuns: on(direct) }).ok).toBe(false);
    expect(checkSuite({ sha: SHA, prHead: pr(), checkRuns: on({ ...direct, [HEAD]: [run("suite")] }) }).ok).toBe(true);
  });
  test("fail: PR head with another or unknown tree", () => {
    const checkRuns = on({ [HEAD]: [run("suite")] });
    expect(checkSuite({ sha: SHA, prHead: pr({ tree: "t2" }), checkRuns }).ok).toBe(false);
    expect(checkSuite({ sha: SHA, prHead: pr({ tree: "", candidateTree: "" }), checkRuns }).ok).toBe(false);
  });
  test("fail: no PR, no suite on the PR head, or the PR lookup throws", () => {
    expect(checkSuite({ sha: SHA, checkRuns: () => [] }).ok).toBe(false);
    expect(checkSuite({ sha: SHA, prHead: pr(), checkRuns: on({ [HEAD]: [run("posix-only")] }) }).ok).toBe(false);
    expect(checkSuite({ sha: SHA, prHead: () => { throw new Error("gh down"); }, checkRuns: () => [] }).ok).toBe(false);
  });
  test("fail: a red, pending or skipped suite, or any other red check", () => {
    for (const bad of [[run("suite", "failure")], [run("suite", null, "in_progress")], [run("suite", "skipped")], [run("suite"), run("posix-only", "failure")]]) {
      expect(checkSuite({ sha: SHA, prHead: pr(), checkRuns: on({ [HEAD]: bad }) }).ok).toBe(false);
      expect(checkSuite({ sha: SHA, checkRuns: on({ [SHA]: bad }) }).ok).toBe(false);
    }
  });
});

describe("latency", () => {
  const BOUNDS = [100, 200, 500, 1000];
  const percentile = (hist, p) => {
    const total = hist.reduce((a, b) => a + b, 0);
    if (!total) return null;
    let acc = 0;
    for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= Math.ceil(total * p)) return BOUNDS[i]; }
    return null;
  };
  const day = "2026-11-27";
  const mk = (pre, post) => () => ({ days: { [day]: { "dispatch:PreToolUse|PreToolUse|Bash": { ms: pre }, "dispatch:PostToolUse|PostToolUse|Edit": { ms: post } } } });
  test("pass: both medians fast", () => expect(checkLatency({ now: NOW, percentile, rollup: mk([9, 1, 0, 0], [9, 1, 0, 0]) }).ok).toBe(true));
  test("pass: median in the 500 bucket is at most 0.5 s", () => {
    const r = checkLatency({ now: NOW, percentile, rollup: mk([1, 1, 8, 0], [9, 1, 0, 0]) });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("PreToolUse: Median ≤ 500");
  });
  test("fail: median above 0.5 s", () => {
    const r = checkLatency({ now: NOW, percentile, rollup: mk([1, 1, 1, 7], [9, 1, 0, 0]) });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("PreToolUse: Median ≤ 1000");
  });
  test("fail: no data / old days ignored", () => {
    expect(checkLatency({ now: NOW, percentile, rollup: () => ({ days: {} }) }).ok).toBe(false);
    const old = () => ({ days: { "2026-11-01": { "dispatch:PreToolUse|PreToolUse|Bash": { ms: [9, 0, 0, 0] } } } });
    expect(checkLatency({ now: NOW, percentile, rollup: old }).ok).toBe(false);
  });
});

test("cloud session: what only the PC knows is not passed, and says so", () => {
  const fast = { now: NOW, cloud: true, issues: () => [], staleHits: () => 0, percentile: () => 100,
    rollup: () => ({ days: { "2026-11-27": { "dispatch:PreToolUse|a": { ms: [9] }, "dispatch:PostToolUse|a": { ms: [9] } } } }) };
  for (const check of [checkMcp, checkLatency]) {
    expect(check({ ...fast, cloud: false }).ok).toBe(true);
    expect(check(fast)).toMatchObject({ ok: false, detail: expect.stringMatching(/hier nicht messbar.*am PC promoten oder ausdrücklich freigeben/) });
  }
  // an open issue is readable from anywhere and stays the reason
  expect(checkMcp({ ...fast, issues: () => [{ number: 7, title: "MCP server stale" }] }).detail).toContain("#7");
  const before = process.env.CLAUDE_CODE_REMOTE;
  try {
    for (const v of ["true", ""]) {
      process.env.CLAUDE_CODE_REMOTE = v;
      expect(defaultDeps({ cwd: tmpdir(), sha: "a".repeat(40) }).cloud).toBe(v === "true");
    }
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = before;
  }
});

test("evaluateStableGate aggregates and formats", () => {
  const deps = {
    now: NOW, sha: "b".repeat(40), candidateTimeMs: 0,
    issues: () => [{ number: 1 }], checkRuns: () => [], staleHits: () => 0,
    rollup: () => ({ days: {} }), percentile: () => null,
  };
  const r = evaluateStableGate(deps);
  expect(r.ok).toBe(false);
  expect(r.criteria.map((c) => c.id)).toEqual(["bugs", "quiet", "mcp", "suite", "latency"]);
  expect(formatGate(r)).toContain("FAIL bugs:");
});
