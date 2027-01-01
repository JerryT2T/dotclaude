#!/usr/bin/env node
/**
 * @script orphan-scan
 * @version 0.3.0
 * @plugin devops
 * @description Machine-wide orphan scan. Post-ship hygiene only looks at the
 *   repo that was just shipped; this scans EVERY git repo under a root and
 *   writes ~/.claude/orphan-report.json:
 *     { generatedAt, root, repos: [{ path, atRisk[], parked[], stashes,
 *       landedLeftovers, offline }] }
 *   atRisk   = unlanded/partial work without PR or live session, and
 *              worktrees with real uncommitted changes (hygiene.js classifyUnits).
 *              Content-landed, pushed sub-agent leftovers are not at risk: they
 *              are removable under the age/count rule (cleanup-rule.js).
 *              Every entry also carries `live` (a Claude session uses that
 *              worktree, transcript based) and `idleDays` (days since the last
 *              commit or file change).
 *              A branch (no PR) whose own commits add a docs/concepts/ page is
 *              tagged kind:'concept' with conceptDate/conceptFile (#1163): the
 *              start nudge says "Concept-Bericht vom <date> nie gelandet".
 *   parked   = deliberately set-aside unlanded branches (park-register.js);
 *              older than 30 days they carry a nudge
 *   landedLeftovers = landed branches/worktrees hygiene may remove
 *   mainOnLanded = branch the main checkout is parked on although its work landed (nudge only);
 *              mainOnLandedHead = its commit, for the nudge's check that this still holds
 *   remoteOnly = origin branches with unlanded work, no PR and no local copy (cloud sessions)
 *   landedOutside = clean landed worktrees outside .claude/worktrees (nudge only)
 *   truncated = units left unclassified because the repo ran past REPO_BUDGET_MS
 *   units = { total, scanned } classified units of the repo
 *   partial (report level) = { reposScanned, reposTotal, unchecked[], failed[], unitsScanned,
 *     unitsTotal, incompleteFolders, uncheckedRefs, budgetMs, reason } when a budget (per worktree
 *     folder, per repo, overall --budget-ms) cut the scan short: a PARTIAL report,
 *     the rest is unchecked, never no report. The report is also written after every
 *     repo (partial.inProgress) so a killed scan leaves what it had.
 *   The SessionStart hook ss.orphan.nudge reads the report (no git calls).
 *
 *   Read-only except `git fetch --prune` (timeout, offline-tolerant) and the
 *   report file. `--clean-landed` additionally removes LANDED leftovers via
 *   the existing safe removal (executeAutoClean), regardless of the age/count
 *   gates; dry-run unless `--apply`. Live-session worktrees, the current
 *   worktree and anything not landed are never touched.
 *
 *   Usage:
 *     node scripts/orphan-scan.js [--root <dir>] [--repo <path>] [--no-fetch] [--json] [--budget-ms <n>]
 *     node scripts/orphan-scan.js --clean-landed [--repo <path>] [--apply]
 *   --report <file> overrides the report path (tests).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const parkRegister = require('../hooks/lib/park-register');
const { clearStaleLocks } = require('./lib/stale-git-locks');
const { safeRemoveDir, findReparsePoints } = require('./lib/safe-remove');
const { isAgentLeftover, pickByAgeCount } = require('./lib/cleanup-rule');

const FETCH_TIMEOUT = 60_000;
// per-repo classification budget: a repo with dozens of session worktrees took 5+ min and
// stalled the machine-wide scan; units past it are kept unclassified, `truncated` counts them
const REPO_BUDGET_MS = 90_000;
const GIT_TIMEOUT = 15_000;
// whole machine-wide scan, all repos together; the plugin audit passes a smaller --budget-ms
const OVERALL_BUDGET_MS = 600_000;
// the junction walk of ONE worktree folder, and of all folders of one repo
const FOLDER_BUDGET_MS = 10_000;
const REPARSE_BUDGET_MS = 60_000;

function gitOut(args, cwd, timeout = GIT_TIMEOUT) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

function defaultReportPath() {
  return path.join(os.homedir(), '.claude', 'orphan-report.json');
}

/** Main checkout of the repo containing `cwd` (via git-common-dir), or null. */
function mainCheckoutOf(cwd) {
  const common = gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (!common) return null;
  return path.basename(common) === '.git' ? path.dirname(common) : null;
}

/**
 * Every distinct repo (by git-common-dir) among `root` and its direct
 * children. Linked worktrees collapse onto their main checkout.
 * @returns {string[]} main checkout paths
 */
function findRepos(root) {
  const seen = new Set();
  const out = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { /* unreadable root */ }
  for (const dir of [root, ...names.map((n) => path.join(root, n))]) {
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory() || !fs.existsSync(path.join(dir, '.git'))) continue;
    const main = mainCheckoutOf(dir);
    if (!main) continue;
    const key = process.platform === 'win32' ? main.toLowerCase() : main;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(main);
  }
  return out;
}

function fetchPrune(repo) {
  // a crashed git's leftover ref lock fails the whole prune, silently
  clearStaleLocks(repo);
  try {
    execFileSync('git', ['fetch', '--prune', '--quiet'], {
      cwd: repo, timeout: FETCH_TIMEOUT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return true;
  } catch {
    return false; // offline or no remote — classify with what is local
  }
}

let hygienePromise = null;
function loadHygiene() {
  if (!hygienePromise) {
    hygienePromise = import(pathToFileURL(path.join(__dirname, '..', 'mcp-server', 'ship', 'lib', 'hygiene.js')).href);
  }
  return hygienePromise;
}

/**
 * Classify one repo, read-only.
 * @param {string} repo  main checkout
 * @param {{fetch?:boolean, now?:number, projectsDir?:string|null, fetchMerged?:Function, fetchOpen?:Function}} [opts]
 */
async function scanOne(repo, opts = {}) {
  const hy = await loadHygiene();
  const now = opts.now ?? Date.now();
  if (opts.fetch !== false) fetchPrune(repo);
  const scan = hy.scanRepo(repo, now);
  if (!scan) return null;
  // the worktree this process runs in is never a leftover
  const self = gitOut(['rev-parse', '--show-toplevel'], process.cwd());
  if (self) scan.units = scan.units.filter((u) => !(u.kind === 'worktree' && hy.normPath(u.path) === hy.normPath(self)));
  const projectsDir = opts.projectsDir === undefined ? hy.defaultProjectsDir() : opts.projectsDir;
  const clock = opts.clock || Date.now;
  const overall = opts.overallDeadline ?? Infinity;
  const deadline = Math.min(clock() + (opts.budgetMs ?? REPO_BUDGET_MS), overall);
  const cls = hy.classifyUnits(scan, { ownLinks: true, cwd: repo, projectsDir, fetchMerged: opts.fetchMerged, fetchOpen: opts.fetchOpen, deadline, clock: opts.clock });

  // Each parked ref and remote branch costs a landed proof of its own: past the budget they stay unchecked, counted.
  let uncheckedRefs = 0;
  const spent = () => clock() > overall && Boolean(++uncheckedRefs);

  const parked = [];
  for (const p of parkRegister.listParked(repo, now)) {
    if (spent()) continue;
    const landing = hy.landingState(p.sha, p.branch, cls.ctx);
    // landed branches are never parked: they are leftovers hygiene removes
    if (landing.state === 'landed') continue;
    parked.push({
      branch: p.branch, legacy: p.legacy, ageDays: p.ageDays, reason: p.reason, date: p.date,
      state: landing.state, ...(p.remote ? { remote: true } : {}), ...(p.stale ? { nudge: parkRegister.NUDGE } : {}),
    });
  }
  // unlanded units whose work is kept on a parked ref under another name
  for (const u of cls.parkedUnits || []) {
    const name = u.branch || (u.path ? path.basename(u.path) : u.head.slice(0, 7));
    if (parked.some((p) => p.branch === name)) continue;
    parked.push({
      branch: name, legacy: false, ageDays: Math.floor(u.ageDays), reason: `covered by ${u.coveredBy}`, date: '',
      state: u.state, coveredBy: u.coveredBy,
    });
  }
  return {
    scan, cls,
    entry: {
      path: repo,
      atRisk: cls.atRisk.map((r) => {
        const concept = r.branch && r.state !== 'landed' && clock() < overall ? conceptPageOf(repo, r.branch, scan.defaultBranch) : null;
        return {
        kind: concept ? 'concept' : r.kind, branch: r.branch || null, path: r.path || null, commits: r.commits,
        state: r.state, filesIn: r.filesIn, filesTotal: r.filesTotal, pushed: r.pushed, dirty: r.dirty,
        live: r.live === true, idleDays: typeof r.idleDays === 'number' ? r.idleDays : null,
        ...(concept ? { conceptDate: concept.date, conceptFile: concept.file } : {}),
        };
      }),
      parked,
      stashes: parkRegister.listStashes(repo, now).length,
      landedLeftovers: cls.removable.length,
      // worktree folders still holding junctions/symlinks (into plugin data): never "empty", never recursed into
      reparseFolders: reparseFolders(repo, { clock, deadline: Math.min(clock() + REPARSE_BUDGET_MS, overall), folderBudgetMs: opts.folderBudgetMs }),
      mainOnLanded: cls.mainOnLanded[0] ? cls.mainOnLanded[0].branch : null,
      mainOnLandedHead: cls.mainOnLanded[0] ? cls.mainOnLanded[0].head : null,
      landedOutside: cls.landedOutside.length,
      // Claude Projects thread work: its own group, never counted as orphaned
      threadWork: (cls.threadWork || []).map((t) => ({ kind: t.kind, branch: t.branch, path: t.path, idleDays: Math.floor(t.ageDays || 0) })),
      remoteOnly: hy.remoteUnlanded(cls.ctx, scan.defaultBranch, now, { stop: spent }).map((b) => ({ branch: b.name, ageDays: b.ageDays, state: b.state })),
      units: { total: scan.units.length, scanned: scan.units.length - (cls.truncated || 0) },
      offline: cls.merged === null,
      ...(cls.truncated ? { truncated: cls.truncated } : {}),
      ...(uncheckedRefs ? { uncheckedRefs } : {}),
    },
  };
}

/**
 * The concept page a branch adds on top of the default branch (docs/concepts/*.html), or null.
 * Added pages only: a branch that merely edits a landed page is no unlanded report.
 * One bounded local git call; no PR lookup needed — atRisk already excludes branches with an open PR.
 */
function conceptPageOf(repo, branch, defaultBranch) {
  if (!branch || !defaultBranch) return null;
  const base = gitOut(['rev-parse', '--verify', '-q', `refs/remotes/origin/${defaultBranch}`], repo) ? `origin/${defaultBranch}` : defaultBranch;
  const out = gitOut(['-c', 'core.quotepath=off', 'diff', '--name-only', '--diff-filter=A', `${base}...${branch}`, '--', 'docs/concepts/'], repo);
  const file = (out || '').split('\n').map((l) => l.trim()).find((l) => /\.html$/i.test(l));
  if (!file) return null;
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(path.basename(file));
  return { file, date: m ? `${m[1]}-${m[2]}-${m[3]}` : '' };
}

/** devops-config `cleanup` defaults for the age/count rule (hooks/lib/devops-config.js is the source). */
const DEFAULT_RULE = { autoCleanGateDays: 3, autoCleanMinAgeDays: 3, autoCleanKeepNewest: 5 };
/** The age/count settings of `repo` from devops-config (project > global > default). */
function cleanupRule(repo) {
  try {
    const c = require('../hooks/lib/devops-config').load(repo).values.cleanup;
    return { autoCleanGateDays: c.autoCleanGateDays, autoCleanMinAgeDays: c.autoCleanMinAgeDays, autoCleanKeepNewest: c.autoCleanKeepNewest };
  } catch { return DEFAULT_RULE; }
}

const CLEAN_MIN_IDLE_MS = 24 * 3_600_000;
const LONG_LIVED = /^(?:develop|development|dev|staging|stage|production|prod|stable|trunk|main|master|release\/.+|hotfix\/.+)$/;

/**
 * A branch --clean-landed must never delete: long-lived names and any branch
 * whose upstream still exists on origin (somebody else may build on it).
 * Parked, autosave and salvage refs are NOT spared: --clean-landed only sees
 * landed units, and a landed safety copy holds nothing the default branch
 * lacks — sparing them is how they piled up by the hundred.
 */
function isProtectedBranch(repo, name) {
  if (LONG_LIVED.test(name)) return true;
  return gitOut(['rev-parse', '--verify', '-q', `refs/remotes/origin/${name}`], repo) !== null;
}

/**
 * Newest mtime of the worktree's top-level entries (files and directories,
 * `.git` excluded). Editing a tracked file without staging touches neither the
 * branch nor the git admin files that feed `activityMs`. Unreadable -> `now`
 * (fail closed: treated as active).
 */
function worktreeTreeActivityMs(wtPath, now) {
  let names;
  try { names = fs.readdirSync(wtPath); } catch { return now; }
  let last = 0;
  for (const n of names) {
    if (n === '.git') continue;
    try { last = Math.max(last, fs.lstatSync(path.join(wtPath, n)).mtimeMs); } catch { /* vanished */ }
  }
  return last;
}

/**
 * Top-level folders of `<repo>/.claude/worktrees/` that hold reparse points, with those links.
 * Each folder's walk has its own budget (`folderBudgetMs`), all folders share `deadline`: a
 * folder cut short is listed with `incomplete: true` (never swept), folders not reached
 * after the deadline are listed likewise, with no links.
 * @param {string} repo
 * @param {{clock?:()=>number, deadline?:number, folderBudgetMs?:number}} [budget]
 */
function reparseFolders(repo, { clock = Date.now, deadline = Infinity, folderBudgetMs = FOLDER_BUDGET_MS } = {}) {
  const base = path.join(repo, '.claude', 'worktrees');
  let names;
  try { names = fs.readdirSync(base); } catch { return []; }
  const out = [];
  for (const n of names) {
    const p = path.join(base, n);
    try { if (!fs.lstatSync(p).isDirectory()) continue; } catch { continue; }
    if (clock() > deadline) { out.push({ path: p, links: [], incomplete: true }); continue; }
    const start = clock();
    const links = findReparsePoints(p, { stop: () => clock() > deadline || clock() - start > folderBudgetMs });
    if (links.length || links.incomplete) out.push({ path: p, links: [...links], ...(links.incomplete ? { incomplete: true } : {}) });
  }
  return out;
}

const normP = (x) => path.resolve(x).split(path.sep).join('/').toLowerCase();

/** Registered worktree paths of the repo (normalised), or null when git cannot say. */
function registeredWorktrees(repo) {
  const out = gitOut(['worktree', 'list', '--porcelain'], repo);
  if (out === null) return null;
  return new Set(out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => normP(l.slice(9).trim())));
}

function onlyLinksAndDirs(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return false; }
  return names.every((n) => {
    try {
      const p = path.join(dir, n);
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() || (st.isDirectory() && onlyLinksAndDirs(p));
    } catch { return false; }
  });
}

/**
 * Unregistered `.claude/worktrees/*` folders left behind once git removed a worktree, holding only
 * junctions/symlinks and empty directories (no file, so no work to lose; landed work went through
 * `git worktree remove`). Idle for CLEAN_MIN_IDLE_MS. Removal is `safeRemoveDir`: links unlinked,
 * never recursed into, files never deleted.
 */
function sweepLinkShells(repo, { apply, now }) {
  const reg = registeredWorktrees(repo);
  const removed = [];
  const would = [];
  if (!reg) return { removed, would };
  for (const f of reparseFolders(repo)) {
    if (f.incomplete || reg.has(normP(f.path)) || !onlyLinksAndDirs(f.path)) continue;
    if (now - worktreeTreeActivityMs(f.path, now) < CLEAN_MIN_IDLE_MS) continue;
    if (!apply) { would.push({ kind: 'worktree-shell', path: f.path }); continue; }
    const r = safeRemoveDir(f.path);
    if (r.removed) removed.push({ kind: 'worktree-shell', path: f.path, links: r.links.length, trigger: 'orphan-scan' });
  }
  return { removed, would };
}

/** Dry-run or apply the safe removal of landed leftovers in one repo. */
async function cleanLanded(repo, { apply, now = Date.now(), projectsDir, fetch: doFetch, fetchMerged, fetchOpen, settings } = {}) {
  const hy = await loadHygiene();
  const r = await scanOne(repo, { fetch: doFetch, now, projectsDir, fetchMerged, fetchOpen });
  if (!r) return { repo, removed: [], skipped: [], would: [] };
  const remove = [];
  let shells = { removed: [], would: [] };
  // sub-agent leftovers obey the shared age/count rule (newest stay for inspection), ranked among ALL
  // removable leftovers exactly as ship_hygiene's planAutoClean ranks them, so both pick the same
  // agent leftovers; the rest of the landed class keeps the idle-day gate below
  const rule = settings || DEFAULT_RULE;
  const agentGo = new Set(pickByAgeCount(r.cls.removable, rule).picks.map((p) => p.unit.key));
  for (const u of r.cls.removable) {
    if (isAgentLeftover(u) && !agentGo.has(u.key)) continue;
    // a worktree must have been idle for CLEAN_MIN_IDLE_MS — "landed" alone also
    // matches a fresh checkout at main or a session idle for just over 2 h.
    // activityMs = max(commit time, <gitdir>/index|HEAD|logs/HEAD); live/moved
    // sessions are already excluded from `removable` (hygiene keepReason)
    if (u.kind === 'worktree' && (now - u.activityMs < CLEAN_MIN_IDLE_MS
      || now - worktreeTreeActivityMs(u.path, now) < CLEAN_MIN_IDLE_MS)) continue;
    const keepBranch = u.branch ? isProtectedBranch(repo, u.branch) : false;
    if (u.kind === 'branch' && keepBranch) continue;
    remove.push({ ...u, trigger: 'orphan-scan', ...(keepBranch ? { keepBranch: true } : {}) });
  }
  const would = remove.map((u) => (u.kind === 'worktree' ? { kind: 'worktree', path: u.path, branch: u.branch } : { kind: 'branch', name: u.branch }));
  if (!apply) {
    shells = sweepLinkShells(repo, { apply: false, now });
    return { repo, removed: [], skipped: [], would: [...would, ...shells.would] };
  }
  const done = hy.executeAutoClean({ remove }, r.scan, {
    cwd: repo, projectsDir: projectsDir === undefined ? hy.defaultProjectsDir() : projectsDir, remotes: false, ownLinks: true,
  });
  // after the removals: a folder git left behind with only links in it goes too
  shells = sweepLinkShells(repo, { apply: true, now });
  return { repo, removed: [...done.removed, ...shells.removed], skipped: done.skipped, would };
}

/**
 * Scan repos one after the other inside an overall time budget. A repo that
 * starts after the budget is spent stays unchecked; a repo that starts gets
 * at most the rest of the budget. Never throws, never returns nothing.
 * @param {string[]} repos
 * @param {{fetch?:boolean, budgetMs?:number, clock?:()=>number, scan?:Function, onProgress?:(entries:object[], partial:object|null)=>void}} [o]
 * @returns {Promise<{entries:object[], partial:object|null}>}
 */
async function scanAll(repos, { fetch: doFetch, budgetMs = OVERALL_BUDGET_MS, clock = Date.now, scan = scanOne, onProgress } = {}) {
  const overallDeadline = clock() + budgetMs;
  const entries = [];
  const unchecked = [];
  const failed = []; // the unchecked repos that broke, as opposed to ones the budget never reached
  const build = (inProgress) => {
    const unitsTotal = entries.reduce((n, e) => n + ((e.units && e.units.total) || 0), 0);
    const unitsScanned = entries.reduce((n, e) => n + ((e.units && e.units.scanned) || 0), 0);
    const incompleteFolders = entries.reduce((n, e) => n + (e.reparseFolders || []).filter((f) => f.incomplete).length, 0);
    const uncheckedRefs = entries.reduce((n, e) => n + (e.uncheckedRefs || 0), 0);
    const timedOut = unchecked.length > failed.length || unitsScanned < unitsTotal || incompleteFolders > 0 || uncheckedRefs > 0;
    if (!timedOut && !failed.length && !inProgress) return null;
    const reasons = [
      ...(timedOut ? ['time budget reached - the rest is unchecked'] : []),
      ...(failed.length ? [`${failed.length} repo(s) could not be scanned`] : []),
    ];
    return {
      reposScanned: entries.length, reposTotal: repos.length, unchecked: [...unchecked], failed: [...failed], unitsScanned, unitsTotal, incompleteFolders, uncheckedRefs, budgetMs,
      ...(inProgress ? { inProgress: true } : {}),
      reason: reasons.join('; ') || 'scan in progress',
    };
  };
  for (const repo of repos) {
    if (clock() >= overallDeadline) { unchecked.push(repo); continue; }
    try {
      const r = await scan(repo, { fetch: doFetch, clock, overallDeadline });
      if (r) entries.push(r.entry);
      else { unchecked.push(repo); failed.push(repo); }
    } catch { unchecked.push(repo); failed.push(repo); /* one broken repo never stops the scan */ }
    if (onProgress) onProgress(entries, build(true));
  }
  return { entries, partial: build(false) };
}

function writeReport(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function parseArgs(argv) {
  const a = { cleanLanded: false, apply: false, fetch: true, json: false, root: null, repo: null, report: null, budgetMs: OVERALL_BUDGET_MS };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--clean-landed') a.cleanLanded = true;
    else if (v === '--apply') a.apply = true;
    else if (v === '--no-fetch') a.fetch = false;
    else if (v === '--json') a.json = true;
    else if (v === '--root') a.root = argv[++i];
    else if (v === '--repo') a.repo = argv[++i];
    else if (v === '--report') a.report = argv[++i];
    else if (v === '--budget-ms') { const n = Number(argv[++i]); if (Number.isFinite(n) && n > 0) a.budgetMs = n; }
  }
  return a;
}

async function main(argv) {
  const args = parseArgs(argv);
  const here = mainCheckoutOf(process.cwd());
  const root = path.resolve(args.root || (here ? path.dirname(here) : process.cwd()));
  const repos = args.repo ? [mainCheckoutOf(path.resolve(args.repo)) || path.resolve(args.repo)] : findRepos(root);

  if (args.cleanLanded) {
    const results = [];
    for (const repo of repos) results.push(await cleanLanded(repo, { apply: args.apply, fetch: args.fetch, settings: cleanupRule(repo) }));
    if (args.json) {
      process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    } else {
      for (const r of results) {
        if (!r.would.length) continue;
        process.stdout.write(`${r.repo}\n`);
        for (const w of r.would) process.stdout.write(`  ${args.apply ? 'remove' : 'would remove'} ${w.kind} ${w.path || w.name}${w.branch ? ` [${w.branch}]` : ''}\n`);
        for (const s of r.skipped) process.stdout.write(`  skipped ${s.kind} ${s.path || s.name}: ${s.reason}\n`);
      }
      if (!args.apply) process.stdout.write('(dry run — pass --apply to delete)\n');
    }
    return 0;
  }

  const reportFile = args.report || defaultReportPath();
  const mk = (entries, partial) => ({ generatedAt: new Date().toISOString(), root, repos: entries, ...(partial ? { partial } : {}) });
  const { entries, partial } = await scanAll(repos, {
    fetch: args.fetch, budgetMs: args.budgetMs, onProgress: (e, p) => writeReport(reportFile, mk(e, p)),
  });
  const report = mk(entries, partial);
  writeReport(reportFile, report);
  if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    for (const e of entries) {
      if (e.atRisk.length || e.parked.length || e.stashes) {
        process.stdout.write(`${e.path}: ${e.atRisk.length} at risk, ${e.parked.length} parked, ${e.stashes} stashes, ${e.landedLeftovers} landed leftovers\n`);
      }
    }
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((c) => process.exit(c), () => process.exit(0));
}

module.exports = { scanAll, OVERALL_BUDGET_MS, reparseFolders, conceptPageOf, cleanupRule, isProtectedBranch, findRepos, mainCheckoutOf, scanOne, cleanLanded, parseArgs, defaultReportPath };
