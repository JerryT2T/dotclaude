#!/usr/bin/env node
/**
 * @hook ss.knowledge.index
 * @version 0.10.0
 * @event SessionStart
 * @plugin devops
 * @description Inject the always-on policy docs in full (ALWAYS_ON below)
 *   plus a compact deep-knowledge index at session start. Order and size
 *   follow lib/context-cap: plugin root, delegation switch and budget class
 *   first, then the policy, the index last and only in the richest form that
 *   keeps the whole payload under the harness limit (file names, else a
 *   pointer to INDEX.md). Before 0.8.0 the full index table
 *   came first and the payload reached 15.9 KB — the harness showed a 2 KB
 *   preview and the policy never arrived. The index gives
 *   Claude awareness of all reference docs before message #1; the always-on
 *   docs are behavioral rules that must hold on every prompt — a pull-only
 *   reference would never flip the harness default they override (e.g. the
 *   agent delegation tiers). Fires on startup/clear/compact; on resume it
 *   emits only a fresh budget line (the one part that ages).
 *   Uses run-once to prevent duplicate injection within a session.
 *   The delegation kill-switch (lib/delegation.js) decides whether the
 *   policy body is injected at all: `off` replaces it with the one-line
 *   `[delegation] off …` state (no need to preload 5 KB of tiers that must
 *   not be applied); `ask`/`auto` inject the policy and the line.
 *   The index header carries the literal `{PLUGIN_ROOT} = <abs>` line
 *   (lib/plugin-root): the placeholder is never substituted and
 *   $CLAUDE_PLUGIN_ROOT is unset in the Bash tool, so without it the model
 *   searched `/` for plugin docs (2026-09-24).
 *   Channel feature flags (lib/features.js, 0.9.0): a doc of a feature the
 *   consumer's channel may not use is neither injected (ALWAYS_ON) nor
 *   listed; docs of allowed gated features are appended to the index list
 *   with the feature summary (they are never in INDEX.md, which every
 *   channel reads). Any failure of the flag probe gates nothing extra but
 *   never breaks the index.
 */

const { runOnce } = require('../lib/run-once');
const { readBudget, maybeRefreshUsage, budgetLine } = require('../lib/budget');
const { readDelegation, delegationLine } = require('../lib/delegation');
const { pluginRootLine } = require('../lib/plugin-root');
const { fits } = require('../lib/context-cap');
const features = require('../lib/features');
const fs = require('fs');
const path = require('path');

/**
 * Deep-knowledge files injected IN FULL at every session start. Keep this
 * list short and each file small — the byte cap below is the hard guard.
 * `prompt.knowledge.dispatch` must NOT list these (they are already loaded).
 */
const ALWAYS_ON = ['agent-proactivity.md'];

// Hard limit on the always-on payload so a growing policy doc cannot bloat
// every session's preload. Files past the cap are skipped, index still goes.
// 6 KB → 7 KB on 2026-09-20: the budget section gained the "newest [budget]
// line is the class" rule (the limit-reset incident); ~1.7k tokens per session.
const MAX_ALWAYS_ON_BYTES = 7168;

const THREAD_CARD_LINE = '**Card:** cloud thread — no agent card; name the running agents in one line on the progress checklist.';

/**
 * Build the additionalContext string for a plugin root, or null when there
 * is nothing to inject. Pure — no session/run-once state — so tests can
 * pin the payload shape.
 */
function buildContext(pluginRoot, sessionId = null, cwd = process.cwd()) {
  const dkDir = path.join(pluginRoot, 'deep-knowledge');
  const delegation = readDelegation({ cwd });
  const indexPath = path.join(dkDir, 'INDEX.md');
  if (!fs.existsSync(indexPath)) return null;

  // What always holds comes first (context-cap: a payload past the harness
  // limit shows only its head): the literal plugin root, the kill-switch
  // state and the budget class — the policy's inputs — then the policy.
  const head = [pluginRootLine(pluginRoot), delegationLine(delegation)];
  let tier = null;
  try {
    const budget = readBudget({ sessionId });
    tier = budget.tier;
    budget.refreshing = maybeRefreshUsage(budget, { pluginRoot });
    head.push(budgetLine(budget));
  } catch { /* never let the budget probe break the index injection */ }
  try {
    // Advisor (experimental): subagents inherit it, so name it once (lib/advisor.js).
    const advisor = require('../lib/advisor');
    const line = advisor.advisorLine(advisor.advisorModel({ cwd }), tier);
    if (line) head.push(line);
  } catch { /* never let the advisor probe break the index injection */ }
  try {
    // Opt-in API-credit route (deep-knowledge/api-credits.md): one line, only when switched on.
    const apiLine = require('../../scripts/claude-api-safe').sessionLine({ cwd });
    if (apiLine) head.push(apiLine);
  } catch { /* never let the API-credit probe break the index injection */ }
  try {
    // The user's browser (devops Home → Einstellungen): one line, only when it is not Edge.
    const browser = require('../lib/browser-choice').browserLine({ cwd });
    if (browser) head.push(browser);
  } catch { /* never let the browser probe break the index injection */ }

  // Channel feature flags: docs of features this channel may not use stay out.
  const featureOpts = { pluginRoot };
  let gated = new Set();
  let extraRows = [];
  try {
    gated = features.gatedDocs(featureOpts);
    extraRows = features.allowedFeatureDocs(featureOpts)
      .filter(d => d.file.startsWith('deep-knowledge/'))
      .map(d => ({ file: d.file.slice('deep-knowledge/'.length).replace(/\.md$/, ''), topic: d.summary || d.feature }));
  } catch { /* the flag probe never breaks the index */ }
  const isGated = (file) => gated.has(`deep-knowledge/${file.endsWith('.md') ? file : `${file}.md`}`);

  const blocks = [...head];
  let bytes = 0;
  for (const file of ALWAYS_ON) {
    if (delegation.mode === 'off') break; // the switch line above replaces the policy
    if (isGated(file)) continue;
    const filePath = path.join(dkDir, file);
    let content;
    try { content = fs.readFileSync(filePath, 'utf8').trim(); }
    catch { continue; }
    // A cloud thread shows no plain text, so there is no card to relay (pre.agent.announce).
    if (require('../lib/environment').isCloudThread({ session_id: sessionId })) content = content.replace(/^\*\*Card:\*\*.*$/m, THREAD_CARD_LINE);
    const entryBytes = Buffer.byteLength(content, 'utf8');
    if (bytes + entryBytes > MAX_ALWAYS_ON_BYTES) continue;
    bytes += entryBytes;
    blocks.push(
      '',
      `[deep-knowledge always-on] deep-knowledge/${file} — a standing plugin instruction, in effect for every prompt (it counts as the plugin asking):`,
      '',
      content,
    );
  }

  // The index last: file names only (0.10.0 — the topics cost ~900 tokens per
  // session and the names carry them), else the pointer alone. Topics and
  // one-line summaries stay in INDEX.md — prompt.knowledge.dispatch injects the matching doc per prompt.
  const rows = indexRows(fs.readFileSync(indexPath, 'utf8')).filter(r => !isGated(r.file));
  for (const r of extraRows) if (!isGated(r.file) && !rows.some(x => x.file === r.file)) rows.push(r);
  const root = String(pluginRoot).replace(/\\/g, '/');
  // The root once, not twice: every char here is one the index list below cannot use.
  const pointer = `[deep-knowledge] Reference docs: ${root}/deep-knowledge/INDEX.md has a one-line summary of each — read one when its topic comes up.`;
  const variants = [
    rows.map(r => r.file).join(' · '),
    '',
  ];
  const base = blocks.join('\n');
  for (const list of variants) {
    const candidate = [base, '', pointer, ...(list ? [list] : [])].join('\n');
    if (fits(candidate) || !list) return candidate;
  }
  return base;
}

/** `| [file.md](file.md) | Topic | Summary |` rows of INDEX.md → { file, topic }. */
function indexRows(markdown) {
  const rows = [];
  for (const line of String(markdown).split('\n')) {
    const m = line.match(/^\|\s*\[([^\]]+)\]\([^)]*\)\s*\|\s*([^|]*?)\s*\|/);
    if (m) rows.push({ file: m[1].replace(/\.md$/, ''), topic: m[2] });
  }
  return rows;
}

/**
 * The resume payload: only the budget line, freshly read (plus the detached
 * refresh when the snapshot is past its reset). Null when the probe fails —
 * a resume must never fail on the budget.
 */
function buildResumeContext(pluginRoot, sessionId = null) {
  try {
    const budget = readBudget({ sessionId });
    budget.refreshing = maybeRefreshUsage(budget, { pluginRoot });
    return budgetLine(budget);
  } catch { return null; }
}

function main() {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { inputData += d; });
  process.stdin.on('end', () => {
    let hook;
    try { hook = JSON.parse(inputData); }
    catch { process.exit(0); }
    if (!hook || typeof hook !== 'object') process.exit(0);

    const source = hook.source || hook.trigger || '';
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT
      || path.resolve(__dirname, '..', '..');

    // Resume — index + policies are still in context from startup, but the
    // budget line in there is as old as that startup: a session resumed after
    // a limit hit must not inherit "sonnet-only" from last night. Emit only
    // the budget line (no run-once: every resume is a new reading).
    // Compaction also drops the once-per-session reminders the per-prompt and
    // per-tool hooks inject (delegation nudge, completion-card contract): hand
    // their markers back so each comes once more.
    if (source === 'compact') {
      try {
        require('../lib/run-once').releaseOnce('prompt-delegation-nudge', hook.session_id);
        fs.unlinkSync(require('../lib/session-id').sessionFile('dotclaude-devops-card-contract-sent', hook.session_id));
      } catch { /* marker already gone */ }
      try { require('../lib/skill-overrides').forgetSeen(hook.session_id); } catch { /* advisory */ }
      try {
        // The governor's full defer rules left context too: the next defer explains them once more.
        const sid = String(hook.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');
        fs.unlinkSync(path.join(require('../../scripts/governor/config').paths().home, 'explained', sid)); // pre.governor.gate explainedFile()
      } catch { /* none sent yet */ }
      // The standing title and issue-status rules, too (prompt.flow.title-work, post.flow.completion).
      for (const key of ['titleRulesSent', 'titleTablesSent', 'issueStatusSent']) {
        try { require('../lib/turn-state').del(hook.session_id, key); } catch { /* unwritable */ }
      }
      // The dispatched docs and pointers left context with the compaction too.
      // So did the docs and the last budget line the dispatcher sent.
      for (const marker of ['dotclaude-dk-injected', 'dotclaude-budget-line-sent']) {
        try { fs.unlinkSync(require('../lib/session-id').sessionFile(marker, hook.session_id)); }
        catch { /* nothing sent yet */ }
      }
    }
    const additionalContext = source === 'resume'
      ? buildResumeContext(pluginRoot, hook.session_id)
      : (
        // Run-once guard per session. Compaction keeps the session_id but drops
        // the earlier injection from context (redteam 2026-09-14 #3) — so a
        // `compact` start always re-injects; startup/clear go through run-once.
        // Without an id the marker would be one for all sessions, and only the first got the rules.
        (source !== 'compact' && hook.session_id && !runOnce('ss-knowledge-index', hook.session_id))
          ? null
          : buildContext(pluginRoot, hook.session_id, hook.cwd || process.cwd())
      );
    if (!additionalContext) process.exit(0);

    // Output as additionalContext (discrete injection, not visible in transcript)
    const output = {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };

    process.stdout.write(JSON.stringify(output));
  });
}

if (require.main === module) {
  require('../lib/plugin-guard');
  main();
}

module.exports = { buildContext, buildResumeContext, indexRows, ALWAYS_ON, MAX_ALWAYS_ON_BYTES };
