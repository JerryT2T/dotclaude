/**
 * @module card-pregate
 * @version 0.5.0
 * @plugin devops
 * @description stop.flow.guard's payload gates, checked by
 *   render_completion_card BEFORE it renders.
 *
 *   The Stop gate reads the card after the turn: a title with a status word,
 *   a code-change card without `validation`, a requirement gap or an
 *   undeclared background task each cost a full second render plus its
 *   widget — ~3.5k output tokens per block, 102 blocks in two days
 *   (benchmark 2026-09-27). Every one of these is decidable from the tool's
 *   own input plus the session flags and the transcript, so the tool refuses
 *   the call instead and names what to fix; nothing is rendered or shown.
 *
 *   The Stop gate stays exactly as it is — this is an earlier copy of the
 *   same rules (same regex, same classify(), same transcript scan, same
 *   reason texts), never a replacement. The gates it checks:
 *     3  title status word        (card-guard TITLE_STATUS_WORD_RE on `summary`)
 *     4  validation owed          (validation-pending flag, no `validation`)
 *     4b requirement gaps         (validation-gaps.classify with the open-task count)
 *     5  undeclared background work (pending-tasks scan, no `pending`)
 *   plus stop.flow.browsertest's Light gate (#612):
 *     V  verification owed       (light-pending, no light-verified, no test
 *                                 running in the background, no `verification`
 *                                 skip) — asked BEFORE the card, so a skip
 *                                 lands on the card instead of as prose below it
 *   plus one check of its own (#624):
 *     A  `analysis` after a change — the variant claims nothing changed, but
 *        this turn ran a write-type tool (file edit, implementing agent,
 *        DB write, deploy, delete, push)
 *   and one more (#617):
 *     G  web hand-off without the guide — the card leaves a manual website
 *        step for the user (guide-handoff.detectCardHandoff) and auto-guide
 *        did not run this turn; skipped when the transcript is unreadable
 *   and (#714):
 *     Q  question without `open` — a requirement waits on the user
 *        (`waitsOn: "user"`) but the card carries no `open` item, so its
 *        decision heading could not ask the user anything
 *   and (#709):
 *     S  security finding without `open` — `summary`, `changes` or `tests`
 *        name a CVE / GHSA / advisory / npm-audit finding (a clean audit
 *        excepted) but the card offers no open point to fix it
 *
 *   One refusal per identical finding: the same findings on the next call
 *   render anyway, so a false positive can never lock the card out — the
 *   Stop gate then decides, as before.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  titleStatusWordViolation, buildTitleStatusWordReason, buildValidationReason,
  buildValidationGapsReason, buildPendingReason, buildGuideHandoffReason, buildGuideUndeclaredReason, safeReadTranscript, PENDING_TAIL_BYTES,
} = require('./card-guard');
const { detectCardHandoff, unguidedCredentialItem, webGuideInvokedThisTurn } = require('./guide-handoff');
const validationGaps = require('./validation-gaps');
const { scanOpenTasksInFile, openTaskNames, withoutOwnShipAgent } = require('./pending-tasks');
const { processStartOf, launchedByProcess } = require('./process-start');
const { readSessionFile, sessionFile, writeSessionFile } = require('./session-id');
const {
  BG_RUN_MAX_MS, parseBackgroundRuns, VERIFICATION_EXEMPT_VARIANTS,
  cardSkipReason, buildCardVerificationReason,
} = require('./browsertest-guard');
const { BGRUN_FLAG } = require('./light-bgrun');
const { isPromptEntry } = require('./skill-invocations');
const { inRepoTree } = require('./repo-tree');

const EXACT = { exact: true };
const REFUSED_PREFIX = 'dotclaude-devops-card-pregate';

/** The session transcript: ~/.claude/projects/<any>/<sessionId>.jsonl, or null
 *  (shared with the card's session-title lookup, lib/session-title.js). */
const { findTranscript } = require('./session-title');

// #624 — tools whose use means the turn changed something, so `analysis`
// ("nothing changed anywhere") is the wrong card.
const FILE_WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const IMPLEMENTING_AGENT_RE = /(^|:)(builder|feature|designer)$/;
const WRITE_MCP_RE = /(apply_migration|deploy|delete|trash|merge_branch|merge_pull_request|create_or_update_file|push_files)/i;
const SQL_WRITE_RE = /\b(insert|update|delete|drop|alter|truncate|create)\b/i;
const SHELL_WRITE_RE = /(\brm\s|\bgit\s+push\b|\bDELETE\s+FROM\b|\bDROP\s+TABLE\b)/i;

/** The write-type tool a tool_use block counts as, or null. */
function writeToolLabel(block, cwd) {
  const name = String(block.name || '');
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  if (FILE_WRITE_TOOLS.has(name)) {
    // A file outside the repo's work tree (scratchpad, %TEMP%, ~/.claude) changes nothing the card ships.
    const target = input.file_path || input.notebook_path;
    return target && !inRepoTree(target, cwd) ? null : name;
  }
  if ((name === 'Agent' || name === 'Task') && IMPLEMENTING_AGENT_RE.test(String(input.subagent_type || ''))) {
    return `${name} ${input.subagent_type}`;
  }
  if (name.startsWith('mcp__')) {
    const short = name.slice(name.lastIndexOf('__') + 2);
    if (/execute_sql/i.test(short)) return SQL_WRITE_RE.test(String(input.query || '')) ? short : null;
    if (WRITE_MCP_RE.test(short)) return short;
    return null;
  }
  if ((name === 'Bash' || name === 'PowerShell') && SHELL_WRITE_RE.test(String(input.command || ''))) return name;
  return null;
}

/**
 * Write-type tools used THIS turn (back to the turn's opening prompt),
 * deduplicated, in first-seen order from the end.
 * @param {string} transcript raw JSONL
 * @returns {string[]}
 */
function writeToolsThisTurn(transcript, cwd) {
  if (typeof transcript !== 'string' || !transcript) return [];
  const seen = new Set();
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'user') {
      if (isPromptEntry(entry)) break;
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || block.type !== 'tool_use') continue;
      const label = writeToolLabel(block, entry.cwd || cwd);
      if (label) seen.add(label);
    }
  }
  return [...seen];
}

/**
 * Gate Q (#714): a requirement waits on the user but the card has no `open`
 * question — the card would offer ship (or nothing) instead of asking.
 */
function userWaitWithoutOpen(input) {
  if (validationGaps.GAP_EXEMPT_VARIANTS.has(input.variant)) return [];
  const open = Array.isArray(input.open)
    ? input.open.filter(it => (typeof it === 'string' ? it : it && it.text) && String(typeof it === 'string' ? it : it.text).trim())
    : [];
  if (open.length) return [];
  const validation = Array.isArray(input.validation) ? input.validation : [];
  return validation
    .filter(v => v && typeof v === 'object' && v.waitsOn === 'user' && v.status !== 'met')
    .map(v => String(v.requirement || v.evidence || '').trim() || '(unnamed requirement)');
}

function buildUserQuestionReason(requirements) {
  return [
    `[stop.flow.guard] Waits on the user without a question: ${requirements.slice(0, 3).join('; ')}.`,
    'A requirement with `waitsOn: "user"` means the next step is the answer of the user — the card must ask it (#714).',
    'Put the question into `open: [{ text: "<the question?>", reply: "<the answer as the user>" }]`:',
    'it becomes the decision heading and the card offers no Ship. Then render again;',
    'if the card really asks nothing, the same call renders on the next try.',
  ].join('\n');
}

/** A security finding named in card text (#709). */
const SECURITY_RE = /\b(?:CVE-\d{4}-\d+|CVE|GHSA(?:-[0-9a-z]{4}){0,3}|advisor(?:y|ies)(?![\s-]+(?:lock|board|only))|npm audit|vulnerab\w*|Sicherheitsl(?:ü|ue)cke\w*|Sicherheits-?schwachstelle\w*)\b/i;
/**
 * German "Schwachstelle" is any weak spot: "Architektur-Schwachstellen des
 * Plugins" blocked an architecture analysis as a security finding. It counts
 * unless a non-security qualifier names it (a compound like "Architektur-",
 * or one of those words right before it); "3 Schwachstellen in lodash" still
 * counts.
 */
const WEAK_SPOT_RE = /(?:([\p{L}]+)-)?schwachstelle\w*/giu;
const NON_SECURITY_QUALIFIER = /^(?:architektur|architekton|design|konzept|ux|ui|performance|prozess|workflow|usability|bedien)\w*$/i;
function namesSecurityWeakSpot(text) {
  for (const m of String(text).matchAll(WEAK_SPOT_RE)) {
    if (m[1]) { if (/^sicherheit/i.test(m[1])) return true; if (NON_SECURITY_QUALIFIER.test(m[1])) continue; return true; }
    const before = String(text).slice(Math.max(0, m.index - 60), m.index).split(/\s+/).filter(Boolean).slice(-2)
      .map((w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''));
    if (!before.some((w) => NON_SECURITY_QUALIFIER.test(w))) return true;
  }
  return false;
}
const namesSecurityFinding = (t) => SECURITY_RE.test(t) || namesSecurityWeakSpot(t);
/** A text that reports a clean audit names no finding. */
const CLEAN_AUDIT_RE = /\b(?:0|no|zero|keine?)\s+(?:known\s+|bekannten?\s+)?(?:vulnerabilit\w*|advisor(?:y|ies)|Schwachstelle\w*|Sicherheitsl(?:ü|ue)cke\w*)|\bfound 0\b|\bnpm audit\W+(?:clean|passed|ok|sauber)\b/i;

/**
 * The card fields a finding can hide in — summary, then one text per
 * `changes` / `tests` item (its strings joined, so "npm audit" + "found 0
 * vulnerabilities" is read as one clean line).
 */
function cardTexts(input) {
  const flat = (v) => (typeof v === 'string' ? [v]
    : Array.isArray(v) ? v.flatMap(flat)
      : v && typeof v === 'object' ? Object.values(v).flatMap(flat) : []);
  const items = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(it => flat(it).join(' — '));
  return [String(input.summary || ''), ...items(input.changes), ...items(input.tests)];
}

/**
 * Gate S (#709): the card names a security finding but offers nothing to do
 * about it — no `open` item. Returns the offending snippets, or [].
 */
function securityWithoutOpen(input) {
  const open = Array.isArray(input.open)
    ? input.open.filter(it => String(typeof it === 'string' ? it : (it && it.text) || '').trim())
    : [];
  if (open.length) return [];
  return cardTexts(input)
    .filter(t => namesSecurityFinding(t) && !CLEAN_AUDIT_RE.test(t))
    .map(t => t.trim().slice(0, 80));
}

function buildSecurityReason(snippets) {
  return [
    `[stop.flow.guard] Security finding without an open point: ${snippets.slice(0, 2).join('; ')}.`,
    'A CVE, GHSA, advisory or npm-audit finding is never summarised as harmless (#709) — the user acts on the card,',
    'not on prose above it. Put it into `open: [{ text: "<finding + risk>?", reply: "<the fix, as the user>" }]`',
    'and drop any "harmless"/"harmlos" from the title. Then render again;',
    'if the card really names no open finding, the same call renders on the next try.',
  ].join('\n');
}

/**
 * A `cwd` whose path separators were lost on the way (Bash halves
 * backslashes: `C:\Users\x` → `C:Usersx`) — a drive-relative Windows path no
 * caller means. The card resolves the concept link, repo mode and session
 * title from `cwd`, so such a card silently drops the concept URL line.
 */
function brokenCwd(input) {
  const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  return /^[A-Za-z]:(?![\\/])./.test(cwd) ? cwd : null;
}

function buildBrokenCwdReason(cwd) {
  return [
    `[stop.flow.guard] \`cwd\` is not a usable path: "${cwd.slice(0, 80)}" — its separators were lost (Bash halves backslashes).`,
    'The card reads the concept link, repo mode and session title from `cwd`; with this one they silently drop out.',
    'Pass the path with forward slashes (`C:/Users/...`) and render again.',
  ].join('\n');
}

function buildAnalysisWriteReason(tools) {
  return [
    `[stop.flow.guard] Variant \`analysis\` but this turn changed something: ${tools.join(', ')}.`,
    '`analysis` means nothing changed anywhere — an answer or an investigation (#624).',
    'Work done outside the repo (DB op, delete, deploy, migration, settings) → `fallback`;',
    'implementation handed to agents still running → `ready`/`test` + `pending`;',
    'a mode activation (batch, concept) → its override. Pick the right variant and render again;',
    'if `analysis` really is right, the same call renders on the next try.',
  ].join('\n');
}

/**
 * The gate findings for a card payload. Pure apart from what it is handed.
 *
 * @param {object} input            — the render_completion_card params
 * @param {object} ctx
 * @param {boolean} ctx.validationPending — the session owes a validation (flag)
 * @param {string[]|null} ctx.openTasks   — running background work by name; null = unknown
 * @param {null|{ kind?: string, red?: boolean }} ctx.verificationOwed — the Light
 *   check is owed and no test runs in the background (flags); null = not owed
 * @param {string[]} ctx.writeTools — write-type tools used this turn (#624)
 * @param {null|{ service?: string }} ctx.guideHandoff — web hand-off in the payload (#617)
 * @param {null|string} ctx.unguidedCredential — an open credential item of an unknown provider (#1371)
 * @param {boolean} ctx.guideInvoked — auto-guide ran this turn (#617)
 * @returns {string[]} one reason per failed gate (card-guard wording)
 */
function findings(input, { validationPending = false, openTasks = null, verificationOwed = null, writeTools = [],
  guideHandoff = null, unguidedCredential = null, guideInvoked = false } = {}) {
  const out = [];
  const word = titleStatusWordViolation(String(input.summary || ''));
  if (word) out.push(buildTitleStatusWordReason(word));

  const validation = Array.isArray(input.validation) ? input.validation : [];
  if (validationPending && validation.length === 0) out.push(buildValidationReason());

  if (!validationGaps.GAP_EXEMPT_VARIANTS.has(input.variant)) {
    const open = validationGaps.openItems(validation);
    if (open.length) {
      const { gaps } = validationGaps.classify(open, { openTasks: openTasks === null ? null : openTasks.length });
      if (gaps.length) out.push(buildValidationGapsReason(gaps, openTasks || []));
    }
  }

  const pending = Array.isArray(input.pending) ? input.pending.filter(Boolean) : [];
  const dismissed = typeof input.pendingDismissed === 'string' && input.pendingDismissed.trim().length >= 20;
  const live = withoutOwnShipAgent(openTasks, input.variant);
  if (live && live.length > 0 && pending.length === 0 && !dismissed) out.push(buildPendingReason(live));

  if (verificationOwed && !VERIFICATION_EXEMPT_VARIANTS.has(input.variant) && !cardSkipReason(input)) {
    out.push(buildCardVerificationReason(verificationOwed.kind, { red: verificationOwed.red === true }));
  }

  if (input.variant === 'analysis' && Array.isArray(writeTools) && writeTools.length > 0) {
    out.push(buildAnalysisWriteReason(writeTools));
  }

  if (guideHandoff && !guideInvoked) out.push(buildGuideHandoffReason(guideHandoff.service));
  else if (unguidedCredential && !guideInvoked) out.push(buildGuideUndeclaredReason(unguidedCredential));

  const waiting = userWaitWithoutOpen(input);
  if (waiting.length) out.push(buildUserQuestionReason(waiting));

  const security = securityWithoutOpen(input);
  if (security.length) out.push(buildSecurityReason(security));

  const cwd = brokenCwd(input);
  if (cwd) out.push(buildBrokenCwdReason(cwd));
  return out;
}

/**
 * The Light check this session still owes, read from stop.flow.browsertest's
 * flags — or null. A test still running in the background owes nothing yet:
 * its result settles it (light-bgrun, BG_RUN_MAX_MS).
 */
function readVerificationOwed(sessionId) {
  const flag = (name) => readSessionFile(`dotclaude-devops-${name}`, sessionId, EXACT);
  if (!flag('light-pending') || flag('light-verified')) return null;
  const bgrun = readSessionFile(BGRUN_FLAG, sessionId, EXACT);
  if (bgrun) {
    const now = Date.now();
    if (parseBackgroundRuns(bgrun.content).some(r => now - r.at < BG_RUN_MAX_MS)) return null;
  }
  const kind = flag('light-kind');
  return { kind: (kind && kind.content.trim()) || 'any', red: flag('light-red') !== null };
}

/**
 * Decide whether render_completion_card refuses this call.
 * @returns {{ refuse: false } | { refuse: true, text: string }}
 */
function check(input, { home, tmp } = {}) {
  const sessionId = input && input.session_id;
  if (!sessionId || sessionId === 'unknown') return { refuse: false };
  // Render tests draw cards with gaps on purpose; the Stop gate is unaffected.
  if (process.env.DEVOPS_CARD_PREGATE === '0') return { refuse: false };
  try {
    const validationPending = readSessionFile('dotclaude-devops-validation-pending', sessionId, EXACT) !== null;
    const transcriptPath = findTranscript(sessionId, home, input && input.cwd);
    const transcript = transcriptPath ? safeReadTranscript(transcriptPath, PENDING_TAIL_BYTES) : '';
    // Work launched before this process started died with it (CLI update, app
    // restart): no notification will ever close it, so it is not still running.
    const openTasks = transcript ? openTaskNames(launchedByProcess(
      scanOpenTasksInFile(transcriptPath, PENDING_TAIL_BYTES, { times: true }),
      processStartOf(sessionId, { home }),
    )) : null;
    const verificationOwed = readVerificationOwed(sessionId);
    const writeTools = writeToolsThisTurn(transcript, input && input.cwd);
    // #617: no transcript → whether the guide ran is unknown, so no nudge.
    const guideHandoff = transcript ? detectCardHandoff(input) : null;
    const unguidedCredential = transcript && !guideHandoff ? unguidedCredentialItem(input) : null;
    const guideInvoked = guideHandoff || unguidedCredential ? webGuideInvokedThisTurn(transcript) : false;
    const reasons = findings(input, { validationPending, openTasks, verificationOwed, writeTools, guideHandoff, unguidedCredential, guideInvoked });

    const file = tmp ? path.join(tmp, `${REFUSED_PREFIX}-${sessionId}`) : sessionFile(REFUSED_PREFIX, sessionId);
    if (reasons.length === 0) {
      try { fs.unlinkSync(file); } catch { /* none */ }
      return { refuse: false, dismissed: dismissedNames(input, openTasks) };
    }
    // The guide question is asked once: the author who answers it with
    // `guide: "web"` must not meet it again in the other wording (#1371).
    const sig = crypto.createHash('sha1').update(reasons.map(r => (r.includes('(#617)') ? 'guide' : r)).join('\n')).digest('hex');
    let prev = null;
    try { prev = fs.readFileSync(file, 'utf8').trim(); } catch { /* first time */ }
    if (prev === sig) {
      try { fs.unlinkSync(file); } catch { /* gone */ }
      return { refuse: false }; // same findings twice: render; the Stop gate decides
    }
    writeSessionFile(file, sig);
    return { refuse: true, text: refusalText(reasons) };
  } catch {
    return { refuse: false }; // never lose a card to the pre-check
  }
}

/** Minimum length of a `pendingDismissed` reason (#807). */
const DISMISS_MIN = 20;

/** Open work the card dismissed with a stated reason, so the card can show it. */
function dismissedNames(input, openTasks) {
  const live = withoutOwnShipAgent(openTasks, input && input.variant) || [];
  const reason = input && typeof input.pendingDismissed === 'string' ? input.pendingDismissed.trim() : '';
  const declared = Array.isArray(input && input.pending) && input.pending.filter(Boolean).length > 0;
  return live.length > 0 && reason.length >= DISMISS_MIN && !declared ? live : [];
}

function refusalText(reasons) {
  const head = [
    '[card-pregate] Not rendered — this card would be blocked by stop.flow.guard after the turn.',
    'Fix the call and render again (nothing was shown, no widget is owed):',
  ];
  const body = reasons.length === 1
    ? [reasons[0]]
    : reasons.map((r, i) => `(${i + 1}/${reasons.length}) ${r}`);
  return [...head, '', ...body].join('\n').replace(/\[stop\.flow\.guard\] /g, '');
}

module.exports = { check, dismissedNames, findings, findTranscript, readVerificationOwed, refusalText, writeToolsThisTurn, REFUSED_PREFIX };
