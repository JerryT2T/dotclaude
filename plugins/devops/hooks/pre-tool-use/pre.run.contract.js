#!/usr/bin/env node
/**
 * @hook pre.run.contract
 * @version 0.7.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Edit|Write|NotebookEdit|Bash|PowerShell|Skill|mcp__plugin_devops_dotclaude__ship_release|mcp__plugin_devops_dotclaude__ship_run|mcp__plugin_devops_dotclaude__render_completion_card|mcp__.*__merge_pull_request
 * @description Refuse (exit 2) the tool call that would walk past an open
 *   obligation of the do-run RUN CONTRACT, or past a pending do-batch
 *   hand-off. Spec: docs/superpowers/specs/2026-09-24-run-contract-design.md
 *   (B fallback arm, D gates, E batch hand-off).
 *
 *   Gates: Edit/Write/NotebookEdit on a gated path and `git commit` →
 *   auto-agents + batch hand-off · branch creation (backlog) → the left
 *   segment's harden/polish/qa/do-ship · first Skill auto-agents (backlog) →
 *   triage · ship_release → everything incl. refine · a final completion card
 *   (MCP or the offline `--render-card <payload.json>` renderer) → auto-agents,
 *   harden, polish, qa, do-ship. Under ship: auto a shell release (`gh pr
 *   merge`, `gh api -X PUT …/pulls/N/merge`, a push onto main / master, a
 *   push of the current branch while that is main / master) and a GitHub MCP
 *   `*__merge_pull_request` call hit the release gate too (RT3-R4).
 *
 *   Fast path: none of run-contract.json / run-contract.pending /
 *   batch-handoff.json / run-contract.json.corrupt.pending in the work-tree
 *   root (lib/run-contract-store.js hasState) → exit 0 before loading the lib.
 *   qa counts changed code files from git only at release / card / branch
 *   gates, via lib/run-contract-qa.js (shared with the CLI, AUD-010); any git
 *   failure or an expired gitBudget means unknown and never blocks (AUD-019:
 *   one 15 s budget bounds the whole call's git chain, not just one call).
 *   An internal error never blocks. Kill switch: DOTCLAUDE_RUN_CONTRACT=off.
 *   Stdin, parsing and the reply go through lib/hook-input.js's runHook;
 *   main() walks the numbered steps 1–7 below in order.
 */

require('../lib/plugin-guard');

function batchBlock(RC) {
  return [
    '[run-contract] BLOCKED: a do-batch plan is waiting for its hand-off.',
    'A ready plan goes to Skill("devops:do-run", "--from=do-batch …"), a plan with',
    'open decisions to Skill("devops:auto-concept", "--from=do-batch …") — never',
    'implemented directly. Reading, exploring and planning stay allowed.',
    `Stale marker / not a do-batch hand-off: node "${RC.LIB_PATH}" batch-clear --reason "<why>"`,
    'Kill switch (every run-contract gate): DOTCLAUDE_RUN_CONTRACT=off',
  ].join('\n');
}

// AUD-019: one deadline for a whole gated call's git chain (base resolution,
// up to two diff attempts, ls-files, the release count and the pushHead
// branch check) — comfortably under the 60 s worst case the audit measured
// when each call re-armed its own 3-5 s timeout independently. R13: this
// ceiling now lives in git-timeout.js (TOTAL_GIT_BUDGET_MS) so the CLI's
// measureQa() shares it instead of falling back to a 5 s default.

/**
 * RT3-R4: is the work tree's current branch main / master? Asked only for a
 * `pushHead` call under ship: auto; a git failure or timeout means no (the
 * gate never blocks on unknown).
 * @param {object} [budget] shares the call's gitBudget() (AUD-019)
 * @param {number} [fallbackTimeoutMs] used only when no shared budget is
 *   given — H8: the caller passes git-timeout's SMALL_GIT_BUDGET_MS (it is
 *   required lazily inside main(), H-B17, so this module-scope function
 *   cannot reach for the constant itself).
 */
function onMainBranch(root, C, budget, fallbackTimeoutMs) {
  try {
    const opts = budget ? { budget } : { timeout: fallbackTimeoutMs };
    const b = C.gitLines(root, ['rev-parse', '--abbrev-ref', 'HEAD'], opts)[0];
    return b === 'main' || b === 'master';
  } catch { return false; }
}

/** The gates this call hits: {gates:[], batch:boolean, closes, base}. */
function classify(hook, root, cwd, C, budget) {
  const tool = (hook.tool_name || '');
  const input = C.toolInput(hook);
  if (C.EDIT_TOOLS.has(tool)) {
    return C.isGatedEdit(tool, input, root, cwd) ? { gates: ['edit'], batch: true } : null;
  }
  if (C.SHELL_TOOLS.has(tool)) {
    const f = C.shellCallFacts(hook, root, cwd, { after: false, budget });
    const gates = [];
    if (f.commit) gates.push('commit');
    if (f.itemBranch) gates.push('branch');
    if (f.card && f.card.final) gates.push('card');
    // gh pr merge / git push onto main|master → release gate (ship: auto only).
    if (f.release) gates.push('release');
    // RT3-R4: a push of the current branch is a release only on main / master (asked in main()).
    if (gates.length || f.pushHead) return { gates, batch: f.commit, shellRelease: true, pushHead: f.pushHead && !f.release };
    return null;
  }
  // RT3-R4: a GitHub MCP merge is a release, gated like a shell one (ship: auto only).
  if (C.MCP_MERGE_RE.test(tool)) return { gates: ['release'], batch: false, shellRelease: true };
  if (tool === 'Skill') {
    const RC = require('../lib/run-contract');
    return RC.skillName(input.skill || input.name) === 'auto-agents' ? { gates: ['auto-agents'], batch: false } : null;
  }
  if (C.isReleaseTool(tool)) {
    return { gates: ['release'], batch: false, closes: C.closesOf(input.body), base: input.base };
  }
  if (tool === C.RENDER_CARD) {
    return C.cardFacts(input).final ? { gates: ['card'], batch: false } : null;
  }
  return null;
}

/**
 * Spec B: a do-run started but its answers were never recorded — arm now.
 * @param {object} [budget] R12: the invocation's one overall deadline
 *   (git-timeout's gitBudget) — also bounds the transcript walk, not just
 *   the git chain that follows.
 */
function armFromPending(hook, root, RC, C, sessionId, budget) {
  const marker = RC.pendingArm(root, { sessionId });
  if (!marker) return null;
  // R1: a do-run that skipped the router (resume, machine prompt, backlog's
  // own sub-run) never replaces the contract the user already chose.
  if (RC.readContract(root, { sessionId })) { RC.clearPendingArm(root); return null; }
  const info = { stoppedOnBudget: false };
  let found = C.routerFromTranscript(hook.transcript_path, marker.at, RC, budget, info);
  // A Claude Projects thread asks the router on decision cards, or as a numbered reply (C1).
  let cards = null;
  if (!found && !info.stoppedOnBudget && require('../lib/project-thread').isThread(hook, { deep: true })) {
    ({ found, cards } = threadAnswers(hook, marker, RC, C, budget, info));
  }
  // R2 (red-team round 2 Q5): the budget cut the transcript walk short — arming
  // now would either use an incomplete router chain (found but partial) or
  // fall through to the click-through defaults though the real answers may
  // still be further back. Neither is the user's actual choice, so this call
  // arms nothing and — critically — keeps the marker: the NEXT gated call
  // (a fresh budget) retries the walk instead of silently losing the arm.
  if (info.stoppedOnBudget) return null;
  let fields = null;
  let source = 'router';
  if (found) {
    // H-C2c: a partial re-ask merges over the full answers before it — only
    // the fields it answered replace them (R7, like mergeRouterAnswers).
    for (const call of [...(found.earlier || []), found]) {
      const f = RC.parseRouterAnswers(call.questions, call.answers, { doRunArgs: marker.args });
      if (f) fields = fields ? { ...fields, ...RC.answeredFields(f) } : f;
    }
  }
  if (!fields) {
    source = 'fallback';
    // The click-through defaults: an empty Q4 arms Harden + Polish (both
    // always owed; Polish only on UI changes); the do-run args still set a preset mode.
    const q4 = { header: 'Durchgänge?', question: 'Durchgänge?', options: [] };
    fields = RC.parseRouterAnswers([q4], {}, { doRunArgs: marker.args });
  }
  // #1319: at a root that is no git repo (P:\Projects running per-repo
  // subagents) Harden and Polish have no scope — owing them there could only
  // end in a skip the session may not run. They are owed per repo instead.
  if (fields && !require('../lib/project-root').findRepoRoot(root)) fields = { ...fields, passes: [] };
  // A card nobody answered readably leaves its field assumed: the run is gated
  // on the defaults, but said as an assumption, and a later pick replaces it.
  if (cards && (cards.pending.length || cards.unread.length)) source = 'fallback';
  const h = RC.arm(root, { ...fields, source, sessionId: sessionId || marker.sessionId || null, ...(cards ? { cards } : {}) });
  // A failed write must not delete the marker (AUD-001): keep it so the next
  // gated call retries this same fallback arm.
  if (!h) return null;
  RC.clearPendingArm(root);
  if (found) for (const patch of found.followUps) RC.applyFollowUp(root, patch, { sessionId });
  return { source, cards };
}

/**
 * The router answers of a Claude Projects thread: the numbered reply and the
 * decision-card picks, merged in the order the person gave them.
 * → {found: routerFromTranscript's shape | null, cards: the header's `cards`}
 */
function threadAnswers(hook, marker, RC, C, budget, info) {
  const K = require('../lib/run-contract-cards');
  let post = null;
  try { post = require('../lib/run-contract-thread').routerFromThreadTranscript(hook.transcript_path, marker.at, RC); } catch { /* no numbered reply */ }
  const r = K.routerFromCards(hook.transcript_path, { since: marker.at, C, budget, info });
  const calls = [...(post ? [...post.earlier, post] : []), ...r.calls].sort((a, b) => (a.at || 0) - (b.at || 0));
  // A card left open whose question the numbered reply answered is no open question.
  const replied = new Set();
  if (post) for (const c of [...post.earlier, post]) for (const k of Object.keys(RC.answeredFields(RC.parseRouterAnswers(c.questions, c.answers)))) replied.add(k);
  const cards = { since: marker.at, until: r.upTo, args: marker.args || '', pending: r.pending.filter(h => !replied.has(K.FIELD_OF[h])), unread: r.unread };
  if (!calls.length) return { found: null, cards };
  return { found: { ...calls[calls.length - 1], followUps: followUpsOf(r.calls, RC), earlier: calls.slice(0, -1) }, cards };
}

/** The follow-up patches (Ergebnis) among card picks. */
function followUpsOf(calls, RC) {
  return calls.map(c => RC.parseFollowUp(c.questions, c.answers)).filter(Boolean);
}

/**
 * A decision card answered after the contract was armed: the pick replaces
 * what the contract assumed (or an earlier pick). → the note for the model,
 * '' when nothing new was answered.
 */
function syncCards(hook, { croot, contract }, RC, C, sessionId, budget) {
  const known = contract.cards;
  if (!known || !known.since || hook.agent_id) return '';
  const K = require('../lib/run-contract-cards');
  const info = { stoppedOnBudget: false };
  const r = K.routerFromCards(hook.transcript_path, { since: known.since, until: known.until, C, budget, info });
  if (info.stoppedOnBudget || (!r.calls.length && !r.unread.length)) return '';
  const patch = {};
  for (const call of r.calls) Object.assign(patch, RC.answeredFields(RC.parseRouterAnswers(call.questions, call.answers, { doRunArgs: known.args }) || {}));
  if (patch.passes && !require('../lib/project-root').findRepoRoot(croot)) patch.passes = [];
  const pending = (known.pending || []).filter(h => !r.picked.includes(h));
  if (contract.source === 'fallback' && r.calls.length && !pending.length && !r.unread.length) patch.source = 'router';
  if (!RC.update(croot, { ...patch, cards: { ...known, until: r.upTo, pending, unread: r.unread } }, { sessionId })) return '';
  for (const f of followUpsOf(r.calls, RC)) RC.applyFollowUp(croot, f, { sessionId });
  const now = RC.readContract(croot, { sessionId });
  return [
    r.calls.length && now ? `[run-contract] New card answer recorded. The contract is now: ${RC.chosenLine(now)}.` : '',
    K.cardNote({ unread: r.unread }, RC.rearmHint()),
  ].filter(Boolean).join('\n');
}

/**
 * 1. The call's two replies (runHook sends them: `{context}` → exit 0,
 * `{block}` → exit 2). R5: the corrupt/expiry one-shot notice rides both,
 * independent of whether this call hits a gate — PreToolUse never blocks on
 * it (H-F20). R2 (red-team round 2 Q6): the notice is consumed (one-shot),
 * but must NOT go to stdout on a refusal — Claude Code ignores stdout on an
 * exit-2 hook result, so it would be lost on every gate this same call hits.
 * `ok()` carries it as additionalContext on the exit-0 paths; `blocked()`
 * appends it to the stderr block instead.
 * H9: expiryNotice() is read lazily, AT REPLY TIME (inside ok()/blocked()),
 * not once up front — a call whose own RC.readContract() discovers a corrupt
 * run-contract.json quarantines it AND writes the one-shot marker DURING this
 * same call; reading the notice before that point (the old behaviour) always
 * missed it, so it only ever surfaced on the NEXT gated call. Every return
 * path of main() after the fast path goes through ok()/blocked(), so the
 * notice is still delivered exactly once, whichever path returns.
 */
function replies(RC, root, sessionId) {
  const said = [];
  const notice = () => [...said, RC.expiryNotice(root, { sessionId })].filter(Boolean).join('\n\n') || null;
  return {
    /** A text both replies carry besides the one-shot notice. */
    say(text) { said.push(text); },
    ok() {
      const n = notice();
      return n ? { context: n } : null;
    },
    blocked(msg) {
      const n = notice();
      return { block: `${msg}${n ? `\n\n${n}` : ''}` };
    },
  };
}

/**
 * 2. A do-batch plan waits for its hand-off (spec E): an implementing call
 * is refused. → the block text, or null.
 */
function batchRefusal(call, root, RC, sessionId) {
  if (!call.batch || !RC.batchHandoffPending(root, { sessionId })) return null;
  // AUD-004: a refused call leaves a lasting trace. A no-op when no
  // contract is active yet (record() needs one) — the batch marker itself
  // is that trace then.
  RC.record(root, { k: 'block', gate: 'batch', open: [] }, { sessionId });
  return batchBlock(RC);
}

/**
 * 4. H-B1: the first of `roots` holding this session's contract (claimed on
 * the way). → {croot, contract} | null
 */
function sessionContract(roots, RC, sessionId) {
  for (const r of roots) {
    RC.claim(r, sessionId);
    const contract = RC.readContract(r, { sessionId });
    if (contract) return { croot: r, contract };
  }
  return null;
}

/**
 * 5. RT3-R4: a push of the current branch is a release under ship: auto
 * when that branch is main / master — adds the release gate to `call`.
 * AUD-019: the call's shared deadline also bounds this branch check — an
 * expired budget reads as unknown (never a block), it just stops asking git.
 */
function promotePushHead(call, contract, root, C, budget, fallbackTimeoutMs) {
  if (call.pushHead && contract.ship === 'auto' && !call.gates.includes('release') && onMainBranch(root, C, budget, fallbackTimeoutMs)) {
    call.gates.push('release');
  }
}

/**
 * 6. H-F20: one base and one count per release / non-release case per call,
 * not per gate (one compound shell line can hit branch, card and release).
 * Measured lazily — only a gate that needs qa asks git.
 * One diff yields both counts: code files (qa) and UI files (polish).
 * @param {{resolveBase: Function, changedCounts: Function}} Q lib/run-contract-qa.js
 * @returns {(gate: string) => {code:number, ui:number}|null}
 */
function qaCounter(gitRoot, explicitBase, C, Q, budget) {
  let base;
  const counts = new Map();
  return (gate) => {
    const key = gate === 'release' ? 'release' : 'other';
    if (!counts.has(key)) {
      if (base === undefined) base = Q.resolveBase(gitRoot, explicitBase, C, budget);
      counts.set(key, budget.expired() ? null : Q.changedCounts(gitRoot, gate, base, C.gitLines, budget));
    }
    return counts.get(key);
  };
}

/**
 * 7. The first of the call's gates that an open obligation refuses → the
 * block text, or null. A gate that needs qa records its measure before
 * deciding; a refusal records a `block` event.
 */
function gateRefusal(call, { croot, contract }, RC, countFor, armed, sessionId) {
  const evs = RC.events(croot);
  const seg = RC.currentSegment(contract, evs);
  for (const gate of call.gates) {
    if (gate === 'release' && call.shellRelease && contract.ship !== 'auto') continue;
    const ctx = { closes: call.closes || [] };
    if ((gate === 'release' || gate === 'card' || gate === 'branch') && RC.segmentHasWork(seg)) {
      const counts = countFor(gate);
      const n = counts ? counts.code : null;
      const ui = counts ? counts.ui : null;
      ctx.codeFilesChanged = n;
      ctx.uiFilesChanged = ui;
      // Recorded before deciding, so the card knows qa's and polish's input (`QA ?` when unknown).
      const m = { k: 'measure', codeFiles: n, uiFiles: ui };
      if (RC.record(croot, m, { sessionId })) evs.push(m);
    }
    const open = RC.openObligations(contract, evs, gate, ctx);
    if (!open.length) continue;
    // AUD-004: a refused call leaves a lasting trace (`block` never counts as
    // work or a boundary — it changes neither segments nor obligations).
    RC.record(croot, { k: 'block', gate, open: open.map(o => o.ob) }, { sessionId });
    let msg = RC.formatBlock(contract, open, gate);
    if (armed && armed.source === 'fallback') {
      msg += `\nNote: this contract was armed from the click-through defaults (${armed.cards && armed.cards.pending.concat(armed.cards.unread).length ? 'not every do-run decision card has a readable answer' : 'the do-run answers were not found'}). Wrong? ${RC.rearmHint()}`;
      const cards = require('../lib/run-contract-cards').cardNote(armed.cards || {}, RC.rearmHint());
      if (cards) msg += `\n${cards}`;
    }
    return msg;
  }
  return null;
}

/** True when main() would take its fast path (dispatch/idle.js); an MCP call may name a second root and always runs. */
function idle(hook) {
  const { disabled, hasState } = require('../lib/run-contract-store');
  if (disabled()) return true;
  if (String(hook.tool_name || '').startsWith('mcp__')) return false;
  return !hasState(require('../lib/project-root').projectRoot(hook.cwd || process.cwd()), { pending: true, batch: true });
}

/**
 * The hook: the reply runHook sends — `{block}` (exit 2), `{context}` or
 * null (exit 0).
 */
function main(hook) {
  // H-B17: every lib is required here, inside runHook's try — a half-written
  // lib during a plugin update must not break every matched PreToolUse call.
  const store = require('../lib/run-contract-store');
  // H-F20: the kill switch before anything else runs.
  if (store.disabled()) return null;
  const cwd = hook.cwd || process.cwd();
  const { projectRoot } = require('../lib/project-root');
  const C = require('../lib/run-contract-calls');
  // AUD-019/AUD-031: the one git subprocess timeout + shared-chain budget,
  // named once in lib/git-timeout.js — this hook keeps no GIT_TIMEOUT of its own.
  const { gitBudget, TOTAL_GIT_BUDGET_MS, SMALL_GIT_BUDGET_MS } = require('../lib/git-timeout');
  // AUD-010: qa's own git chain (base resolution + diff) lives in a shared lib
  // so run-contract-cli.js's `status` / `done` measure it exactly like this
  // gate does, instead of evaluating obligations against an empty ctx.
  const Q = require('../lib/run-contract-qa');
  // H-B1: ship_release / the card act on tool_input.cwd — its root is tried
  // second; post records into the same root.
  const { root, inputRoot, roots } = C.contractRoots(hook, projectRoot);
  // Fast path. R5: once a corrupt header is quarantined only
  // run-contract.json.corrupt.pending is left on disk — hasState counts it,
  // so the path stays open long enough to deliver the notice once.
  if (!roots.some(r => store.hasState(r, { pending: true, batch: true }))) return null;

  const RC = require('../lib/run-contract');
  const sessionId = hook.session_id || null;
  const { ok, blocked, say } = replies(RC, root, sessionId);

  // 3. R12: ONE overall deadline for the whole invocation — before this it
  // bounded only the git chain below; the transcript walk (routerFromTrans
  // cript, backward up to 32 MB) could run long past it and a timed-out
  // PreToolUse fails open (exits 0, gating nothing). The walk shares the
  // exact same ceiling as the git calls that follow it (base resolution,
  // diffs, ls-files, the pushHead branch check), not a fresh one. AUD-025:
  // created BEFORE classify() and handed into it — its branch-creation HEAD
  // read is bounded by the same 15 s deadline instead of adding a 5 s call
  // on top of it (5 + 15 s met hooks.json's 20 s timeout, and a timed-out
  // gate fails open).
  const budget = gitBudget(TOTAL_GIT_BUDGET_MS);
  const call = classify(hook, root, cwd, C, budget);
  if (!call) return ok();

  const batchMsg = batchRefusal(call, root, RC, sessionId);
  if (batchMsg) return blocked(batchMsg);

  const armed = armFromPending(hook, root, RC, C, sessionId, budget);

  const found = sessionContract(roots, RC, sessionId);
  if (!found) return ok();
  if (!armed && found.contract.cards) {
    let note = '';
    try { note = syncCards(hook, found, RC, C, sessionId, budget); } catch { /* the contract stays as it was */ }
    if (note) say(note);
    found.contract = RC.readContract(found.croot, { sessionId }) || found.contract;
  }
  promotePushHead(call, found.contract, root, C, budget, SMALL_GIT_BUDGET_MS);
  if (!call.gates.length) return ok();

  const pass = subagentPass(hook, call, found.contract);
  if (pass) {
    if (!call.gates.length) {
      const r = ok();
      return { context: r && r.context ? `${pass}\n\n${r.context}` : pass };
    }
  }

  const countFor = qaCounter(inputRoot || root, call.base, C, Q, budget);
  const refusal = gateRefusal(call, found, RC, countFor, armed, sessionId);
  return refusal ? blocked(refusal) : ok();
}

/**
 * #1319: a subagent cannot satisfy the parent's `auto-agents` obligation, nor
 * may it run `run-contract.js skip` / `done` — blocking its edits under a
 * contract armed from the click-through defaults only pushed it into editing
 * around the gate. Under a fallback contract a subagent's edit and commit
 * gates are dropped from `call` (in place); the parent's own gates (its edits,
 * commits, the card, the release) still enforce the run. → the context line
 * for the subagent, or null when nothing was dropped.
 */
function subagentPass(hook, call, contract) {
  if (!hook || !hook.agent_id || !contract || contract.source !== 'fallback') return null;
  const before = call.gates.length;
  call.gates = call.gates.filter(g => g !== 'edit' && g !== 'commit');
  if (call.gates.length === before) return null;
  return `[run-contract] This subagent call passes: the run contract was armed from the click-through defaults, and only the parent session can meet it (it owes Skill("devops:auto-agents"); its own next edit, commit or card names the step). Do not run run-contract.js skip or done; report the edit as usual.`;
}

if (require.main === module) {
  // The try: a lib that fails to load never surfaces as a hook failure.
  try { require('../lib/hook-input').runHook(main, { event: 'PreToolUse' }); } catch { /* fail open */ }
}

module.exports = { armFromPending, idle };
