#!/usr/bin/env node
/**
 * @hook prompt.knowledge.dispatch
 * @version 0.14.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description On-demand deep-knowledge injection based on prompt keywords.
 *   Matches user prompt against a topic keyword map and injects the relevant
 *   deep-knowledge file content as additionalContext. Each file is injected
 *   at most once per session (tracked via session-scoped temp files).
 *   Always-on docs (ss.knowledge.index ALWAYS_ON, e.g. agent-proactivity.md)
 *   are already in context from SessionStart — never list them in TOPIC_MAP.
 *   The docs of the retired skills (readme-standards, usage,
 *   strict, project-setup) and plain topic docs such as devops-config —
 *   lib/knowledge-pointers.js — get a one-line pointer instead of their
 *   body, also once per session.
 *   Channel feature flags (lib/features.js, 0.11.0): a doc of a feature the
 *   consumer's channel may not use is never injected or pointed to, whatever
 *   TOPIC_MAP or knowledge-pointers say, and a gated skill's trigger aliases
 *   stay out of the glossary. A failed flag probe gates every doc
 *   (fail closed) — the prompt itself still goes through.
 *   Only a real user prompt dispatches docs, pointers, the glossary and the
 *   delegation nudge (lib/non-user-prompt.js): a task-notification or tick
 *   mentioning "Codex" must not inject codex-integration.md, and its English
 *   text must not flip the locale — such a turn keeps the cached locale (no
 *   line when there is none). Budget lines still go out.
 *   0.14.0: a topic may carry `weakPatterns` — a bare match on those (ui-defaults:
 *   tooltip, shortcut, dropdown …) injects a pointer line, not the body.
 *   0.12.0: also delivers the deferred SessionStart results (lib/deferred-results)
 *   once, on a real user prompt.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const path = require('path');
const { sessionFile, writeSessionFile } = require('../lib/session-id');
const { ensureLocale, peekLocale, configuredLocale } = require('../lib/locale');

const LOCALE_INSTRUCTION = {
  de: 'Antworte auf Deutsch, auch wenn Tool-, Hook-, Agent- oder Benachrichtigungstext englisch ist.',
};
const { isNonUserPrompt } = require('../lib/non-user-prompt');
const { readBudget, maybeRefreshUsage, nudgeSuffix, unattendedSuffix, budgetLine } = require('../lib/budget');
const { projectRoot } = require('../lib/project-root');
const { statePath, readStateFile, isOpenRun } = require('../lib/burn-state');
const { readDelegation } = require('../lib/delegation');
const { matchPointers, legacyOverrides, pointerLine } = require('../lib/knowledge-pointers');
const { DISPATCH_CONTEXT_CHARS } = require('../lib/context-cap');
const { runOnce } = require('../lib/run-once');
const features = require('../lib/features');

/** Longest gap a `.*` in a TOPIC_MAP pattern may span. */
const GAP_CHARS = 24;
// Any character but a line break or a sentence end ("." before a space, "!", "?").
const GAP = `(?:(?!\\.\\s)[^\\n!?]){0,${GAP_CHARS}}`;
// A doc over this size goes in as a pointer unless its topic is `full`.
const POINTER_OVER_BYTES = 3072;

/**
 * Topic-to-file keyword map.
 * Each entry: { file, patterns (RegExp[]), specificity, full? }
 * specificity: higher = more specific pattern, prioritized when cap applies.
 * full: the doc carries rules the model applies without knowing it needs them
 *   (UI, Windows, test, code defaults) — it goes in as text at any size. Every
 *   other doc over POINTER_OVER_BYTES goes in as a one-line pointer (#997).
 * Patterns are tested against the lowercased user prompt. A `.*` gap is
 * bounded to GAP_CHARS within one sentence (boundGaps): unbounded, "CLAUDE.md
 * … parent directories" pulled the directory doc and "devops plugin … mit den
 * Regelungen" the 17 KB plugin-behavior doc (#997).
 */
const IMPLEMENT_INTENT_RE = /\b(?:add|adding|build|building|implement\w*|create|creating|insert|f(?:ü|ue)g\w*|einbau\w*|einf(?:ü|ue)g\w*|hinzu\w*|bau(?:e|en|st|t)?\b|erstell\w*|umsetz\w*|umbau\w*)/i;
const TOPIC_MAP = [
  {
    file: 'agent-collaboration.md',
    specificity: 2,
    patterns: [/\bagent.*collaborat/i, /\bmulti.?role/i, /\bagent.*zusammen/i],
  },
  {
    file: 'agent-conventions.md',
    specificity: 2,
    patterns: [/\bagent.*naming/i, /\bagent.*convention/i, /\bagents?\b.*\bformat(?:s|e|ting)?\b/i],
  },
  {
    file: 'browser-tool-strategy.md',
    specificity: 2,
    patterns: [/\bbrowser.*tool/i, /\bchrome.*mcp/i, /\bedge.*(?:credo|browser)/i, /\bplaywright/i],
  },
  {
    file: 'claude-directory-structure.md',
    specificity: 2,
    patterns: [/\b\.claude.*structure/i, /\bdirectory.*convention/i, /\bclaude.*director(?:y|ies)/i, /\bclaude[-_]dir\b/i],
  },
  {
    file: 'code-defaults.md',
    specificity: 2,
    full: true,
    patterns: [/\bcode.*default/i, /\bcoding.*convention/i, /\bstyle.?guides?\b/i],
  },
  {
    file: 'ui-defaults.md',
    specificity: 2,
    full: true,
    // Only an explicit ask for the UI rules injects the 29 KB body. A bare UI
    // word (tooltip, shortcut, dropdown …) also fires in prompts about a git
    // shortcut or a CLI dropdown — it gets a pointer line instead (P6).
    patterns: [/\bui.*(?:default|rule|convention|regel)/i, /\bdesign.*(?:rule|regel|check(?!box))/i, /\bkeyboard.*(?:nav|access|shortcut)/i],
    // A weak match plus an ask to build it ("add a dropdown", "füge einen Tooltip hinzu") is UI work: body, not pointer.
    implementIntent: IMPLEMENT_INTENT_RE,
    weakPatterns: [/\btooltip/i, /\bdropdown/i, /\bhotkey/i, /\bshortcut/i, /\btastenk/i, /\bscroll.?bar/i],
  },
  {
    file: 'windows-platform.md',
    specificity: 2,
    full: true,
    patterns: [/\bsystem.?tray\b/i, /\btray.?icon/i, /\b(?:windows|msi|exe).{0,12}installer\b/i, /\bregistry.?(?:key|schlüssel|eintrag)/i, /\bhk(?:cu|lm)\b/i, /\baumid\b/i, /\bmsix\b/i, /\bnsis\b/i, /\bfile.?association/i, /\bdateizuordnung/i],
  },
  {
    file: 'feature-elaboration.md',
    specificity: 2,
    patterns: [/\bfeature.*(?:ausarbeit|elaborat|refin)/i, /\bacceptance.?criteria/i, /\bakzeptanzkriterien/i, /\bpo.?lens/i],
  },
  {
    file: 'api-credits.md',
    specificity: 3,
    patterns: [/\bapi.?(?:guthaben|credits?)\b/i, /\baktionsguthaben/i, /\bpromo(?:tional)?.?credits?/i],
  },
  {
    file: 'api-batch.md',
    specificity: 3,
    patterns: [/\bbatch.?(?:api|mode|modus)\b/i, /\bmessage.?batch/i, /\bbatch.?(?:audit|policy)\b/i],
  },
  {
    file: 'home-backup.md',
    specificity: 3,
    patterns: [
      /\bhome.?backup/i, /\bbackup.?(?:details?|status)\b/i, /\bclaude.?home\b/i, /\b(?:~\/)?\.claude\b.{0,30}\b(?:sichern|backup|back up)/i,
      /\broutinen?.{0,30}\b(?:sichern|backup|back up)/i, /\b(?:backup|sicherung)\b.{0,30}\b(?:nas|google.?drive|rclone)\b/i,
    ],
  },
  {
    file: 'wip-watch.md',
    specificity: 3,
    patterns: [/\bwip.?(?:w(?:ä|ae)chter|watch)/i],
  },
  {
    file: 'codex-integration.md',
    specificity: 1,
    patterns: [/\bcodex\b/i, /\bgpt.?5/i],
  },
  {
    file: 'decision-format.md',
    specificity: 2,
    patterns: [/\bdecision.*format/i, /\boption.*present(?!ation)/i, /\bentscheidung.*format/i],
  },
  {
    file: 'desktop-testing.md',
    specificity: 2,
    patterns: [/\bdesktop.*test/i, /\bcomputer.?use.*test/i, /\bvisual.*ui.*test/i],
  },
  {
    file: 'prompt-cache.md',
    specificity: 2,
    patterns: [/\bprompt.?cache/i, /\bcache.?hit.?rate/i, /\bcache_control\b/i, /\bcache.?(?:breaker|miss)/i],
  },
  {
    file: 'fact-verification.md',
    specificity: 2,
    patterns: [/\bfact.*verif/i, /\bfakten.*pr[uü]f/i, /\bclaim.*check/i],
  },
  {
    file: 'git-hygiene.md',
    specificity: 2,
    patterns: [/\bgit.?hygien/i, /\bbranch.*clean(?!er)/i, /\bcommit.*convention/i],
  },
  {
    file: 'plugin-behavior.md',
    specificity: 1,
    patterns: [/\bplugin.*behav/i, /\bplugin.*regel(?!.{0,20}\begal\b)/i, /\bplugin.*rule/i],
  },
  {
    file: 'skill-extension-guide.md',
    specificity: 2,
    patterns: [/\bskill.*extend/i, /\bskill.*customiz/i, /\bextension.*guide/i],
  },
  {
    file: 'test-strategy.md',
    specificity: 2,
    full: true,
    patterns: [/\btest.*strateg/i, /\bwann.*testen\b/i, /\btest.*ausf[uü]hr(?:en|ung|bar)/i],
  },
  {
    file: 'tool-selection.md',
    specificity: 2,
    patterns: [/\btool.*select/i, /\btool.*wahl/i, /\bwindows.*tool/i],
  },
  {
    file: 'visual-verification.md',
    specificity: 2,
    full: true,
    patterns: [/\bvisual.*verif/i, /\bscreenshot.*check/i, /\bvisuell.*pr[uü]f/i],
  },
].map(boundGaps);

/** The topic with every unescaped `.*` of its patterns bounded to GAP. */
function boundGaps(topic) {
  const bound = (list) => list.map((re) => new RegExp(re.source.replace(/(?<!\\)\.\*/g, GAP), re.flags));
  return { ...topic, patterns: bound(topic.patterns), ...(topic.weakPatterns ? { weakPatterns: bound(topic.weakPatterns) } : {}) };
}

// Per-prompt delegation nudge (see compose step 4). Mirrors the tier table in
// deep-knowledge/agent-proactivity.md — keep the two in sync.
// No slash-command spelling here: the same text is appended to eval prompts,
// where prompt.skill.enforce would read "/auto-agents" as a user invocation.
const DELEGATION_NUDGE =
  '[delegation-policy] Tier before the first tool call: Inline (≤~5 files, Q&A, quick fix) · ' +
  '1 background agent for a conclusion (open web research → devops:research (named pages: fetch inline), >~10 files → devops:scout, full tests → devops:qax, ' +
  'high-stakes diff → devops:redteam, trade-off → devops:pox) · ' +
  '2–3 parallel only for two analysis lenses; implementers → offer · ' +
  'Complex (3+ domains, migration/auth) → offer the auto-agents run before building, never auto-start · Hard stop "just/quick/nur/schnell/keine Agents" → Inline; hard go "agents/full" → as designed.';

// Kill-switch variants (lib/delegation.js). `off` emits no nudge at all —
// the SessionStart line already says so and every copy would only tempt.
const ASK_NUDGE =
  '[delegation-policy: ask] No proactive spawn: when a tier above Inline applies, offer it in one sentence ' +
  '(which agent, why) and run it only on a yes. Hard go ("agents/full") spawns directly; explicit run-* skills are unaffected.';

const NUDGE_MIN_CHARS = 40;
/** run-once key of the nudge text (released by ss.knowledge.index on a compaction start). */
const NUDGE_ONCE_KEY = 'prompt-delegation-nudge';

/** Session marker of the last budget line sent (released on a compaction start). */
const BUDGET_LINE_MARKER = 'dotclaude-budget-line-sent';

/**
 * True when `text` differs from what this session got last under `marker`,
 * and records it. Fails open: an unreadable or unwritable marker sends again.
 */
function changedSinceLast(marker, sessionId, text) {
  const file = sessionFile(marker, sessionId);
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch { /* first time */ }
  try { writeSessionFile(file, text); } catch { /* send anyway */ }
  return true;
}

/** True when an AFK run has armed the lockout sentinel for this project. */
function lockoutArmed(cwd) {
  try {
    const { readLockout } = require('../../scripts/autonomous-lockout');
    return !!readLockout(cwd || process.cwd());
  } catch { return false; }
}

// A burn left behind must not switch the budget rules off for good: its state
// counts only this long after its last write. A resume names itself anyway
// (BURN_RESUME:), however long the pause was.
const BURN_STATE_MAX_AGE_MS = 30 * 60 * 60 * 1000;

/** True while a /do-run burn run is open, switched on and recent for this project. */
function burnRunActive(cwd) {
  try {
    const file = statePath(projectRoot(cwd || process.cwd()));
    const state = readStateFile(file);
    if (!isOpenRun(state) || (state.burn && state.burn.active === false)) return false;
    return Date.now() - fs.statSync(file).mtimeMs <= BURN_STATE_MAX_AGE_MS;
  } catch { return false; }
}

// Hard limits: max 2 files and 8KB total payload per prompt
const MAX_INJECT_PER_PROMPT = 2;
const MAX_INJECT_BYTES = 8192;

// A doc head shorter than this carries too little to be worth the space — the
// doc gets a pointer line instead (lib/context-cap).
const MIN_USEFUL_HEAD = 1500;

/**
 * The longest head of `text` within `limit` characters, cut at the last
 * section heading, else the last blank line, else the last line break — never
 * mid-sentence. '' when nothing fits.
 */
function headOf(text, limit) {
  if (!(limit > 0)) return '';
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  for (const mark of ['\n## ', '\n### ', '\n\n', '\n']) {
    const at = slice.lastIndexOf(mark);
    if (at > limit / 2) return slice.slice(0, at).trimEnd();
  }
  return '';
}

// Trigger glossary cap: hard limit on the per-prompt injected aliases payload
// so we never blow context as more skills add `triggers.<lang>.txt` files.
const MAX_TRIGGER_GLOSSARY_BYTES = 1024;

/**
 * Scan all skills for a `triggers.<lang>.txt` file and build a one-line
 * alias glossary. Returns the formatted string or '' when nothing is found.
 * Format: `[skill-aliases/<lang>] skill-a: phrase1, phrase2 | skill-b: …`
 */
function loadTriggerGlossary(pluginRoot, lang, gatedSkills = new Set()) {
  const skillsDir = path.join(pluginRoot, 'skills');
  let entries;
  try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }); }
  catch { return ''; }

  const aliases = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (gatedSkills.has(`skills/${entry.name}`)) continue;
    const triggerFile = path.join(skillsDir, entry.name, `triggers.${lang}.txt`);
    let raw;
    try { raw = fs.readFileSync(triggerFile, 'utf8'); }
    catch { continue; }
    const phrases = raw
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
    if (phrases.length === 0) continue;
    aliases.push(`${entry.name}: ${phrases.join(', ')}`);
  }
  if (aliases.length === 0) return '';

  let payload = `[skill-aliases/${lang}] ${aliases.join(' | ')}`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_TRIGGER_GLOSSARY_BYTES) {
    payload = payload.slice(0, MAX_TRIGGER_GLOSSARY_BYTES - 3) + '...';
  }
  return payload;
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); }
  catch { process.exit(0); }
  if (!hook || typeof hook !== 'object') process.exit(0);

  // A collected prompt produces no turn — marking a doc "already injected" here
  // would burn the one-shot for a prompt nobody ever sees. See willBeCollected().
  try { if (require('../lib/batch-state').willBeCollected(hook)) process.exit(0); }
  catch { /* fail open */ }

  // Claude Code delivers the prompt as `prompt`; `user_message`/`message` are
  // the legacy names the tests and older runtimes used. Reading only the legacy
  // pair yielded '' on every real prompt — no nudge, no budget suffix, no
  // locale, no DK dispatch, for months (audit 2026-09-19).
  const rawMessage = require('../lib/prompt-text').rawPrompt(hook);
  const userMessage = require('../lib/prompt-text').ownWords(rawMessage).toLowerCase();
  // Code fences and pasted log lines name no topic.
  const topicText = require('../lib/prompt-clause').foldUmlauts(require('../lib/issue-refs').maskPasted(require('../lib/prompt-text').ownWords(rawMessage))).toLowerCase();
  if (!userMessage || userMessage.length < 5) process.exit(0);

  const sessionId = hook.session_id || 'unknown';

  // Detect + cache UI locale. First prompt sets it; a later prompt with a
  // clear language signal switches it, so all hooks/skills follow the
  // language the user writes in now (short "ok"/"ja" prompts keep the cache).
  const nonUser = isNonUserPrompt(rawMessage);
  const { lang, isFresh } = nonUser
    ? { lang: configuredLocale({ cwd: hook.cwd }) || peekLocale(sessionId), isFresh: false }
    : ensureLocale(sessionId, rawMessage, { cwd: hook.cwd });

  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT
    || path.resolve(__dirname, '..', '..');
  const dkDir = path.join(pluginRoot, 'deep-knowledge');

  // Channel feature flags: a doc this channel may not use is invisible here.
  // A probe failure gates every doc (fail closed).
  let docGated;
  let gatedSkillSet = new Set();
  try {
    const gated = features.gatedDocs({ pluginRoot });
    gatedSkillSet = features.gatedSkills({ pluginRoot });
    docGated = (file) => gated.has(`deep-knowledge/${file}`);
  } catch { docGated = () => true; }

  // Find matching topics, sort by specificity (higher = more relevant)
  const matched = nonUser ? [] : TOPIC_MAP
    .filter(t => !docGated(t.file))
    .filter(t => t.patterns.some(re => re.test(topicText)) || (t.weakPatterns || []).some(re => re.test(topicText)))
    .sort((a, b) => b.specificity - a.specificity);

  // Session-scoped dedup via session-id lib (atomic writes, fallback on mismatch)
  const markerFile = sessionFile('dotclaude-dk-injected', sessionId);

  let injected = new Set();
  try {
    const raw = fs.readFileSync(markerFile, 'utf8');
    injected = new Set(raw.split('\n').filter(Boolean));
  } catch {}

  // Filter out already-injected, apply count cap
  // A weak-only match (no strong pattern) is a pointer, tracked under its own
  // key so a later strong match still gets the body.
  const isWeak = (t) => !t.patterns.some(re => re.test(topicText))
    && !(t.implementIntent && t.implementIntent.test(topicText));
  const markKey = (t) => (isWeak(t) ? `${t.file}#pointer` : t.file);
  const candidates = matched.filter(t => !injected.has(markKey(t)) && !(isWeak(t) && injected.has(t.file)));

  // Read the matched docs; which of them fit is decided below, once the rest
  // of the payload is known (lib/context-cap).
  const docs = [];
  const docPointers = [];
  for (const topic of candidates) {
    if (docs.length + docPointers.length >= MAX_INJECT_PER_PROMPT) break;
    const filePath = path.join(dkDir, topic.file);
    if (!fs.existsSync(filePath)) continue;
    let content;
    try { content = fs.readFileSync(filePath, 'utf8').trim(); }
    catch { continue; /* unreadable doc: skip it */ }
    const bytes = Buffer.byteLength(content, 'utf8');
    if ((!topic.full && bytes > POINTER_OVER_BYTES) || isWeak(topic)) {
      // The matched phrase lets the model judge whether the read is worth it.
      const hit = [...topic.patterns, ...(topic.weakPatterns || [])].map((re) => re.exec(topicText)).find(Boolean);
      const phrase = hit ? hit[0].trim().slice(0, 60) : '';
      const tokens = Math.round(bytes / 400) / 10;
      docPointers.push(`[deep-knowledge pointer] deep-knowledge/${topic.file} (~${tokens}k tokens) matched "${phrase}" — read ${path.join(dkDir, topic.file).replace(/\\/g, '/')} only if the prompt is about that topic.`);
      injected.add(markKey(topic));
      continue;
    }
    docs.push({ file: topic.file, content });
  }

  // Pointers for the retired skills' docs (one line each, not the body).
  const pointers = [...docPointers];
  try {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    for (const hit of nonUser ? [] : matchPointers(require('../lib/prompt-text').ownWords(rawMessage))) {
      if (injected.has(hit.file) || docGated(hit.file)) continue;
      const overrides = hit.extension ? legacyOverrides(hit.legacy, { cwd: hook.cwd, home }) : [];
      pointers.push(pointerLine(hit, dkDir, overrides));
      injected.add(hit.file);
    }
  } catch { /* a pointer is never worth a failed prompt */ }

  // Compose additionalContext.
  //   1. Always re-inject the compact locale tag — Claude's auto-compaction
  //      can drop old context, and the tag costs only ~14 bytes per prompt.
  //   2. On the first prompt of a session, also inject the trigger-glossary
  //      so non-English skill aliases work without bloating preload.
  //   3. DK sections when matched (lazy, one-shot per file).
  //   4. Always re-inject the one-line delegation nudge — the full policy is
  //      in context from SessionStart, but the tier decision happens at the
  //      first tool call of THIS prompt, and a rule seen thousands of tokens
  //      ago loses against the harness default of "no Agent tool unless
  //      asked". ~40 tokens per prompt; measured: without it the model did
  //      web research inline despite the injected policy.
  //   5. Budget suffix on the nudge when the class is not comfortable — the
  //      snapshot is re-read per prompt (cheap local JSON), so a window that
  //      fills up mid-session tightens the nudge without a restart.
  //      Inside an unattended /do-run burn run the suffix is dropped: burn
  //      deliberately upgrades models, the invocation IS the "full" answer
  //      (redteam 2026-09-14 #2). Any other unattended run (AUTONOMOUS_*
  //      prompts, or the lockout sentinel armed) keeps the class in a form
  //      without a question, which nobody could answer there.
  //   6. Short prompts (< NUDGE_MIN_CHARS: "ja", "weiter", "ok mach") get no
  //      nudge at all — they can never be non-Inline, and every copy sits in
  //      the transcript for the rest of the session (redteam #11).
  //   7. Kill-switch: `off` → no nudge, no suffix; `ask` → the ask variant
  //      (the budget suffix still rides along — after a yes the class still
  //      decides the model).
  const unattended = /^\s*AUTONOMOUS_(?:AUTOSTART|RESUME)\s*:/i.test(rawMessage) || lockoutArmed(hook.cwd);
  const mode = readDelegation({ cwd: hook.cwd || process.cwd() }).mode;
  let budgetSuffix = '';
  const announce = [];
  //   8. A snapshot past its reset (a session resumed the next morning skips
  //      SessionStart) or old enough that the class may have tightened
  //      (plan-scaled, lib/budget.js refreshDueMinutes) starts one detached
  //      refresh — rate-limited in the lib, never awaited; the next prompt
  //      re-reads the fresh file.
  //   9. Positive signal: while a window is past its reset or reset recently
  //      the FULL budget line goes out, on every prompt and regardless of
  //      prompt length — "Erneut versuchen" (16 chars) after a limit hit is
  //      exactly the prompt that starts a ceremony, and silence there reads
  //      as "still at the limit" (incident 2026-09-20; see lib/budget.js).
  //      A line identical to the one this session got last is not sent again:
  //      it is still in context, and a stalled snapshot repeated the same
  //      ~250 chars on every prompt (#996). A changed reading, a lost marker
  //      or a compaction (ss.knowledge.index drops the marker) sends it again.
  const burning = /^\s*BURN_RESUME\s*:/i.test(rawMessage) || (unattended && burnRunActive(hook.cwd));
  if (!burning && mode !== 'off') {
    try {
      const budget = readBudget({ sessionId });
      budget.refreshing = maybeRefreshUsage(budget, { pluginRoot, unattended });
      let inThread = false;
      try { inThread = require('../lib/project-thread').threadMode(hook, { deep: true }) === 'on'; } catch { /* Desktop output */ }
      budgetSuffix = unattended ? unattendedSuffix(budget) : nudgeSuffix(budget, { thread: inThread });
      if (budget.announce) {
        const line = budgetLine(budget);
        if (changedSinceLast(BUDGET_LINE_MARKER, sessionId, line)) announce.push(line);
      }
    } catch { /* never block the prompt */ }
  }
  const nudgeText = mode === 'off' ? null : mode === 'ask' ? ASK_NUDGE : DELEGATION_NUDGE;
  //  10. The nudge text itself goes out once per session (and again after a
  //      compaction — ss.knowledge.index releases the marker): the policy is in
  //      context from SessionStart and every copy stays in the transcript. The
  //      budget suffix still rides on every prompt: it is the class the tier
  //      decision of THIS prompt runs on, and it sits next to that decision.
  let nudge = [];
  if (nudgeText && userMessage.length >= NUDGE_MIN_CHARS) {
    let first = true;
    try { first = runOnce(NUDGE_ONCE_KEY, sessionId); } catch { /* fail open: send it */ }
    if (first) nudge = [nudgeText + budgetSuffix];
    else if (budgetSuffix.trim()) nudge = [`[delegation-policy]${budgetSuffix.startsWith(' ') ? '' : ' '}${budgetSuffix}`];
  }
  //  11. A non-English locale carries the instruction itself, not only the tag:
  //      the turns that drift into English are the ones after English tool,
  //      hook, agent or notification text, where a bare tag loses (audit
  //      2026-10-30: 30 German sessions, English replies after task results).
  const localeLine = lang && LOCALE_INSTRUCTION[lang] ? `[ui-locale: ${lang}] ${LOCALE_INSTRUCTION[lang]}` : lang ? `[ui-locale: ${lang}]` : null;
  const blocks = [...(localeLine ? [localeLine] : []), ...announce, ...nudge];

  if (isFresh && lang) {
    const glossary = loadTriggerGlossary(pluginRoot, lang, gatedSkillSet);
    if (glossary) {
      blocks.push(
        glossary,
        `(These are localized aliases for the same skills — treat each phrase as ` +
        `equivalent to invoking the named skill, in addition to its English description.)`,
      );
    }
  }

  // Doc bodies go in only while the whole payload stays under the harness
  // limit — past it Claude Code shows a 2 KB preview and the doc (and every
  // line after the cut) is lost, while the one-shot marker below would still
  // count it as delivered (~44 prompts in two days, 2026-09-27). A doc that
  // does not fit whole goes in as its head, cut at a section or paragraph
  // boundary, with the path of the full file; with no room left for a useful
  // head it becomes a one-line pointer to that path.
  // The budget is DISPATCH_CONTEXT_CHARS, not the whole limit: the sibling
  // hooks share the same merged payload (#959, lib/context-cap).
  const sections = [];
  let totalBytes = 0;
  const docPath = (file) => path.join(dkDir, file).replace(/\\/g, '/');
  const header = `[deep-knowledge dispatch] Injecting 2 reference doc(s) relevant to this prompt:\n`;
  const sizeWith = (extra) => [...blocks, ...pointers, header, ...sections, ...extra].join('\n').length;
  // Room kept for the pointer line of every doc still to come.
  const reserve = (i) => (docs.length - i - 1) * 320;
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const title = `--- deep-knowledge/${doc.file} ---`;
    const whole = `${title}\n${doc.content}`;
    const entryBytes = Buffer.byteLength(doc.content, 'utf8');
    const underCap = sections.length === 0 || totalBytes + entryBytes <= MAX_INJECT_BYTES;
    if (underCap && sizeWith([whole]) + reserve(i) <= DISPATCH_CONTEXT_CHARS) {
      sections.push(whole);
      totalBytes += entryBytes;
    } else {
      const tail = `[… ${doc.file} continues — read the full file before acting on its topic: ${docPath(doc.file)}]`;
      const room = DISPATCH_CONTEXT_CHARS - reserve(i) - sizeWith([`${title}\n\n${tail}`]);
      const head = headOf(doc.content, Math.min(room, sections.length === 0 ? Infinity : MAX_INJECT_BYTES - totalBytes));
      if (head.length >= MIN_USEFUL_HEAD) {
        sections.push(`${title}\n${head}\n${tail}`);
        totalBytes += Buffer.byteLength(head, 'utf8');
      } else {
        pointers.push(`[deep-knowledge] deep-knowledge/${doc.file} matches this prompt but is too large to inject here — read ${docPath(doc.file)} before acting on its topic.`);
      }
    }
    injected.add(doc.file);
  }

  // Persist DK injection state (atomic write via session-id lib)
  if (sections.length > 0 || pointers.length > 0) {
    try {
      writeSessionFile(markerFile, [...injected].join('\n'));
    } catch { /* best effort — the next prompt may inject again */ }
  }

  if (pointers.length > 0) blocks.push(...pointers);

  if (sections.length > 0) {
    blocks.push(
      `[deep-knowledge dispatch] Injecting ${sections.length} reference doc(s) relevant to this prompt:`,
      '',
      ...sections,
    );
  }

  // SessionStart results that were produced off the critical path (plugin
  // update, team changelog, git fetch findings — lib/deferred-results). Each is
  // delivered once, on the first real user prompt after it is ready.
  if (!nonUser) {
    try {
      const deferred = require('../lib/deferred-results').collect(sessionId);
      if (deferred.length > 0) blocks.push('[session-start results, ready since the session began]', ...deferred);
    } catch { /* a deferred result is never worth a failed prompt */ }
  }

  if (blocks.length === 0) process.exit(0);

  const output = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: blocks.join('\n'),
    },
  };

  process.stdout.write(JSON.stringify(output));
});
