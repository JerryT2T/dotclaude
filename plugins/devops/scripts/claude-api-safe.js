#!/usr/bin/env node
'use strict';
/**
 * @script claude-api-safe
 * @version 0.3.0
 * @plugin devops
 * @description Opt-in, hard-timeout wrapper that runs ONE advisory prompt on
 *   the Claude API (Messages API) with the API key of the user's linked Claude
 *   Console org — so it draws on the monthly API credit of a Max/Team plan
 *   instead of the plan's usage limits. The counterpart of codex-safe.sh:
 *   same exit-code contract, same "never block the workflow" rule.
 *
 *   Claude Code itself is never touched: the key lives in its own variable
 *   (DEVOPS_ANTHROPIC_API_KEY, env or ~/.claude/devops-api.env) and is passed
 *   only to this process's HTTPS request. ANTHROPIC_API_KEY is never read or
 *   written — exporting that would flip the whole session onto API billing,
 *   which the credit does not cover ("Credit balance too low").
 *
 *   Runbook: deep-knowledge/api-credits.md.
 *
 * Usage:
 *   claude-api-safe.js "<prompt>"
 *   echo "$PROMPT" | claude-api-safe.js -
 *   claude-api-safe.js --model claude-sonnet-5-6 --max-tokens 4000 "<prompt>"
 *   claude-api-safe.js --effort low "<prompt>"   output_config.effort (low…max)
 *   claude-api-safe.js --status        effective switches + key presence (never the key)
 *   claude-api-safe.js --reset-limit   forget a stored "credit exhausted" marker
 *   claude-api-safe.js --usage [--since YYYY-MM-DD]
 *                                      what the credit was spent on (default: this month)
 *
 * Environment:
 *   CLAUDE_API_SAFE_TIMEOUT   seconds (default 300)
 *   CLAUDE_API_SAFE_MODEL     model id (default claude-opus-5-6)
 *   CLAUDE_API_SAFE_EFFORT    output_config.effort (default: the model's own)
 *   DEVOPS_DISABLE_CLAUDE_API "1" → skip (exit 126) whatever the config says
 *   DEVOPS_ANTHROPIC_API_KEY  the key (else read from ~/.claude/devops-api.env)
 *
 * Exit codes:
 *   0    result text on stdout (cut at max_tokens → a stderr warning, still 0)
 *   65   the reply held no text — on the current models thinking cannot be
 *        switched off and can use up the whole output budget (stop_reason
 *        max_tokens); stderr names why. Never a silent "clean" review.
 *   75   credit exhausted / workspace spend limit reached — stored, later
 *        calls skip at once until the marker expires; continue on the plan
 *   124  timeout — continue without the result
 *   126  disabled (apiCredit.enabled false, or DEVOPS_DISABLE_CLAUDE_API=1)
 *   127  no key stored — continue; offer the web guide (apiCredit.webGuide)
 *   1    any other error (invalid key, network, API error) — stderr, continue
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY_VAR = 'DEVOPS_ANTHROPIC_API_KEY';
const ENV_FILE = 'devops-api.env';
const LIMIT_FILE = 'claude-api-limit.json';
// One JSON line per call: when, which script, project, model, tokens, $ and rc.
// Never the prompt, never the key — it answers "what did the credit go to?".
const USAGE_FILE = 'api-credit-usage.jsonl';
const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
// The API has no "newest Opus" alias: a new Opus needs this id, a PRICES row and
// a look at PREFIX_BOUND_THINKING (claude-api-agent.js).
const DEFAULT_MODEL = 'claude-opus-5-6';
const DEFAULT_TIMEOUT_S = 300;
// Thinking always runs on the current models and counts against max_tokens:
// at 8000 a review of an ~80k-token diff spent all of it thinking and returned
// no text (2026-10-25). 16000 is the non-streaming default the API docs give.
const DEFAULT_MAX_TOKENS = 16000;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Credits refresh per billing cycle, whose date we do not know — retry after
// half a day instead of hammering an empty balance on every call.
const CACHE_READ_WARN_TOKENS = 10e6; // one call reading more than this is flagged by --usage
const LIMIT_TTL_MS = 12 * 60 * 60 * 1000;

const RC = Object.freeze({ OK: 0, ERROR: 1, NO_TEXT: 65, LIMIT: 75, TIMEOUT: 124, DISABLED: 126, NO_KEY: 127 });

// $/MTok: input, output, 5-min cache write, cache read (platform pricing 2026-12-21).
const PRICES = {
  'claude-opus-5-6': [4, 20, 5, 0.2],
  'claude-opus-5-5': [4, 20, 5, 0.2],
  'claude-sonnet-5-6': [2, 10, 2.5, 0.1],
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01],
  'claude-fable-5-1': [10, 50, 12.5, 0.25],
  // Fable 5.2 (2026-11-09 migration guide): input/output/cache read; cache write = 1.25x input like every model.
  'claude-fable-5-2': [8, 40, 10, 0.2],
};
// Haiku 5.5 prices a request whose prompt (input + cache read + cache write) exceeds 100k tokens higher.
const LARGE_PROMPT_TOKENS = 100000;
const PRICES_LARGE = {
  'claude-haiku-5-5': [0.5, 2.5, 0.625, 0.05],
};
const WEB_SEARCH_USD = 0.01; // $10 per 1,000 searches
const COST_TYPES = ['input', 'cacheWrite', 'cacheRead', 'output', 'webSearch'];

/** $ of one request's `usage`, split by cost type (list prices; the Console is authoritative). */
function costParts(model, usage = {}) {
  const u = usage || {};
  const prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const table = (prompt > LARGE_PROMPT_TOKENS && PRICES_LARGE[model]) || PRICES[model] || PRICES[DEFAULT_MODEL];
  const [inp, outp, cw, cr] = table;
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  return {
    input: (u.input_tokens || 0) * inp / 1e6,
    cacheWrite: (u.cache_creation_input_tokens || 0) * cw / 1e6,
    cacheRead: (u.cache_read_input_tokens || 0) * cr / 1e6,
    output: (u.output_tokens || 0) * outp / 1e6,
    webSearch: searches * WEB_SEARCH_USD,
  };
}

/**
 * costParts for a usage that sums `n` requests (agent turns, batch items) when
 * the per-request split is unknown: priced as n equal requests, so a size
 * tier (Haiku >100k) is judged per prompt, never on the sum.
 */
function costPartsOfSum(model, usage = {}, n = 1) {
  const k = n > 1 ? Math.floor(n) : 1;
  if (k === 1) return costParts(model, usage);
  const u = usage || {};
  const per = {
    input_tokens: (u.input_tokens || 0) / k,
    output_tokens: (u.output_tokens || 0) / k,
    cache_read_input_tokens: (u.cache_read_input_tokens || 0) / k,
    cache_creation_input_tokens: (u.cache_creation_input_tokens || 0) / k,
    server_tool_use: { web_search_requests: ((u.server_tool_use && u.server_tool_use.web_search_requests) || 0) / k },
  };
  const p = costParts(model, per);
  const out = {};
  for (const t of COST_TYPES) out[t] = p[t] * k;
  return out;
}

function addParts(a = {}, b = {}) {
  const out = {};
  for (const k of COST_TYPES) out[k] = (a[k] || 0) + (b[k] || 0);
  return out;
}

/** Estimated $ of one response's `usage`. */
function costOf(model, usage = {}) {
  return COST_TYPES.reduce((s, k) => s + costParts(model, usage)[k], 0);
}

/** Sum of `usage` objects (several turns of one agent run). */
function addUsage(a = {}, b = {}) {
  const out = { ...a };
  for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    out[k] = (a[k] || 0) + (b[k] || 0);
  }
  const searches = ((a.server_tool_use && a.server_tool_use.web_search_requests) || 0)
    + ((b.server_tool_use && b.server_tool_use.web_search_requests) || 0);
  if (searches) out.server_tool_use = { web_search_requests: searches };
  return out;
}

// "Your credit balance is too low to access the Anthropic API" and the
// workspace spend-limit 400 ("You have reached your specified workspace API
// usage limits") — both mean: no credit left for this caller.
const LIMIT_RE = /credit balance is too low|usage limits|spend limit/i;

function claudeDir(home) {
  return path.join(home || os.homedir(), '.claude');
}

/**
 * Parse KEY=value lines of a dotenv-style file (quotes stripped). Single-quoted
 * values are literal; inside double quotes `\"` and `\\` are unescaped — the
 * inverse of `quoteValue` in web-guide.js, which writes those escapes.
 */
function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
    else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/**
 * The API key and where it came from, or null. Only DEVOPS_ANTHROPIC_API_KEY
 * counts — never ANTHROPIC_API_KEY.
 * @returns {{key:string, source:'env'|'file'}|null}
 */
function resolveKey({ env = process.env, home } = {}) {
  if (env[KEY_VAR] && env[KEY_VAR].trim()) return { key: env[KEY_VAR].trim(), source: 'env' };
  try {
    const parsed = parseEnvFile(fs.readFileSync(path.join(claudeDir(home), ENV_FILE), 'utf8'));
    if (parsed[KEY_VAR] && parsed[KEY_VAR].trim()) return { key: parsed[KEY_VAR].trim(), source: 'file' };
  } catch { /* no file */ }
  return null;
}

/** Effective apiCredit switches for `cwd` (project > global > default). */
function loadSwitches({ cwd, home } = {}) {
  try {
    const cfg = require('../hooks/lib/devops-config');
    const { values } = cfg.load(cwd || process.cwd(), home ? { home } : {});
    return {
      enabled: values.apiCredit.enabled === true,
      webGuide: values.apiCredit.webGuide === true,
      contextEditing: values.apiCredit.contextEditing !== false, // default on
    };
  } catch {
    return { enabled: false, webGuide: false, contextEditing: true };
  }
}

function limitPath(home) {
  return path.join(claudeDir(home), LIMIT_FILE);
}

/** ISO time until which calls are skipped, or null. Expired markers are removed. */
function activeLimit({ home, now = Date.now() } = {}) {
  const file = limitPath(home);
  try {
    const { until } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (until && Date.parse(until) > now) return until;
    fs.rmSync(file, { force: true });
  } catch { /* none */ }
  return null;
}

function storeLimit({ home, now = Date.now(), reason = '' } = {}) {
  const until = new Date(now + LIMIT_TTL_MS).toISOString();
  try {
    fs.mkdirSync(claudeDir(home), { recursive: true });
    fs.writeFileSync(limitPath(home), JSON.stringify({ until, reason: String(reason).slice(0, 200) }) + '\n');
  } catch { /* best effort */ }
  return until;
}

function resetLimit({ home } = {}) {
  fs.rmSync(limitPath(home), { force: true });
}

function roundParts(p) {
  if (!p) return undefined;
  const o = {};
  for (const k of COST_TYPES) o[k] = Math.round((p[k] || 0) * 1e6) / 1e6;
  return o;
}

function halve(p) {
  if (!p) return p;
  const o = {};
  for (const k of COST_TYPES) o[k] = (p[k] || 0) / 2;
  return o;
}

/** Append one call to the usage log. Best effort — logging never fails a call. */
function logUsage({ home, now = Date.now(), tool, tag = null, cwd, model, usage, usd = 0, rc, turns = null, parts = null, ctx = null, batch = false, extra = null, sessionId = null, claudeProject = null }) {
  const u = usage || {};
  // E4: a call made for a Claude Projects thread says so; `project` stays the repo name
  let thread = false;
  try { thread = Boolean(sessionId) && require('../hooks/lib/project-thread').isMarked(sessionId); } catch { /* absent = not a thread */ }
  // batch: Message Batches API bills 50 % of input and output (cache multipliers stack) —
  // the caller passes the normal-path $, the line stores half and the saving.
  if (batch) usd = usd / 2;
  try {
    fs.mkdirSync(claudeDir(home), { recursive: true });
    const row = {
      ts: new Date(now).toISOString(), tool, tag, project: path.basename(cwd || process.cwd()) || null, model,
      ...(thread ? { thread: true } : {}),
      ...(thread && /^chan_/.test(claudeProject || '') ? { claudeProject } : {}),
      in: u.input_tokens || 0, out: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
      usd: Math.round(usd * 1e6) / 1e6, // micro-dollars: many tiny calls must still add up
      rc, ...(turns ? { turns } : {}),
      parts: roundParts(batch ? halve(parts || (model ? costPartsOfSum(model, u, turns || 1) : null)) : (parts || (model ? costPartsOfSum(model, u, turns || 1) : null))),
      ...(batch ? { batch: true, savingUsd: Math.round(usd * 1e6) / 1e6 } : {}),
      ...(extra || {}),
      ...((u.server_tool_use && u.server_tool_use.web_search_requests) ? { searches: u.server_tool_use.web_search_requests } : {}),
      ...(ctx ? { ctxClears: ctx.clears || 0, ctxClearedTokens: ctx.clearedTokens || 0 } : {}),
    };
    fs.appendFileSync(path.join(claudeDir(home), USAGE_FILE), JSON.stringify(row) + '\n');
  } catch { /* best effort */ }
}

/**
 * One batch, one cost: an estimate row (`costUnknown`) is replaced by the priced
 * row of the same batch, and of several estimate rows only the last counts.
 */
function withoutStaleEstimates(rows) {
  const priced = new Set(rows.filter((r) => r.batchId && !r.costUnknown).map((r) => r.batchId));
  const last = new Map(rows.filter((r) => r.costUnknown).map((r) => [r.batchId, r]));
  return rows.filter((r) => !r.costUnknown || (!priced.has(r.batchId) && last.get(r.batchId) === r));
}

/** Rows of the usage log since `since` (ISO date), grouped for `--usage`. */
function usageSummary({ home, since }) {
  let rows = [];
  try {
    rows = fs.readFileSync(path.join(claudeDir(home), USAGE_FILE), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && r.ts >= since);
  } catch { /* no log yet */ }
  // #1015: batch-policy decisions are $0 rows, not API calls — kept out of the
  // call/cost aggregates and summarised in their own block.
  const policyRows = rows.filter((r) => r.tool === 'batch-policy');
  rows = withoutStaleEstimates(rows.filter((r) => r.tool !== 'batch-policy'));
  const group = (key) => {
    const m = {};
    for (const r of rows) {
      const k = key(r);
      m[k] = m[k] || { calls: 0, ok: 0, usd: 0 };
      m[k].calls++; if (r.rc === 0) m[k].ok++; m[k].usd += r.usd || 0;
    }
    for (const v of Object.values(m)) v.usd = Math.round(v.usd * 100) / 100;
    return m;
  };
  const usd = Math.round(rows.reduce((s, r) => s + (r.usd || 0), 0) * 100) / 100;
  // $ per cost type, from each line's own model prices (older lines: recomputed
  // from tokens, spread over the line's turns so a size tier is judged per prompt).
  let byType = {};
  for (const r of rows) {
    const p = r.parts || costPartsOfSum(r.model, {
      input_tokens: r.in, output_tokens: r.out, cache_read_input_tokens: r.cacheRead,
      cache_creation_input_tokens: r.cacheWrite,
      server_tool_use: { web_search_requests: r.searches || 0 },
    }, r.turns || 1);
    byType = addParts(byType, p);
  }
  for (const k of COST_TYPES) byType[k] = Math.round((byType[k] || 0) * 100) / 100;
  const topCalls = [...rows].sort((a, b) => (b.usd || 0) - (a.usd || 0)).slice(0, 3)
    .map((r) => ({ ts: r.ts, tag: r.tag || r.tool, project: r.project || '?', usd: Math.round((r.usd || 0) * 100) / 100 }));
  const warnings = rows.filter((r) => (r.cacheRead || 0) > CACHE_READ_WARN_TOKENS)
    .map((r) => `${r.ts} ${r.tag || r.tool} (${r.project || '?'}): read ${(r.cacheRead / 1e6).toFixed(1)} M cache tokens, $${(r.usd || 0).toFixed(2)}`);
  const result = {
    since, calls: rows.length, ok: rows.filter((r) => r.rc === 0).length, usd,
    // Batches whose results are not in yet: `usd` holds their pre-flight estimate.
    unknownCost: rows.filter((r) => r.costUnknown).length,
    estimatedUsd: Math.round(rows.reduce((s, r) => s + (r.costUnknown ? r.usd || 0 : 0), 0) * 100) / 100,
    byUse: group((r) => r.tag || r.tool), byProject: group((r) => r.project || '?'), byModel: group((r) => r.model || '?'),
    byCostType: byType, topCalls, warnings,
  };
  if (rows.some((r) => r.ctxClears !== undefined)) {
    result.contextEditing = {
      clears: rows.reduce((s, r) => s + (r.ctxClears || 0), 0),
      clearedTokens: rows.reduce((s, r) => s + (r.ctxClearedTokens || 0), 0),
    };
  }
  if (policyRows.length) {
    const byRule = {};
    for (const r of policyRows) byRule[r.rule || '?'] = (byRule[r.rule || '?'] || 0) + 1;
    const rejected = policyRows.filter((r) => r.rule !== 'ok');
    result.batchPolicy = {
      decisions: policyRows.length, byRule,
      rejectedSavingUsd: Math.round(rejected.reduce((s, r) => s + (r.estSavingUsd || 0), 0) * 100) / 100,
    };
  }
  return result;
}

function parseArgs(argv) {
  const opts = { model: null, maxTokens: null, effort: null, prompt: null, mode: 'run', since: null, tag: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status') opts.mode = 'status';
    else if (a === '--reset-limit') opts.mode = 'reset';
    else if (a === '--usage') opts.mode = 'usage';
    else if (a === '--since') opts.since = argv[++i];
    else if (a === '--tag') opts.tag = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--max-tokens') opts.maxTokens = Number(argv[++i]);
    else if (a === '--effort') opts.effort = argv[++i];
    else if (opts.prompt === null) opts.prompt = a;
  }
  return opts;
}

/**
 * One raw POST /v1/messages with an arbitrary request body — shared by this
 * wrapper and claude-api-agent.js (zero-dependency plugin scripts: raw fetch,
 * no SDK install). Maps failures onto the RC contract.
 * @returns {Promise<{rc:number, body?:object, message?:string}>}
 */
async function postMessages({ key, body, timeoutMs, fetchImpl = globalThis.fetch, headers = {} }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': API_VERSION,
        ...headers,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    const errMsg = json && json.error && json.error.message ? json.error.message : `HTTP ${res.status}`;
    if (!res.ok) {
      if (LIMIT_RE.test(errMsg) || res.status === 402) return { rc: RC.LIMIT, message: errMsg };
      if (res.status === 401) return { rc: RC.ERROR, message: `invalid API key (${errMsg})` };
      return { rc: RC.ERROR, message: errMsg };
    }
    return { rc: RC.OK, body: json || {} };
  } catch (err) {
    if (err && err.name === 'AbortError') return { rc: RC.TIMEOUT, message: `timed out after ${Math.round(timeoutMs / 1000)} s` };
    return { rc: RC.ERROR, message: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** The text blocks of a Messages API response, joined. */
function textOf(body) {
  return (body && Array.isArray(body.content) ? body.content : [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/**
 * One Messages API call.
 * @returns {Promise<{rc:number, text?:string, message?:string, usage?:object}>}
 */
async function callApi({ key, prompt, model, maxTokens, effort, timeoutMs, fetchImpl = globalThis.fetch }) {
  const body = { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
  if (effort) body.output_config = { effort };
  const r = await postMessages({ key, timeoutMs, fetchImpl, body });
  if (r.rc !== RC.OK) return r;
  return { rc: RC.OK, text: textOf(r.body), stopReason: r.body.stop_reason || null, usage: r.body.usage };
}

/**
 * The SessionStart `[api-credit] …` line, or null while the switch is off
 * (no noise for users who never opted in). Tells the session where the
 * credit-first route is and whether it can run at all. Kept short and
 * root-free ({PLUGIN_ROOT} is resolved by the line above it): the whole
 * SessionStart payload must stay under the harness preview limit.
 */
function sessionLine({ cwd, home, env = process.env } = {}) {
  const sw = loadSwitches({ cwd, home });
  if (!sw.enabled || env.DEVOPS_DISABLE_CLAUDE_API === '1') return null;
  if (!resolveKey({ env, home })) {
    return `[api-credit] on · no key stored — side work stays on the plan${sw.webGuide ? '; offer the one-time Console web guide (deep-knowledge/api-credits.md § The key)' : ''}.`;
  }
  const until = activeLimit({ home });
  if (until) return `[api-credit] on · credit exhausted until ${until} — side work stays on the plan.`;
  return '[api-credit] on · key ✓ — read-only scout/research/review: API credit FIRST via {PLUGIN_ROOT}/scripts/claude-api-agent.js; rc≠0 → Agent tool. See api-credits.md';
}

/**
 * The whole CLI as a function — returns the exit code, writes via `out`/`err`.
 */
async function run(argv, {
  env = process.env, home, cwd, now = Date.now(), fetchImpl, readStdin,
  out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s),
} = {}) {
  const opts = parseArgs(argv);

  if (opts.mode === 'reset') {
    resetLimit({ home });
    out('claude-api-safe: limit marker cleared\n');
    return RC.OK;
  }
  if (opts.mode === 'usage') {
    // Day boundaries in local time (the user's month, not UTC's), compared as instants.
    let start;
    if (opts.since) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.since);
      start = m && new Date(+m[1], +m[2] - 1, +m[3]);
      if (!start || start.getMonth() !== +m[2] - 1 || start.getDate() !== +m[3]) {
        err(`claude-api-safe: --since needs a date like 2026-10-01, got "${opts.since}"\n`);
        return RC.ERROR;
      }
    } else {
      const d = new Date(now);
      start = new Date(d.getFullYear(), d.getMonth(), 1);
    }
    const summary = usageSummary({ home, since: start.toISOString() });
    summary.since = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
    out(JSON.stringify(summary, null, 2) + '\n');
    for (const w of summary.warnings) err(`claude-api-safe: WARNING ${w}\n`);
    return RC.OK;
  }

  const switches = loadSwitches({ cwd, home });
  const keyInfo = resolveKey({ env, home });

  if (opts.mode === 'status') {
    out(JSON.stringify({
      enabled: switches.enabled,
      webGuide: switches.webGuide,
      keyPresent: Boolean(keyInfo),
      keySource: keyInfo ? keyInfo.source : null,
      keyFile: path.join(claudeDir(home), ENV_FILE),
      limitUntil: activeLimit({ home, now }),
    }) + '\n');
    return RC.OK;
  }

  if (env.DEVOPS_DISABLE_CLAUDE_API === '1' || !switches.enabled) {
    err('claude-api-safe: apiCredit.enabled is off — skipping.\n');
    return RC.DISABLED;
  }
  if (!keyInfo) {
    err(`claude-api-safe: no ${KEY_VAR} stored — skipping.${switches.webGuide ? ' Offer the one-time web guide (deep-knowledge/api-credits.md).' : ''}\n`);
    return RC.NO_KEY;
  }
  const until = activeLimit({ home, now });
  if (until) {
    err(`claude-api-safe: API credit exhausted — skipped until ${until} (reset early: claude-api-safe.js --reset-limit).\n`);
    return RC.LIMIT;
  }

  let prompt = opts.prompt;
  if (prompt === '-' || prompt === null) prompt = readStdin ? readStdin() : fs.readFileSync(0, 'utf8');
  if (!prompt || !prompt.trim()) {
    err('claude-api-safe: empty prompt\n');
    return RC.ERROR;
  }

  const timeoutS = Number(env.CLAUDE_API_SAFE_TIMEOUT) > 0 ? Number(env.CLAUDE_API_SAFE_TIMEOUT) : DEFAULT_TIMEOUT_S;
  const model = opts.model || env.CLAUDE_API_SAFE_MODEL || DEFAULT_MODEL;
  const effort = opts.effort || env.CLAUDE_API_SAFE_EFFORT || null;
  if (effort && !EFFORTS.includes(effort)) {
    err(`claude-api-safe: --effort needs one of ${EFFORTS.join(', ')}, got "${effort}"\n`);
    return RC.ERROR;
  }
  const result = await callApi({
    key: keyInfo.key,
    prompt,
    model,
    maxTokens: Number.isInteger(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : DEFAULT_MAX_TOKENS,
    effort,
    timeoutMs: timeoutS * 1000,
    fetchImpl,
  });

  // An OK reply without a single text block is not a result: printing nothing
  // with rc 0 read as a clean review to every caller.
  if (result.rc === RC.OK && !result.text.trim()) {
    result.rc = RC.NO_TEXT;
    result.message = `no text in the reply (stop_reason ${result.stopReason || 'unknown'}, ${(result.usage && result.usage.output_tokens) || 0} output tokens)`
      + (result.stopReason === 'max_tokens' ? ' — thinking used up the output budget; raise --max-tokens or lower --effort' : '');
  }

  const usd = result.usage ? costOf(model, result.usage) : 0;
  const tokens = result.usage ? ` · ${result.usage.input_tokens || 0} in / ${result.usage.output_tokens || 0} out tokens · ~$${usd.toFixed(3)} on API credit` : '';
  logUsage({ home, now, tool: 'safe', tag: opts.tag || 'review', cwd, model, usage: result.usage, usd, rc: result.rc });
  if (result.rc === RC.OK) {
    out(result.text.endsWith('\n') ? result.text : result.text + '\n');
    if (result.stopReason === 'max_tokens') err('claude-api-safe: WARNING reply cut at max_tokens — the text above may be incomplete\n');
    if (result.usage) err(`claude-api-safe: ${tokens.slice(3)}\n`);
    return RC.OK;
  }
  if (result.rc === RC.NO_TEXT) {
    err(`claude-api-safe: ${result.message}${tokens}\n`);
    return RC.NO_TEXT;
  }
  if (result.rc === RC.LIMIT) {
    const stored = storeLimit({ home, now, reason: result.message });
    err(`claude-api-safe: API credit exhausted (${result.message}) — skipped until ${stored}.\n`);
    return RC.LIMIT;
  }
  err(`claude-api-safe: ${result.message}\n`);
  return result.rc;
}

module.exports = {
  RC, KEY_VAR, ENV_FILE, LIMIT_FILE, USAGE_FILE, DEFAULT_MODEL, PRICES,
  parseEnvFile, resolveKey, loadSwitches, activeLimit, storeLimit, resetLimit,
  costOf, costParts, costPartsOfSum, addParts, addUsage, logUsage, usageSummary,
  parseArgs, postMessages, textOf, callApi, sessionLine, run,
};

if (require.main === module) {
  run(process.argv.slice(2)).then((rc) => { process.exitCode = rc; });
}
