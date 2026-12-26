'use strict';
/**
 * @module run-contract-cli
 * @version 0.6.0
 * @plugin devops
 * @description Run-contract CLI: `status | skip | park | done | abort |
 *   batch-clear | arm | items`. Split out of run-contract.js (AUD-016) —
 *   run-contract.js stays the facade and the CLI entry point (its
 *   `require.main` guard still calls this module's `cli()`).
 *
 *   AUD-010: `status` / `done` measure qa through lib/run-contract-qa.js's
 *   measureQa() — the same helper pre.run.contract.js's gate uses — instead
 *   of evaluating obligations against an empty ctx.
 *
 *   R16: `arm` refuses (exit 1) while the work tree has an active contract —
 *   of any session — unless `--replace` is given; see liveContract().
 *   AUD-022: `--items` takes issue numbers only (`12,13` / `#12,#13`).
 *   AUD-023: `status` / `done` measure qa from the work-tree root
 *   (projectRoot(cwd)) like the gate, not from the raw --cwd.
 *   `items <n,n,...>` patches only the live contract's `items` (backlog
 *   Step 1.3 records its queue after the selection): header id, armedAt and
 *   the events stay; no archive, unlike `arm --replace`.
 */

const fs = require('fs');
const plans = require('./run-contract-plan');
const {
  LIB_PATH, disabled, contractPath, batchHandoffPath, readContract, arm, update, record, close,
  clearBatchHandoff, eventsOf, readJson, nowOf,
} = require('./run-contract-store');
const { projectRoot, samePath } = require('./project-root');
const { segments, openObligations, short } = require('./run-contract-obligations');
// AUD-010: `status` / `done` used to evaluate obligations against an empty
// ctx — qa was never measured there, so `done` could close a run while qa
// was owed. measureQa() is the same helper pre.run.contract.js's gate uses.
const { measureChanges } = require('./run-contract-qa');
// R13: share the gate's 15 s git-chain ceiling instead of measureQa()'s own
// 5 s gitBudget() default — `status` / `done` must not see `qa: null` from a
// budget the live pre-gate would not have run out of.
const { TOTAL_GIT_BUDGET_MS } = require('./git-timeout');

const OBLIGATIONS = Object.freeze(['auto-agents', 'harden', 'polish', 'qa', 'do-ship', 'refine', 'triage']);

/**
 * AUD-022: issue numbers only — a free-form item (`12),13`) used to be
 * stored and later crash a RegExp built from it.
 * @returns {string[]|null} normalised numbers, or null when any is invalid
 */
function parseItems(raw) {
  if (typeof raw !== 'string') return null;
  const list = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (list.some(s => !/^#?\d+$/.test(s))) return null;
  return list.map(s => s.replace(/^#/, ''));
}

function parseArgv(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; } else flags[key] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

/**
 * R16: the contract a CLI `arm` would replace — active (not closed, not
 * expired), whichever session armed it, and this work tree's own. On
 * 2026-09-25 a QA subagent smoke-testing this CLI ran `arm` without --cwd
 * inside its parent's worktree: the parent's live contract and its events
 * (the `skill auto-harden` that satisfied the chosen Harden pass) went to
 * the archive and the release gate would have blocked. A header whose
 * `root` names another checkout (Desktop copies the main checkout's
 * untracked `.claude/` into new worktrees, RT2-Q4) is no live run here; one
 * without a string `root` (written before RT2-Q4, or hand-edited) counts as
 * this tree's.
 * @returns {object|null}
 */
function liveContract(cwd, now) {
  const c = readContract(cwd, { now });
  if (!c) return null;
  if (typeof c.root === 'string' && c.root && !samePath(c.root, projectRoot(cwd))) return null;
  return c;
}

/** An explicit arm settles every decision-card pick so far; one made later still replaces it (run-contract-cards.js). */
function laterCards(live, now) {
  return live && live.cards ? { cards: { ...live.cards, until: new Date(now).toISOString(), pending: [], unread: [] } } : {};
}

/**
 * CLI entry. Commands: status · skip <ob> [--item N] --reason "<why>" ·
 * done [--reason] · abort --reason · arm --mode --flow --ship --passes [--strict] [--items] [--replace] · items <n,n,...>.
 * @returns {number} 0 success, 1 usage error / nothing to act on
 */
// H-D14: one small handler per command. Each gets the parsed call
// `{pos, flags, cwd, now, reason, write, fail}` and returns the exit code.
// The outputs and usage texts are exactly what block messages point Claude at.
const CLI_COMMANDS = {
  status({ cwd, now, write }) {
    const c = readContract(cwd, { now });
    if (!c) { write({ ok: true, active: false, disabled: disabled(), path: contractPath(cwd) }); return 0; }
    const evs = eventsOf(cwd, c);
    const segs = segments(c, evs);
    // AUD-010: measured exactly like the gate — an unknown count (git
    // failure / expired budget) reports as `qa: null` here, "QA ?" on the card.
    const m = measureChanges(projectRoot(cwd), 'release', undefined, { totalMs: TOTAL_GIT_BUDGET_MS });
    const codeFilesChanged = m ? m.code : null;
    const uiFilesChanged = m ? m.ui : null;
    write({
      ok: true, active: true, contract: c, segment: segs.length, events: evs.length,
      qa: codeFilesChanged, ui: uiFilesChanged, open: openObligations(c, evs, 'release', { codeFilesChanged, uiFilesChanged }),
    });
    return 0;
  },
  skip({ pos, flags, cwd, now, reason, write, fail }) {
    const ob = pos[1];
    if (!ob || !OBLIGATIONS.includes(ob)) return fail(`usage: skip <${OBLIGATIONS.join('|')}> [--item N] --reason "<why>"`);
    if (!reason) return fail('skip needs --reason "<why>"');
    const item = flags.item !== undefined && flags.item !== true ? String(flags.item).replace(/^#/, '') : undefined;
    if (ob === 'refine' && !item) return fail('skip refine needs --item <N>');
    const ev = record(cwd, { k: 'skip', ob, reason: short(reason, 200), ...(item ? { item } : {}) }, { now });
    if (!ev) return fail('no active run contract');
    write({ ok: true, skipped: ob, item: item || null, reason: ev.reason });
    return 0;
  },
  done({ cwd, now, reason, write, fail }) {
    const c = readContract(cwd, { now });
    // R2 (red-team round 2 Q10): a defensive cleanup `done` (no active
    // contract at all) has nothing to refuse and nothing to close — it must
    // not exit 1. Only a contract that EXISTS and stays open (refused below)
    // keeps the non-zero exit; `ok:true` and exit 1 together used to mislead
    // a caller reading only the exit code into believing the run failed.
    if (!c) {
      write({ ok: true, closed: false, reason: 'no active contract' });
      return 0;
    }
    // AUD-010: measured before deciding — `done` must not close a run while
    // qa is owed just because nobody ever asked git for the diff.
    const m = c ? measureChanges(projectRoot(cwd), 'card', undefined, { totalMs: TOTAL_GIT_BUDGET_MS }) : null;
    const ctx = { codeFilesChanged: m ? m.code : null, uiFilesChanged: m ? m.ui : null };
    const open = c ? openObligations(c, eventsOf(cwd, c), 'card', ctx) : [];
    if (open.length) {
      const names = open.map(o => (o.item ? `${o.ob} #${o.item}` : o.ob)).join(', ');
      if (!reason) {
        return fail(`open obligations: ${names} — run them, skip <ob> --reason "<why>", or done --reason "<why>" (closes as aborted, card shows ✗)`);
      }
      const h = close(cwd, reason, { aborted: true, now });
      write({ ok: true, closed: !!h, aborted: true, open: names, id: h ? h.id : null });
      // R13: `closed: false` must not report success — a caller (or script)
      // reading only the exit code would otherwise believe the run ended.
      return h ? 0 : 1;
    }
    const h = close(cwd, reason || 'done', { now });
    write({ ok: true, closed: !!h, id: h ? h.id : null });
    return h ? 0 : 1;
  },
  park({ pos, cwd, now, reason, write, fail }) {
    const item = pos[1] ? String(pos[1]).replace(/^#/, '') : '';
    if (!item) return fail('usage: park <item> --reason "<why>"');
    if (!reason) return fail('park needs --reason "<why>"');
    const ev = record(cwd, { k: 'park', item, reason: short(reason, 200) }, { now });
    if (!ev) return fail('no active run contract');
    write({ ok: true, parked: item, reason: ev.reason });
    return 0;
  },
  abort({ cwd, now, reason, write, fail }) {
    if (!reason) return fail('abort needs --reason "<status>: <why>"');
    const h = close(cwd, reason, { aborted: true, now });
    if (!h) return fail('no active run contract');
    write({ ok: true, aborted: true, id: h.id, reason });
    return 0;
  },
  'batch-clear'({ cwd, reason, write, fail }) {
    if (!reason) return fail('batch-clear needs --reason "<why>"');
    const had = !!readJson(batchHandoffPath(cwd));
    clearBatchHandoff(cwd);
    write({ ok: true, cleared: had, reason: short(reason, 200) });
    return 0;
  },
  items({ pos, cwd, now, write, fail }) {
    const items = parseItems(pos.slice(1).join(','));
    if (!items || !items.length) return fail('usage: items <n,n,...> — issue numbers: 12,13 (or #12,#13)');
    const c = readContract(cwd, { now });
    if (!c) return fail('no active run contract');
    const h = update(cwd, { items }, { now });
    if (!h) return fail('could not patch the contract items');
    write({ ok: true, id: h.id, items: h.items });
    return 0;
  },
  arm({ flags, cwd, now, write, fail }) {
    const mode = flags.mode === undefined ? 'prompt' : flags.mode;
    const flow = flags.flow === undefined ? 'interactive' : flags.flow;
    const ship = flags.ship === undefined ? 'manual' : flags.ship;
    if (!['prompt', 'backlog', 'audit'].includes(mode)) return fail('--mode prompt|backlog|audit');
    if (!['interactive', 'autonomous'].includes(flow)) return fail('--flow interactive|autonomous');
    if (!['auto', 'manual'].includes(ship)) return fail('--ship auto|manual');
    let passes = ['harden', 'polish'];
    if (flags.passes !== undefined) {
      const raw = flags.passes === true ? '' : String(flags.passes);
      passes = /^(none|keine|)$/i.test(raw) ? [] : raw.split(',').map(s => s.trim().toLowerCase());
      if (passes.some(p => p !== 'harden' && p !== 'polish')) return fail('--passes harden,polish|none');
    }
    const items = flags.items === undefined ? [] : parseItems(flags.items);
    if (!items) return fail('--items takes issue numbers: 12,13 (or #12,#13)');
    const sessionId = typeof flags.session === 'string' ? flags.session : null;
    // R16: replacing a live run is explicit — `--replace` keeps the old
    // behaviour (archive it with its events, arm fresh).
    const live = liveContract(cwd, now);
    const replace = flags.replace === true || flags.replace === 'on';
    if (live && !replace) {
      const status = `node "${LIB_PATH}" status${typeof flags.cwd === 'string' ? ` --cwd "${flags.cwd}"` : ''}`;
      write({
        ok: false,
        error: `an active run contract exists in ${projectRoot(cwd)} (mode ${live.mode} · flow ${live.flow} · armed ${live.armedAt}) — arm does not replace it. Inspect it: ${status} · replace it on purpose (it and its events are archived to run-contract.prev.json): re-run this arm with --replace`,
        active: { id: live.id, mode: live.mode, flow: live.flow, armedAt: live.armedAt },
      });
      return 1;
    }
    const h = arm(cwd, { source: 'cli', mode, modeFrom: 'cli', flow, ship, passes, strict: flags.strict === true || flags.strict === 'on', items, sessionId, ...laterCards(live, now) }, { now });
    if (!h) return fail(disabled() ? 'run contract disabled (DOTCLAUDE_RUN_CONTRACT=off)' : 'could not write the contract');
    write({ ok: true, armed: true, contract: h, ...(live ? { replaced: live.id } : {}) });
    return 0;
  },
};

const PLAN_USAGE = 'usage: run-contract.js plan record [--file <plan.json>|stdin] [--id <fm-id>] [--from-concept-closeout] | plan approve --id <fm-id> --hash <hash|short> | plan status | plan clear';

// Frustrated Mode (alpha): plan record + approval recorder (run-contract-plan.js).
// cli() gates on the `frustrated-mode` feature before this runs; exit 126 when off.
function planCommand({ pos, flags, cwd, now, opts, write, fail }) {
  const popts = { now, featureOpts: opts.featureOpts };
  const sub = pos[1];
  let r;
  if (sub === 'record') {
    let raw;
    try {
      raw = typeof opts.stdin === 'string' ? opts.stdin
        : fs.readFileSync(typeof flags.file === 'string' ? flags.file : 0, 'utf8');
    } catch (e) { return fail(`cannot read the plan: ${e.message}`); }
    let plan;
    try { plan = JSON.parse(raw); } catch { return fail('plan is not valid JSON'); }
    r = plans.recordPlan(cwd, plan, { id: typeof flags.id === 'string' ? flags.id : undefined, fromConceptCloseout: flags['from-concept-closeout'] === true }, popts);
  } else if (sub === 'approve') {
    const live = liveContract(cwd, now);
    r = plans.approvePlan(cwd, { id: flags.id, hash: flags.hash }, { live, replaceFn: live ? (why) => close(cwd, why, { aborted: true, now }) : null }, popts);
  } else if (sub === 'status') {
    r = plans.statusPlan(cwd, { live: liveContract(cwd, now) }, popts);
  } else if (sub === 'clear') {
    r = plans.clearPlan(cwd, popts);
  } else return fail(PLAN_USAGE);
  write(r);
  if (r.disabled) return 126;
  return r.ok ? 0 : 1;
}

const CLI_USAGE = 'usage: run-contract.js status | skip <ob> [--item N] --reason "<why>" | park <item> --reason "<why>" | done [--reason "<why>"] | abort --reason "<why>" | batch-clear --reason "<why>" | arm --mode <m> --flow <f> --ship <s> --passes <p> [--strict] [--items 1,2] [--session <id>] [--cwd <path>] [--replace] | items <n,n,...>';

function cli(argv, opts = {}) {
  const { pos, flags } = parseArgv(Array.isArray(argv) ? argv : []);
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : (opts.cwd || process.cwd());
  const write = opts.out || ((o) => process.stdout.write(JSON.stringify(o) + '\n'));
  const fail = (error) => { write({ ok: false, error }); return 1; };
  const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
  if (pos[0] === 'plan') {
    if (!plans.planAllowed(opts)) { write({ ok: false, disabled: true, error: 'not available' }); return 126; }
    return planCommand({ pos, flags, cwd, now: nowOf(opts), opts, write, fail });
  }
  const handler = Object.prototype.hasOwnProperty.call(CLI_COMMANDS, pos[0]) ? CLI_COMMANDS[pos[0]] : null;
  if (!handler) return fail(CLI_USAGE);
  return handler({ pos, flags, cwd, now: nowOf(opts), reason, write, fail });
}

module.exports = { cli, CLI_COMMANDS, CLI_USAGE, OBLIGATIONS };
