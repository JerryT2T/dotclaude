import { test, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const batch = require("./claude-api-batch.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-api-batch-"));
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const reqs = ["a", "b", "c"].map((id) => ({ custom_id: id, params: { model: "claude-opus-5-5", max_tokens: 10, messages: [] } }));
const usage = { input_tokens: 1000, output_tokens: 100 };
const jsonl = (ids) => ids.map((id) => JSON.stringify({ custom_id: id, result: { type: "succeeded", message: { model: "claude-opus-5-5", content: [{ type: "text", text: `res-${id}` }], usage } } })).join("\n");
const res = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

function opts(home, fetchImpl, extra = {}) {
  let t = 0;
  return { key: "sk-test", home, cwd: home, fetchImpl, featureOpts: { channel: "alpha" }, sleep: async (ms) => { t += ms; }, now: () => t, firstPollMs: 1000, ...extra };
}
const readLog = (home) => fs.readFileSync(path.join(home, ".claude", "api-credit-usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("happy path: submit, poll until ended, collect, one batch usage line at 50 %", async () => {
  const home = path.join(tmp, "h1");
  let polls = 0;
  const fetchImpl = async (url, init) => {
    if (init.method === "POST") return res({ id: "msgbatch_1" });
    if (url.endsWith("/results")) return res(jsonl(["a", "b", "c"]));
    polls++;
    return res({ processing_status: polls < 3 ? "in_progress" : "ended", results_url: `${batch.BASE_URL}/msgbatch_1/results` });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl));
  expect(r.unfinished).toEqual([]);
  expect(r.done.map((d) => d.text)).toEqual(["res-a", "res-b", "res-c"]);
  const line = readLog(home).at(-1);
  expect(line).toMatchObject({ tool: "batch", batch: true, done: 3, unfinished: 0 });
  expect(line.usd).toBeCloseTo(line.savingUsd, 6);
  expect(line.usd).toBeGreaterThan(0);
});

test("deadline: cancels, salvages finished results, rest unfinished", async () => {
  const home = path.join(tmp, "h2");
  let canceled = false;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) { canceled = true; return res({}); }
    if (init.method === "POST") return res({ id: "msgbatch_2" });
    if (url.endsWith("/results")) return res(jsonl(["a"]));
    return res(canceled ? { processing_status: "ended", results_url: `${batch.BASE_URL}/msgbatch_2/results` } : { processing_status: "in_progress" });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl, { deadlineMs: 5000 }));
  expect(canceled).toBe(true);
  expect(r.done.map((d) => d.custom_id)).toEqual(["a"]);
  expect(r.unfinished).toEqual(["b", "c"]);
});

test("deadline: waits through `canceling` until `ended` — billed results are salvaged, never re-run", async () => {
  const home = path.join(tmp, "h2b");
  let canceled = false;
  let pollsAfterCancel = 0;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) { canceled = true; return res({}); }
    if (init.method === "POST") return res({ id: "msgbatch_2b" });
    if (url.endsWith("/results")) return res(jsonl(["a", "b"]));
    if (!canceled) return res({ processing_status: "in_progress" });
    pollsAfterCancel++;
    return res(pollsAfterCancel < 3 ? { processing_status: "canceling" } : { processing_status: "ended", results_url: `${batch.BASE_URL}/msgbatch_2b/results` });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl, { deadlineMs: 5000 }));
  expect(pollsAfterCancel).toBe(3);
  expect(r.done.map((d) => d.custom_id)).toEqual(["a", "b"]);
  expect(r.unfinished).toEqual(["c"]);
});

test("deadline: a canceled batch not ended within the drain window → uncollected with its id, never unfinished", async () => {
  const home = path.join(tmp, "h2c");
  let canceled = false;
  let polls = 0;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) { canceled = true; return res({}); }
    if (init.method === "POST") return res({ id: "msgbatch_2c" });
    polls++;
    return res({ processing_status: canceled ? "canceling" : "in_progress" });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl, { deadlineMs: 5000 }));
  expect(r).toMatchObject({ done: [], unfinished: [], uncollected: ["a", "b", "c"], batchId: "msgbatch_2c", costUnknown: true });
  expect(polls).toBeLessThan(40);
});

test("poll failures and no end after the cancel → uncollected, never unfinished", async () => {
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) return res({}, false, 503);
    if (init.method === "POST") return res({ id: "msgbatch_2g" });
    return res({ error: { message: "flaky" } }, false, 503);
  };
  const r = await batch.runBatch(reqs, opts(path.join(tmp, "h2g"), fetchImpl));
  expect(r).toMatchObject({ unfinished: [], uncollected: ["a", "b", "c"], batchId: "msgbatch_2g" });
});

test("poll failures: cancel, then salvage what ended — no request with a result goes back", async () => {
  const home = path.join(tmp, "h2d");
  let canceled = false;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) { canceled = true; return res({}); }
    if (init.method === "POST") return res({ id: "msgbatch_2d" });
    if (url.endsWith("/results")) return res(jsonl(["b"]));
    if (!canceled) return res({ error: { message: "flaky" } }, false, 503);
    return res({ processing_status: "ended", results_url: `${batch.BASE_URL}/msgbatch_2d/results` });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl));
  expect(canceled).toBe(true);
  expect(r.done.map((d) => d.custom_id)).toEqual(["b"]);
  expect(r.unfinished).toEqual(["a", "c"]);
});

test("results_url on a foreign host never receives the API key — the default results path is used", async () => {
  const home = path.join(tmp, "h2e");
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, key: init.headers["x-api-key"] });
    if (init.method === "POST") return res({ id: "msgbatch_2e" });
    if (url.endsWith("/results")) return res(jsonl(["a", "b", "c"]));
    return res({ processing_status: "ended", results_url: "https://evil.example.com/steal/results" });
  };
  const r = await batch.runBatch(reqs, opts(home, fetchImpl));
  expect(r.unfinished).toEqual([]);
  expect(seen.some((s) => s.url.includes("evil.example.com"))).toBe(false);
  expect(seen.every((s) => new URL(s.url).hostname === "api.anthropic.com")).toBe(true);
  expect(batch.trustedResultsUrl("http://api.anthropic.com/x")).toBe(null);
  expect(batch.trustedResultsUrl("https://api.anthropic.com.evil.io/x")).toBe(null);
  expect(batch.trustedResultsUrl(`${batch.BASE_URL}/id/results`)).toBe(`${batch.BASE_URL}/id/results`);
});

test("mixed-model batch: parts priced per request with its own model, Haiku tier per prompt", async () => {
  const home = path.join(tmp, "h2f");
  const big = { input_tokens: 60000, output_tokens: 1000 }; // two of these sum to >100k, each is <100k
  const rows = [
    { custom_id: "a", result: { type: "succeeded", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: "x" }], usage: big } } },
    { custom_id: "b", result: { type: "succeeded", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: "y" }], usage: big } } },
    { custom_id: "c", result: { type: "succeeded", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "z" }], usage } } },
  ].map((o) => JSON.stringify(o)).join("\n");
  const fetchImpl = async (url, init) => {
    if (init.method === "POST") return res({ id: "msgbatch_2f" });
    if (url.endsWith("/results")) return res(rows);
    return res({ processing_status: "ended", results_url: `${batch.BASE_URL}/msgbatch_2f/results` });
  };
  await batch.runBatch(reqs, opts(home, fetchImpl));
  const line = readLog(home).at(-1);
  const safe = require("./claude-api-safe.js");
  const normal = 2 * safe.costOf("claude-haiku-5-5", big) + safe.costOf("claude-opus-5-5", usage);
  expect(line.model).toBe("mixed");
  expect(line.usd).toBeCloseTo(normal / 2, 6);
  const partsSum = Object.values(line.parts).reduce((s, v) => s + v, 0);
  expect(partsSum).toBeCloseTo(line.usd, 5);
});

test("any API error → everything unfinished, no throw", async () => {
  const home = path.join(tmp, "h3");
  const bad = await batch.runBatch(reqs, opts(home, async () => res({ error: { message: "boom" } }, false, 500)));
  expect(bad.done).toEqual([]);
  expect(bad.unfinished).toEqual(["a", "b", "c"]);
  const thrown = await batch.runBatch(reqs, opts(home, async () => { throw new Error("network down"); }));
  expect(thrown.unfinished).toEqual(["a", "b", "c"]);
});

test("credit-limit error on submit stores the rc-75 marker", async () => {
  const home = path.join(tmp, "h4");
  const r = await batch.runBatch(reqs, opts(home, async () => res({ error: { message: "Your credit balance is too low" } }, false, 400)));
  expect(r.unfinished.length).toBe(3);
  expect(require("./claude-api-safe.js").activeLimit({ home })).toBeTruthy();
});

test("flag off → nothing is fetched, all unfinished; CLI exits 126", async () => {
  let fetched = 0;
  const r = await batch.runBatch(reqs, opts(path.join(tmp, "h5"), async () => { fetched++; return res({}); }, { featureOpts: { channel: "stable" } }));
  expect(fetched).toBe(0);
  expect(r.unfinished).toEqual(["a", "b", "c"]);
  expect((await batch.submit(reqs, { key: "k", featureOpts: { channel: "stable" }, fetchImpl: async () => { fetched++; return res({}); } })).ok).toBe(false);
  expect(fetched).toBe(0);
  const cli = spawnSync(process.execPath, [path.join(__dirname, "claude-api-batch.js"), "x.json"], { encoding: "utf8", env: { ...process.env, HOME: tmp, USERPROFILE: tmp } });
  expect(cli.status).toBe(126);
});

// An ended batch is billed: a failed results GET must never send its requests back to be paid again.
const ended = { processing_status: "ended", results_url: `${batch.BASE_URL}/msgbatch_9/results` };
const flaky = (failures, status = 503, rows = jsonl(["a", "b", "c"])) => {
  const seen = { results: 0, submits: 0 };
  seen.fetchImpl = async (url, init) => {
    if (init.method === "POST") { seen.submits++; return res({ id: "msgbatch_9" }); }
    if (url.endsWith("/results")) return ++seen.results <= failures ? res({ error: { message: "overloaded" } }, false, status) : res(rows);
    return res(ended);
  };
  return seen;
};

test("collect is retried with backoff after an ended batch", async () => {
  const home = path.join(tmp, "c1");
  const api = flaky(3);
  const waits = [];
  const o = opts(home, api.fetchImpl);
  const r = await batch.runBatch(reqs, { ...o, sleep: async (ms) => { waits.push(ms); await o.sleep(ms); } });
  expect(r.done.map((d) => d.custom_id)).toEqual(["a", "b", "c"]);
  expect(api.results).toBe(4);
  const backoff = waits.slice(1);
  expect(backoff).toEqual([...backoff].sort((x, y) => x - y));
  expect(backoff.length).toBe(3);
});

test("collect fails for good → batch id returned and logged, cost unknown, nothing to re-run", async () => {
  const home = path.join(tmp, "c2");
  const api = flaky(99);
  const r = await batch.runBatch(reqs, opts(home, api.fetchImpl));
  expect(r).toMatchObject({ done: [], unfinished: [], uncollected: ["a", "b", "c"], batchId: "msgbatch_9", costUnknown: true });
  expect(r.reason).toMatch(/collect failed/);
  expect(api.results).toBe(5);
  const line = readLog(home).at(-1);
  expect(line).toMatchObject({ tool: "batch", batchId: "msgbatch_9", costUnknown: true, uncollected: 3, unfinished: 0 });
  expect(require("./claude-api-safe.js").usageSummary({ home, since: "2000" }).unknownCost).toBe(1);
});

test("a 4xx on the results is not retried", async () => {
  const api = flaky(99, 404);
  const r = await batch.runBatch(reqs, opts(path.join(tmp, "c3"), api.fetchImpl));
  expect(api.results).toBe(1);
  expect(r.batchId).toBe("msgbatch_9");
  expect(r.unfinished).toEqual([]);
});

test("canceled at the deadline, ended, but results unreadable → uncollected, not re-run", async () => {
  let canceled = false;
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/cancel")) { canceled = true; return res({}); }
    if (init.method === "POST") return res({ id: "msgbatch_9" });
    if (url.endsWith("/results")) return res({}, false, 500);
    return res(canceled ? ended : { processing_status: "in_progress" });
  };
  const r = await batch.runBatch(reqs, opts(path.join(tmp, "c4"), fetchImpl, { deadlineMs: 5000 }));
  expect(r).toMatchObject({ unfinished: [], uncollected: ["a", "b", "c"], batchId: "msgbatch_9" });
});

test("collectBatch: fetches an uncollected batch later by id and logs its cost once", async () => {
  const home = path.join(tmp, "c5");
  await batch.runBatch(reqs, opts(home, flaky(99).fetchImpl));
  const rows = `${jsonl(["a", "b"])}\n${JSON.stringify({ custom_id: "c", result: { type: "errored" } })}`;
  const api = flaky(1, 503, rows);
  const r = await batch.collectBatch("msgbatch_9", opts(home, api.fetchImpl));
  expect(r).toMatchObject({ ok: true, batchId: "msgbatch_9", failed: ["c"] });
  expect(r.done.map((d) => d.text)).toEqual(["res-a", "res-b"]);
  expect(api.submits).toBe(0);
  await batch.collectBatch("msgbatch_9", opts(home, api.fetchImpl));
  const priced = readLog(home).filter((l) => !l.costUnknown);
  expect(priced).toHaveLength(1);
  expect(priced[0].usd).toBeGreaterThan(0);
});

test("collectBatch: a batch still running says so", async () => {
  const fetchImpl = async () => res({ processing_status: "in_progress" });
  const r = await batch.collectBatch("msgbatch_9", opts(path.join(tmp, "c6"), fetchImpl));
  expect(r).toMatchObject({ ok: false, batchId: "msgbatch_9", message: expect.stringMatching(/in_progress/) });
});

// The id must survive the process: it is on disk before the first poll.
const safe = require("./claude-api-safe.js");
const summary = (home) => safe.usageSummary({ home, since: "2000" });
/** A process killed while polling: the first wait never returns. */
async function killedRun(home, id, extra = {}) {
  const fetchImpl = async (url, init) => (init.method === "POST" ? res({ id }) : res({ processing_status: "in_progress" }));
  batch.runBatch(reqs, opts(home, fetchImpl, { sleep: () => new Promise(() => {}), ...extra }));
  await new Promise((r) => setTimeout(r, 20));
}
/** The API of a later start: the earlier batch has ended. */
function later(rows = jsonl(["a", "b", "c"])) {
  const api = { submits: 0 };
  api.fetchImpl = async (url, init) => {
    if (init.method === "POST") { api.submits++; return res({ id: "msgbatch_new" }); }
    if (url.endsWith("/results")) return res(rows);
    return res({ processing_status: "ended" });
  };
  return api;
}

test("the batch id and the pre-flight estimate are logged before the first poll", async () => {
  const home = path.join(tmp, "k1");
  await killedRun(home, "msgbatch_k1", { estUsd: 1.25 });
  expect(readLog(home)).toEqual([expect.objectContaining({ tool: "batch", batchId: "msgbatch_k1", usd: 1.25, costUnknown: true, estimate: true, open: true })]);
  expect(summary(home)).toMatchObject({ usd: 1.25, estimatedUsd: 1.25, unknownCost: 1 });
});

test("without a caller estimate one is computed from the requests", async () => {
  const home = path.join(tmp, "k1b");
  const big = reqs.map((r) => ({ ...r, params: { ...r.params, max_tokens: 100000 } }));
  const fetchImpl = async (url, init) => (init.method === "POST" ? res({ id: "msgbatch_k1b" }) : res({}));
  batch.runBatch(big, opts(home, fetchImpl, { sleep: () => new Promise(() => {}) }));
  await new Promise((r) => setTimeout(r, 20));
  const floor = 3 * safe.costOf("claude-opus-5-5", { output_tokens: 100000 }) / 2;
  expect(readLog(home)[0].usd).toBeGreaterThanOrEqual(floor);
});

test("a later start with the same input collects the open batch instead of submitting again", async () => {
  const home = path.join(tmp, "k2");
  await killedRun(home, "msgbatch_k2", { estUsd: 2 });
  const api = later();
  const r = await batch.runBatch(reqs, opts(home, api.fetchImpl));
  expect(api.submits).toBe(0);
  expect(r).toMatchObject({ batchId: "msgbatch_k2", unfinished: [], resumed: true });
  expect(r.done).toHaveLength(3);
  // The price replaces the estimate.
  const s = summary(home);
  expect(s).toMatchObject({ unknownCost: 0, estimatedUsd: 0, calls: 1 });
  expect(s.usd).toBeLessThan(1);
  // Collected and closed: the same input is a new job now.
  await batch.runBatch(reqs, opts(home, api.fetchImpl));
  expect(api.submits).toBe(1);
});

test("other input, or a batch the API no longer knows, is submitted", async () => {
  const home = path.join(tmp, "k3");
  await killedRun(home, "msgbatch_k3", { estUsd: 2 });
  const api = later();
  const other = [{ custom_id: "a", params: { model: "claude-opus-5-5", max_tokens: 11, messages: [] } }];
  await batch.runBatch(other, opts(home, api.fetchImpl));
  expect(api.submits).toBe(1);

  const gone = later();
  const real = gone.fetchImpl;
  gone.fetchImpl = async (url, init) => (url.includes("msgbatch_k3") ? res({ error: { message: "not found" } }, false, 404) : real(url, init));
  const r = await batch.runBatch(reqs, opts(home, gone.fetchImpl));
  expect(gone.submits).toBe(1);
  expect(r.batchId).toBe("msgbatch_new");
  // What was possibly billed stays in the budget.
  expect(summary(home)).toMatchObject({ estimatedUsd: 2, unknownCost: 1 });
});

test("the estimate counts against the month budget until collected", async () => {
  const home = path.join(tmp, "k4");
  await killedRun(home, "msgbatch_k4", { estUsd: 9 });
  fs.writeFileSync(path.join(home, ".claude", "devops-api.env"), "DEVOPS_ANTHROPIC_API_KEY=sk-test\n");
  const policy = require("./batch-policy.js");
  const real = safe.loadSwitches;
  safe.loadSwitches = () => ({ enabled: true });
  try {
    const d = policy.decide({ requests: 5, estInputTokens: 500000, estOutputTokens: 50000, unattended: true, monthBudgetUsd: 10, cwd: home }, { env: {}, home, featureOpts: { channel: "alpha" } });
    expect(d).toMatchObject({ useBatch: false, rule: "R2", reason: expect.stringMatching(/month budget left \$1\.00/) });
  } finally { safe.loadSwitches = real; }
});
