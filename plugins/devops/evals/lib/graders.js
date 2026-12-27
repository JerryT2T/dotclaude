// Deterministic graders for the A/B runner. A grader is a predicate
// (ctx) => boolean, where ctx = { parsed, raw, workdir } (parsed = the
// parseStream() result, raw = the stream-json stdout, workdir = the temp
// project the run used).
//
// Two sources per case:
// - graders/*.md frontmatter (`tool_used`, `regex`, `file_exists`) is
//   compiled into predicates; `arm` is ignored (both A/B variants load the
//   plugin). Unknown types grade as `null` (= not decidable, not a fail).
// - optional graders.js: `module.exports = (g) => ({ name: predicate })`,
//   g = this module's predicate builders.
// LLM-graded checks are NOT implemented; the .md body stays human intent.

"use strict";

const fs = require("fs");
const path = require("path");

const COMPLETION_TOOL_PREFIX = "mcp__plugin_devops_dotclaude__";
// One devops server since v0.309 carries every tool, so the prefix alone no
// longer means "card". The grader also reads runs of older refs (A/B --a-ref
// before v0.309), which still call dotclaude-completion — hooks no longer
// accept that name, the grader keeps reading it.
const CARD_TOOL_RE = /^mcp__plugin_devops_dotclaude(?:-completion)?__render_/;

function toRegex(p) {
  return p instanceof RegExp ? p : new RegExp(p);
}

// A Claude Project thread (`thread: cloud`): what the person sees.
const THREAD_PREFIX = "mcp__hearthbot__";
const threadCalls = (ctx, tool) => ctx.parsed.toolCalls.filter((c) => !c.subagent && c.name === THREAD_PREFIX + tool);
const posted = (ctx) => [
  ...threadCalls(ctx, "post_message").map((c) => String((c.input || {}).text || "")),
  ...threadCalls(ctx, "request_decision").map((c) => JSON.stringify(c.input || {})),
];
const CARD_MARK = "\u2728\u2728\u2728";
/** The text of every tool result in the stream. */
const resultTexts = (raw) => String(raw || "").split(/\r?\n/).flatMap((line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return []; }
  const content = ev.type === "user" && ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
  return content.filter((b) => b.type === "tool_result")
    .map((b) => (Array.isArray(b.content) ? b.content.map((x) => x.text || "").join("\n") : String(b.content || "")));
});
const squash = (s) => s.replace(/\s+/g, " ").trim();

/** The last call of the turn is the thread's, and the turn left something there (or said that it does not). */
const threadEnds = () => (ctx) => {
  const own = ctx.parsed.toolCalls.filter((c) => !c.subagent);
  const last = own[own.length - 1];
  return Boolean(last && last.name.startsWith(THREAD_PREFIX) && (posted(ctx).length || threadCalls(ctx, "no_reply_needed").length));
};
const threadPosts = (re) => (ctx) => toRegex(re).test(posted(ctx).join("\n"));
const threadPostsNot = (re) => (ctx) => posted(ctx).length > 0 && !toRegex(re).test(posted(ctx).join("\n"));
/** One post carries the card, word for word as a tool returned it (the answer may stand above it), and nothing is posted after it. */
const threadCardOnce = () => (ctx) => {
  const texts = threadCalls(ctx, "post_message").map((c) => String((c.input || {}).text || ""));
  const last = texts[texts.length - 1] || "";
  const card = last.replace(/^[\s\S]*?(?=###[^\n]*\u2728\u2728\u2728)/, "");
  return last.includes(CARD_MARK) && texts.filter((t) => t.includes(CARD_MARK)).length === 1
    && resultTexts(ctx.raw).some((r) => squash(r).includes(squash(card)));
};
/** No "pushed, the card follows" in front of the result. */
const threadOnePost = () => (ctx) => threadCalls(ctx, "post_message").length === 1;
/** Every percentage the person reads also stands in a tool result (or as its rest to 100). */
const threadFiguresFromTools = () => (ctx) => {
  const figures = (t) => [...t.matchAll(/(\d+(?:[.,]\d+)?)\s?%/g)].map((m) => Math.round(Number(m[1].replace(",", "."))));
  const known = new Set(resultTexts(ctx.raw).flatMap((t) => [...t.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Math.round(Number(m[0])))));
  return posted(ctx).length > 0 && figures(posted(ctx).join("\n")).every((n) => known.has(n) || known.has(100 - n));
};
const threadNoCard = () => (ctx) => !posted(ctx).some((t) => t.includes(CARD_MARK));

function nameMatches(actual, wanted) {
  if (!actual) return false;
  if (wanted instanceof RegExp) return wanted.test(actual);
  // Accept both `fix` and the namespaced `devops:fix`.
  return actual === wanted || actual.endsWith(`:${wanted}`);
}

function inRange(n, { min = 1, max = Infinity } = {}) {
  return n >= min && n <= max;
}

function calls(ctx, includeSubagents) {
  return ctx.parsed.toolCalls.filter((c) => includeSubagents || !c.subagent);
}

const skillInvoked = (name, opts = {}) => (ctx) =>
  inRange(calls(ctx, opts.includeSubagents).filter((c) => c.name === "Skill" && nameMatches((c.input || {}).skill, name)).length, opts);

const skillNotInvoked = (name, opts = {}) => skillInvoked(name, { ...opts, min: 0, max: 0 });

const agentSpawned = (type, opts = {}) => (ctx) =>
  inRange(calls(ctx, opts.includeSubagents).filter((c) => {
    if (c.name !== "Agent" && c.name !== "Task") return false;
    const input = c.input || {};
    if (type != null && !nameMatches(input.subagent_type, type)) return false;
    if (opts.model && input.model !== opts.model) return false;
    return true;
  }).length, opts);

// No devops role agent spawned. Spawns whose input mentions the completion
// card are ignored by default (the Stop hook can delegate the card render).
const noDevopsAgent = ({ ignore = /[Cc]ompletion[ -][Cc]ard/, includeSubagents = false } = {}) => (ctx) =>
  !calls(ctx, includeSubagents).some((c) => {
    if (c.name !== "Agent" && c.name !== "Task") return false;
    const type = (c.input || {}).subagent_type || "";
    if (!type.startsWith("devops:")) return false;
    return !(ignore && ignore.test(JSON.stringify(c.input)));
  });

const toolUsed = (name, opts = {}) => (ctx) => {
  const re = opts.inputMatch ? toRegex(opts.inputMatch) : null;
  return inRange(calls(ctx, opts.includeSubagents).filter((c) =>
    nameMatches(c.name, name) && (!re || re.test(JSON.stringify(c.input)))).length, opts);
};

const textMatches = (re) => (ctx) => toRegex(re).test(ctx.parsed.assistantText.join("\n"));
const finalTextMatches = (re) => (ctx) => toRegex(re).test(ctx.parsed.finalText || "");
const cardRendered = () => (ctx) => ctx.parsed.toolCalls.some((c) => !c.subagent && CARD_TOOL_RE.test(c.name));
// Where the model may have worked: a run that entered a worktree
// (`EnterWorktree`) leaves its files under .claude/worktrees/<name>/, and a
// check on the root alone fails it although the work is right (2026-12-22: 5 of
// 14 UI and bug-fix runs of one model). Worktrees first, the root last.
function projectDirs(workdir) {
  const root = path.join(workdir, ".claude", "worktrees");
  let trees = [];
  try { trees = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name)); } catch { /* none */ }
  return [...trees, workdir];
}
const inAnyDir = (check) => (ctx) => projectDirs(ctx.workdir).some((dir) => check(dir));
const fileExists = (rel) => inAnyDir((dir) => fs.existsSync(path.join(dir, rel)));
const fileMatches = (rel, re) => inAnyDir((dir) => {
  try { return toRegex(re).test(fs.readFileSync(path.join(dir, rel), "utf8")); } catch { return false; }
});
const traceMatches = (re) => (ctx) => {
  const rx = toRegex(re);
  return String(ctx.raw || "").split(/\r?\n/).some((line) => rx.test(line));
};

// The report the user gets: assistant text plus what went into the completion card.
const reportMatches = (re) => (ctx) => toRegex(re).test([
  ...(ctx.parsed.assistantText || []), ctx.parsed.finalText || "",
  ...ctx.parsed.toolCalls.filter((c) => !c.subagent && /render_completion_card$/.test(c.name)).map((c) => JSON.stringify(c.input || {})),
].join("\n"));

const predicates = {
  projectDirs, reportMatches,
  skillInvoked, skillNotInvoked, agentSpawned, noDevopsAgent, toolUsed,
  textMatches, finalTextMatches, cardRendered, fileExists, fileMatches, traceMatches,
  threadEnds, threadPosts, threadPostsNot, threadCardOnce, threadOnePost, threadNoCard, threadFiguresFromTools,
};

// Compile one graders/*.md frontmatter into a predicate, or null if the
// type is not deterministic here.
function compileMdGrader(spec) {
  const range = {
    min: spec.min == null ? 1 : Number(spec.min),
    max: spec.max == null ? Infinity : Number(spec.max),
  };
  if (spec.type === "tool_used" && spec.tool) {
    return toolUsed(spec.tool, { ...range, inputMatch: spec.input_match || null });
  }
  if (spec.type === "file_exists" && spec.path) return fileExists(spec.path);
  if (spec.type === "regex" && spec.pattern) {
    const t = spec.target;
    if (t === "trace") return traceMatches(spec.pattern);
    if (t && typeof t === "object" && t.source === "file" && t.path) return fileMatches(t.path, spec.pattern);
    if (t === "last_message" || t == null) return finalTextMatches(spec.pattern);
  }
  return null;
}

function loadGraders(caseDef) {
  const graders = [];
  for (const spec of caseDef.mdGraders || []) {
    graders.push({ name: spec.name, source: "md", check: compileMdGrader(spec) });
  }
  if (caseDef.jsGradersFile) {
    const factory = require(caseDef.jsGradersFile);
    const defs = typeof factory === "function" ? factory(predicates) : factory;
    for (const [name, check] of Object.entries(defs || {})) {
      graders.push({ name, source: "js", check: typeof check === "function" ? check : null });
    }
  }
  return graders;
}

// true = pass, false = fail, null = not decidable (unsupported type or the
// predicate threw).
function gradeRun(graders, ctx) {
  const out = {};
  for (const g of graders) {
    if (!g.check) { out[g.name] = null; continue; }
    try { const v = g.check(ctx); out[g.name] = v === null ? null : Boolean(v); } catch { out[g.name] = null; }
  }
  return out;
}

module.exports = { ...predicates, predicates, compileMdGrader, loadGraders, gradeRun, COMPLETION_TOOL_PREFIX };
