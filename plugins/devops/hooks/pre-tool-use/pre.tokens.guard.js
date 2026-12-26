#!/usr/bin/env node
/**
 * @hook pre.tokens.guard
 * @version 0.20.0
 * @event PreToolUse
 * @plugin devops
 * @description Block Read/Bash operations that would consume a
 *   significant percentage of the ~200K context window. Threshold scales
 *   with the user's Claude plan (pro/max_5/max_20). Uses a flag-file
 *   mechanism: first call blocks with warning, retry allows through.
 *
 *   A ranged text Read is priced by the lines it can return: `limit`, else one
 *   default page, never more than what is left after `offset`. Line counts of
 *   files above 1 MB are estimated from their head and tail, never read whole.
 *
 *   A Read of an image (png/jpg/jpeg/gif/webp — the Read tool's image types)
 *   is priced by its pixels from the file header (`hooks/lib/image-tokens`),
 *   at most ~4.8K tokens, not by its bytes: screenshots of 81 KB and 238 KB
 *   were blocked as ~20.7K and ~60.9K tokens (2026-09-26).
 *
 *   For Bash, a large file only counts when a command actually READS it
 *   (`hooks/lib/bash-context-cost`): passing the path as an argument — a
 *   server start, `ls`, `mv`, `echo` — costs nothing. Unrecognised command
 *   heads stay costly (fail safe); the one relaxation is a detached
 *   `run_in_background` non-reader. Any failure in that classification
 *   falls back to the pre-0.9 substring match rather than failing open. Every
 *   Bash cost estimate is also capped at what the harness can put into
 *   context (`BASH_MAX_OUTPUT_LENGTH`, default 30000 chars) — a command that
 *   only PASSES a huge file's path was measured estimating that file's full
 *   on-disk size even after being correctly classified as free of read cost.
 *   R10: at the harness's REAL default (30000 chars → a 7500-token cap on
 *   pro/max_5/max_20's usual thresholds), this branch therefore CANNOT block
 *   at all — every capped estimate sits below every plan's threshold. It
 *   only blocks once a user raises `BASH_MAX_OUTPUT_LENGTH` themselves. The
 *   code is kept as-is (a raised limit is a real, if uncommon, configuration;
 *   see `pre.tokens.guard.bash.test.js`'s dedicated cap describe block for
 *   the raised-limit coverage) rather than removed.
 *
 *   Grep and Glob never block (0.19.0): priced at what the tool can return
 *   (250 lines / 100 paths) they sit below every threshold, and a block cost a
 *   whole extra model round trip for ~180 tokens kept out (measured
 *   2026-12-06). A repo-wide search only brings the project map, once.
 *
 *   Mandatory reads never block (0.17.0): everything under the plugin's own
 *   `skills/`, `deep-knowledge/` and `agents/` — resolved from this hook's
 *   location (installed plugin root, whatever its directory is called) plus the
 *   source repo's `plugins/devops/…` and `devops/<version>/…` cache layouts.
 *   The skills order those reads "completely"; the old regex needed a `devops`
 *   path segment, which the installed root (`…/plugin_<id>/`) does not have, so
 *   a ~11K-token bridge-server.md was blocked and then retried unchanged.

 *   One decision path with the tool-output redirect (0.18.0, #1106 6c): a
 *   released retry is marked (`lib/token-guard-release.js`), so the mod never
 *   cuts that output down to head + tail afterwards.
 *
 *   No blind retry (0.15.0): an unbounded Bash command (`git log`, `find .`)
 *   is priced at the Bash output cap like a file read, so at the harness
 *   default it runs and the bounded form comes back as a hint instead of a
 *   block; quoted text no longer counts as a command. A block names the
 *   narrower call and asks for the identical retry only when the full output
 *   is needed (21 of 64 blocks had been retried unchanged).
 *
 *   The retry flag is keyed on the cost-determining fields plus cwd, so a
 *   reworded `description` or a flipped `run_in_background` no longer
 *   defeats "retry to proceed", and a block in one project no longer
 *   pre-authorises another.
 *
 *   A repo-wide Grep only blocks when its output can be large (0.19.0):
 *   `output_mode: "content"` with no `head_limit`, `0`, or one above 100.
 *   files_with_matches (Grep's default) and count return paths or numbers, and
 *   a content search capped at <= 100 lines is small; all of them used to be
 *   costed at a flat threshold and blocked (21 blocks in 14 days, most of them
 *   files_with_matches/count). The project-map injection on the first broad
 *   search is unchanged and independent of the block.
 *
 *   "Broad" means no `path`, `.`, `/`, or a path that resolves to the project
 *   root itself (isRepoWide) — the absolute cwd used to slip past every check.
 *
 *   Project-map injection: on the FIRST broad Grep/Glob of a session,
 *   attaches orientation as additionalContext and ALLOWS the search, so
 *   Claude can scope subsequent calls with a `path` instead of only being
 *   nagged after a block. Injected at most once per session (temp flag); later
 *   broad searches still hit the normal block. The injection combines:
 *   `.claude/project-map.md` (file-structure re-scoping hint), regenerated
 *   right before it is injected so a months-old copy never lands in context.
 *   A git-TRACKED map is rendered into a temp file and injected from there
 *   (0.19.0): rewriting it in place left ` M .claude/project-map.md` with only
 *   a changed file count in 81 sessions, merge conflicts, and blocked writes on
 *   main. ship_build regenerates the committed copy at ship time.
 */

// Every sibling require here is guarded. A consumer's plugin cache can update
// this hook before (or without) a lib landing; an unguarded throw would exit
// non-2, which PreToolUse treats as non-blocking, so the guard would fail OPEN
// on every tool call while printing a stack trace each time.
try { require('../lib/plugin-guard'); } catch { process.exit(0); }

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const cwd = process.cwd();
// Written by ss.tokens.scan at the repo root (lib/project-root.js).
const CONFIG_DIR = require('../lib/project-root').stateClaudeDir(cwd);
const STATE_CONFIG_PATH = path.join(CONFIG_DIR, 'token-config.json');
// A config an older version (or the user) left in `<cwd>/.claude/` stays readable
// when the state folder has none; the scan writes only to the state folder.
const LEGACY_CONFIG_PATH = path.join(require('../lib/project-root').projectClaudeDir(cwd), 'token-config.json');
const CONFIG_PATH = !fs.existsSync(STATE_CONFIG_PATH) && fs.existsSync(LEGACY_CONFIG_PATH) ? LEGACY_CONFIG_PATH : STATE_CONFIG_PATH;

let PLAN_DEFAULTS;
try {
  PLAN_DEFAULTS = require('../lib/plan-defaults');
} catch {
  // plan.js (via plan-defaults) is the one source of the numbers. If it cannot load,
  // only the strictest class remains: the guard asks early rather than failing open.
  const strict = { estimatedLimitTokens: 200000, confirmThresholdPct: 0.05 };
  PLAN_DEFAULTS = { pro: strict, max_20: strict };
}
// Falls back to the pre-0.9 substring match rather than failing open.
let bashCost = null;
try { bashCost = require('../lib/bash-context-cost'); } catch { /* fallback below */ }
// An image Read is priced by pixels; without the module, by bytes as before.
let imageCost = null;
try { imageCost = require('../lib/image-tokens'); } catch { /* byte estimate below */ }

// Savings log for the plugin audit (estimates, labelled as such). Fail-silent.
function logSaving(op, estTokens, extra) {
  try { require('../lib/savings-log').record('token-guard', op, estTokens, extra); } catch { /* never blocks */ }
}

// A confirmation is meant to cover the retry that follows seconds later, not
// to pre-authorise the same command indefinitely. Without an expiry the flag
// would silently approve a command the user abandoned weeks ago.
// Accepted: a forward clock jump larger than this window costs one extra
// retry. That is the harmless direction — the alternative is a stale approval.
const CONFIRM_TTL_MS = 30 * 60 * 1000;
/** The most a Grep (250 lines × ~30) or Glob (100 paths × ~20) call can put into the context, in tokens. */
const SEARCH_CAP_TOKENS = { Grep: 7500, Glob: 2000 };

/** What one Read call returns without `limit`: at most this many lines and tokens. */
const READ_PAGE_LINES = 2000;
const READ_PAGE_TOKENS = 25000;
/** Up to this size lines are counted; above it they are estimated from two samples. */
const COUNT_LINES_BYTES = 1024 * 1024;
const SAMPLE_BYTES = 64 * 1024;

/** Lines of a text file of `size` bytes, without reading a huge one whole. */
function lineCount(file, size) {
  if (size <= COUNT_LINES_BYTES) return fs.readFileSync(file, 'utf8').split('\n').length;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(SAMPLE_BYTES);
    let bytes = 0;
    let newlines = 0;
    for (const at of [0, size - SAMPLE_BYTES]) {
      const n = fs.readSync(fd, buf, 0, SAMPLE_BYTES, at);
      bytes += n;
      for (let i = buf.indexOf(10); i !== -1 && i < n; i = buf.indexOf(10, i + 1)) newlines++;
    }
    return Math.max(1, Math.round((size * newlines) / bytes));
  } finally { fs.closeSync(fd); }
}

/** Pre-0.9 behaviour: any expensive path mentioned anywhere counts. */
function substringMatch(cmd, expensiveFiles) {
  const matched = [];
  for (const ef of expensiveFiles) {
    if (ef && ef.path && cmd.includes(ef.path)) {
      matched.push({ path: ef.path, tokens: ef.estimatedTokens || 20000 });
    }
  }
  return matched;
}

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    // Ensure plan-specific limits are applied even if config was written
    // before plan-awareness existed (migration from v0.1 configs)
    if (cfg.estimatedLimitTokens === 1000000) {
      const plan = cfg.plan || 'max_20';
      const defaults = PLAN_DEFAULTS[plan] || PLAN_DEFAULTS.max_20 || PLAN_DEFAULTS.pro;
      cfg.estimatedLimitTokens = defaults.estimatedLimitTokens;
      cfg.confirmThresholdPct = defaults.confirmThresholdPct;
    }
    // A hand-edited config must never crash the guard downstream.
    if (!Array.isArray(cfg.expensiveFiles)) cfg.expensiveFiles = [];
    return cfg;
  } catch {
    // No config yet — use most conservative defaults (pro)
    const defaults = PLAN_DEFAULTS.pro;
    return { ...defaults, tokensPerByte: 0.25, expensiveFiles: [] };
  }
}

/**
 * A search scoped to the project root is as broad as one with no `path`.
 * Claude often passes the absolute cwd; only `''`, `.` and `/` used to count,
 * so a root-scoped Grep/Glob skipped both the block and the project-map
 * injection.
 */
function isRepoWide(searchPath) {
  if (!searchPath || searchPath === '.' || searchPath === '/') return true;
  try {
    const norm = (p) => {
      const r = path.resolve(p).replace(/[\\/]+$/, '');
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    return norm(path.resolve(cwd, searchPath)) === norm(cwd);
  } catch {
    return false;
  }
}

/**
 * True unless git says for certain that `.claude/project-map.md` is not tracked
 * here. `git ls-files --error-unmatch` exits 1 for an untracked path and 128
 * outside a repo; anything else (timeout, git missing) counts as tracked, so a
 * failure renders to a temp file instead of risking a dirty working tree.
 */
function isMapTracked() {
  try {
    const r = require('child_process').spawnSync('git',
      ['ls-files', '--error-unmatch', '--', '.claude/project-map.md'],
      { cwd, stdio: 'ignore', timeout: 3000, windowsHide: true });
    if (r.error || r.signal) return true;
    return !(r.status === 1 || r.status === 128);
  } catch {
    return true;
  }
}

/**
 * Current project-map text, regenerated right before it is injected. The file
 * is gitignored in many checkouts and seeded into new worktrees as a copy, so
 * the one on disk can be months old (observed: 291 of 1074 files, from July).
 * Runs at most once per session and only when a broad search is about to
 * happen. An untracked map is refreshed in place; a tracked one is rendered to
 * a temp file so the working tree is never modified. Any failure returns the
 * existing map.
 */
function currentProjectMap(projectMap, key) {
  const gen = path.join(__dirname, '..', '..', 'scripts', 'gen-project-map.mjs');
  if (fs.existsSync(gen)) {
    const run = (args) => require('child_process').execFileSync(process.execPath, [gen, ...args], {
      stdio: 'ignore', timeout: Number(process.env.DEVOPS_PROJECT_MAP_TIMEOUT_MS) || 5000, windowsHide: true,
    });
    if (isMapTracked()) {
      // A fresh private directory: a predictable file name in the shared temp
      // dir could be pre-planted as a symlink and redirect the write.
      let dir = null;
      try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), `devops_projectmap_${key}_`));
        const tmp = path.join(dir, 'project-map.md');
        run(['--out', tmp, cwd]);
        return fs.readFileSync(tmp, 'utf8');
      } catch { /* fall back to the copy on disk */ } finally {
        if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    } else {
      try { run([cwd]); } catch { /* keep the existing map */ }
    }
  }
  return fs.readFileSync(projectMap, 'utf8');
}

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

/**
 * True for a Markdown doc under the plugin's own `skills/`, `deep-knowledge/`
 * or `agents/`. The running hook sits at `<plugin root>/hooks/pre-tool-use`,
 * so its root is the installed root (cache dir, any name) or the source repo's
 * `plugins/devops`. The path pattern covers another version's cache dir
 * (`devops/<semver>/`) and a repo checkout or marketplace clone the hook is
 * not running from (`plugins/devops/`) — never any folder that merely happens
 * to be called `devops`. Scripts and data files there stay size-checked.
 */
function isPluginOwnDoc(absPath) {
  const norm = (p) => {
    const r = path.resolve(p).replace(/\\/g, '/');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const file = norm(absPath);
  if (!/\.md$/.test(file)) return false;
  const root = norm(PLUGIN_ROOT).replace(/\/+$/, '') + '/';
  if (file.startsWith(root) && /^(?:skills|deep-knowledge|agents)\//.test(file.slice(root.length))) return true;
  return /\/(?:plugins\/devops|devops\/\d+\.\d+\.\d+[^/]*)\/(?:skills\/[^/]+\/(?:deep-knowledge|modes)|deep-knowledge|agents)\/.+\.md$/.test(file);
}

function flagPath(key) {
  const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `claude_confirm_${hash}.flag`);
}

// costFields / confirmKey live in lib/token-guard-release.js: the mod's tool-output
// redirect (#1106 6c) keys its "released, keep the full output" check the same way.
const { confirmKey, markReleased } = require('../lib/token-guard-release');

// A text Read without limit/offset above this size is always confirmed first.
const BIG_TEXT_READ_BYTES = 256 * 1024;

// Read hook input from stdin
let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); }
  catch { process.exit(0); }

  const toolName = hook.tool_name || '';
  const toolInput = hook.tool_input || {};
  try { require('../lib/guard-followup').check(cwd, toolName, toolInput, logSaving); } catch { /* never blocks */ }
  const cfg = loadConfig();
  const LIMIT = cfg.estimatedLimitTokens;
  // Sub-agent calls carry `agent_id` (and `agent_type`); the main thread has
  // neither. A sub-agent has its own fresh context window whose purpose is to
  // read broadly and return only a conclusion, so a main-thread-sized
  // threshold is mis-sized for it. It gets a SEPARATE, higher threshold —
  // not an exemption: default 4x the main pct (pro 5% -> 20%, max_20 10% ->
  // 40%), capped at 50% so one call can never swallow half a window.
  // Overridable via `subagentConfirmThresholdPct` and, per agent_type,
  // `subagentTypeThresholdPct: { "<agent_type>": pct }`.
  const isSubagent = typeof hook.agent_id === 'string' && hook.agent_id !== '';
  const mainPct = cfg.confirmThresholdPct || 0.02;
  let activePct = mainPct;
  if (isSubagent) {
    const perType = cfg.subagentTypeThresholdPct && typeof cfg.subagentTypeThresholdPct === 'object'
      ? cfg.subagentTypeThresholdPct[hook.agent_type] : undefined;
    const valid = v => typeof v === 'number' && v > 0 && v <= 1;
    activePct = valid(perType) ? perType
      : valid(cfg.subagentConfirmThresholdPct) ? cfg.subagentConfirmThresholdPct
      : Math.min(0.5, mainPct * 4);
  }
  const THRESHOLD = Math.round(LIMIT * activePct);

  let estimatedTokens = 0;
  let description = '';
  let searchUncapped = false; // a Grep that lifted its own 250-line cap
  // Kept local — never written back onto toolInput. The retry flag key is
  // derived from the tool input, so mutating it here used to change the key
  // between the block and the retry and the confirmation never released.
  let verboseSuggestion = '';
  let matchedFilesOut = null;

  // Per-tool estimation
  if (toolName === 'Read') {
    const filePath = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
    // The plugin's own skills / deep-knowledge / agents are mandatory reads:
    // SKILL.md pointers say "Read … completely". Advising offset + limit there
    // would split the procedure the skill depends on, so they pass at any size.
    if (isPluginOwnDoc(absPath)) process.exit(0);
    try {
      const stat = fs.statSync(absPath);
      // The Read tool shows png/jpg/jpeg/gif/webp as an image, billed by its
      // pixels (lib/image-tokens) — never by its bytes, and `limit` has no
      // lines to cut there.
      let imageEst = null;
      try { imageEst = imageCost ? imageCost.readImageTokens(absPath) : null; } catch { imageEst = null; }
      let est = imageEst != null ? imageEst : Math.ceil(stat.size * (cfg.tokensPerByte || 0.25));
      const paged = !/\.(pdf|ipynb)$/i.test(absPath) && toolInput.offset > 1;
      if (imageEst == null && (toolInput.limit > 0 || paged)) {
        try {
          const total = lineCount(absPath, stat.size);
          let span = toolInput.limit > 0 ? Number(toolInput.limit) : READ_PAGE_LINES;
          if (paged) span = Math.min(span, Math.max(1, total - toolInput.offset + 1));
          if (total > 0) est = Math.ceil(est * Math.min(span / total, 1));
          if (paged) est = Math.min(est, READ_PAGE_TOKENS);
        } catch {}
      }
      // A big text file read whole (no limit, no offset) is blocked whatever the
      // plan's threshold, so one call cannot swallow tens of thousands of tokens;
      // the identical retry still releases it. Images, PDFs and notebooks are priced
      // on their own terms and exempt.
      const noRange = !(toolInput.limit > 0) && !(toolInput.offset > 0);
      if (imageEst == null && noRange && stat.size > BIG_TEXT_READ_BYTES && !/\.(pdf|ipynb)$/i.test(absPath)) {
        est = Math.max(est, THRESHOLD);
      }
      estimatedTokens = est;
      description = `Read: ${path.relative(process.cwd(), absPath).replace(/\\/g, '/')}`;
    } catch {
      process.exit(0);
    }
  }

  else if (toolName === 'Bash') {
    const cmd = typeof toolInput.command === 'string' ? toolInput.command : '';
    // Commands that don't produce output Claude needs to process — no token
    // cost. Per-segment command-head classification (bash-context-cost):
    // a path handed to `ls`/`mv`/`echo`/`git add` never reaches context.
    // Any failure here falls through to the conservative path below.
    try {
      if (bashCost && bashCost.isFreeOfContextCost(cmd)) process.exit(0);
    } catch { /* classify conservatively */ }

    // --- Verbose command detection (output bloat guard) ---
    // Detect commands that produce unbounded output and suggest limited alternatives.
    const verbosePatterns = [
      {
        test: /\bgit\s+log\b/,
        guard: /--oneline|-n\s*\d+|--max-count[= ]\d+|-\d+|--format|--pretty=oneline|head\b/,
        suggestion: 'git log --oneline -20',
      },
      {
        test: /\bnpm\s+ls\b/,
        guard: /--depth[= ]\d+/,
        suggestion: 'npm ls --depth=0',
      },
      {
        test: /\bfind\s+[./]/,
        guard: /-maxdepth\s+\d+|head\b|-name\b.*-quit/,
        suggestion: 'find . -maxdepth 3 -name "pattern"',
      },
      {
        test: /\bdocker\s+logs\b/,
        guard: /--tail[= ]\d+|-n\s*\d+|head\b/,
        suggestion: 'docker logs --tail 50 <container>',
      },
    ];

    // Quoted text is an argument, never a command: `node -e "…find / …"` or
    // `grep "git log" x` must not read as an unbounded find / git log.
    const unquoted = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
    let verboseMatch = null;
    for (const vp of verbosePatterns) {
      if (vp.test.test(unquoted) && !vp.guard.test(unquoted)) {
        verboseMatch = vp;
        break;
      }
    }

    if (verboseMatch) {
      // Same ceiling as the file branch below: the Bash tool never returns
      // more than BASH_MAX_OUTPUT_LENGTH (default 30000 chars ≈ 7.5k tokens),
      // so a flat threshold-sized estimate was fiction and every block a
      // blind retry. At the default cap the call runs and the narrower form
      // rides along as a hint; only a raised cap still blocks.
      const bashCap = Math.ceil((Number(process.env.BASH_MAX_OUTPUT_LENGTH) || 30000) * (cfg.tokensPerByte || 0.25));
      estimatedTokens = Math.min(THRESHOLD, bashCap);
      description = 'Bash: unbounded output — may flood context';
      verboseSuggestion = verboseMatch.suggestion;
      if (estimatedTokens < THRESHOLD) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: `[tokens-guard] This command has no limit flag; its output is cut at the Bash cap (~${bashCap.toLocaleString('en-US')} tokens). Next time prefer: ${verboseSuggestion}`,
          },
        }));
        process.exit(0);
      }
    }

    // Check whether the command actually READS a known expensive file, rather
    // than merely mentioning its path. A detached (`run_in_background`)
    // non-reader — a server start — streams nothing into context; a
    // backgrounded reader still does, so it stays blocked.
    if (!verboseMatch) {
      const known = cfg.expensiveFiles;
      let matchedFiles;
      try {
        matchedFiles = bashCost
          ? bashCost.matchCostlyFiles(cmd, known, { runInBackground: !!toolInput.run_in_background })
          : substringMatch(cmd, known);
      } catch {
        matchedFiles = substringMatch(cmd, known);   // never fail open on a parse bug
      }
      if (matchedFiles.length > 0) {
        // Cap at what the harness can actually put into context. The Bash
        // tool's own output cap (BASH_MAX_OUTPUT_LENGTH, default 30000 chars)
        // bounds what a Bash call can ever return — larger output is
        // truncated/persisted to a file with a preview — so a filesize-based
        // estimate above that cap is fiction. Measured false positive: a
        // command that only PASSED a ~1.1M-token file's path (never read it,
        // see bash-context-cost matchCostlyFiles) was still estimated at its
        // full on-disk size once misclassified as costly. Cap, don't just
        // clip the display — the threshold/pct math must see the real ceiling
        // too, or a capped-looking number still blocks on the old total.
        const bashCap = Math.ceil((Number(process.env.BASH_MAX_OUTPUT_LENGTH) || 30000) * (cfg.tokensPerByte || 0.25));
        matchedFiles = matchedFiles.map(f => ({ ...f, tokens: Math.min(f.tokens, bashCap) }));
        estimatedTokens = Math.min(matchedFiles.reduce((sum, f) => sum + f.tokens, 0), bashCap);
        description = 'Bash referencing large file(s)';
        matchedFilesOut = matchedFiles;
      } else {
        process.exit(0);
      }
    }
  }

  // Grep and Glob are priced at what the tool can return (Grep: 250 lines, Glob: 100 paths), like Bash at
  // its output cap above, and that ceiling sits below every plan's threshold: a broad search is never
  // blocked any more, it only gets the project map once (below). Measured 2026-12-06 over 2.7 days: 78
  // broad searches were blocked; the 24 retried unchanged returned ~180 tokens each, while every block
  // cost an extra model round trip that re-reads the whole context (Ø 235K tokens). The block was a net loss.
  else if (toolName === 'Glob') {
    const pattern = toolInput.pattern || '';
    if (/^\*\*\/\*$|^\*\*$|^\.\*\*/.test(pattern) || (pattern.includes('**') && isRepoWide(toolInput.path))) {
      estimatedTokens = SEARCH_CAP_TOKENS.Glob;
      description = `Glob: broad pattern "${pattern}" on entire repo`;
    } else {
      process.exit(0);
    }
  }

  else if (toolName === 'Grep') {
    if (isRepoWide(toolInput.path)) {
      // Priced at the tool's own cap (250 lines): a broad Grep is not blocked
      // (#1324, blocks cost more than they saved). Only a call that lifts the
      // cap can be large: head_limit 0 lists everything in every mode
      // (red-team 2026-12-06), a head_limit above the default raises it.
      const headLimit = Number(toolInput.head_limit);
      const given = toolInput.head_limit !== undefined && toolInput.head_limit !== null;
      const uncapped = given && (headLimit === 0 || headLimit > 250);
      searchUncapped = uncapped;
      estimatedTokens = uncapped ? THRESHOLD : SEARCH_CAP_TOKENS.Grep;
      description = uncapped ? 'Grep: full-repo search with the head_limit cap lifted' : 'Grep: full-repo search';
    } else {
      process.exit(0);
    }
  }

  else {
    process.exit(0);
  }

  // ── Proactive project-map injection (once per session) ──────────────
  // Audit finding: the map was never read proactively (0/30 sessions) — only
  // reactively, after this guard blocked a broad search. Fix: on the FIRST
  // broad Grep/Glob of a session, attach the project structure as
  // additionalContext and ALLOW the search, so Claude can scope the next
  // calls with a `path`. Falls through to the normal block on later broad
  // searches (map already in context by then).
  if ((toolName === 'Grep' || toolName === 'Glob') && isRepoWide(toolInput.path)) {
    const projectMap = path.join(cwd, '.claude', 'project-map.md');
    const sid = hook.session_id || hook.sessionId || 'nosid';
    const mapKey = crypto.createHash('md5').update(`${sid}:${cwd}`).digest('hex').slice(0, 12);
    const mapFlag = path.join(os.tmpdir(), `devops_mapinject_${mapKey}.flag`);
    const hasMap = fs.existsSync(projectMap);
    if (hasMap && !fs.existsSync(mapFlag)) {
      try {
        const mapBody = currentProjectMap(projectMap, mapKey).trim();
        const text = [
          `[project-map] Before this broad ${toolName} (no narrower \`path\` set), here is the project's file structure.`,
          'Use it to re-scope: pick the directory that contains your target and pass it as the `path`',
          'parameter on this and future Grep/Glob calls instead of scanning the whole repo.',
          '',
          mapBody,
        ].join('\n');
        fs.writeFileSync(mapFlag, Date.now().toString());
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: text,
          },
        }));
        process.exit(0); // allow the search; map now in context for the next one
      } catch {}
    }
  }

  // A broad search runs (see the Grep/Glob branch above): only the project map came along, once.
  // The one exception is a Grep that lifted its own cap; it goes on to the threshold check.
  if ((toolName === 'Grep' || toolName === 'Glob') && !searchUncapped) process.exit(0);

  // Check threshold
  if (estimatedTokens < THRESHOLD) {
    process.exit(0);
  }

  const pct = ((estimatedTokens / LIMIT) * 100).toFixed(1);
  // Key the confirmation on the fields that determine the token cost — and
  // nothing else. Hashing the whole tool_input made the flag miss whenever
  // Claude reworded the model-authored `description`, flipped
  // `run_in_background`, or the key order changed, so the documented
  // "retry to proceed" never released.
  //
  // `cwd` scopes it, so a block in one project no longer pre-authorises
  // another. `session_id` is deliberately NOT in the key: lib/session-id.js
  // documents that Claude Code may deliver a different or missing session_id
  // between hook invocations (issue #10), and this path has no escape hatch —
  // an unstable id would wedge the retry forever, which is the very failure
  // being fixed. The residual over-share is one project's own later session
  // inheriting a confirmation; that is strictly narrower than the previous
  // behaviour, which leaked across projects too.
  const flagKey = confirmKey(toolName, cwd, toolInput);
  const flag = flagPath(flagKey);

  // Telemetry classification — cheap, string-only, no extra work on the hot path.
  const guardKind = toolName === 'Read' ? 'read'
    : (toolName === 'Bash' && verboseSuggestion) ? 'bash-verbose'
    : (toolName === 'Bash' && matchedFilesOut) ? 'bash-file'
    : 'other';

  if (fs.existsSync(flag)) {
    // Unreadable or unparsable (interrupted write, full disk) counts as
    // expired, not fresh — the flag is re-armed below, so the cost is one
    // extra retry rather than an unearned approval.
    let fresh = false;
    try {
      const written = parseInt(fs.readFileSync(flag, 'utf8'), 10);
      if (Number.isFinite(written)) fresh = (Date.now() - written) < CONFIRM_TTL_MS;
    } catch { /* stays expired */ }
    try { fs.unlinkSync(flag); } catch {}
    if (fresh) {
      logSaving('released', estimatedTokens, { tool: toolName, kind: guardKind });
      markReleased(flagKey); // the tool-output redirect keeps this output whole
      process.exit(0); // User confirmed — allow
    }
    // Expired: fall through and block again, re-arming the flag below.
  }

  // First time — block and warn
  try { fs.writeFileSync(flag, Date.now().toString()); } catch {}
  logSaving('blocked', estimatedTokens, { tool: toolName, kind: guardKind });
  try { require('../lib/guard-followup').mark(cwd, toolName, toolInput, estimatedTokens, guardKind); } catch { /* never blocks */ }

  const W = 54;
  const line = '─'.repeat(W);
  console.error(`\n⚠️  HIGH TOKEN COST — OPERATION BLOCKED`);
  console.error(line);
  console.error(`Tool:       ${toolName}`);
  console.error(`Operation:  ${description}`);
  const planLabel = cfg.plan || 'unknown';
  console.error(`Est. cost:  ~${estimatedTokens.toLocaleString('en-US')} tokens  (${pct}% of ${(LIMIT / 1000).toFixed(0)}K context window)`);
  console.error(isSubagent
    ? `Threshold:  ${THRESHOLD.toLocaleString('en-US')} tokens (${(activePct * 100).toFixed(0)}% of context · sub-agent threshold · ${planLabel})`
    : `Threshold:  ${THRESHOLD.toLocaleString('en-US')} tokens (${(cfg.confirmThresholdPct * 100).toFixed(0)}% of context · ${planLabel})`);

  if (toolName === 'Read') {
    const fp = toolInput.file_path || '';
    const absP = path.isAbsolute(fp) ? fp : path.join(process.cwd(), fp);
    try {
      const kb = (fs.statSync(absP).size / 1024).toFixed(1);
      console.error(`\nLarge file:`);
      console.error(`  ${path.relative(process.cwd(), absP).replace(/\\/g, '/')}  (${kb} KB → ~${estimatedTokens.toLocaleString('en-US')} tokens)`);
    } catch {}
  } else if (verboseSuggestion) {
    console.error(`\nUnbounded output — command has no limit flag.`);
    console.error(`Try instead:  ${verboseSuggestion}`);
  } else if (matchedFilesOut) {
    console.error(`\nLarge files referenced:`);
    for (const f of matchedFilesOut) {
      console.error(`  ${f.path}  (~${f.tokens.toLocaleString('en-US')} tokens)`);
    }
  }

  // What to do instead of a blind retry (21 of 64 blocks were retried
  // unchanged in two days because this line only said "retry").
  console.error(line);
  const narrower = toolName === 'Read'
    ? 'Read only the part you need (offset + limit), or Grep the file for the lines you want.'
    : verboseSuggestion
        ? `Use the bounded form: ${verboseSuggestion}`
        : 'Read only the part you need (head / tail / grep on the file), not the whole file.';
  console.error(`Better:     ${narrower}`);
  console.error('Retry the identical call only if you really need its full output.');
  console.error('');
  process.exit(2);
});
